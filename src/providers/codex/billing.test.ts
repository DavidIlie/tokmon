import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { Account } from '../types'
import { readCodexAppServerRateLimits, resetCodexAppServerFailuresForTests, windowsCmdInvocation } from './app-server'
import { codexBilling, lastRateLimits } from './billing'
import { codexLimitMetrics, limitsFromAppServer, limitsFromRollout, limitsFromWham } from './limits'

const NOW = Date.UTC(2026, 11, 8, 12)
const inSeconds = (seconds: number) => Math.floor(NOW / 1000) + seconds
const iso = (seconds: number) => new Date(inSeconds(seconds) * 1000).toISOString()
const view = (metrics: ReturnType<typeof codexLimitMetrics>) =>
  metrics.map(m => [m.label, m.used, m.limit, m.resetsAt ?? null, m.primary ?? false, m.role ?? null])

// Shape of `account/rateLimits/read` (GetAccountRateLimitsResponse) from codex-cli 0.17x.
const appServerFixture = {
  accountId: 'acct',
  rateLimits: {
    limitId: 'codex', limitName: null, planType: 'pro',
    primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: inSeconds(3600) },
    secondary: { usedPercent: 17, windowDurationMins: 10080, resetsAt: inSeconds(5 * 86400) },
    credits: { hasCredits: true, unlimited: false, balance: '125.5' },
    individualLimit: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex', limitName: null, planType: 'pro',
      primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: inSeconds(3600) },
      secondary: { usedPercent: 17, windowDurationMins: 10080, resetsAt: inSeconds(5 * 86400) },
      credits: { hasCredits: true, unlimited: false, balance: '125.5' },
      individualLimit: { limit: '200', used: '50', remainingPercent: 75, resetsAt: inSeconds(20 * 86400) },
    },
    codex_bengalfox: {
      limitId: 'codex_bengalfox', limitName: 'GPT-5.3-Codex-Spark',
      primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: inSeconds(1800) },
      secondary: { usedPercent: 2, windowDurationMins: 10080, resetsAt: 0 },
    },
  },
  rateLimitResetCredits: { availableCount: 2, credits: null },
}

test('app-server limits map the codex bucket, model buckets, credit pool, credits and resets', () => {
  const metrics = codexLimitMetrics(limitsFromAppServer(appServerFixture, NOW), NOW)
  assert.deepEqual(view(metrics), [
    ['Session', 42, 100, iso(3600), true, null],
    ['Weekly', 17, 100, iso(5 * 86400), false, null],
    ['Credit limit', 25, 100, iso(20 * 86400), false, 'other'],
    ['Spark', 5, 100, iso(1800), false, null],
    // An epoch-zero reset means the window is untouched, not "reset in 1970".
    ['Spark Weekly', 2, 100, null, false, null],
    ['Credits', 125.5, null, null, false, 'unbounded'],
    ['Resets', 2, null, null, false, null],
  ])
})

test('older app-servers without the multi-bucket view still map, and model snapshots never replace the main one', () => {
  const legacy = { rateLimits: appServerFixture.rateLimits }
  assert.deepEqual(view(codexLimitMetrics(limitsFromAppServer(legacy, NOW), NOW)).map(r => r[0]), ['Session', 'Weekly', 'Credits'])
  const modelOnly = { rateLimits: { ...appServerFixture.rateLimitsByLimitId.codex_bengalfox } }
  assert.deepEqual(codexLimitMetrics(limitsFromAppServer(modelOnly, NOW), NOW), [])
})

test('Free and Go plans meter a monthly primary window when no duration is reported', () => {
  const metrics = codexLimitMetrics(limitsFromAppServer({
    rateLimits: { limitId: 'codex', planType: 'free', primary: { usedPercent: 60, resetsAt: inSeconds(9 * 86400) }, secondary: null },
  }, NOW), NOW)
  assert.deepEqual(view(metrics), [['Monthly', 60, 100, iso(9 * 86400), true, 'other']])
})

