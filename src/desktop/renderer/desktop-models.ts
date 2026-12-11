import { aggregateDashboardData, cachedTokenPercentage } from '../../dashboard-data'
import { dayKey, monthKey, resolveTimezone, startOfMonth, startOfWeek } from '../../tz'
import { usageFromHeadroom } from '../../usage-semantics'
import {
  type Config,
  type ThemePreset,
  type WebAccount,
  type WebSnapshot,
} from '../../web/contract'
import type { DesktopLayoutTheme } from '../shared/desktop-contract'
import {
  accountQuotas,
  freshness,
  groupByProvider,
  groupUsesCliProxy,
  isActive,
  providerOverviewMetrics,
  resetLabel,
  severity,
  type OverviewTotals,
  type ProviderGroup,
  type ProviderOverviewMetric,
  type Quota,
} from '../shared/presentation'
import { accountIdentity } from './privacy'

export interface DesktopLayoutOption {
  id: DesktopLayoutTheme
  name: string
  tagline: string
  sizeHint: string
}

export const DESKTOP_LAYOUT_OPTIONS: readonly DesktopLayoutOption[] = [
  {
    id: 'deck',
    name: 'Command Deck',
    tagline: 'One spacious floating two-pane deck under the menu bar, detachable anytime',
    sizeHint: '680px deck',
  },
  {
    id: 'mac',
    name: 'Mac App',
    tagline: 'Glance-only menu bar popover paired with a native macOS sidebar window',
    sizeHint: '400px + window',
  },
  {
    id: 'topbar',
    name: 'Top Bar',
    tagline: 'Breathable 440px glance popover paired with a full-width top-tab window',
    sizeHint: '440px + window',
  },
] as const

export const CURATED_THEME_PRESETS: readonly ThemePreset[] = [
  'tokmon',
  'phosphor',
  'nord',
  'solarized',
] as const

export type TimeframeKey = 'today' | 'week' | 'month'

export interface AccountDetailModel {
  account: WebAccount
  identity: string
  plan: string | null
  active: boolean
  fresh: ReturnType<typeof freshness>
  quotas: Quota[]
  todayTokens: number
  todayCost: number
  weekTokens: number
  weekCost: number
  monthTokens: number
  monthCost: number
  error: string | null
}

export interface ProviderDetailModel {
  group: ProviderGroup
  metric: ProviderOverviewMetric
  accounts: AccountDetailModel[]
  quotas: Quota[]
  todayTokens: number
  todayCost: number
  weekTokens: number
  weekCost: number
  monthTokens: number
  monthCost: number
  cacheSavingsMonth: number
  cachedPctToday: number
  series: number[]
  viaCliProxy: boolean
}

export interface TightLimitItem {
  providerId: string
  providerName: string
  accountLabel: string | null
  quotaLabel: string
  usedPct: number
  remainingPct: number
  resetsAt: number | null
  resetText: string | null
  sev: ReturnType<typeof severity>
}

export interface ModelSpendRow {
  model: string
  providerId: string
  providerName: string
  tokens: number
  cost: number
  sharePct: number
  count: number
}

export interface HistoryDayRow {
  label: string
  tokens: number
  cacheSavings: number
  cost: number
  count: number
  topModels: string[]
}

export interface DesktopViewModel {
  today: OverviewTotals | null
  week: OverviewTotals | null
  month: OverviewTotals | null
  /** Convenience alias of `today` for callers displaying headline totals. */
  totals: OverviewTotals | null
  cacheSavingsMonth: number
  series: number[]
  providers: ProviderDetailModel[]
  tightestLimits: TightLimitItem[]
  activeProviderCount: number
  totalAccountCount: number
  /** Trailing date-bounded model spend (Today, last 7 days, last 30 days). */
  modelsByRange: Record<TimeframeKey, ModelSpendRow[]>
  /** Calendar-period model spend (Today, This week, This month from monthly table). */
  modelsByCalendarRange: Record<TimeframeKey, ModelSpendRow[]>
  historyDays: HistoryDayRow[]
}

function modelDetailTokens(item: { input: number; output: number; cacheCreate: number; cacheRead: number }): number {
  return item.input + item.output + item.cacheCreate + item.cacheRead
}

function shiftCalendarDay(isoDay: string, deltaDays: number): string {
  const [year, month, day] = isoDay.split('-').map(Number)
  return new Date(Date.UTC(year || 1970, (month || 1) - 1, (day || 1) + deltaDays)).toISOString().slice(0, 10)
}

