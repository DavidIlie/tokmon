import assert from 'node:assert/strict'
import test from 'node:test'
import { DESKTOP_HEADER_STYLES, type BillingResult, type WebAccount, type WebSnapshot } from '../../web/contract'
import type { DashboardData } from '../../types'
import { deriveProviderHeadroom, deriveQuotaViews } from '../../usage-semantics'
import type { DesktopDaemonState } from './desktop-contract'
import {
  daemonDiagnostics,
  daemonLabel,
  freshness,
  groupByProvider,
  groupUsesCliProxy,
  HEADER_STYLE_OPTIONS,
  heroTokens,
  overviewFocusProviders,
  providerFreshness,
  providerOverviewMetrics,
  providerRepresentative,
  providerSecondarySummary,
  resolveHeaderStyle,
  staleAgeLabel,
} from './presentation'
import { providerTooltipLine } from '../main/presentation'

const now = 10_000_000
const snapshot = { billingIntervalMs: 60_000 } as WebSnapshot
const billing = (used: number, asOfMs = now): BillingResult => ({
  plan: null, error: null, asOfMs,
  metrics: [{ label: 'Session', used, limit: 100, format: { kind: 'percent' }, role: 'session' }],
})
const account = (id: string, result: BillingResult | null): WebAccount => ({
  id, providerId: 'claude', name: id, color: '#fff', homeDir: null,
  hasUsage: false, hasBilling: true, lastActivityAt: null,
  dashboard: null, table: null, billing: result,
  summaryState: 'ready', billingState: 'ready', tableState: 'ready',
  summaryUpdatedAt: null, billingUpdatedAt: now, tableUpdatedAt: null,
})
const headroom = (accounts: WebAccount[], mode: 'smartHeadroom' | 'tightestRemaining' = 'smartHeadroom') => deriveProviderHeadroom(
  accounts.map(value => ({ ...value, quotas: deriveQuotaViews(value.billing?.metrics ?? []) })), 10, now, mode,
)

test('returned provider failures are errors even after a successful fetch', () => {
  for (const error of ['Invalid API key', 'Account unavailable', '']) {
    assert.equal(freshness(account('failed', { plan: null, metrics: [], error }), snapshot, now), 'error')
  }
  assert.equal(freshness(account('waiting', {
    plan: null, metrics: [], error: 'Awaiting fresh quota observations from CLIProxy',
  }), snapshot, now), 'nodata')
  assert.equal(freshness(account('empty', { plan: null, metrics: [], error: null }), snapshot, now), 'nodata')
  assert.equal(freshness({ ...account('failed-fetch', billing(20)), billingState: 'error' }, snapshot, now), 'error')
  assert.equal(freshness(account('partial', { ...billing(20), error: 'Some metrics unavailable' }), snapshot, now), 'live')
})

test('pooled freshness counts all eight contributors regardless of quota order', () => {
  for (const freshUsed of [0, 100]) {
    const accounts = Array.from({ length: 8 }, (_, index) => account(String(index),
      billing(index === 0 ? freshUsed : 50, index === 0 ? now : now - 3_600_000)))
    for (const ordered of [accounts, [...accounts].reverse()]) {
      const status = providerFreshness(ordered, snapshot, now, headroom(ordered))
      assert.equal(status.state, 'partial')
      assert.equal(status.label, '7 of 8 stale')
      assert.equal(status.title, '7 of 8 accounts last checked over 1h ago')
    }
  }
})

test('provider freshness distinguishes all stale, all fresh and no contributors', () => {
  for (const [asOfMs, state, label] of [[now - 3_600_000, 'stale', 'Stale'], [now, 'live', null]] as const) {
    const accounts = [account('a', billing(10, asOfMs)), account('b', billing(90, asOfMs))]
    const status = providerFreshness(accounts, snapshot, now, headroom(accounts))
    assert.equal(status.state, state)
    assert.equal(status.label, label)
  }
  const accounts = [account('empty', null)]
  assert.equal(providerFreshness(accounts, snapshot, now, headroom(accounts)).state, 'nodata')
})

