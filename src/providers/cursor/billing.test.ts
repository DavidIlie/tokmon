import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildCursorBilling, cursorBilling, formatMembership, resolveOnDemand, sandWindow, type UsageResponse } from './billing'
import { fakeJwt, jsonResponse, writeAgentAuth, writeStateDb } from './test-helpers'

const NOW = Date.parse('2026-12-08T12:00:00Z')
const CYCLE_END = String(Date.parse('2026-12-31T00:00:00Z'))

// Connect-JSON shape of aiserver.v1.GetCurrentPeriodUsageResponse (int64 as strings).
const proUsage: UsageResponse = {
  billingCycleStart: String(Date.parse('2026-12-01T00:00:00Z')),
  billingCycleEnd: CYCLE_END,
  planUsage: {
    totalSpend: 1450, includedSpend: 1234, bonusSpend: 216, remaining: 766, limit: 2000,
    autoPercentUsed: 12.5, apiPercentUsed: 40, totalPercentUsed: 61.7,
  },
  spendLimitUsage: { individualLimit: 5000, individualUsed: 250, individualRemaining: 4750, limitType: 'user' },
  enabled: true,
}

const byLabel = (metrics: { label: string }[], label: string) => metrics.find(m => m.label === label) as any

test('standard plan maps percentages, spend and a fixed on-demand cap like cursor-agent /usage', () => {
  const r = buildCursorBilling({
    usage: proUsage,
    planInfo: { planInfo: { planName: 'Pro', price: '$20/mo' } },
    hardLimit: { hardLimit: 50 },
    now: NOW,
  })
  assert.equal(r.error, null)
  assert.equal(r.plan, 'Pro · $20/mo')
  assert.deepEqual(r.metrics.map(m => m.label), ['Usage', 'Spend', 'Auto', 'API', 'On-demand'])
  const usage = byLabel(r.metrics, 'Usage')
  assert.equal(usage.used, 61.7)
  assert.equal(usage.primary, true)
  assert.equal(usage.resetsAt, '2026-12-31T00:00:00.000Z')
  assert.equal(byLabel(r.metrics, 'Spend').used, 14.5)
  assert.equal(byLabel(r.metrics, 'Spend').limit, 20)
  // GetHardLimit is whole dollars for a personal account.
  assert.equal(byLabel(r.metrics, 'On-demand').limit, 50)
  assert.equal(byLabel(r.metrics, 'On-demand').used, 2.5)
})

test('percent falls back to includedSpend / limit when totalPercentUsed is absent', () => {
  const usage: UsageResponse = { ...proUsage, planUsage: { includedSpend: 500, totalSpend: 900, limit: 2000 } }
  const r = buildCursorBilling({ usage, now: NOW })
  assert.equal(byLabel(r.metrics, 'Usage').used, 25)
})

test('an untouched (epoch) cycle end falls back to the plan cycle end, else no reset', () => {
  const untouched = { ...proUsage, billingCycleEnd: '0' }
  const withPlan = buildCursorBilling({ usage: untouched, planInfo: { planInfo: { planName: 'Pro', billingCycleEnd: CYCLE_END } }, now: NOW })
  assert.equal(byLabel(withPlan.metrics, 'Usage').resetsAt, '2026-12-31T00:00:00.000Z')
  const bare = buildCursorBilling({ usage: untouched, now: NOW })
  assert.equal(byLabel(bare.metrics, 'Usage').resetsAt, null)
})

