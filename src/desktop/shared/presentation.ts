import type { Config, DesktopHeaderStyle, Metric, WebAccount, WebSnapshot } from '../../web/contract'
import { DESKTOP_HEADER_STYLES, MAX_PINNED_PROVIDERS, PROVIDER_META, PROVIDER_ORDER } from '../../web/contract'
import { aggregateDashboardData } from '../../dashboard-data'
import { resetParts } from '../../shared/format'
import type { DesktopState } from './desktop-contract'
import type { DashboardData } from '../../types'
import { billingStatus, deriveQuotaView, headroomContributorIds, percentText, resolveQuotaViews, severity, staleAfterMs, tightestQuotaView, usageFromHeadroom, type HeadroomView, type QuotaView, type Severity } from '../../usage-semantics'

// ── Severity ─────────────────────────────────────────────────────────────────
// The availability band + text tag are single-sourced in usage-semantics so the
// ≤10/≤25 thresholds live in exactly one place across every surface, as is the
// "<1%" percent rule. Re-exported here for the desktop-local call sites
// (tray/tooltip colour and copy) that already import from this module.
export { severity, severityTag, percentText, type Severity } from '../../usage-semantics'

// ── Header styles ────────────────────────────────────────────────────────────
export interface HeaderStyleOption {
  value: DesktopHeaderStyle
  /** Short name shared by the header's style switch and the settings control. */
  label: string
  /** One line saying what the layout shows. */
  hint: string
}

/** Single source for every header layout's name and description, in switch order. */
export const HEADER_STYLE_OPTIONS: Readonly<Record<DesktopHeaderStyle, HeaderStyleOption>> = {
  minimal: { value: 'minimal', label: 'Calm', hint: 'Today’s tokens and a spend chart' },
  scoped: { value: 'scoped', label: 'Scoped', hint: 'Switch between Overview, Quotas, and Spend' },
  radial: { value: 'radial', label: 'Radial', hint: 'Concentric quota arcs with Today / Week / Month' },
  rings: { value: 'rings', label: 'Rings', hint: 'Three mini quota rings for your top providers' },
}

/** Narrow an untrusted stored value (older daemon, localStorage) to a known layout. */
export function resolveHeaderStyle(value: unknown): DesktopHeaderStyle | null {
  return typeof value === 'string' && (DESKTOP_HEADER_STYLES as readonly string[]).includes(value)
    ? value as DesktopHeaderStyle
    : null
}

// ── Quotas ───────────────────────────────────────────────────────────────────
export interface Quota {
  key: string
  /** Cleaned metric label, original case (e.g. "Session", "Weekly", "Credits"). */
  label: string
  /** Percent remaining (0–100), or null when the metric is unbounded / has no data. */
  remaining: number | null
  /** Percent consumed (0–100), or null when the metric is unbounded / has no data. */
  used: number | null
  resetsAt: number | null
  /** Provider-declared primary metric; wins ties for the headline. */
  primary: boolean
  /** A bounded metric gets a meter; unbounded (e.g. spend with no cap) is value-only. */
  bounded: boolean
  /** Right-aligned value text: "42% used" (bounded), "$1.20" (unbounded), "—" (no data). */
  valueText: string
}

function quotaFromView(view: QuotaView): Quota {
  return {
    key: view.key,
    label: view.label,
    remaining: view.remainingPct,
    used: view.usedPct,
    resetsAt: view.resetsAt,
    primary: view.primary,
    bounded: view.bounded,
    valueText: view.valueText,
  }
}

export function metricQuota(metric: Metric): Quota {
  return quotaFromView(deriveQuotaView(metric))
}

/** Canonical daemon order; raw metrics are parsed only for older snapshots. */
export function accountQuotas(account: WebAccount): Quota[] {
  return resolveQuotaViews({ quotas: account.quotas, metrics: account.billing?.metrics }).map(quotaFromView)
}

/**
 * The tightest bounded quota across a set — the section headline. Ties use the
 * canonical soonest-reset/key order shared with main and the daemon.
 */
