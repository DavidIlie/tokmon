import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  claudeBilling, claudeCredentialDirs, claudeKeychainServices, claudeUsageResponse,
  resetCreditCount, resetFrom, sharedClaudeCredentialMatches, spendMetric,
} from './billing'

test('shared Claude credentials require a verified matching alternate account', () => {
  assert.equal(sharedClaudeCredentialMatches(undefined, { accountUuid: 'account-a', email: null }), false)
  assert.equal(sharedClaudeCredentialMatches('account-a', undefined), false)
  assert.equal(sharedClaudeCredentialMatches('account-a', null), false)
  assert.equal(sharedClaudeCredentialMatches('account-a', { accountUuid: 'account-b', email: null }), false)
  assert.equal(sharedClaudeCredentialMatches('account-a', { accountUuid: 'account-a', email: null }), true)
})

test('Claude custom quota source reports a missing key without leaking endpoint data', async () => {
  delete process.env.TOKMON_MISSING_CLAUDE_KEY
  const result = await claudeBilling({
    id: 'proxy', providerId: 'claude', name: 'Proxy', color: 'green',
    quotaSource: {
      url: 'https://private.example/api/oauth/usage',
      apiKeyEnv: 'TOKMON_MISSING_CLAUDE_KEY',
    },
  })
  assert.equal(result.error, 'API key environment variable TOKMON_MISSING_CLAUDE_KEY is not set')
  assert.equal(result.error?.includes('private.example'), false)
})

const NOW = Date.parse('2026-12-08T12:00:00Z')
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

// Shape of GET /api/oauth/usage?cedar_ember=1 for a Max seat (Dec 2026): the
// legacy top-level windows plus the server-ordered limits[] rows.
const MAX_RESPONSE = {
  five_hour: { utilization: 54, resets_at: '2026-12-08T14:39:00.123+00:00' },
  seven_day: { utilization: 18, resets_at: '2026-12-12T09:00:00+00:00' },
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 0, resets_at: null },
  limits: [
    { kind: 'session', group: 'session', percent: 54, resets_at: '2026-12-08T14:39:00.123+00:00', scope: null, severity: 'normal', is_active: true },
    { kind: 'weekly_all', group: 'weekly', percent: 18, resets_at: '2026-12-12T09:00:00+00:00', scope: { model: { id: 'all-models', display_name: 'All models' } }, severity: 'normal', is_active: false },
    { kind: 'weekly_scoped', group: 'weekly', percent: 73, resets_at: '2026-12-12T09:00:00+00:00', scope: { model: { id: 'claude-fable', display_name: 'Fable' } }, severity: 'warning', is_active: false },
    { kind: 'weekly_scoped', group: 'weekly', percent: 73, resets_at: '2026-12-12T09:00:00+00:00', scope: { model: { id: 'claude-fable', display_name: 'Fable' } }, severity: 'warning', is_active: false },
    { kind: 'weekly_surface', group: 'weekly', percent: 5, resets_at: '1970-01-01T00:00:00Z', scope: { surface: { display_name: 'Claude Design' } }, severity: 'normal', is_active: false },
  ],
  extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: 'USD' },
  cedar_ember: {
    eligible: true,
    next_grant_id: 'grant_a',
    grants: [
      { id: 'grant_a', resets_left: 1, paused: false, usable_now: true, ends_at: '2026-12-20T00:00:00Z', clears: ['five_hour'] },
      { id: 'grant_b', resets_left: 1, paused: true, usable_now: false },
      { id: 'grant_c', resets_left: 2, paused: false, ends_at: '2026-12-01T00:00:00Z' },
      { id: 'grant_d', resets_left: 1, paused: false, starts_at: '2027-01-01T00:00:00Z' },
    ],
  },
}

test('limits[] rows map to session, weekly, model and surface meters', async () => {
  const result = await claudeUsageResponse(json(MAX_RESPONSE), 'Claude Max', {}, 'expired', NOW)
  assert.equal(result.error, null)
  const byKey = Object.fromEntries(result.metrics.map(m => [m.key, m]))
  assert.deepEqual(result.metrics.map(m => m.key), ['session', 'weekly_all', 'model:claude-fable', 'weekly_surface:claude-design', 'extra_usage', 'reset_credits'])
  assert.equal(byKey.session.primary, true)
  assert.equal(byKey.session.role, 'session')
  assert.equal(byKey.session.resetsAt, '2026-12-08T14:39:00.123Z')
  // An "All models" scope is the plain weekly window, not a model carve-out.
  assert.equal(byKey.weekly_all.label, 'Weekly')
  assert.equal(byKey.weekly_all.role, 'weekly')
  assert.equal(byKey['model:claude-fable'].label, 'Fable')
  assert.equal(byKey['model:claude-fable'].role, 'model')
  assert.equal(byKey['weekly_surface:claude-design'].label, 'Claude Design')
  assert.equal(byKey['weekly_surface:claude-design'].role, 'other')
  assert.equal(byKey['weekly_surface:claude-design'].resetsAt, null)
  assert.equal(byKey.extra_usage.used, 12.34)
  assert.equal(byKey.extra_usage.limit, 50)
  assert.equal(byKey.reset_credits.used, 1)
  assert.equal(byKey.reset_credits.format.kind, 'count')
  assert.equal(JSON.stringify(result).includes('grant_'), false)
})