test('single-account headline freshness follows only its representative', () => {
  const accounts = [account('fresh', billing(0)), account('stale', billing(90, now - 3_600_000))]
  const status = providerFreshness(accounts, snapshot, now, headroom(accounts, 'tightestRemaining'))
  assert.equal(status.state, 'live')
  assert.equal(status.totalCount, 1)
})

test('freshness excludes accounts whose unique model quota is not pooled', () => {
  const modelOnly = account('model-only', {
    plan: null, error: null, asOfMs: now - 3_600_000,
    metrics: [{ label: 'Unique', used: 10, limit: 100, format: { kind: 'percent' }, role: 'model', modelId: 'unique' }],
  })
  const accounts = [account('a', billing(10)), account('b', billing(30)), modelOnly, account('empty', null)]
  const status = providerFreshness(accounts, snapshot, now, headroom(accounts))
  assert.equal(status.state, 'live')
  assert.equal(status.totalCount, 2)
})

test('tooltip freshness agrees with the popover for pooled and representative headlines', () => {
  const accounts = [account('fresh', billing(0)), account('old', billing(90, now - 3_600_000))]
  const pooled = headroom(accounts)
  const status = providerFreshness(accounts, snapshot, now, pooled)
  const line = providerTooltipLine('Claude', accounts, false, snapshot, 10, now, pooled)
  assert.ok(line.includes(status.label!))
  assert.ok(line.includes(status.title!))
  assert.match(line, /1 of 2 stale/)
  assert.doesNotMatch(providerTooltipLine('Claude', accounts, false, snapshot, 10, now, headroom(accounts, 'tightestRemaining')), /stale/i)

  const stale = [account('old', billing(90, now - 3_600_000))]
  assert.match(providerTooltipLine('Claude', stale, false, snapshot, 10, now), /Stale.*Quota last checked 1h ago/)
})

test('quota age uses proxy observation time before the latest successful fetch', () => {
  const value = account('old', billing(50, now - 300_001))
  assert.equal(freshness(value, snapshot, now), 'stale')
  assert.equal(freshness({ ...value, billing: { ...value.billing!, asOfMs: now - 300_000 } }, snapshot, now), 'live')
  assert.equal(freshness({ ...value, billing: { ...value.billing!, asOfMs: undefined } }, snapshot, now), 'live')
})

test('stale quota copy says when it was last checked, in plain words', () => {
  assert.equal(staleAgeLabel(account('old', billing(50, now - 2 * 3_600_000)), now), 'Quota last checked 2h ago')
  // Elapsed time rounds down: 89m59s is "1h 29m", never "1h 30m".
  assert.equal(staleAgeLabel(account('old', billing(50, now - 5_399_000)), now), 'Quota last checked 1h 29m ago')

  const single = [account('old', billing(50, now - 2 * 3_600_000))]
  assert.equal(providerFreshness(single, snapshot, now, undefined, single[0]).title, 'Quota last checked 2h ago')

  // "Over" is measured from the most recently checked stale account, so it holds for each.
  const accounts = [account('a', billing(50, now - 3_600_000)), account('b', billing(50, now - 2 * 3_600_000)), account('c', billing(50))]
  const pooled = providerFreshness(accounts, snapshot, now, headroom(accounts))
  assert.equal(pooled.label, '2 of 3 stale')
  assert.equal(pooled.title, '2 of 3 accounts last checked over 1h ago')
})

test('multi-account summary names the busiest and lightest account once', () => {
  const rep = providerRepresentative([account('a', billing(80)), account('b', billing(20))], 10, now)
  assert.equal(providerSecondarySummary(rep), 'Busiest 80% · Lightest 20%')
  assert.equal(providerSecondarySummary(providerRepresentative([account('a', billing(40)), account('b', billing(40))], 10, now)), null)
  assert.equal(providerSecondarySummary(providerRepresentative([account('a', billing(40))], 10, now)), null)
})

