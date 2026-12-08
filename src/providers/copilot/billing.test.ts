import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import type { Account } from '../types'
import { copilotBilling, copilotMetrics, copilotPlanLabel, ghHostsPath } from './billing'
import { tokenFromCopilotAppsJson, tokenFromCopilotCliConfig, tokenFromHostsYaml } from './auth'

const TOKEN_A = 'gho_' + 'a'.repeat(36)
const TOKEN_B = 'gho_' + 'b'.repeat(36)

function account(homeDir: string): Account {
  return { id: 'test', providerId: 'copilot', name: 'test', color: '#000', homeDir }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
}

async function homeWithHosts(t: { after(fn: () => unknown): void }, yaml: string): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-copilot-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const hosts = ghHostsPath(home)
  await mkdir(dirname(hosts), { recursive: true })
  await writeFile(hosts, yaml)
  return home
}

// Shape observed live on 2026-12-08 (Copilot Free, token-based billing), values trimmed.
const FREE_LIVE = {
  copilot_plan: 'individual',
  access_type_sku: 'free_limited_copilot',
  token_based_billing: true,
  quota_reset_date: '2027-01-01',
  quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
  quota_snapshots: {
    chat: { overage_count: 0, overage_permitted: false, percent_remaining: 100, quota_id: 'chat', quota_remaining: 200, unlimited: false, timestamp_utc: '2026-12-08T09:00:00.000Z', has_quota: true, quota_reset_at: 0, token_based_billing: true, credits_used: 0, remaining: 200, entitlement: 200 },
    completions: { overage_count: 0, overage_permitted: false, percent_remaining: 99.3, quota_id: 'completions', quota_remaining: 1986, unlimited: false, timestamp_utc: '2026-12-08T09:00:00.000Z', has_quota: true, quota_reset_at: 0, token_based_billing: true, credits_used: 14, remaining: 1986, entitlement: 2000 },
    premium_interactions: { overage_count: 0, overage_permitted: false, percent_remaining: 0, quota_id: 'premium_interactions', quota_remaining: 0, unlimited: false, timestamp_utc: '2026-12-08T09:00:00.000Z', has_quota: false, quota_reset_at: 0, token_based_billing: true, credits_used: 0, remaining: 0, entitlement: 0 },
  },
}

test('Copilot user-info request is read-only, honest and uses the gh token', async (t) => {
  const home = await homeWithHosts(t, `github.com:\n    oauth_token: ${TOKEN_A}\n`)
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    requests++
    assert.equal(String(url), 'https://api.github.com/copilot_internal/user')
    assert.equal(init?.method ?? 'GET', 'GET')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), `token ${TOKEN_A}`)
    assert.equal(headers.get('x-github-api-version'), '2025-04-01')
    assert.equal(headers.get('user-agent'), 'tokmon')
    assert.equal(headers.has('editor-version'), false)
    return json({ copilot_plan: 'individual', token_based_billing: true })
  })
  const result = await copilotBilling(account(home))
  assert.equal(requests, 1)
  assert.equal(result.error, null)
  assert.equal(result.plan, 'Pro')
})

test('live Free shape: placeholder premium bucket is dropped, epoch-0 bucket resets fall back to the cycle date', () => {
  const { metrics } = copilotMetrics(FREE_LIVE)
  assert.deepEqual(metrics.map(m => [m.key, m.label, Number(m.used.toFixed(2)), m.primary ?? false]), [
    ['chat', 'Chat', 0, true],
    ['completions', 'Completions', 0.7, false],
  ])
  for (const m of metrics) assert.equal(m.resetsAt, '2027-01-01T00:00:00.000Z')
  assert.equal(copilotPlanLabel(FREE_LIVE.copilot_plan, FREE_LIVE.access_type_sku), 'Free')
})