test('a weekly-only allowance in the primary slot is labelled by its duration', () => {
  const metrics = codexLimitMetrics(limitsFromAppServer({
    rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: inSeconds(86400) } },
  }, NOW), NOW)
  assert.deepEqual(view(metrics), [['Weekly', 30, 100, iso(86400), true, null]])
})

// Shape of GET /backend-api/wham/usage, after CodexBar's decoder and fixtures.
test('wham/usage maps nested additional limits, spend control and string balances', () => {
  const data = {
    plan_type: 'team',
    rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_after_seconds: 600, reset_at: inSeconds(600) },
      secondary_window: { used_percent: 55, limit_window_seconds: 604800, reset_after_seconds: 86400, reset_at: inSeconds(86400) },
    },
    additional_rate_limits: [
      { limit_name: 'GPT-5.3-Codex-Spark', metered_feature: 'codex_bengalfox', rate_limit: {
        primary_window: { used_percent: 9, limit_window_seconds: 18000, reset_at: inSeconds(900) },
        secondary_window: { used_percent: 4, limit_window_seconds: 604800, reset_at: inSeconds(86400) },
      } },
      { limit_name: 'broken' },
    ],
    credits: { has_credits: true, unlimited: false, balance: '3.25' },
    spend_control: { individual_limit: { limit: 100, used: 40, reset_at: inSeconds(10 * 86400) } },
  }
  assert.deepEqual(view(codexLimitMetrics(limitsFromWham(data, undefined, NOW), NOW)), [
    ['Session', 12, 100, iso(600), true, null],
    ['Weekly', 55, 100, iso(86400), false, null],
    ['Credit limit', 40, 100, iso(10 * 86400), false, 'other'],
    ['Spark', 9, 100, iso(900), false, null],
    ['Spark Weekly', 4, 100, iso(86400), false, null],
    ['Credits', 3.25, null, null, false, 'unbounded'],
  ])
})

test('unlimited credits and header-only percentages never fabricate metrics', () => {
  const headers = () => 0
  const data = { plan_type: 'enterprise', rate_limit: { primary_window: null, secondary_window: null }, credits: { has_credits: true, unlimited: true, balance: null } }
  assert.deepEqual(codexLimitMetrics(limitsFromWham(data, headers, NOW), NOW), [])
})

