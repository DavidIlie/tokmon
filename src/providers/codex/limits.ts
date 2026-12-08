import type { Metric } from '../types'
import { numberValue, percentMetric } from '../_shared/metric'
import { epochMilliseconds, msToIso } from '../_shared/time'

// Codex reports one allowance in three shapes that share a model:
// - `account/rateLimits/read` from the CLI app-server (camelCase, epoch seconds),
// - `rate_limits` snapshots the CLI writes into rollout logs (the same in snake_case),
// - the `wham/usage` response (`rate_limit.primary_window`, `limit_window_seconds`).
// Each is normalised to CodexLimits, then mapped to metrics once.

export interface CodexWindow {
  usedPercent: number
  resetMs: number | null
  minutes?: number
}

export interface CodexNamedLimit {
  name: string
  primary?: CodexWindow
  secondary?: CodexWindow
}

export interface CodexLimits {
  planType?: string
  primary?: CodexWindow
  secondary?: CodexWindow
  credits?: { balance?: number; unlimited?: boolean }
  /** Workspace spend control (monthly credit pool), as a percentage used. */
  individual?: CodexWindow
  additional: CodexNamedLimit[]
  resetCredits?: number
}

const SESSION_MAX_MINUTES = 6 * 24 * 60
const MONTH_MINUTES = 28 * 24 * 60

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function obj(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined
}