test('the background service is only named when this app did not start it', () => {
  const daemon = (patch: Partial<DesktopDaemonState>): DesktopDaemonState => ({
    version: '0.37.0', protocolVersion: 6, ownerKind: 'desktop', role: 'owner', channel: 'release', ...patch,
  })
  assert.equal(daemonLabel(null), null)
  assert.equal(daemonLabel(daemon({})), null)
  assert.equal(daemonLabel(daemon({ role: 'attached', ownerKind: 'cli' })), 'CLI background service 0.37.0')
  assert.equal(daemonLabel(daemon({ role: 'attached', ownerKind: 'desktop' })), 'Shared background service 0.37.0')

  assert.deepEqual(daemonDiagnostics(null), [{ label: 'Background service', value: 'Not connected' }])
  assert.deepEqual(daemonDiagnostics(daemon({ role: 'attached', ownerKind: 'cli', channel: 'dev' })), [
    { label: 'Background service', value: '0.37.0' },
    { label: 'Protocol', value: '6' },
    { label: 'Started by', value: 'Tokmon CLI' },
    { label: 'Channel', value: 'Development' },
  ])
  assert.equal(daemonDiagnostics(daemon({}))[2]!.value, 'This app')
})

const dashboard = (tokens: number, cost: number, series: number[]): DashboardData => ({
  today: { cost, tokens, input: 0, cacheRead: 0, cacheSavings: 0 },
  week: { cost: cost * 3, tokens: tokens * 3, input: 0, cacheRead: 0, cacheSavings: 0 },
  month: { cost: cost * 10, tokens: tokens * 10, input: 0, cacheRead: 0, cacheSavings: 0 },
  burnRate: 0, series, lastActivityAt: null,
})
const usageAccount = (id: string, providerId: WebAccount['providerId'], patch: Partial<WebAccount>): WebAccount => ({
  ...account(id, null), providerId, hasUsage: true, summaryUpdatedAt: now, ...patch,
})
const overviewSnapshot = (accounts: WebAccount[], providers: WebSnapshot['providers'] = []): WebSnapshot => ({
  version: '0', generatedAt: now, tz: 'UTC', intervalMs: 60_000, billingIntervalMs: 60_000,
  providers, accounts, seeded: true, peak: null,
})
const overviewConfig = { tray: { activeTimeoutMin: 10 } }

test('a usage-only companion log marks its provider as running through CLIProxy', () => {
  const groups = groupByProvider(overviewSnapshot([
    usageAccount('proxy', 'claude', { billing: billing(30) }),
    usageAccount('proxy-logs', 'claude', { usageOnly: true, hasBilling: false }),
    usageAccount('direct', 'codex', { billing: billing(10) }),
  ]))
  assert.deepEqual(groups.map(group => [group.providerId, groupUsesCliProxy(group)]), [['claude', true], ['codex', false]])
  // The companion feeds spend but is never a quota row.
  assert.deepEqual(groups[0]!.accounts.map(value => value.id), ['proxy'])
})

test('overview metrics report each provider headline and sum spend across providers', () => {
  const snap = overviewSnapshot([
    // A CLIProxy account reports quota only; its spend comes from the companion log.
    usageAccount('proxy', 'claude', { hasUsage: false, billing: billing(76), lastActivityAt: now - 60_000 }),
    usageAccount('proxy-logs', 'claude', { usageOnly: true, hasBilling: false, dashboard: dashboard(1_000_000, 4, [1, 2, 3]) }),
    usageAccount('codex', 'codex', { billing: billing(20), dashboard: dashboard(500_000, 1, [5, 7]) }),
    usageAccount('quiet', 'gemini', { hasUsage: false }),
  ])
  const overview = providerOverviewMetrics(groupByProvider(snap), snap, overviewConfig, now)
  const [claude, codex, gemini] = overview.providers

  assert.deepEqual(
    { ...claude, resetsAt: null },
    {
      providerId: 'claude', name: 'Claude', usedPct: 76, remainingPct: 24, resetsAt: null,
      todayTokens: 1_000_000, todayCost: 4, weekTokens: 3_000_000, weekCost: 12, monthTokens: 10_000_000, monthCost: 40,
      active: true, viaCliProxy: true, accountCount: 1, sev: 'warn',
    },
  )
  assert.equal(codex!.usedPct, 20)
  assert.equal(codex!.sev, 'ok')
  assert.equal(codex!.active, false)
  // No bounded quota and no usage feed: unknown, never a misleading zero.
  assert.deepEqual([gemini!.usedPct, gemini!.todayTokens, gemini!.todayCost, gemini!.sev], [null, null, null, 'unknown'])

  assert.deepEqual(overview.today, { tokens: 1_500_000, cost: 5 })
  assert.deepEqual(overview.week, { tokens: 4_500_000, cost: 15 })
  assert.deepEqual(overview.month, { tokens: 15_000_000, cost: 50 })
  // Series align on today (the right-most bucket), whatever each provider's history length.
  assert.deepEqual(overview.series, [1, 7, 10])
  assert.equal(overview.peak?.providerId, 'claude')
  assert.equal(overview.status, null)
})