function finalizeModelRows(
  byKey: Map<string, { model: string; providerId: string; providerName: string; tokens: number; cost: number; count: number }>,
  totalCost: number,
  totalTokens: number,
): ModelSpendRow[] {
  const denom = totalCost > 0 ? totalCost : totalTokens
  return [...byKey.values()]
    .sort((a, b) => (b.cost - a.cost) || (b.tokens - a.tokens) || a.model.localeCompare(b.model))
    .map(entry => ({
      ...entry,
      sharePct: denom > 0 ? ((totalCost > 0 ? entry.cost : entry.tokens) / denom) * 100 : 0,
    }))
}

function aggregateModelsByDayBounds(
  groups: readonly ProviderGroup[],
  minDay: string,
  maxDay: string,
): ModelSpendRow[] {
  const byKey = new Map<string, { model: string; providerId: string; providerName: string; tokens: number; cost: number; count: number }>()
  let totalCost = 0
  let totalTokens = 0

  for (const group of groups) {
    for (const account of group.usageAccounts) {
      for (const row of account.table?.daily ?? []) {
        if (!row.label || row.label < minDay || row.label > maxDay) continue
        for (const item of row.breakdown ?? []) {
          const tokens = modelDetailTokens(item)
          const key = `${group.providerId}:${item.name}`
          const existing = byKey.get(key)
          if (existing) {
            existing.tokens += tokens
            existing.cost += item.cost
            existing.count += item.count
          } else {
            byKey.set(key, {
              model: item.name,
              providerId: group.providerId,
              providerName: group.name,
              tokens,
              cost: item.cost,
              count: item.count,
            })
          }
          totalCost += item.cost
          totalTokens += tokens
        }
      }
    }
  }

  return finalizeModelRows(byKey, totalCost, totalTokens)
}

function aggregateModelsForCurrentMonth(
  groups: readonly ProviderGroup[],
  currentMonthKey: string,
  monthStartDay: string,
  todayKey: string,
): ModelSpendRow[] {
  const byKey = new Map<string, { model: string; providerId: string; providerName: string; tokens: number; cost: number; count: number }>()
  let totalCost = 0
  let totalTokens = 0

  for (const group of groups) {
    for (const account of group.usageAccounts) {
      const table = account.table
      if (!table) continue
      const monthRow = table.monthly.find(row => row.label === currentMonthKey)
      const rows = monthRow
        ? [monthRow]
        : table.monthly.length === 0
          ? table.daily.filter(row => row.label >= monthStartDay && row.label <= todayKey)
          : []
      for (const row of rows) {
        for (const item of row.breakdown ?? []) {
          const tokens = modelDetailTokens(item)
          const key = `${group.providerId}:${item.name}`
          const existing = byKey.get(key)
          if (existing) {
            existing.tokens += tokens
            existing.cost += item.cost
            existing.count += item.count
          } else {
            byKey.set(key, {
              model: item.name,
              providerId: group.providerId,
              providerName: group.name,
              tokens,
              cost: item.cost,
              count: item.count,
            })
          }
          totalCost += item.cost
          totalTokens += tokens
        }
      }
    }
  }

  return finalizeModelRows(byKey, totalCost, totalTokens)
}