test('rollout snapshots keep the main bucket, refill windows whose reset passed, and skip empty proxy shells', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-snapshot-'))
  try {
    const path = join(dir, 'rollout-2026-12-08T10-00-00-x.jsonl')
    const snap = (rateLimits: object) => JSON.stringify({ timestamp: '2026-12-08T10:00:00Z', type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rateLimits } }) + '\n'
    await writeFile(path,
      snap({ limit_id: 'codex', plan_type: 'plus',
        primary: { used_percent: 80, window_minutes: 300, resets_at: inSeconds(-60) },
        secondary: { used_percent: 33, window_minutes: 10080, resets_at: inSeconds(3 * 86400) },
        credits: { has_credits: false, unlimited: false, balance: '0' } })
      + snap({ limit_id: 'codex_bengalfox', limit_name: 'GPT-5.3-Codex-Spark', primary: { used_percent: 70, window_minutes: 300, resets_at: inSeconds(100) }, secondary: null })
      + snap({ limit_id: 'codex', limit_name: null, primary: null, secondary: null, credits: null, plan_type: null }))
    const byId = await lastRateLimits(path)
    assert.ok(byId)
    const limits = limitsFromRollout(byId, NOW)
    assert.ok(limits)
    assert.equal(limits.planType, 'plus')
    assert.deepEqual(view(codexLimitMetrics(limits, NOW)), [
      ['Session', 0, 100, null, true, null],
      ['Weekly', 33, 100, iso(3 * 86400), false, null],
      ['Spark', 70, 100, iso(100), false, null],
      ['Credits', 0, null, null, false, 'unbounded'],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codexBilling prefers the official CLI answer and passes the account home as CODEX_HOME', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-billing-'))
  try {
    await mkdir(join(dir, '.codex'), { recursive: true })
    await writeFile(join(dir, '.codex', 'config.toml'), 'model = "gpt-6.2-sol"\n')
    const account: Account = { id: 'alt', providerId: 'codex', name: 'alt', color: 'blue', homeDir: dir }
    const homes: (string | undefined)[] = []
    const result = await codexBilling(account, {
      readAppServer: async ({ codexHome }) => {
        homes.push(codexHome)
        return { ok: true, rateLimits: appServerFixture, account: { type: 'chatgpt', planType: 'pro', email: 'a@example.test' } }
      },
    })
    assert.deepEqual(homes, [join(dir, '.codex')])
    assert.equal(result.error, null)
    assert.equal(result.plan, 'Pro 20x')
    assert.equal(result.email, 'a@example.test')
    assert.deepEqual(result.metrics.slice(0, 2).map(m => m.label), ['Session', 'Weekly'])

    const signedOut = await codexBilling(account, {
      readAppServer: async () => ({ ok: false, reason: 'unauthenticated', message: 'codex account authentication required to read rate limits', code: -32600 }),
    })
    assert.equal(signedOut.error, 'Not logged in — run codex')
    assert.deepEqual(signedOut.metrics, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codexBilling never starts the CLI against a directory that is not a Codex home', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-nohome-'))
  try {
    let calls = 0
    const result = await codexBilling({ id: 'x', providerId: 'codex', name: 'x', color: 'blue', homeDir: dir }, {
      readAppServer: async () => { calls++; return { ok: false, reason: 'failed', message: 'unused' } },
    })
    assert.equal(calls, 0)
    assert.equal(result.error, 'Not logged in — run codex')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// A stand-in for `codex app-server`: newline-delimited JSON-RPC on stdio,
// interleaving notifications the way the real server does.
const FAKE_SERVER = `
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
const mode = process.env.FAKE_MODE
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ method: 'configWarning', params: {} })
    send({ id: msg.id, result: { userAgent: 'codex_cli_rs/0.174.0', codexHome: process.env.CODEX_HOME || '' } })
  } else if (msg.method === 'account/read') {
    send({ id: msg.id, result: mode === 'signedout'
      ? { account: null, requiresOpenaiAuth: true }
      : { account: { type: 'chatgpt', email: null, planType: 'plus' }, requiresOpenaiAuth: true } })
  } else if (msg.method === 'account/rateLimits/read') {
    send({ method: 'account/rateLimits/updated', params: {} })
    if (mode === 'error') send({ id: msg.id, error: { code: -32600, message: 'codex account authentication required to read rate limits' } })
    else send({ id: msg.id, result: { rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 7, windowDurationMins: 300, resetsAt: 1900000000 } }, home: process.env.CODEX_HOME } })
  }
})
rl.on('close', () => process.exit(0))
`

test('the app-server client speaks JSON-RPC, skips notifications and reports auth failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-rpc-'))
  const previous = process.env.FAKE_MODE
  try {
    const script = join(dir, 'fake-codex.cjs')
    await writeFile(script, FAKE_SERVER)
    const run = (mode: string) => {
      process.env.FAKE_MODE = mode
      return readCodexAppServerRateLimits({ binary: process.execPath, args: [script], codexHome: dir, exitGraceMs: 2000, initializeTimeoutMs: 5000, requestTimeoutMs: 5000 })
    }
    const ok = await run('ok')
    assert.equal(ok.ok, true)
    if (ok.ok) {
      assert.equal((ok.rateLimits.rateLimits as any).primary.usedPercent, 7)
      assert.equal(ok.rateLimits.home, dir)
      assert.equal(ok.account?.planType, 'plus')
    }
    const error = await run('error')
    assert.deepEqual(error, { ok: false, reason: 'unauthenticated', message: 'codex account authentication required to read rate limits', code: -32600 })
    const signedOut = await run('signedout')
    assert.equal(signedOut.ok, false)
    if (!signedOut.ok) assert.equal(signedOut.reason, 'unauthenticated')
    const missing = await readCodexAppServerRateLimits({ binary: null })
    assert.equal(missing.ok, false)
  } finally {
    if (previous === undefined) delete process.env.FAKE_MODE
    else process.env.FAKE_MODE = previous
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows .cmd shims run through cmd.exe /d /s /c with the path quoted; quotes in a path are refused', () => {
  const binary = 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.cmd'
  const invocation = windowsCmdInvocation(binary, ['-s', 'read-only', '-c', 'features.plugins=false', 'app-server'], 'C:\\Windows\\system32\\cmd.exe')
  assert.deepEqual(invocation, {
    command: 'C:\\Windows\\system32\\cmd.exe',
    args: ['/d', '/s', '/c', `""${binary}" -s read-only -c "features.plugins=false" app-server"`],
  })
  assert.equal(windowsCmdInvocation('C:\\a"b\\codex.cmd', ['app-server']), null)
})

