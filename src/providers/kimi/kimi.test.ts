import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Account } from '../types'
import { kimiHome } from './paths'
import { kimiRate, kimiRateModel } from './pricing'
import { customEndpoint, kimiBilling, parseCredential, parseKimiUsages } from './quota'
import { detectKimi, kimiTable, parseModelAliases, recordToEntry, resolveModel } from './usage'

const account = (homeDir?: string): Account => ({ id: 'kimi', providerId: 'kimi', name: 'Kimi Code', color: 'blueBright', homeDir })

async function tempHome(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-kimi-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

// Shape from kimi-code packages/testkit/corpus/released-2.9.0 wire.jsonl.
const usageLine = (time: number, usage: Record<string, number>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'usage.record', agentId: 'main', model: 'kimi-code/k3', usage, usageScope: 'turn', time, ...extra })

test('config aliases map to model ids; overrides and other sections are ignored', () => {
  const aliases = parseModelAliases([
    '[models."kimi-code/k3"]',
    'provider = "managed:kimi-code"',
    'model = "k3"',
    '',
    '[models."kimi-code/k3".overrides]',
    'model = "not-this"',
    '[models.gpt]',
    "model = 'gpt-4.1'",
    '[thinking]',
    'model = "ignored"',
  ].join('\n'))
  assert.deepEqual([...aliases], [['kimi-code/k3', 'k3'], ['gpt', 'gpt-4.1']])
  assert.equal(resolveModel('kimi-code/k3', aliases), 'k3')
  assert.equal(resolveModel('kimi-code/kimi-for-coding', aliases), 'kimi-for-coding')
  assert.equal(resolveModel(undefined, aliases), 'kimi-unknown')
})

test('Kimi Code ids price at their underlying platform models', () => {
  assert.equal(kimiRateModel('k3-256k'), 'kimi-k3-256k')
  assert.equal(kimiRate('k3-256k'), kimiRate('kimi-k3'))
  assert.equal(kimiRate('kimi-for-coding-highspeed'), kimiRate('kimi-k2.7-code-highspeed'))
  assert.notEqual(kimiRate('kimi-k3.1-pro'), kimiRate('kimi-k3'))
  assert.ok(Math.abs(kimiRate('k3').in - 3e-6) < 1e-15)
})

test('a usage record becomes one entry; cache hits are not double counted', () => {
  const entry = recordToEntry(JSON.parse(usageLine(1796385280153, { inputOther: 1_000_000, output: 100_000, inputCacheRead: 2_000_000, inputCacheCreation: 0 })), new Map(), 'session_a')
  assert.ok(entry)
  assert.equal(entry.ts, 1796385280153)
  assert.equal(entry.model, 'kimi-k3')
  assert.equal(entry.input, 1_000_000)
  assert.equal(entry.cacheRead, 2_000_000)
  // $3 input + $1.50 output + $0.60 cache read
  assert.ok(Math.abs(entry.cost - 5.1) < 1e-9)
  assert.ok(Math.abs(entry.cacheSavings - 5.4) < 1e-9)
  assert.equal(recordToEntry({ type: 'turn.ended', time: 1 }, new Map(), 's'), null)
  assert.equal(recordToEntry(JSON.parse(usageLine(1, { inputOther: 0, output: 0 })), new Map(), 's'), null)
})

test('reads main and subagent wire logs and skips repeated usage', async (t) => {
  const home = await tempHome(t)
  const session = join(home, '.kimi-code/sessions/wd_proj_abc123/session_1')
  await mkdir(join(session, 'agents/main'), { recursive: true })
  await mkdir(join(session, 'agents/agent-0'), { recursive: true })
  const now = Date.now()
  await writeFile(join(home, '.kimi-code/config.toml'), '[models."kimi-code/k3"]\nmodel = "k3"\n')
  await writeFile(join(session, 'agents/main/wire.jsonl'), [
    JSON.stringify({ type: 'metadata', protocol_version: '1.5' }),
    usageLine(now, { inputOther: 100, output: 10, inputCacheRead: 50, inputCacheCreation: 0 }),
    // The same numbers echoed by the loop and by the subagent's completion.
    JSON.stringify({ type: 'context.append_loop_event', event: { type: 'step.end', usage: { inputOther: 100, output: 10 } }, time: now }),
    JSON.stringify({ type: 'subagent.completed', usage: { inputOther: 7, output: 3 }, time: now }),
    usageLine(now + 1, { inputOther: 20, output: 5 }, { usageScope: 'session' }),
    '{"type":"usage.record", broken',
  ].join('\n'))
  await writeFile(join(session, 'agents/agent-0/wire.jsonl'), usageLine(now + 2, { inputOther: 7, output: 3 }, { agentId: 'agent-0' }))
  await writeFile(join(session, 'state.json'), '{}')
  assert.equal(await detectKimi(home), true)
  const table = await kimiTable('UTC', home)
  const total = table.daily.reduce((sum, row) => ({ input: sum.input + row.input, output: sum.output + row.output }), { input: 0, output: 0 })
  assert.deepEqual(total, { input: 127, output: 18 })
  assert.equal(await detectKimi(join(home, 'nobody')), false)
})