test('on-demand resolution follows the CLI: unlimited, disabled, team pool', () => {
  assert.equal(resolveOnDemand({ individualUsed: 100 }, { hardLimit: 2147483647 }).kind, 'unlimited')
  assert.equal(resolveOnDemand({ individualUsed: 0 }, { hardLimit: 10, noUsageBasedAllowed: true }).kind, 'disabled')
  assert.equal(resolveOnDemand({}, { hardLimit: 0 }).kind, 'disabled')
  assert.equal(resolveOnDemand({ individualLimit: 0 }, null).kind, 'disabled')
  assert.deepEqual(resolveOnDemand({ limitType: 'team', pooledLimit: 100000, pooledUsed: 4200 }, null), { kind: 'pooled', usedCents: 4200, limitCents: 100000 })
  assert.equal(resolveOnDemand({ limitType: 'team' }, { hardLimit: 20 }).kind, 'unlimited')

  const unlimited = buildCursorBilling({ usage: { ...proUsage, spendLimitUsage: { individualUsed: 1234 } }, hardLimit: { hardLimit: 2147483647 }, now: NOW })
  assert.equal(byLabel(unlimited.metrics, 'On-demand').limit, null)
  assert.equal(byLabel(unlimited.metrics, 'On-demand').used, 12.34)
  const disabled = buildCursorBilling({ usage: { ...proUsage, spendLimitUsage: { individualUsed: 0 } }, hardLimit: { noUsageBasedAllowed: true }, now: NOW })
  assert.equal(byLabel(disabled.metrics, 'On-demand'), undefined)
})

test('team accounts lead with dollars and show the pooled on-demand budget', () => {
  const r = buildCursorBilling({
    usage: {
      billingCycleEnd: CYCLE_END,
      planUsage: { totalSpend: 3000, limit: 4000, totalPercentUsed: 75 },
      spendLimitUsage: { limitType: 'team', pooledLimit: 100000, pooledUsed: 4200, pooledRemaining: 95800 },
    },
    planInfo: { planInfo: { planName: 'Team' } },
    now: NOW,
  })
  const usage = byLabel(r.metrics, 'Usage')
  assert.equal(usage.format.kind, 'dollars')
  assert.equal(usage.used, 30)
  assert.equal(usage.limit, 40)
  assert.equal(byLabel(r.metrics, 'On-demand').limit, 1000)
})

test('enterprise members without planUsage use the overall personal cap', () => {
  const r = buildCursorBilling({
    usage: { billingCycleEnd: CYCLE_END, spendLimitUsage: { limitType: 'user', overallLimit: 10000, overallUsed: 7384 } },
    now: NOW,
  })
  const usage = byLabel(r.metrics, 'Usage')
  assert.equal(usage.primary, true)
  assert.equal(usage.used, 73.84)
  assert.equal(usage.limit, 100)
})

test('unified (X Subscription) accounts show the shared weekly pool instead of the monthly breakdown', () => {
  const r = buildCursorBilling({
    usage: proUsage,
    membership: 'unified_premium',
    sand: {
      currentPeriodStart: '2026-12-07T00:00:00Z',
      nextResetTimestampUtc: '2026-12-14T00:00:00Z',
      usagePercent: 33,
      includedLimitZero: false,
      hasNonZeroIncludedLimit: true,
      isUnified: true,
    },
    hardLimit: { hardLimit: 50 },
    now: NOW,
  })
  assert.deepEqual(r.metrics.map(m => m.label), ['Weekly', 'On-demand'])
  const weekly = byLabel(r.metrics, 'Weekly')
  assert.equal(weekly.role, 'weekly')
  assert.equal(weekly.primary, true)
  assert.equal(weekly.resetsAt, '2026-12-14T00:00:00.000Z')
  assert.equal(formatMembership('unified_premium'), 'Premium')
})

test('Grok Bot allowance is an extra window; trials have no recurring reset; zero limits are hidden', () => {
  const sand = { nextResetTimestampUtc: '2026-12-14T00:00:00Z', usagePercent: 10, includedLimitZero: false }
  const r = buildCursorBilling({ usage: proUsage, sand, now: NOW })
  const bot = byLabel(r.metrics, 'Grok Bot')
  assert.equal(bot.role, 'other')
  assert.equal(bot.used, 10)
  assert.equal(byLabel(r.metrics, 'Usage').primary, true)

  assert.deepEqual(sandWindow({ usagePercent: 5, includedLimitZero: true, sandTrialExpiresAt: '2026-12-20T00:00:00Z', nextResetTimestampUtc: '2026-12-14T00:00:00Z' }, NOW), { usedPct: 5, resetsAtMs: null })
  assert.equal(sandWindow({ usagePercent: 5, includedLimitZero: true }, NOW), null)
  assert.equal(sandWindow({ usagePercent: 5, includedLimitZero: true, sandTrialExpiresAt: '2026-12-01T00:00:00Z' }, NOW), null)
})