export function tightestQuota(quotas: readonly Quota[]): Quota | null {
  const best = tightestQuotaView(quotas.map((q, displayOrder) => ({
    key: q.key,
    label: q.label,
    role: 'other',
    modelId: null,
    active: true,
    usedPct: q.used,
    remainingPct: q.remaining,
    resetsAt: q.resetsAt,
    primary: q.primary,
    bounded: q.bounded,
    valueText: q.valueText,
    displayOrder,
  })))
  if (best) return quotas.find(q => q.key === best.key) ?? null
  // No bounded metric at all: fall back to the first value-only quota so the headline
  // still names something, rather than rendering an empty ring with no context.
  return quotas[0] ?? null
}

// ── Honest provider representative (never averages or pools) ──────────────────
// A provider's single tray/summary number is one real window of one real account:
//   • while any account is active → the lowest floor among active accounts;
//   • while none are active       → the highest floor (best runway) among accounts with data;
//   • with no bounded data anywhere → unknown.
// Ties break on soonest reset, then stable account id. See the semantics contract.

/** An account's floor = its tightest bounded window (min remaining); null if none bounded. */
export function accountFloor(account: WebAccount): Quota | null {
  return tightestQuota(accountQuotas(account))
}

/** Sum canonical local usage for the current day; null means the provider has no usage feed. */
export function providerTodayTokens(accounts: readonly WebAccount[]): number | null {
  const values = accounts.map(account => account.dashboard?.today.tokens).filter((value): value is number => value != null && Number.isFinite(value))
  return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null
}

export interface SnapshotUsageTotals {
  dashboard: DashboardData | null
  accounts: WebAccount[]
}

/** Cross-provider usage totals from the daemon's canonical account summaries. */
export function snapshotUsageTotals(snapshot: WebSnapshot): SnapshotUsageTotals | null {
  const accounts = snapshot.accounts.filter(account => account.hasUsage)
  if (accounts.length === 0) return null
  return { accounts, dashboard: aggregateDashboardData(accounts.map(account => account.dashboard)) }
}

/** Shared honest usage freshness copy for provider cards and cross-provider totals. */
export function usageDataStatus(accounts: readonly WebAccount[], intervalMs: number, now: number): string | null {
  const usageAccounts = accounts.filter(account => account.hasUsage)
  const missing = usageAccounts.some(account => account.dashboard === null)
  const failed = usageAccounts.some(account => account.summaryState === 'error')
  const staleAfter = staleAfterMs(intervalMs)
  const stale = usageAccounts.some(account => account.dashboard !== null
    && account.summaryUpdatedAt !== null
    && now - account.summaryUpdatedAt > staleAfter)
  if (missing) return failed ? 'Partial usage data · refresh failed' : 'Partial usage data'
  if (failed || stale) return 'Usage data may be outdated'
  return null
}

export type RepresentativeBasis = 'active-floor' | 'idle-runway' | 'none'

export interface ProviderRepresentative {
  /** The chosen representative account; null only when the provider has no accounts at all. */
  account: WebAccount | null
  /** The exact window achieving that account's floor; null ⇒ no bounded data anywhere. */
  quota: Quota | null
  /** Was the representative drawn from the active set (active-floor rule)? */
  active: boolean
  /** Does any account in the provider have current activity (drives the Layer-1 beacon)? */
  providerActive: boolean
  /** True when no account has a single bounded window — the provider is "No data". */
  noData: boolean
  /** Tightest bounded remaining anywhere in the provider (the honest "tightest"). */
  floorPct: number | null
  /** Best available runway = highest account floor (the honest "most free"). */
  runwayPct: number | null
  /** Count of accounts contributing bounded data. */
  dataCount: number
  basis: RepresentativeBasis
}

interface RepView {
  account: WebAccount
  floor: Quota | null
  active: boolean
}