test('Pro on token billing shows the credit window, overage and credits spent', () => {
  const { metrics } = copilotMetrics({
    copilot_plan: 'individual',
    token_based_billing: true,
    quota_reset_date: '2026-12-01',
    quota_snapshots: {
      premium_interactions: { entitlement: 1500, remaining: 300, percent_remaining: 20, credits_used: 1200, overage_permitted: true, overage_count: 0, quota_reset_at: 1767225600 },
      chat: { unlimited: true, entitlement: -1, remaining: -1 },
    },
  })
  assert.deepEqual(metrics.map(m => [m.key, m.used, m.limit]), [
    ['premium', 80, 100],
    ['overage', 0, null],
    ['credits-used', 1200, null],
  ])
  assert.equal(metrics[0].primary, true)
  // A real per-bucket epoch reset wins over the account-level date.
  assert.equal(metrics[0].resetsAt, '2026-01-01T00:00:00.000Z')
})

test('pooled Business seat: zero-entitlement placeholder becomes a credits counter, not a fake 0% bar', async (t) => {
  const home = await homeWithHosts(t, `github.com:\n    oauth_token: ${TOKEN_A}\n`)
  t.mock.method(globalThis, 'fetch', async () => json({
    copilot_plan: 'business',
    token_based_billing: true,
    quota_reset_date: '2026-09-01',
    quota_snapshots: {
      premium_interactions: { entitlement: 0, remaining: 0, percent_remaining: 100, quota_id: 'premium_interactions', credits_used: 31 },
      chat: { entitlement: 0, remaining: 0, percent_remaining: 100, quota_id: 'chat', credits_used: 0 },
    },
  }))
  const result = await copilotBilling(account(home))
  assert.equal(result.error, null)
  assert.equal(result.plan, 'Business')
  assert.deepEqual(result.metrics.map(m => [m.key, m.label, m.used, m.format.kind]), [['credits-used', 'Credits used', 31, 'count']])
})

test('contradictory token-billing overage is reported as unavailable instead of 0% used', () => {
  const result = copilotMetrics({
    copilot_plan: 'individual',
    token_based_billing: true,
    quota_reset_date: '2026-12-01',
    quota_snapshots: {
      premium_interactions: { entitlement: 1500, remaining: 1500, quota_remaining: 1500, percent_remaining: 100, credits_used: 0, overage_count: 100, quota_id: 'premium_interactions', unlimited: false },
      chat: { unlimited: true, credits_used: 0 },
    },
  })
  assert.deepEqual(result.metrics, [])
  assert.equal(result.unavailable, true)
})

test('legacy limited-user counts are used when snapshots carry no window', () => {
  const { metrics } = copilotMetrics({
    copilot_plan: 'free',
    limited_user_reset_date: '2026-01-15',
    monthly_quotas: { chat: 50, completions: 2000 },
    limited_user_quotas: { chat: 10, completions: 1500 },
  })
  assert.deepEqual(metrics.map(m => [m.label, m.used, m.limit, m.resetsAt]), [
    ['Chat', 40, 50, '2026-01-15T00:00:00.000Z'],
    ['Completions', 500, 2000, '2026-01-15T00:00:00.000Z'],
  ])
})

test('unknown quota buckets are still shown', () => {
  const { metrics } = copilotMetrics({ quota_snapshots: { mystery_bucket: { entitlement: 100, remaining: 25, quota_id: 'mystery_bucket' } } })
  assert.deepEqual(metrics.map(m => [m.label, m.used, m.primary]), [['Mystery bucket', 75, true]])
})

test('ended subscription is explained', async (t) => {
  const home = await homeWithHosts(t, `github.com:\n    oauth_token: ${TOKEN_A}\n`)
  t.mock.method(globalThis, 'fetch', async () => json({ access_type_sku: 'subscription_ended', copilot_plan: 'individual', chat_enabled: false }))
  const result = await copilotBilling(account(home))
  assert.equal(result.error, 'Copilot subscription ended')
  assert.deepEqual(result.metrics, [])
})