test('a CLI that exits before answering initialize is not restarted on the next poll', async () => {
  resetCodexAppServerFailuresForTests()
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-broken-'))
  try {
    const marker = join(dir, 'starts')
    const args = ['-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.exit(3)`]
    const first = await readCodexAppServerRateLimits({ binary: process.execPath, args, codexHome: dir, exitGraceMs: 100 })
    const second = await readCodexAppServerRateLimits({ binary: process.execPath, args, codexHome: dir, exitGraceMs: 100 })
    assert.equal(first.ok, false)
    assert.equal(second.ok, false)
    if (!second.ok) assert.equal(second.reason, 'failed')
    assert.equal(await readFile(marker, 'utf8'), 'x')
  } finally {
    resetCodexAppServerFailuresForTests()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the app-server client stops at the caller deadline even with longer step timeouts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-hang-'))
  try {
    const started = Date.now()
    const result = await readCodexAppServerRateLimits({
      binary: process.execPath, args: ['-e', 'process.stdin.resume()'], codexHome: dir,
      initializeTimeoutMs: 10_000, requestTimeoutMs: 10_000, exitGraceMs: 100, deadline: started + 300,
    })
    assert.equal(result.ok, false)
    if (!result.ok) assert.match(result.message, /timed out/)
    assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('codexBilling shares one deadline: a hung CLI still leaves the HTTP fallback its reserve', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-deadline-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.codex'), { recursive: true })
  await writeFile(join(dir, '.codex', 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok' } }))
  const started = Date.now()
  let cliDeadline = 0
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    plan_type: 'plus', rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_at: Math.floor(started / 1000) + 3600 } },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
  const result = await codexBilling({ id: 'alt', providerId: 'codex', name: 'alt', color: 'blue', homeDir: dir }, {
    budgetMs: 600,
    fallbackReserveMs: 300,
    readAppServer: async ({ deadline }) => {
      cliDeadline = deadline ?? Infinity
      await new Promise(resolve => setTimeout(resolve, Math.max(0, cliDeadline - Date.now())))
      return { ok: false, reason: 'failed', message: 'Codex CLI initialize timed out' }
    },
  })
  assert.ok(cliDeadline <= started + 300 + 50, `CLI deadline ${cliDeadline - started} ms`)
  assert.equal(result.error, null)
  assert.equal(result.metrics[0]?.used, 12)
})

test('the usage fallback reads chatgpt_base_url from the home whose auth.json it uses', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-homes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Login in the account root; a config.toml in .codex (searched first) points elsewhere.
  await mkdir(join(dir, '.codex'), { recursive: true })
  await writeFile(join(dir, '.codex', 'config.toml'), 'chatgpt_base_url = "https://other.example.test/backend-api"\n')
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ tokens: { access_token: 'tok' } }))
  await writeFile(join(dir, 'config.toml'), 'chatgpt_base_url = "https://mine.example.test/backend-api"\n')
  const urls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    urls.push(String(url))
    return new Response('{}', { status: 500 })
  })
  await codexBilling({ id: 'alt', providerId: 'codex', name: 'alt', color: 'blue', homeDir: dir }, {
    readAppServer: async () => ({ ok: false, reason: 'failed', message: 'x' }),
  })
  assert.deepEqual(urls, ['https://mine.example.test/backend-api/wham/usage'])
})