function pickRepresentative(views: readonly RepView[], mode: 'lowest' | 'highest'): RepView {
  return [...views].sort((a, b) => {
    const ra = a.floor!.remaining!
    const rb = b.floor!.remaining!
    if (ra !== rb) return mode === 'lowest' ? ra - rb : rb - ra
    const ta = a.floor!.resetsAt ?? Infinity
    const tb = b.floor!.resetsAt ?? Infinity
    if (ta !== tb) return ta - tb
    return a.account.id.localeCompare(b.account.id)
  })[0]!
}

/** Select the honest representative account/window for a provider's accounts. */
export function providerRepresentative(
  accounts: readonly WebAccount[],
  activeTimeoutMin: number,
  now: number,
): ProviderRepresentative {
  const views: RepView[] = accounts.map(account => ({
    account,
    floor: accountFloor(account),
    active: isActive(account, activeTimeoutMin, now),
  }))
  const providerActive = views.some(view => view.active)
  const withData = views.filter(view => view.floor && view.floor.remaining !== null)
  if (withData.length === 0) {
    return {
      account: accounts[0] ?? null, quota: null, active: false, providerActive,
      noData: true, floorPct: null, runwayPct: null, dataCount: 0, basis: 'none',
    }
  }
  const floors = withData.map(view => view.floor!.remaining!)
  const activeWithData = withData.filter(view => view.active)
  const chosen = activeWithData.length > 0
    ? pickRepresentative(activeWithData, 'lowest')
    : pickRepresentative(withData, 'highest')
  return {
    account: chosen.account,
    quota: chosen.floor,
    active: chosen.active,
    providerActive,
    noData: false,
    floorPct: Math.min(...floors),
    runwayPct: Math.max(...floors),
    dataCount: withData.length,
    basis: activeWithData.length > 0 ? 'active-floor' : 'idle-runway',
  }
}

/**
 * The honest compact secondary summary for a multi-account provider: two real
 * measured numbers, never an average. Null for single-account/agreeing providers.
 */
export function providerSecondarySummary(rep: ProviderRepresentative): string | null {
  if (rep.dataCount < 2 || rep.floorPct === null || rep.runwayPct === null) return null
  if (rep.floorPct === rep.runwayPct) return null
  return `Busiest ${percentText(100 - rep.floorPct)} · Lightest ${percentText(100 - rep.runwayPct)}`
}

// ── Reset copy ────────────────────────────────────────────────────────────────
/**
 * "Xd Yh" / "Xh Ym" / "Xm"; two-unit at the day scale so a sub-day remainder
 * never hides. The desktop keeps its compact style (drops "0m" at the hour
 * scale), but the underlying rounding comes from the shared `resetParts` rule so
 * it can no longer disagree with the web/TUI relative label on a boundary.
 */
export function compactDuration(seconds: number): string | null {
  const parts = resetParts(seconds * 1000)
  if (!parts) return null
  if (parts.days > 0) return `${parts.days}d ${parts.hours}h`
  if (parts.hours > 0) return parts.minutes > 0 ? `${parts.hours}h ${parts.minutes}m` : `${parts.hours}h`
  return `${parts.minutes}m`
}

/** "Resets in 3h 25m" / "Resets soon" (≤5 min); null when the reset is unknown (omit it). */
export function resetLabel(resetsAt: number | null, now: number): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null
  const seconds = (resetsAt - now) / 1000
  if (seconds <= 5 * 60) return 'Resets soon'
  const duration = compactDuration(seconds)
  return duration ? `Resets in ${duration}` : 'Resets soon'
}

// ── Number formatting ────────────────────────────────────────────────────────
/** Compact usage numeral: no "%" glyph (won't fit at "100"), "<1" below one percent. */
export function usageNumberText(usage: number | null): string {
  return percentText(usage, { unit: false })
}

/** Plan as plain text, price trivia removed; empty string means "no badge". */
export function planLabel(plan: string | null | undefined): string {
  if (!plan) return ''
  return plan
    .replace(/(?:\s*[·|]\s*)?\$\s*\d+(?:\.\d+)?(?:\s*\/\s*[a-z]+)?/gi, '')
    .trim()
}

