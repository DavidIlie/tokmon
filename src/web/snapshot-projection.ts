import type { BillingResult } from '../providers/types'
import { dayKey, resolveTimezone } from '../tz'
import type { DashboardData, TableData, TableRow } from '../types'
import type { WebAccount, WebSnapshot } from './contract'

const MAX_DESKTOP_DASHBOARD_SERIES = 30
const MAX_DESKTOP_DAILY_ROWS = 30
const MAX_DESKTOP_MONTHLY_ROWS = 6

const EMPTY_ROWS: TableRow[] = []

interface CachedTableProjection {
  readonly cutoffKey: string
  readonly table: TableData
}

const projectedSnapshots = new WeakMap<WebSnapshot, WebSnapshot>()
const projectedTables = new WeakMap<TableData, CachedTableProjection>()
const projectedDashboards = new WeakMap<DashboardData, DashboardData>()
const projectedBillingWithQuotas = new WeakMap<BillingResult, BillingResult>()
const projectedBillingWithoutQuotas = new WeakMap<BillingResult, BillingResult>()

function calendarCutoffs(generatedAt: number, tz: string | undefined): {
  dailyCutoff: string
  monthlyCutoff: string
  cutoffKey: string
} {
  const refTs = Number.isFinite(generatedAt) && generatedAt > 0 ? generatedAt : Date.now()
  const resolvedTz = resolveTimezone(tz)
  const today = dayKey(refTs, resolvedTz)
  const [year, month, day] = today.split('-').map(Number)
  const y = year || 1970
  const m = month || 1
  const d = day || 1
  const dailyCutoff = new Date(Date.UTC(y, m - 1, d - (MAX_DESKTOP_DAILY_ROWS - 1))).toISOString().slice(0, 10)
  const monthlyCutoff = new Date(Date.UTC(y, m - 1 - (MAX_DESKTOP_MONTHLY_ROWS - 1), 1)).toISOString().slice(0, 7)
  return { dailyCutoff, monthlyCutoff, cutoffKey: `${dailyCutoff}|${monthlyCutoff}` }
}

function filterRecentRows(rows: TableRow[], cutoff: string, maxRows: number): TableRow[] {
  if (rows.length === 0) return rows
  let firstRecent = 0
  let needsFilter = false
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i]!.label < cutoff) {
      needsFilter = true
      if (firstRecent === i) firstRecent = i + 1
    }
  }
  if (!needsFilter) {
    return rows.length > maxRows ? rows.slice(-maxRows) : rows
  }
  // Fast path for chronologically sorted rows (the common case): slice from firstRecent.
  let monotonicSuffix = true
  for (let i = firstRecent; i < rows.length; i += 1) {
    if (rows[i]!.label < cutoff) {
      monotonicSuffix = false
      break
    }
  }
  const filtered = monotonicSuffix
    ? rows.slice(firstRecent)
    : rows.filter(row => row.label >= cutoff)
  return filtered.length > maxRows ? filtered.slice(-maxRows) : filtered
}

export function hasAccountTableHistory(account: Pick<WebAccount, 'table'>): boolean {
  const table = account.table
  return table !== null && (table.daily.length > 0 || table.weekly.length > 0 || table.monthly.length > 0)
}

function projectTable(
  table: TableData | null,
  dailyCutoff: string,
  monthlyCutoff: string,
  cutoffKey: string,
): TableData | null {
  if (table === null) return null
  const cached = projectedTables.get(table)
  if (cached && cached.cutoffKey === cutoffKey) return cached.table

  const daily = filterRecentRows(table.daily, dailyCutoff, MAX_DESKTOP_DAILY_ROWS)
  const weekly = table.weekly.length > 0 ? EMPTY_ROWS : table.weekly
  const monthly = filterRecentRows(table.monthly, monthlyCutoff, MAX_DESKTOP_MONTHLY_ROWS)
  if (daily === table.daily && weekly === table.weekly && monthly === table.monthly) {
    projectedTables.set(table, { cutoffKey, table })
    return table
  }

  const projected: TableData = { daily, weekly, monthly }
  projectedTables.set(table, { cutoffKey, table: projected })
  return projected
}

function projectDashboard(dashboard: DashboardData | null): DashboardData | null {
  if (dashboard === null || dashboard.series.length <= MAX_DESKTOP_DASHBOARD_SERIES) return dashboard
  const cached = projectedDashboards.get(dashboard)
  if (cached) return cached
  const projected: DashboardData = {
    ...dashboard,
    series: dashboard.series.slice(-MAX_DESKTOP_DASHBOARD_SERIES),
  }
  projectedDashboards.set(dashboard, projected)
  return projected
}

function projectBilling(billing: BillingResult | null, hasQuotas: boolean): BillingResult | null {
  if (billing === null) return null
  const cache = hasQuotas ? projectedBillingWithQuotas : projectedBillingWithoutQuotas
  const cached = cache.get(billing)
  if (cached) return cached

  const needsStripExtras = 'activity' in billing || 'modelSpend' in billing
  const needsTrimMetrics = hasQuotas && billing.metrics.length > 1
  if (!needsStripExtras && !needsTrimMetrics) {
    cache.set(billing, billing)
    return billing
  }

  const { activity: _activity, modelSpend: _modelSpend, ...rest } = billing
  const projected: BillingResult = {
    ...rest,
    ...(hasQuotas ? { metrics: billing.metrics.length > 0 ? [billing.metrics[0]!] : [] } : {}),
  }
  cache.set(billing, projected)
  return projected
}

function projectAccountForDesktop(
  account: WebAccount,
  dailyCutoff: string,
  monthlyCutoff: string,
  cutoffKey: string,
): WebAccount {
  const table = projectTable(account.table, dailyCutoff, monthlyCutoff, cutoffKey)
  const dashboard = projectDashboard(account.dashboard)
  const billing = projectBilling(account.billing, account.quotas !== undefined)
  if (table === account.table && dashboard === account.dashboard && billing === account.billing) {
    return account
  }
  return {
    ...account,
    dashboard,
    table,
    billing,
  }
}

/**
 * Trim web-only heavy fields (bounding daily tables to the last 30 calendar
 * days with breakdown intact, stripping weekly tables, bounding monthly tables
 * to the last 6 calendar months, stripping billing activity/modelSpend,
 * trimming redundant raw metrics when canonical `quotas` are present, capping
 * sparklines, and dropping Claude peak status) for desktop surfaces. Results
 * are WeakMap-cached per snapshot and section (keyed by cutoff labels) so N
 * desktop subscribers share one projection and delta encoders preserve O(1)
 * reference equality when sections are unchanged.
 */
export function projectSnapshotForDesktop(snapshot: WebSnapshot): WebSnapshot {
  const cached = projectedSnapshots.get(snapshot)
  if (cached) return cached

  const { dailyCutoff, monthlyCutoff, cutoffKey } = calendarCutoffs(snapshot.generatedAt, snapshot.tz)
  let accountsChanged = false
  const accounts = snapshot.accounts.map((account) => {
    const projected = projectAccountForDesktop(account, dailyCutoff, monthlyCutoff, cutoffKey)
    if (projected !== account) accountsChanged = true
    return projected
  })

  const projected: WebSnapshot = !accountsChanged && snapshot.peak === null
    ? snapshot
    : {
        ...snapshot,
        accounts: accountsChanged ? accounts : snapshot.accounts,
        peak: null,
      }

  projectedSnapshots.set(snapshot, projected)
  return projected
}