test('KIMI_CODE_HOME moves the default account only', (t) => {
  const saved = process.env.KIMI_CODE_HOME
  t.after(() => { if (saved === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = saved })
  process.env.KIMI_CODE_HOME = '/opt/kimi'
  assert.equal(kimiHome(), '/opt/kimi')
  assert.equal(kimiHome('/acct'), join('/acct', '.kimi-code'))
  process.env.KIMI_CODE_HOME = 'relative'
  assert.ok(kimiHome().endsWith('.kimi-code'))
})

test('current /usages payload: used ratios, resets, booster wallet', () => {
  const { metrics } = parseKimiUsages({
    goods_version: 2,
    usages: {
      limit_5h: { used_ratio: '0.3', reset_time: '2026-12-10T15:00:00Z' },
      limit_7d: { used_ratio: 0.125, reset_time: '2026-12-14T00:00:00Z' },
      limit_month_total: { used_ratio: 0.5 },
      limit_month_code: { used_ratio: 0.4 },
    },
    boosterWallet: {
      balance: { type: 'BOOSTER', amount: '2000000000', amountLeft: '500000000' },
      monthlyChargeLimit: { priceInCents: 5000, currency: 'USD' },
    },
  })
  assert.deepEqual(metrics.map(m => [m.key, m.role, m.label, Math.round(m.used * 1000) / 1000, m.limit, m.primary ?? false]), [
    ['kimi_5h', 'session', '5-hour', 30, 100, true],
    ['kimi_weekly', 'weekly', 'Weekly', 12.5, 100, false],
    ['kimi_monthly', 'other', 'Monthly', 50, 100, false],
    ['kimi_booster', 'other', 'Booster', 15, 20, false],
  ])
  assert.equal(metrics[0].resetsAt, '2026-12-10T15:00:00.000Z')
  assert.deepEqual(metrics[3].format, { kind: 'dollars', currency: 'USD' })
})

test('older /usages payload: string counts and windowed limits', () => {
  const { plan, metrics } = parseKimiUsages({
    user: { membership: { level: 'LEVEL_INTERMEDIATE' } },
    usage: { limit: '100', remaining: '75', resetTime: '2026-12-14T00:00:00Z' },
    limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '50', used: '10', resetTime: '2026-12-10T15:00:00Z' } }],
  })
  assert.equal(plan, 'Allegretto')
  assert.deepEqual(metrics.map(m => [m.label, m.role, m.used, m.primary ?? false]), [
    ['5-hour', 'session', 20, true],
    ['Weekly', 'weekly', 25, false],
  ])
})

test('credential parsing reads expiry in seconds and revocation', () => {
  assert.deepEqual(parseCredential({ access_token: 'a', expires_at: 1_800_000_000 }), { accessToken: 'a', expiresAtMs: 1_800_000_000_000, revoked: false })
  assert.equal(parseCredential({ refresh_token: 'r' }), null)
  assert.equal(parseCredential({ access_token: 'a', revoked_reason_code: 'logout' })?.revoked, true)
})

test('custom endpoints are left alone', () => {
  assert.equal(customEndpoint({}), false)
  assert.equal(customEndpoint({ KIMI_CODE_BASE_URL: 'https://api.kimi.com/coding/v1/' }), false)
  assert.equal(customEndpoint({ KIMI_CODE_BASE_URL: 'https://proxy.example/v1' }), true)
  assert.equal(customEndpoint({ KIMI_OAUTH_HOST: 'https://auth.example' }), true)
})

