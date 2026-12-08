import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Account } from '../types'
import { fetchGrokAcpBilling } from './acp'
import { grokBilling } from './billing'
import { parseGrokCredits } from './credits'
import { pickAuthEntry } from './identity'

// Modeled on cli-chat-proxy.grok.com/v1/billing?format=credits and the ACP `_x.ai/billing` result.
const CREDITS = {
  config: {
    creditUsagePercent: 42.5,
    currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-03T00:00:00Z', end: '2026-12-10T00:00:00Z' },
    billingPeriodStart: '2026-12-01T00:00:00Z',
    billingPeriodEnd: '2027-01-01T00:00:00Z',
    productUsage: [{ product: 'GrokBuild', usagePercent: 40 }, { product: 'GrokChat', usagePercent: 2.5 }],
    prepaidBalance: { val: 1446 },
  },
}

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-grok-billing-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function writeAuth(home: string, entry: Record<string, unknown>): Promise<void> {
  await mkdir(join(home, '.grok'), { recursive: true })
  await writeFile(join(home, '.grok', 'auth.json'), JSON.stringify({
    'https://auth.x.ai::client': { key: 'oidc-token', auth_mode: 'oidc', email: 'a@example.com', ...entry },
  }))
}

const account = (homeDir: string): Account => ({ id: 'x', providerId: 'grok', name: 'x', color: 'blue', homeDir })

test('credits payload: weekly window, reset, product shares and prepaid cents', () => {
  const snapshot = parseGrokCredits(CREDITS)!
  assert.equal(snapshot.usedPercent, 42.5)
  assert.equal(snapshot.windowKind, 'weekly')
  assert.equal(snapshot.resetsAtMs, Date.parse('2026-12-10T00:00:00Z'))
  assert.deepEqual(snapshot.products.map(p => p.product), ['GrokBuild', 'GrokChat'])
  assert.equal(snapshot.prepaidUsd, 14.46)
})

test('credits payload: an omitted zero percent in an active period reads as 0; bad shares are dropped', () => {
  const snapshot = parseGrokCredits({
    config: {
      currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' },
      productUsage: [{ product: 'GrokBuild', usagePercent: 30 }],
      prepaidBalance: {},
    },
  })!
  assert.equal(snapshot.usedPercent, 0)
  assert.equal(snapshot.percentPublished, false)
  assert.equal(snapshot.windowKind, 'monthly')
  assert.deepEqual(snapshot.products, [])
  assert.equal(snapshot.prepaidUsd, 0)
})

test('legacy ACP billing shape still yields a percent', () => {
  const snapshot = parseGrokCredits({
    billingCycle: { billingPeriodStart: '2026-12-01T00:00:00Z', billingPeriodEnd: '2027-01-01T00:00:00Z' },
    monthlyLimit: { val: 10_000 },
    usage: { totalUsed: { val: 2_500 } },
  })!
  assert.equal(snapshot.usedPercent, 25)
  assert.equal(snapshot.windowKind, 'monthly')
})

test('auth.json prefers the current OIDC scope over a legacy session and API keys', () => {
  const entry = pickAuthEntry({
    'https://accounts.x.ai/sign-in': { key: 'legacy', create_time: '2026-12-01T00:00:00Z' },
    'xai::api_key': { key: 'xai-123' },
    'https://auth.x.ai::client': { key: 'oidc', create_time: '2026-01-01T00:00:00Z' },
  })
  assert.equal(entry?.key, 'oidc')
})

test('billing asks the official CLI first and labels the plan from its tier', async (t) => {
  const home = await tempDir(t)
  await writeAuth(home, { expires_at: '2099-01-01T00:00:00Z' })
  let grokHome: string | undefined
  const result = await grokBilling(account(home), {
    acp: async (h) => { grokHome = h; return { ok: true, result: { ...CREDITS, subscription_tier: 'SUBSCRIPTION_TIER_SUPER_GROK_HEAVY' } } },
    fetch: async () => { throw new Error('network must not be used') },
  })
  assert.equal(grokHome, join(home, '.grok'))
  assert.equal(result.error, null)
  assert.equal(result.plan, 'SuperGrok Heavy')
  assert.deepEqual(result.metrics.map(m => [m.label, m.used]), [
    ['Weekly', 42.5], ['Grok Build', 40], ['Grok Chat', 2.5], ['Credits left', 14.46],
  ])
  assert.equal(result.metrics[0].resetsAt, '2026-12-10T00:00:00.000Z')
})

test('without the CLI, billing reads the CLI proxy with the stored login and the settings plan', async (t) => {
  const home = await tempDir(t)
  await writeAuth(home, { expires_at: '2099-01-01T00:00:00Z' })
  const calls: { url: string; headers: Record<string, string> }[] = []
  const result = await grokBilling(account(home), {
    acp: async () => ({ ok: false, reason: 'missing', message: 'Grok CLI not found' }),
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> })
      const body = url.endsWith('/v1/settings') ? { subscription_tier_display: 'SuperGrok' } : CREDITS
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch,
  })
  assert.deepEqual(calls.map(c => c.url).sort(), [
    'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
    'https://cli-chat-proxy.grok.com/v1/settings',
  ])
  assert.equal(calls[0].headers['x-xai-token-auth'], 'xai-grok-cli')
  assert.equal(calls[0].headers.Authorization, 'Bearer oidc-token')
  assert.equal(result.plan, 'SuperGrok')
  assert.equal(result.metrics[0].used, 42.5)
})

test('an expired stored login is never sent; the user is told to open grok', async (t) => {
  const home = await tempDir(t)
  await writeAuth(home, { expires_at: '2020-01-01T00:00:00Z' })
  const result = await grokBilling(account(home), {
    acp: async () => ({ ok: false, reason: 'missing', message: 'Grok CLI not found' }),
    fetch: async () => { throw new Error('network must not be used') },
  })
  assert.match(result.error ?? '', /expired/)
  assert.equal(result.email, 'a@example.com')
})

test('ACP client speaks newline JSON-RPC to `grok agent stdio`', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await tempDir(t)
  const bin = join(dir, 'grok')
  await writeFile(bin, `#!${process.execPath}
const readline = require('node:readline')
if (process.argv.slice(2).join(' ') !== 'agent stdio') process.exit(2)
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', method: 'session/notice', params: {} })
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } })
  } else if (msg.method === '_x.ai/billing') {
    send({ jsonrpc: '2.0', id: msg.id, result: { home: process.env.GROK_HOME, config: { creditUsagePercent: 7 } } })
  }
})
`)
  await chmod(bin, 0o755)
  const result = await fetchGrokAcpBilling({ binary: bin, grokHome: '/tmp/alt-grok-home' })
  assert.equal(result.ok, true)
  assert.equal(result.ok && result.result.home, '/tmp/alt-grok-home')
  assert.equal(result.ok && (result.result.config as any).creditUsagePercent, 7)

  await writeFile(bin, `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line)
  process.stdout.write(JSON.stringify(msg.method === 'initialize'
    ? { jsonrpc: '2.0', id: msg.id, result: {} }
    : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n')
})
`)
  const unsupported = await fetchGrokAcpBilling({ binary: bin })
  assert.deepEqual(unsupported, { ok: false, reason: 'failed', message: 'Method not found', code: -32601 })
})
