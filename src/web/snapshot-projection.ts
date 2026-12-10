import type { BillingResult } from '../providers/types'
import type { DashboardData, TableData, TableRow } from '../types'
import type { WebAccount, WebSnapshot } from './contract'

const MAX_DESKTOP_DASHBOARD_SERIES = 30

const SENTINEL_TABLE_ROW: TableRow = {
  label: '',
  models: [],
  input: 0,
  output: 0,
  cacheCreate: 0,
  cacheRead: 0,
  cacheSavings: 0,
  total: 0,
  cost: 0,
  count: 0,
  breakdown: [],
}

const EMPTY_ROWS: TableRow[] = []
const SENTINEL_ROWS: TableRow[] = [SENTINEL_TABLE_ROW]

/**
 * Eight stable `TableData` sentinels indexed by the 3-bit presence mask
 * `(hasDaily | hasWeekly << 1 | hasMonthly << 2)`. Memoizing per boolean triple
 * keeps `table` referentially identical across 5-minute table refreshes so the
 * delta encoder emits zero table upserts once history presence is unchanged.
 */
const SENTINEL_TABLES: readonly TableData[] = Array.from({ length: 8 }, (_, mask) => ({
  daily: (mask & 1) !== 0 ? SENTINEL_ROWS : EMPTY_ROWS,
  weekly: (mask & 2) !== 0 ? SENTINEL_ROWS : EMPTY_ROWS,
  monthly: (mask & 4) !== 0 ? SENTINEL_ROWS : EMPTY_ROWS,
}))

const projectedSnapshots = new WeakMap<WebSnapshot, WebSnapshot>()
const projectedDashboards = new WeakMap<DashboardData, DashboardData>()
const projectedBillingWithQuotas = new WeakMap<BillingResult, BillingResult>()
const projectedBillingWithoutQuotas = new WeakMap<BillingResult, BillingResult>()

export function hasAccountTableHistory(account: Pick<WebAccount, 'table'>): boolean {
  const table = account.table
  return table !== null && (table.daily.length > 0 || table.weekly.length > 0 || table.monthly.length > 0)
}

function projectTable(table: TableData | null): TableData | null {
  if (table === null) return null
  const mask = (table.daily.length > 0 ? 1 : 0)
    | (table.weekly.length > 0 ? 2 : 0)
    | (table.monthly.length > 0 ? 4 : 0)
  return SENTINEL_TABLES[mask]!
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

function projectAccountForDesktop(account: WebAccount): WebAccount {
  const table = projectTable(account.table)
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
 * Strip web-only heavy fields (full history tables, billing activity/modelSpend,
 * redundant raw metrics when canonical `quotas` are present, oversized sparklines,
 * and Claude peak status) for desktop surfaces. Results are WeakMap-cached per
 * snapshot and section so N desktop subscribers share one projection and delta
 * encoders preserve O(1) reference equality.
 */
export function projectSnapshotForDesktop(snapshot: WebSnapshot): WebSnapshot {
  const cached = projectedSnapshots.get(snapshot)
  if (cached) return cached

  let accountsChanged = false
  const accounts = snapshot.accounts.map((account) => {
    const projected = projectAccountForDesktop(account)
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