test('credits take the larger of grant remainder and credit balance', () => {
  const grants = buildCursorBilling({ usage: proUsage, credits: { hasCreditGrants: true, totalCents: '5000', usedCents: '1000', creditBalanceCents: '4000' }, now: NOW })
  assert.equal(byLabel(grants.metrics, 'Credits').used, 40)
  const topUp = buildCursorBilling({ usage: proUsage, credits: { hasCreditGrants: false, creditBalanceCents: '2500' }, now: NOW })
  assert.equal(byLabel(topUp.metrics, 'Credits').used, 25)
  const none = buildCursorBilling({ usage: proUsage, credits: { hasCreditGrants: false, creditBalanceCents: '0' }, now: NOW })
  assert.equal(byLabel(none.metrics, 'Credits'), undefined)
})

test('plan names map Cursor membership ids', () => {
  assert.equal(formatMembership('pro_plus'), 'Pro+')
  assert.equal(formatMembership('free_trial'), 'Pro Trial')
  assert.equal(formatMembership('express'), 'Start')
  assert.equal(formatMembership(null), null)
})

test('fetchBilling calls only read-only DashboardService RPCs with the bearer token', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const token = fakeJwt({ sub: 'auth0|user_abc123', exp: Math.floor(Date.now() / 1000) + 3600 })
  if (!await writeStateDb(home, {
    'cursorAuth/accessToken': token,
    'cursorAuth/stripeMembershipType': 'pro',
    'cursorAuth/cachedEmail': 'someone@example.com',
  })) return t.skip('node:sqlite unavailable')

  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url)
    calls.push(u.replace('https://api2.cursor.sh/aiserver.v1.DashboardService/', ''))
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), `Bearer ${token}`)
    assert.equal(headers.get('connect-protocol-version'), '1')
    assert.equal(headers.has('cookie'), false)
    assert.equal(init?.redirect, 'error')
    assert.equal(init?.method, 'POST')
    if (u.endsWith('/GetCurrentPeriodUsage')) return jsonResponse(proUsage)
    if (u.endsWith('/GetPlanInfo')) return jsonResponse({ planInfo: { planName: 'Pro', price: '$20/mo' } })
    if (u.endsWith('/GetHardLimit')) return jsonResponse({ hardLimit: 50 })
    if (u.endsWith('/GetCreditGrantsBalance')) return jsonResponse({ hasCreditGrants: false, creditBalanceCents: '0' })
    if (u.endsWith('/GetSandUsageStatus')) return jsonResponse({ includedLimitZero: true })
    return jsonResponse({}, 404)
  })
  const r = await cursorBilling({ id: 'x', providerId: 'cursor', name: 'x', color: 'blue', homeDir: home }, 'UTC')
  assert.equal(r.error, null)
  assert.equal(r.plan, 'Pro · $20/mo')
  assert.equal(r.email, 'someone@example.com')
  assert.deepEqual(calls.sort(), ['GetCreditGrantsBalance', 'GetCurrentPeriodUsage', 'GetHardLimit', 'GetPlanInfo', 'GetSandUsageStatus'])
})

test('an expired token is reported without any network request', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const token = fakeJwt({ sub: 'auth0|user_abc123', exp: Math.floor(Date.now() / 1000) - 60 })
  if (!await writeStateDb(home, { 'cursorAuth/accessToken': token })) return t.skip('node:sqlite unavailable')
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => { requests++; return jsonResponse({}) })
  const r = await cursorBilling({ id: 'x', providerId: 'cursor', name: 'x', color: 'blue', homeDir: home }, 'UTC')
  assert.equal(requests, 0)
  assert.match(r.error ?? '', /expired/i)
})

test('cursor-agent login is used when the IDE is not installed; 401 asks to re-run the CLI', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const token = fakeJwt({ sub: 'github|user_cli', exp: Math.floor(Date.now() / 1000) + 3600 })
  await writeAgentAuth(home, token)
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`)
    return jsonResponse({ code: 'unauthenticated' }, 401)
  })
  const r = await cursorBilling({ id: 'x', providerId: 'cursor', name: 'x', color: 'blue', homeDir: home }, 'UTC')
  assert.match(r.error ?? '', /cursor-agent/)
})