function aggregateHistoryDays(
  groups: readonly ProviderGroup[],
  minDay: string,
  maxDay: string,
): HistoryDayRow[] {
  const byDay = new Map<string, { tokens: number; cacheSavings: number; cost: number; count: number; models: Map<string, number> }>()
  for (const group of groups) {
    for (const account of group.usageAccounts) {
      for (const row of account.table?.daily ?? []) {
        if (!row.label || row.label < minDay || row.label > maxDay) continue
        let bucket = byDay.get(row.label)
        if (!bucket) {
          bucket = { tokens: 0, cacheSavings: 0, cost: 0, count: 0, models: new Map() }
          byDay.set(row.label, bucket)
        }
        bucket.tokens += row.total
        bucket.cacheSavings += row.cacheSavings
        bucket.cost += row.cost
        bucket.count += row.count
        for (const m of row.breakdown ?? []) {
          const tokens = modelDetailTokens(m)
          bucket.models.set(m.name, (bucket.models.get(m.name) ?? 0) + (m.cost || tokens))
        }
      }
    }
  }
  return [...byDay.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .slice(0, 30)
    .map(([label, bucket]) => ({
      label,
      tokens: bucket.tokens,
      cacheSavings: bucket.cacheSavings,
      cost: bucket.cost,
      count: bucket.count,
      topModels: [...bucket.models.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([name]) => name),
    }))
}

export function buildDesktopViewModel(
  snapshot: WebSnapshot,
  config: Config,
  now: number,
): DesktopViewModel {
  const groups = groupByProvider(snapshot)
  const overview = providerOverviewMetrics(groups, snapshot, config, now)
  const activeTimeoutMin = config.tray.activeTimeoutMin

  const providers: ProviderDetailModel[] = groups.map((group, index) => {
    const metric = overview.providers[index]!
    const dash = aggregateDashboardData(group.usageAccounts.map(a => a.dashboard))
    const accounts: AccountDetailModel[] = group.accounts.map(account => {
      const quotas = accountQuotas(account)
      return {
        account,
        identity: accountIdentity(account, config.privacyMode),
        plan: account.plan ?? null,
        active: isActive(account, activeTimeoutMin, now),
        fresh: freshness(account, snapshot, now),
        quotas,
        todayTokens: account.dashboard?.today.tokens ?? 0,
        todayCost: account.dashboard?.today.cost ?? 0,
        weekTokens: account.dashboard?.week.tokens ?? 0,
        weekCost: account.dashboard?.week.cost ?? 0,
        monthTokens: account.dashboard?.month.tokens ?? 0,
        monthCost: account.dashboard?.month.cost ?? 0,
        error: account.billing?.error ?? null,
      }
    })
    const allQuotas = accounts.flatMap(a => a.quotas)
    return {
      group,
      metric,
      accounts,
      quotas: allQuotas,
      todayTokens: dash?.today.tokens ?? 0,
      todayCost: dash?.today.cost ?? 0,
      weekTokens: dash?.week.tokens ?? 0,
      weekCost: dash?.week.cost ?? 0,
      monthTokens: dash?.month.tokens ?? 0,
      monthCost: dash?.month.cost ?? 0,
      cacheSavingsMonth: dash?.month.cacheSavings ?? 0,
      cachedPctToday: dash ? cachedTokenPercentage(dash.today) : 0,
      series: dash?.series ?? [],
      viaCliProxy: groupUsesCliProxy(group),
    }
  })

  // Collect tightest bounded limits across all providers for Overview glance.
  const limitCandidates: TightLimitItem[] = []
  for (const p of providers) {
    const multi = p.accounts.length > 1
    for (const acc of p.accounts) {
      for (const q of acc.quotas) {
        if (!q.bounded || q.remaining === null) continue
        const usedPct = usageFromHeadroom(q.remaining) ?? (100 - q.remaining)
        limitCandidates.push({
          providerId: p.group.providerId,
          providerName: p.group.name,
          accountLabel: multi ? acc.identity : null,
          quotaLabel: q.label,
          usedPct,
          remainingPct: q.remaining,
          resetsAt: q.resetsAt,
          resetText: resetLabel(q.resetsAt, now),
          sev: severity(q.remaining),
        })
      }
    }
  }
  limitCandidates.sort((a, b) => a.remainingPct - b.remainingPct || (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity))
  // Pick at most one tightest limit per provider for the top-3 summary.
  const seenProvider = new Set<string>()
  const tightestLimits: TightLimitItem[] = []
  for (const item of limitCandidates) {
    if (seenProvider.has(item.providerId)) continue
    seenProvider.add(item.providerId)
    tightestLimits.push(item)
    if (tightestLimits.length >= 3) break
  }

  const cacheSavingsMonth = providers.reduce((sum, p) => sum + p.cacheSavingsMonth, 0)
  const tz = resolveTimezone(snapshot.tz)
  const todayKey = dayKey(now, tz)
  const sevenDayStart = shiftCalendarDay(todayKey, -6)
  const thirtyDayStart = shiftCalendarDay(todayKey, -29)
  const weekStartDay = dayKey(startOfWeek(now, tz), tz)
  const monthStartDay = dayKey(startOfMonth(now, tz), tz)
  const currentMonthKey = monthKey(now, tz)
  const todayModels = aggregateModelsByDayBounds(groups, todayKey, todayKey)

  return {
    today: overview.today,
    week: overview.week,
    month: overview.month,
    totals: overview.today,
    cacheSavingsMonth,
    series: overview.series,
    providers,
    tightestLimits,
    activeProviderCount: providers.filter(p => p.metric.active).length,
    totalAccountCount: providers.reduce((sum, p) => sum + p.accounts.length, 0),
    modelsByRange: {
      today: todayModels,
      week: aggregateModelsByDayBounds(groups, sevenDayStart, todayKey),
      month: aggregateModelsByDayBounds(groups, thirtyDayStart, todayKey),
    },
    modelsByCalendarRange: {
      today: todayModels,
      week: aggregateModelsByDayBounds(groups, weekStartDay, todayKey),
      month: aggregateModelsForCurrentMonth(groups, currentMonthKey, monthStartDay, todayKey),
    },
    historyDays: aggregateHistoryDays(groups, thirtyDayStart, todayKey),
  }
}