// ── Provider grouping ────────────────────────────────────────────────────────
export interface ProviderGroup {
  providerId: string
  name: string
  /** Quota-owning accounts, one row each. */
  accounts: WebAccount[]
  /** Every account feeding the provider's spend and token totals, including usage-only local logs. */
  usageAccounts: WebAccount[]
  /** The single shared plan when every account agrees, else null (plan drops to rows). */
  sharedPlan: string | null
}

/**
 * Accounts grouped into provider sections in fixed PROVIDER_ORDER (never reordered by
 * activity). Within a provider, snapshot/config order is preserved.
 */
export function groupByProvider(snapshot: WebSnapshot): ProviderGroup[] {
  const nameOf = new Map(snapshot.providers.map(provider => [provider.id, provider.name]))
  const buckets = new Map<string, WebAccount[]>()
  for (const account of snapshot.accounts) {
    const list = buckets.get(account.providerId) ?? []
    list.push(account)
    buckets.set(account.providerId, list)
  }
  const order = (id: string) => {
    const index = PROVIDER_ORDER.indexOf(id as never)
    return index === -1 ? PROVIDER_ORDER.length : index
  }
  return [...buckets.keys()]
    .sort((a, b) => order(a) - order(b) || a.localeCompare(b))
    .map(providerId => {
      const usageAccounts = buckets.get(providerId)!
      const accounts = usageAccounts.filter(account => !account.usageOnly)
      const plans = new Set(accounts.map(account => planLabel(account.plan)).filter(Boolean))
      return {
        providerId,
        name: nameOf.get(providerId as never) ?? PROVIDER_META[providerId as keyof typeof PROVIDER_META]?.name ?? providerId,
        accounts,
        usageAccounts,
        sharedPlan: plans.size === 1 ? [...plans][0]! : null,
      }
    })
}

/** CLIProxy accounts are the only source of usage-only companion logs in a provider. */
export function groupUsesCliProxy(group: ProviderGroup): boolean {
  return group.usageAccounts.some(account => account.usageOnly === true)
}

// ── Cross-provider overview (popover header) ─────────────────────────────────
export interface ProviderOverviewMetric {
  providerId: string
  name: string
  /** The same headline number the provider card shows; null when no bounded quota exists. */
  usedPct: number | null
  remainingPct: number | null
  /** Reset of the window behind the headline; null for pooled headroom or unknown resets. */
  resetsAt: number | null
  /** Usage fields are null when the provider has no loaded usage feed. */
  todayTokens: number | null
  todayCost: number | null
  weekTokens: number | null
  weekCost: number | null
  monthTokens: number | null
  monthCost: number | null
  active: boolean
  viaCliProxy: boolean
  accountCount: number
  sev: Severity
}

export interface OverviewTotals {
  tokens: number
  cost: number
}

export interface ProviderOverview {
  providers: ProviderOverviewMetric[]
  /** Null while no provider has loaded usage, so "no data yet" never reads as zero. */
  today: OverviewTotals | null
  week: OverviewTotals | null
  month: OverviewTotals | null
  /** Daily spend across providers, oldest first, aligned on today. */
  series: number[]
  /** The provider closest to a limit; null when no provider has bounded quota data. */
  peak: ProviderOverviewMetric | null
  /** Honest usage-freshness copy ("Partial usage data"…), or null when current. */
  status: string | null
}

function headlineQuota(
  group: ProviderGroup,
  headroom: HeadroomView | undefined,
  activeTimeoutMin: number,
  now: number,
): Pick<ProviderOverviewMetric, 'remainingPct' | 'resetsAt' | 'active'> {
  if (headroom) {
    // Only a single-account headline has one real window, hence one real reset.
    const representative = headroom.representativeAccountId === null
      ? null
      : group.accounts.find(account => account.id === headroom.representativeAccountId) ?? null
    return {
      remainingPct: headroom.value,
      resetsAt: representative ? accountFloor(representative)?.resetsAt ?? null : null,
      active: headroom.activeAccountIds.length > 0,
    }
  }
  const rep = providerRepresentative(group.accounts, activeTimeoutMin, now)
  return { remainingPct: rep.quota?.remaining ?? null, resetsAt: rep.quota?.resetsAt ?? null, active: rep.providerActive }
}