test('older responses without limits[] fall back to the top-level windows', async () => {
  const { limits: _limits, cedar_ember: _cedar, ...legacy } = MAX_RESPONSE
  const result = await claudeUsageResponse(json(legacy), null, {}, 'expired', NOW)
  assert.deepEqual(result.metrics.map(m => [m.key, m.used]), [['five_hour', 54], ['seven_day', 18], ['seven_day_sonnet', 0], ['extra_usage', 12.34]])
  assert.equal(result.metrics.find(m => m.key === 'seven_day_sonnet')?.resetsAt, null)
})

test('the exact spend budget wins over the rounded extra_usage mirror', () => {
  const enterprise = {
    five_hour: null,
    seven_day: null,
    spend: {
      enabled: true,
      used: { amount_minor: 4_631, currency: 'USD', exponent: 2 },
      limit: { amount_minor: 50_000, currency: 'USD', exponent: 2 },
      percent: 9,
    },
    extra_usage: { is_enabled: true, used_credits: 4_600, monthly_limit: 50_000, utilization: 9.2, currency: 'USD', decimal_places: 2 },
  }
  assert.deepEqual(spendMetric(enterprise), {
    key: 'extra_usage', role: 'unbounded', label: 'Spend', used: 46.31, limit: 500, format: { kind: 'dollars', currency: 'USD' },
  })
  // Mismatched scales cannot be compared; use the extra_usage block instead.
  const mismatched = { ...enterprise, spend: { ...enterprise.spend, limit: { amount_minor: 500, currency: 'USD', exponent: 0 } } }
  assert.equal(spendMetric(mismatched)?.label, 'Extra')
  assert.equal(spendMetric({ extra_usage: { is_enabled: false, used_credits: 10 } }), null)
})

test('reset credits count only live, unpaused grants and reject implausible inventories', () => {
  assert.equal(resetCreditCount(MAX_RESPONSE.cedar_ember, NOW), 1)
  assert.equal(resetCreditCount({ eligible: false, grants: [] }, NOW), null)
  assert.equal(resetCreditCount({ eligible: true, grants: [{ resets_left: 999, paused: false }] }, NOW), null)
  // Pause state unknown: dropped rather than counted.
  assert.equal(resetCreditCount({ eligible: true, grants: [{ resets_left: 1 }] }, NOW), 0)
})

test('untouched windows report no reset instead of 1970', () => {
  assert.equal(resetFrom(0), null)
  assert.equal(resetFrom('0'), null)
  assert.equal(resetFrom('1970-01-01T00:00:00Z'), null)
  assert.equal(resetFrom(1_784_000_000), '2026-07-14T03:33:20.000Z')
  assert.equal(resetFrom('2026-12-12T09:00:00+00:00'), '2026-12-12T09:00:00.000Z')
})

test('a token without the profile scope gets an actionable error', async () => {
  const res = new Response('{"type":"error","error":{"type":"permission_error","message":"OAuth token does not meet scope requirement user:profile"}}', { status: 403 })
  const result = await claudeUsageResponse(res, null, {}, 'expired', NOW)
  assert.match(result.error ?? '', /user:profile/)
  const generic = await claudeUsageResponse(new Response('forbidden', { status: 403 }), null, {}, 'expired', NOW)
  assert.equal(generic.error, 'API 403')
})

test('rate limits surface the retry-after hint', async () => {
  const res = new Response('', { status: 429, headers: { 'retry-after': '300' } })
  const result = await claudeUsageResponse(res, null, {}, 'expired', NOW)
  assert.equal(result.error, 'Rate limited — retry in ~5m')
})

test('credential and keychain locations follow Claude Code profile variables', () => {
  assert.deepEqual(claudeKeychainServices({}), ['Claude Code-credentials'])
  const dir = '/Users/me/.claude-work'
  const digest = createHash('sha256').update(dir).digest('hex').slice(0, 8)
  assert.deepEqual(claudeKeychainServices({ CLAUDE_CONFIG_DIR: dir }), [`Claude Code-credentials-${digest}`, 'Claude Code-credentials'])
  // An empty secure-storage override pins the default, unsuffixed item.
  assert.deepEqual(claudeKeychainServices({ CLAUDE_CONFIG_DIR: dir, CLAUDE_SECURESTORAGE_CONFIG_DIR: '' }), ['Claude Code-credentials'])

  const dirs = claudeCredentialDirs(undefined, { CLAUDE_SECURESTORAGE_CONFIG_DIR: '/secure' })
  assert.equal(dirs[0], '/secure')
  assert.ok(dirs.includes(join(homedir(), '.claude')))
  assert.deepEqual(claudeCredentialDirs('/alt/home', {}), ['/alt/home/.claude', '/alt/home/.config/claude'])
})