test('billing reads the stored token, never refreshes, and only calls api.kimi.com', async (t) => {
  const home = await tempHome(t)
  await mkdir(join(home, '.kimi-code/credentials'), { recursive: true })
  const credential = (body: object) => writeFile(join(home, '.kimi-code/credentials/kimi-code.json'), JSON.stringify(body))
  const calls: { url: string; headers: Record<string, string> }[] = []
  const okFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string> })
    return new Response(JSON.stringify({ usages: { limit_5h: { used_ratio: 0.42 } } }), { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const now = () => 1_800_000_000_000

  assert.match((await kimiBilling(account(home), { fetch: okFetch, now })).error ?? '', /Not signed in/)

  await credential({ access_token: 'stale', refresh_token: 'r', expires_at: 1_800_000_010 })
  assert.match((await kimiBilling(account(home), { fetch: okFetch, now })).error ?? '', /expired/)
  assert.equal(calls.length, 0)

  await credential({ access_token: 'fresh', refresh_token: 'r', expires_at: 1_800_000_900 })
  const result = await kimiBilling(account(home), { fetch: okFetch, now })
  assert.equal(result.error, null)
  assert.equal(result.metrics[0].used, 42)
  assert.equal(calls[0].url, 'https://api.kimi.com/coding/v1/usages')
  assert.equal(calls[0].headers.Authorization, 'Bearer fresh')
  assert.equal(calls[0].headers['User-Agent'], 'tokmon')

  const rejected = (async () => new Response('', { status: 401 })) as unknown as typeof fetch
  assert.match((await kimiBilling(account(home), { fetch: rejected, now })).error ?? '', /rejected/)

  const rateLimited = (async () => new Response('', { status: 429 })) as unknown as typeof fetch
  assert.match((await kimiBilling(account(home), { fetch: rateLimited, now })).error ?? '', /rate-limited/)
})

test('legacy ~/.kimi StatusUpdate wire logs and same-millisecond calls are both counted', async (t) => {
  const home = await tempHome(t)
  const legacyDir = join(home, '.kimi/sessions/grp1/sess1')
  const modernDir = join(home, '.kimi-code/sessions/ws1/sess2/agents/main')
  await mkdir(legacyDir, { recursive: true })
  await mkdir(modernDir, { recursive: true })
  const tsMs = Date.now() - 60_000
  const tsSec = Math.floor(tsMs / 1000)
  await writeFile(join(legacyDir, 'wire.jsonl'), [
    JSON.stringify({
      timestamp: tsSec,
      message: {
        type: 'StatusUpdate',
        payload: {
          message_id: 'legacy-m1',
          model: 'kimi-for-coding',
          token_usage: { input_other: 1000, output: 200, input_cache_read: 500, input_cache_creation: 100 },
        },
      },
    }),
  ].join('\n') + '\n')
  // Two identical calls at the exact same millisecond without a request id must both survive.
  await writeFile(join(modernDir, 'wire.jsonl'), [
    JSON.stringify({ type: 'usage.record', time: tsMs, model: 'kimi-code/k3', usage: { inputOther: 500, output: 100, inputCacheRead: 0, inputCacheCreation: 0 } }),
    JSON.stringify({ type: 'usage.record', time: tsMs, model: 'kimi-code/k3', usage: { inputOther: 500, output: 100, inputCacheRead: 0, inputCacheCreation: 0 } }),
  ].join('\n') + '\n')

  const table = await kimiTable('UTC', home)
  const totalInput = table.daily.reduce((sum, r) => sum + r.input, 0)
  const totalOutput = table.daily.reduce((sum, r) => sum + r.output, 0)
  assert.equal(totalInput, 2000)
  assert.equal(totalOutput, 400)
})

test('KIMI_CODE_API_KEY and international api.kimi.ai host are supported for the default account', async () => {
  const seenUrls: string[] = []
  const seenAuth: string[] = []
  const fakeFetch = (async (url: string, init: RequestInit) => {
    seenUrls.push(url)
    seenAuth.push((init.headers as Record<string, string>).Authorization)
    assert.equal(init.redirect, 'error')
    return new Response(JSON.stringify({
      version: 'GOODS_VERSION_V1',
      user: { membership: { level: 'LEVEL_ADVANCED' } },
      usages: { limit_5h: { used_ratio: 0.25 } },
    }), { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch

  const defaultAccount = { id: 'kimi', providerId: 'kimi' as const, name: 'Kimi', color: 'cyanBright' }
  const res = await kimiBilling(defaultAccount, {
    fetch: fakeFetch,
    env: {
      KIMI_CODE_HOME: join(tmpdir(), 'nonexistent-kimi-home-for-test'),
      KIMI_CODE_API_KEY: 'kimi-test-key-fixture',
      KIMI_CODE_BASE_URL: 'https://api.kimi.ai/coding/v1',
    },
  })
  assert.equal(res.error, null)
  assert.equal(res.plan, 'Allegro')
  assert.equal(res.metrics[0].used, 25)
  assert.equal(seenUrls[0], 'https://api.kimi.ai/coding/v1/usages')
  assert.equal(seenAuth[0], 'Bearer kimi-test-key-fixture')
})