/** Per-provider headline numbers plus cross-provider totals for the popover header. */
export function providerOverviewMetrics(
  groups: readonly ProviderGroup[],
  snapshot: Pick<WebSnapshot, 'providers' | 'intervalMs'>,
  config: { tray: Pick<Config['tray'], 'activeTimeoutMin'> },
  now: number,
): ProviderOverview {
  const headroomOf = new Map(snapshot.providers.map(provider => [provider.id as string, provider.headroom]))
  const dashboards: Array<DashboardData | null> = []
  const providers = groups.map((group): ProviderOverviewMetric => {
    const dashboard = aggregateDashboardData(group.usageAccounts.map(account => account.dashboard))
    dashboards.push(dashboard)
    const quota = headlineQuota(group, headroomOf.get(group.providerId), config.tray.activeTimeoutMin, now)
    return {
      providerId: group.providerId,
      name: group.name,
      usedPct: usageFromHeadroom(quota.remainingPct),
      remainingPct: quota.remainingPct,
      resetsAt: quota.resetsAt,
      todayTokens: dashboard?.today.tokens ?? null,
      todayCost: dashboard?.today.cost ?? null,
      weekTokens: dashboard?.week.tokens ?? null,
      weekCost: dashboard?.week.cost ?? null,
      monthTokens: dashboard?.month.tokens ?? null,
      monthCost: dashboard?.month.cost ?? null,
      active: quota.active,
      viaCliProxy: groupUsesCliProxy(group),
      accountCount: group.accounts.length,
      sev: severity(quota.remainingPct),
    }
  })
  const total = aggregateDashboardData(dashboards)
  const totals = (key: 'today' | 'week' | 'month'): OverviewTotals | null =>
    total ? { tokens: total[key].tokens, cost: total[key].cost } : null
  const peak = providers.reduce<ProviderOverviewMetric | null>(
    (best, provider) => provider.usedPct !== null && (best === null || provider.usedPct > best.usedPct!) ? provider : best,
    null,
  )
  return {
    providers,
    today: totals('today'),
    week: totals('week'),
    month: totals('month'),
    series: total?.series ?? [],
    peak,
    status: usageDataStatus(groups.flatMap(group => group.usageAccounts), snapshot.intervalMs, now),
  }
}

/**
 * The providers the header gauges draw: pinned first in menu-bar order, then the
 * rest in list order, preferring ones that have a quota to draw.
 */
export function overviewFocusProviders(
  providers: readonly ProviderOverviewMetric[],
  pins: readonly string[],
  limit = 3,
): ProviderOverviewMetric[] {
  const byId = new Map(providers.map(provider => [provider.providerId, provider]))
  const pinned = pins.map(id => byId.get(id)).filter((provider): provider is ProviderOverviewMetric => provider !== undefined)
  const rest = providers.filter(provider => !pins.includes(provider.providerId))
  return [
    ...pinned,
    ...rest.filter(provider => provider.usedPct !== null),
    ...rest.filter(provider => provider.usedPct === null),
  ].slice(0, limit)
}

/** How the provider list keys its one collapsed metric; follows the scoped header's tabs. */
export type OverviewScope = 'overview' | 'quotas' | 'spend'