test('a rejected token falls through to the next local credential', async (t) => {
  const home = await homeWithHosts(t, `github.com:\n    oauth_token: ${TOKEN_A}\n`)
  await mkdir(join(home, '.copilot'), { recursive: true })
  await writeFile(join(home, '.copilot', 'config.json'), JSON.stringify({
    lastLoggedInUser: { host: 'https://github.com', login: 'octo' },
    copilotTokens: { 'https://github.com:octo': TOKEN_B },
  }))
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('authorization') ?? ''
    seen.push(auth.endsWith(TOKEN_A) ? 'A' : auth.endsWith(TOKEN_B) ? 'B' : '?')
    return auth.endsWith(TOKEN_A) ? json({ message: 'Bad credentials' }, 401) : json(FREE_LIVE)
  })
  const result = await copilotBilling(account(home))
  assert.deepEqual(seen, ['A', 'B'])
  assert.equal(result.error, null)
  assert.equal(result.plan, 'Free')
})

test('every token rejected → redacted invalid-token error', async (t) => {
  const home = await homeWithHosts(t, `github.com:\n    oauth_token: ${TOKEN_A}\n`)
  t.mock.method(globalThis, 'fetch', async () => json({ message: 'Bad credentials' }, 401))
  const result = await copilotBilling(account(home))
  assert.match(result.error ?? '', /^Token invalid \(\*\*\*\*aaaa\)/)
  assert.ok(!(result.error ?? '').includes(TOKEN_A))
})

test('no credential → login hint without any request', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-copilot-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch') })
  const result = await copilotBilling(account(home))
  assert.match(result.error ?? '', /^Not logged in/)
})

test('gh multi-account hosts.yml prefers the active account token', () => {
  const yaml = [
    'github.com:',
    '    users:',
    '        other:',
    `            oauth_token: ${TOKEN_B}`,
    '        octo:',
    `            oauth_token: ${TOKEN_A}`,
    '    git_protocol: ssh',
    '    user: octo',
    '',
  ].join('\n')
  assert.equal(tokenFromHostsYaml(yaml), TOKEN_A)
  const withHostLevel = yaml + `    oauth_token: "${TOKEN_A}"\n`
  assert.equal(tokenFromHostsYaml(withHostLevel), TOKEN_A)
  assert.equal(tokenFromHostsYaml(`example.ghe.com:\n    oauth_token: ${TOKEN_B}\n`), null)
  assert.equal(tokenFromHostsYaml(`example.ghe.com:\n    oauth_token: ${TOKEN_B}\n`, 'example.ghe.com'), TOKEN_B)
})

test('Copilot CLI plaintext config and editor-plugin apps.json are read for the right host', () => {
  assert.equal(tokenFromCopilotCliConfig({
    lastLoggedInUser: { host: 'https://github.com', login: 'octo' },
    copilotTokens: { 'https://github.com:other': TOKEN_B, 'https://github.com:octo': TOKEN_A, 'https://example.ghe.com:octo': 'x'.repeat(40) },
  }), TOKEN_A)
  assert.equal(tokenFromCopilotCliConfig({ copilotTokens: {} }), null)
  assert.equal(tokenFromCopilotAppsJson({ 'github.com:Iv1.b507a08c87ecfe98': { user: 'octo', oauth_token: TOKEN_B, githubAppId: 'Iv1.b507a08c87ecfe98' } }), TOKEN_B)
  assert.equal(tokenFromCopilotAppsJson({ 'example.ghe.com': { oauth_token: TOKEN_B } }), null)
})

test('plan labels', () => {
  assert.equal(copilotPlanLabel('individual', 'free_educational_quota'), 'Pro')
  assert.equal(copilotPlanLabel('individual', 'plus_monthly_subscriber_quota'), 'Pro+')
  assert.equal(copilotPlanLabel('enterprise', undefined), 'Enterprise')
  assert.equal(copilotPlanLabel('unknown', undefined), null)
})