test('overview totals stay unknown until a provider has loaded usage', () => {
  const snap = overviewSnapshot([usageAccount('codex', 'codex', { billing: billing(20) })])
  const overview = providerOverviewMetrics(groupByProvider(snap), snap, overviewConfig, now)
  assert.equal(overview.today, null)
  assert.deepEqual(overview.series, [])
  assert.equal(overview.status, 'Partial usage data')
  assert.equal(overview.peak?.usedPct, 20)

  const empty = providerOverviewMetrics([], overviewSnapshot([]), overviewConfig, now)
  assert.deepEqual([empty.providers, empty.today, empty.peak, empty.status], [[], null, null, null])
})

test('overview headline follows the daemon headroom when the provider has one', () => {
  const accounts = [
    usageAccount('a', 'claude', { billing: billing(10) }),
    usageAccount('b', 'claude', { billing: billing(90), lastActivityAt: now }),
  ]
  const pooled = headroom(accounts)
  const snap = overviewSnapshot(accounts, [{ id: 'claude', name: 'Claude', color: '#fff', headroom: pooled }])
  const [claude] = providerOverviewMetrics(groupByProvider(snap), snap, overviewConfig, now).providers
  assert.equal(claude!.remainingPct, pooled.value)
  assert.equal(claude!.usedPct, 100 - pooled.value!)
  assert.equal(claude!.active, true)
  assert.equal(claude!.accountCount, 2)
})

test('header gauges show pinned providers first, then providers that have a quota', () => {
  const metric = (providerId: string, usedPct: number | null) =>
    ({ providerId, usedPct }) as ReturnType<typeof providerOverviewMetrics>['providers'][number]
  const providers = [metric('claude', 10), metric('codex', null), metric('cursor', 30), metric('gemini', 40), metric('kimi', 50)]
  const ids = (pins: string[], limit?: number) => overviewFocusProviders(providers, pins, limit).map(value => value.providerId)
  assert.deepEqual(ids([]), ['claude', 'cursor', 'gemini'])
  assert.deepEqual(ids(['kimi', 'codex']), ['kimi', 'codex', 'claude'])
  assert.deepEqual(ids(['missing', 'gemini']), ['gemini', 'claude', 'cursor'])
  assert.deepEqual(ids([], 5), ['claude', 'cursor', 'gemini', 'kimi', 'codex'])
})

test('hero token counts keep one decimal at the million scale', () => {
  assert.deepEqual([0, 950, 12_340, 112_440_000, 2_345_000_000, Number.NaN].map(heroTokens), ['0', '950', '12.3k', '112.4M', '2.35B', '0'])
})

test('HEADER_STYLE_OPTIONS covers every header layout once, with a label and a hint', () => {
  assert.deepEqual(Object.keys(HEADER_STYLE_OPTIONS), [...DESKTOP_HEADER_STYLES])
  for (const style of DESKTOP_HEADER_STYLES) {
    const option = HEADER_STYLE_OPTIONS[style]
    assert.equal(option.value, style)
    assert.ok(option.label.length > 0 && option.hint.length > 0)
  }
  assert.equal(HEADER_STYLE_OPTIONS.minimal.label, 'Calm')
})

test('resolveHeaderStyle accepts only known layouts', () => {
  assert.equal(resolveHeaderStyle('rings'), 'rings')
  assert.equal(resolveHeaderStyle('spiral'), null)
  assert.equal(resolveHeaderStyle(undefined), null)
  assert.equal(resolveHeaderStyle(3), null)
})