/** Hero token count: one decimal so the numeral keeps its width as it grows ("112.4M"). */
export function heroTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}k`
  return String(Math.round(value))
}

// ── Activity (emphasis only — never reorders, never touches pins) ─────────────
export function isActive(account: WebAccount, activeTimeoutMin: number, now: number): boolean {
  return !account.usageOnly && account.lastActivityAt !== null && now - account.lastActivityAt <= activeTimeoutMin * 60_000
}

export function activeSince(account: WebAccount, now: number): string {
  const minutes = Math.max(0, Math.round((now - (account.lastActivityAt ?? now)) / 60_000))
  return minutes < 1 ? 'Active now' : `Active ${minutes}m ago`
}

// ── Freshness ────────────────────────────────────────────────────────────────
export type Freshness = 'live' | 'stale' | 'error' | 'nodata'

export function billingObservedAt(account: WebAccount): number | null {
  const asOf = account.billing?.asOfMs
  if (typeof asOf === 'number' && Number.isFinite(asOf) && asOf >= 0) return asOf
  const updatedAt = account.billingUpdatedAt
  return typeof updatedAt === 'number' && Number.isFinite(updatedAt) && updatedAt >= 0 ? updatedAt : null
}

/** The only snapshot field quota freshness reads; cards pass it without the whole snapshot. */
export type BillingCadence = Pick<WebSnapshot, 'billingIntervalMs'>

export function billingStaleAfterMs(snapshot: BillingCadence): number {
  return staleAfterMs(snapshot.billingIntervalMs)
}

export function freshness(account: WebAccount, snapshot: BillingCadence, now: number): Freshness {
  if (billingStatus(account.billing, account.billingState) === 'error') return 'error'
  if (!account.billing || account.billing.metrics.length === 0) return 'nodata'
  const observedAt = billingObservedAt(account)
  if (observedAt !== null && now - observedAt > billingStaleAfterMs(snapshot)) return 'stale'
  return 'live'
}

/** Elapsed time in whole minutes, rounded down: an age must never read older than it is. */
function elapsedLabel(ms: number): string {
  return compactDuration(Math.floor(ms / 60_000) * 60) ?? 'moments'
}

export function staleAgeLabel(account: WebAccount, now: number): string {
  return `Quota last checked ${elapsedLabel(now - (billingObservedAt(account) ?? now))} ago`
}

export interface ProviderFreshness {
  state: 'live' | 'stale' | 'partial' | 'nodata'
  staleCount: number
  totalCount: number
  label: string | null
  title: string | null
}

export function providerFreshness(
  accounts: readonly WebAccount[],
  snapshot: BillingCadence,
  now: number,
  headroom?: HeadroomView,
  representative: WebAccount | null = null,
): ProviderFreshness {
  const contributorIds = headroom
    ? headroomContributorIds(accounts.map(account => ({
      id: account.id,
      lastActivityAt: account.lastActivityAt,
      quotas: resolveQuotaViews({ quotas: account.quotas, metrics: account.billing?.metrics }),
    })), headroom)
    : representative ? [representative.id] : []
  const contributors = accounts.filter(account => contributorIds.includes(account.id))
  const stale = contributors.filter(account => {
    const observedAt = billingObservedAt(account)
    return observedAt !== null && now - observedAt > billingStaleAfterMs(snapshot)
  })
  const totalCount = contributors.length
  const staleCount = stale.length
  if (staleCount === 0) return { state: totalCount ? 'live' : 'nodata', staleCount, totalCount, label: null, title: null }
  const allStale = staleCount === totalCount
  // The most recent stale check: "over X ago" then holds for every stale account.
  const newestStale = Math.max(...stale.map(account => billingObservedAt(account)!))
  const age = elapsedLabel(now - newestStale)
  return {
    state: allStale ? 'stale' : 'partial',
    staleCount,
    totalCount,
    label: allStale ? 'Stale' : `${staleCount} of ${totalCount} stale`,
    title: totalCount === 1
      ? `Quota last checked ${age} ago`
      : `${staleCount} of ${totalCount} accounts last checked over ${age} ago`,
  }
}

// ── Pins (provider-scoped, max MAX_PINS, ordered = menu-bar order) ────────────
export const MAX_PINS = MAX_PINNED_PROVIDERS

function dedupeCap(ids: readonly string[], knownIds: ReadonlySet<string>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    if (!id || seen.has(id) || !knownIds.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= MAX_PINS) break
  }
  return out
}

/**
 * The effective provider-pin list (menu-bar order, ≤MAX_PINS). Prefers the provider-scoped
 * `tray.pinnedProviders`; when absent it tolerantly migrates legacy account-scoped
 * pins (`tray.pins`/`pinnedAccount`) to provider ids using the live snapshot. Already
 * provider-shaped legacy ids stay valid. Unknown ids are dropped, order preserved.
 */
export function resolveProviderPins(config: Config, snapshot: WebSnapshot): string[] {
  const knownProviders = new Set<string>(snapshot.providers.map(provider => provider.id))
  for (const account of snapshot.accounts) knownProviders.add(account.providerId)

  const explicit = readProviderPins(config)
  if (explicit.length > 0) return dedupeCap(explicit, knownProviders)

  // Migration: map each legacy account id to its provider; keep already-provider ids.
  const providerOf = new Map(snapshot.accounts.map(account => [account.id, account.providerId as string]))
  const migrated = readPins(config)
    .map(id => providerOf.get(id) ?? (knownProviders.has(id) ? id : null))
    .filter((id): id is string => id !== null)
  return dedupeCap(migrated, knownProviders)
}

/** Raw persisted provider pins — the provider-scoped source of truth. */
export function readProviderPins(config: Config): string[] {
  const tray = config.tray as { pinnedProviders?: unknown }
  return Array.isArray(tray.pinnedProviders)
    ? tray.pinnedProviders.filter((id): id is string => typeof id === 'string')
    : []
}

/** Raw legacy account-scoped pins — `tray.pins` if present, else the older single field. */
export function readPins(config: Config): string[] {
  const tray = config.tray as { pins?: unknown; pinnedAccount?: string | null }
  if (Array.isArray(tray.pins)) return tray.pins.filter((id): id is string => typeof id === 'string')
  return tray.pinnedAccount ? [tray.pinnedAccount] : []
}

export interface PinToggleResult {
  pins: string[]
  /** True when a pin past MAX_PINS was rejected — the caller shows the "Up to N" toast. */
  rejected: boolean
}

/** Toggle `id`: remove if pinned, add if room, else reject (config unchanged). */
export function togglePin(current: readonly string[], id: string): PinToggleResult {
  if (current.includes(id)) return { pins: current.filter(pin => pin !== id), rejected: false }
  if (current.length >= MAX_PINS) return { pins: [...current], rejected: true }
  return { pins: [...current, id], rejected: false }
}

// ── Accessibility ────────────────────────────────────────────────────────────
export function usageAriaValueText(
  subject: string,
  used: number | null,
  resetsAt: number | null,
  now: number,
): string {
  if (used === null) return `${subject}, no usage data`
  const reset = resetLabel(resetsAt, now)
  const spoken = reset ? `, ${reset.toLowerCase()}` : ''
  return `${subject}, ${Math.round(used)} percent used${spoken}`
}

// ── Background service ───────────────────────────────────────────────────────
/**
 * Worth a line only when this app is attached to a service it did not start, since
 * that service's version can then differ from the app's. Null for the normal case
 * where the app owns its own background service.
 */
export function daemonLabel(daemon: DesktopState['daemon']): string | null {
  if (!daemon || daemon.role === 'owner') return null
  return `${daemon.ownerKind === 'cli' ? 'CLI' : 'Shared'} background service ${daemon.version}`
}

export interface DaemonDiagnostic {
  label: string
  value: string
}

/** Every whitelisted background-service fact, for the collapsed Diagnostics section. */
export function daemonDiagnostics(daemon: DesktopState['daemon']): DaemonDiagnostic[] {
  if (!daemon) return [{ label: 'Background service', value: 'Not connected' }]
  return [
    { label: 'Background service', value: daemon.version },
    { label: 'Protocol', value: String(daemon.protocolVersion) },
    { label: 'Started by', value: daemon.role === 'owner' ? 'This app' : daemon.ownerKind === 'cli' ? 'Tokmon CLI' : 'Another Tokmon app' },
    { label: 'Channel', value: daemon.channel === 'dev' ? 'Development' : 'Release' },
  ]
}