// Zero or negative epochs mean "no reset scheduled" (an untouched window), not 1970.
function resetMs(window: Record<string, any>, now: number): number | null {
  for (const key of ['resetsAt', 'resets_at', 'reset_at', 'resetAt']) {
    const raw = window[key]
    const n = numberValue(raw)
    if (n !== undefined) return n > 0 ? epochMilliseconds(n) : null
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  const after = numberValue(window.reset_after_seconds ?? window.resetAfterSeconds)
  return after !== undefined && after >= 0 ? now + after * 1000 : null
}

function windowMinutes(window: Record<string, any>): number | undefined {
  const minutes = numberValue(window.windowDurationMins ?? window.window_minutes ?? window.limit_window_minutes ?? window.period_minutes)
  if (minutes !== undefined && minutes > 0) return minutes
  const seconds = numberValue(window.limit_window_seconds ?? window.window_seconds ?? window.period_seconds)
  return seconds !== undefined && seconds > 0 ? seconds / 60 : undefined
}

export function readCodexWindow(raw: unknown, now = Date.now(), fallbackUsed?: number): CodexWindow | undefined {
  const window = obj(raw)
  if (!window) return undefined
  const used = numberValue(window.usedPercent ?? window.used_percent ?? window.percent_used) ?? fallbackUsed
  if (used === undefined) return undefined
  const minutes = windowMinutes(window)
  return { usedPercent: used, resetMs: resetMs(window, now), ...(minutes !== undefined ? { minutes } : {}) }
}

function readIndividual(raw: unknown, now: number): CodexWindow | undefined {
  const limit = obj(raw)
  if (!limit) return undefined
  const remaining = numberValue(limit.remainingPercent ?? limit.remaining_percent)
  const cap = numberValue(limit.limit)
  const spent = numberValue(limit.used)
  const used = remaining !== undefined ? 100 - remaining
    : cap !== undefined && cap > 0 && spent !== undefined ? spent / cap * 100
    : undefined
  if (used === undefined) return undefined
  return { usedPercent: used, resetMs: resetMs(limit, now) }
}

function readCredits(raw: unknown): CodexLimits['credits'] {
  const credits = obj(raw)
  if (!credits) return undefined
  return { balance: numberValue(credits.balance), unlimited: credits.unlimited === true }
}

function resetCreditCount(raw: unknown): number | undefined {
  const summary = obj(raw)
  const count = numberValue(summary?.availableCount ?? summary?.available_count ?? summary?.available)
  return count !== undefined && count >= 0 ? count : undefined
}

/** One snapshot in the app-server or rollout shape (`primary`, `secondary`, `credits`, ...). */
function snapshotLimits(snapshot: Record<string, any>, now: number): Omit<CodexLimits, 'additional' | 'resetCredits'> {
  return {
    planType: str(snapshot.planType ?? snapshot.plan_type),
    primary: readCodexWindow(snapshot.primary, now),
    secondary: readCodexWindow(snapshot.secondary, now),
    credits: readCredits(snapshot.credits),
    individual: readIndividual(snapshot.individualLimit ?? snapshot.individual_limit, now),
  }
}

function limitId(snapshot: Record<string, any>): string | undefined {
  return str(snapshot.limitId ?? snapshot.limit_id)
}

function isMainLimit(snapshot: Record<string, any>): boolean {
  const id = limitId(snapshot)
  // Older CLIs omit limit ids entirely.
  return id === undefined || id === 'codex'
}

/** `account/rateLimits/read`: prefer the multi-bucket view, whose `codex` entry is the main allowance. */
export function limitsFromAppServer(response: Record<string, any>, now = Date.now()): CodexLimits {
  const byId = obj(response.rateLimitsByLimitId) ?? {}
  const legacy = obj(response.rateLimits)
  const main = obj(byId.codex) ?? (legacy && isMainLimit(legacy) ? legacy : undefined)
  const additional: CodexNamedLimit[] = []
  for (const [id, raw] of Object.entries(byId)) {
    const snapshot = obj(raw)
    if (!snapshot || id === 'codex') continue
    const name = str(snapshot.limitName) ?? id
    const primary = readCodexWindow(snapshot.primary, now)
    const secondary = readCodexWindow(snapshot.secondary, now)
    if (primary || secondary) additional.push({ name, primary, secondary })
  }
  return {
    ...(main ? snapshotLimits(main, now) : {}),
    additional,
    resetCredits: resetCreditCount(response.rateLimitResetCredits),
  }
}

/** Rollout `rate_limits` snapshots, the newest per limit id. */
export function limitsFromRollout(byLimitId: Map<string, Record<string, any>>, now = Date.now()): CodexLimits | null {
  const main = byLimitId.get('codex') ?? byLimitId.get('')
  if (!main) return null
  const additional: CodexNamedLimit[] = []
  for (const [id, snapshot] of byLimitId) {
    if (id === 'codex' || id === '') continue
    const primary = readCodexWindow(snapshot.primary, now)
    const secondary = readCodexWindow(snapshot.secondary, now)
    if (primary || secondary) additional.push({ name: str(snapshot.limit_name) ?? id, primary, secondary })
  }
  return {
    ...snapshotLimits(main, now),
    additional,
    resetCredits: resetCreditCount(main.rate_limit_reset_credits ?? main.rateLimitResetCredits),
  }
}

export function rolloutLimitId(snapshot: Record<string, any>): string {
  return limitId(snapshot) ?? ''
}

/** `wham/usage` (directly or through a configured quota source). */
export function limitsFromWham(
  data: Record<string, any>,
  headerPct?: (name: string) => number | undefined,
  now = Date.now(),
): CodexLimits {
  const rl = obj(data.rate_limit) ?? data
  const primaryRaw = obj(rl.primary_window ?? rl.primary)
  const secondaryRaw = obj(rl.secondary_window ?? rl.secondary)
  // A header can fill a missing percentage on a real window, but it must never
  // manufacture a bounded quota from an absent one (unlimited plans send zero headers).
  const primary = readCodexWindow(primaryRaw, now, primaryRaw ? headerPct?.('x-codex-primary-used-percent') : undefined)
  const secondary = readCodexWindow(secondaryRaw, now, secondaryRaw ? headerPct?.('x-codex-secondary-used-percent') : undefined)

  const rawAdditional = rl.additional_rate_limits ?? data.additional_rate_limits ?? rl.additionalRateLimits ?? rl.additional
  const items: unknown[] = Array.isArray(rawAdditional) ? rawAdditional : obj(rawAdditional) ? Object.values(rawAdditional) : []
  const additional: CodexNamedLimit[] = []
  for (const raw of items) {
    const item = obj(raw)
    if (!item) continue
    const name = str(item.limit_name) ?? str(item.metered_feature) ?? str(item.name) ?? str(item.feature)
    if (!name) continue
    // Current responses nest windows like the main limit; early ones were flat.
    const nested = obj(item.rate_limit)
    const itemPrimary = nested ? readCodexWindow(nested.primary_window ?? nested.primary, now) : readCodexWindow(item, now)
    const itemSecondary = nested ? readCodexWindow(nested.secondary_window ?? nested.secondary, now) : undefined
    if (itemPrimary || itemSecondary) additional.push({ name, primary: itemPrimary, secondary: itemSecondary })
  }

  // Credit-pool precedence follows CodexBar: response root, then rate_limit, then spend_control.
  const individual = readIndividual(data.individual_limit ?? data.individualLimit, now)
    ?? readIndividual(rl.individual_limit ?? rl.individualLimit, now)
    ?? readIndividual(obj(data.spend_control ?? data.spendControl)?.individual_limit
      ?? obj(data.spend_control ?? data.spendControl)?.individualLimit, now)

  const credits = readCredits(data.credits) ?? (numberValue(data.credit_balance) !== undefined ? { balance: numberValue(data.credit_balance) } : undefined)
  return {
    planType: str(data.plan_type ?? data.planType),
    primary,
    secondary,
    credits,
    individual,
    additional,
    resetCredits: resetCreditCount(data.rate_limit_reset_credits),
  }
}

type Kind = 'session' | 'weekly' | 'monthly'

function kindFor(window: CodexWindow, fallback: Kind): Kind {
  if (window.minutes === undefined) return fallback
  if (window.minutes >= MONTH_MINUTES) return 'monthly'
  if (window.minutes >= SESSION_MAX_MINUTES) return 'weekly'
  return 'session'
}

// A just-started window can report 1% from rounding; and a snapshot whose
// reset has passed describes an allowance that has since refilled.
function effectiveUsed(window: CodexWindow, now: number): { used: number; resetsAt: string | null } {
  if (window.resetMs !== null && window.resetMs <= now) return { used: 0, resetsAt: null }
  let used = Math.max(0, window.usedPercent)
  if (window.minutes && window.resetMs !== null) {
    const elapsedMs = window.minutes * 60_000 - Math.max(0, window.resetMs - now)
    if (elapsedMs <= 60_000 && used <= 1) used = 0
  }
  return { used, resetsAt: window.resetMs === null ? null : msToIso(window.resetMs) }
}

const KIND_LABEL: Record<Kind, string> = { session: 'Session', weekly: 'Weekly', monthly: 'Monthly' }

function namedLabel(name: string, kind: Kind): string {
  const lower = name.toLowerCase()
  // Keep the labels earlier releases used for GPT-5.3-Codex-Spark.
  const base = lower.includes('spark') ? 'Spark' : name
  return kind === 'session' ? base : `${base} ${KIND_LABEL[kind]}`
}

export function codexLimitMetrics(limits: CodexLimits, now = Date.now()): Metric[] {
  const metrics: Metric[] = []
  // primary/secondary are positions; durations say what they are. Free and Go
  // plans meter a monthly allowance in the primary slot.
  const monthlyPlan = limits.planType === 'free' || limits.planType === 'go'
  let primaryKind = limits.primary ? kindFor(limits.primary, monthlyPlan ? 'monthly' : 'session') : undefined
  let secondaryKind = limits.secondary ? kindFor(limits.secondary, 'weekly') : undefined
  if (primaryKind && primaryKind === secondaryKind) {
    primaryKind = monthlyPlan ? 'monthly' : 'session'
    secondaryKind = 'weekly'
  }
  const windows: [CodexWindow, Kind][] = []
  if (limits.primary && primaryKind) windows.push([limits.primary, primaryKind])
  if (limits.secondary && secondaryKind) windows.push([limits.secondary, secondaryKind])
  const order: Kind[] = ['session', 'weekly', 'monthly']
  windows.sort((a, b) => order.indexOf(a[1]) - order.indexOf(b[1]))
  windows.forEach(([window, kind], index) => {
    const { used, resetsAt } = effectiveUsed(window, now)
    const metric = percentMetric(KIND_LABEL[kind], used, resetsAt, index === 0 ? true : undefined)
    metrics.push(kind === 'monthly' ? { ...metric, role: 'other' } : metric)
  })

  if (limits.individual) {
    const { used, resetsAt } = effectiveUsed(limits.individual, now)
    metrics.push({ ...percentMetric('Credit limit', Math.min(100, used), resetsAt), key: 'credit_limit', role: 'other' })
  }

  const seen = new Set(metrics.map(m => m.label))
  for (const limit of limits.additional) {
    const slots: [CodexWindow | undefined, Kind][] = [[limit.primary, 'session'], [limit.secondary, 'weekly']]
    for (const [window, fallback] of slots) {
      if (!window) continue
      const label = namedLabel(limit.name, kindFor(window, fallback))
      if (seen.has(label)) continue
      seen.add(label)
      const { used, resetsAt } = effectiveUsed(window, now)
      metrics.push(percentMetric(label, used, resetsAt))
    }
  }

  const balance = limits.credits?.balance
  if (!limits.credits?.unlimited && balance !== undefined && balance >= 0) {
    metrics.push({ key: 'credits', role: 'unbounded', label: 'Credits', used: balance, limit: null, format: { kind: 'count', suffix: 'available' } })
  }
  if (limits.resetCredits !== undefined) {
    metrics.push({ label: 'Resets', used: limits.resetCredits, limit: null, format: { kind: 'count', suffix: 'available' } })
  }
  return metrics
}

/** Percent-bearing quota windows only; credits alone do not make a usable reading. */
export function hasQuotaWindows(metrics: Metric[]): boolean {
  return metrics.some(m => m.format.kind === 'percent')
}

export function codexPlanLabel(planType: unknown): string | null {
  const raw = str(planType)
  if (!raw) return null
  const p = raw.toLowerCase()
  if (p === 'prolite' || p === 'pro_lite' || p === 'pro-lite') return 'Pro 5x'
  if (p === 'pro') return 'Pro 20x'
  if (p === 'k12') return 'K12'
  return raw.split(/[_\s-]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')
}
