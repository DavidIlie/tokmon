import type { Account, BillingResult, Metric } from '../types'
import { identityFields } from '../_shared/identity'
import { dollars, finite, numberValue, percentMetric } from '../_shared/metric'
import { msToIso, timestampMs } from '../_shared/time'
import { cursorActivity } from './activity'
import { dashboardRpc, isAuthFailure } from './api'
import {
  cursorStateDb,
  detectCursor,
  expiredMessage,
  jwtClaims,
  readStateValue,
  resolveCursorCredential,
} from './auth'
import { cursorModelSpend } from './composer'

export { cursorStateDb, detectCursor }

/** GetCurrentPeriodUsageResponse (aiserver.v1, Connect JSON; int64 fields arrive as strings). */
export interface PlanUsage {
  totalSpend?: number
  includedSpend?: number
  bonusSpend?: number
  remaining?: number
  limit?: number
  autoSpend?: number
  apiSpend?: number
  autoLimit?: number
  apiLimit?: number
  totalPercentUsed?: number
  autoPercentUsed?: number
  apiPercentUsed?: number
}
export interface SpendLimitUsage {
  limitType?: string
  totalSpend?: number
  individualLimit?: number
  individualRemaining?: number
  individualUsed?: number
  pooledLimit?: number
  pooledRemaining?: number
  pooledUsed?: number
  /** Enterprise/team-member personal cap (cents). */
  overallLimit?: number
  overallUsed?: number
  overallRemaining?: number
}
export interface UsageResponse {
  billingCycleStart?: string | number
  billingCycleEnd?: string | number
  planUsage?: PlanUsage
  spendLimitUsage?: SpendLimitUsage
  enabled?: boolean
  displayMessage?: string
}
export interface PlanInfoResponse {
  planInfo?: { planName?: string; includedAmountCents?: number; price?: string; billingCycleEnd?: string | number }
}
/** GetHardLimitResponse: `hardLimit` is whole dollars; 2147483647 means unlimited. */
export interface HardLimitResponse {
  hardLimit?: number
  noUsageBasedAllowed?: boolean
  onDemandSpendDisabledByOrganization?: boolean
}
export interface CreditGrantsResponse {
  hasCreditGrants?: boolean
  creditBalanceCents?: string | number
  totalCents?: string | number
  usedCents?: string | number
}
/** GetSandUsageStatusResponse: Grok Bot / unified weekly allowance. */
export interface SandUsageResponse {
  currentPeriodStart?: string
  nextResetTimestampUtc?: string
  usagePercent?: number
  includedLimitZero?: boolean
  hasAvailableUsage?: boolean
  hasNonZeroIncludedLimit?: boolean
  sandTrialExpiresAt?: string
  /** X Subscription accounts share this weekly pool across Cursor and Grok products. */
  isUnified?: boolean
}

export interface CursorBillingInputs {
  usage: UsageResponse
  planInfo?: PlanInfoResponse | null
  hardLimit?: HardLimitResponse | null
  credits?: CreditGrantsResponse | null
  sand?: SandUsageResponse | null
  membership?: string | null
  now?: number
}

const UNLIMITED_HARD_LIMIT = 2147483647
const WEEK_MS = 7 * 86_400_000

const PLAN_NAMES: Record<string, string> = {
  enterprise: 'Enterprise',
  express: 'Start',
  free: 'Free',
  free_trial: 'Pro Trial',
  hobby: 'Hobby',
  pro: 'Pro',
  pro_student: 'Pro',
  pro_plus: 'Pro+',
  team: 'Team',
  ultra: 'Ultra',
}

export function formatMembership(type: string | null | undefined): string | null {
  const raw = type?.trim()
  if (!raw) return null
  const known = PLAN_NAMES[raw.toLowerCase()]
  if (known) return known
  return raw.replace(/^unified_/i, '').split(/[_\s]+/).filter(Boolean)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') || raw
}

const positive = (v: unknown): number | undefined => {
  const n = numberValue(v)
  return n !== undefined && n > 0 ? n : undefined
}

function dollarsMetric(label: string, usedCents: number, limitCents: number | null, extra: Partial<Metric> = {}): Metric {
  return {
    label,
    used: dollars(Math.max(0, usedCents)),
    limit: limitCents === null ? null : dollars(limitCents),
    format: { kind: 'dollars' },
    ...extra,
  }
}

/** Grok Bot included or unexpired-trial allowance; a trial expiry is not a recurring reset. */
export function sandWindow(sand: SandUsageResponse | null | undefined, now: number): { usedPct: number; resetsAtMs: number | null } | null {
  if (!sand) return null
  const usedPct = numberValue(sand.usagePercent)
  if (usedPct === undefined) return null
  const hasLimit = typeof sand.includedLimitZero === 'boolean' ? !sand.includedLimitZero : sand.hasNonZeroIncludedLimit
  const trialEnd = timestampMs(sand.sandTrialExpiresAt)
  const hasTrial = hasLimit !== true && trialEnd !== null && trialEnd > now
  if (hasLimit !== true && !hasTrial) return null
  const reset = hasTrial ? null : timestampMs(sand.nextResetTimestampUtc)
  return { usedPct, resetsAtMs: reset !== null && reset > now ? reset : null }
}

type OnDemand =
  | { kind: 'fixed'; limitCents: number }
  | { kind: 'pooled'; usedCents: number; limitCents: number }
  | { kind: 'unlimited' | 'disabled' | 'unavailable' }

/** Mirrors cursor-agent's `/usage` on-demand resolution (src/usage/usage-data.ts). */
export function resolveOnDemand(su: SpendLimitUsage, hard: HardLimitResponse | null | undefined): OnDemand {
  const individualLimit = numberValue(su.individualLimit)
  const individual: OnDemand | undefined = individualLimit === undefined
    ? undefined
    : individualLimit > 0 ? { kind: 'fixed', limitCents: individualLimit } : { kind: 'disabled' }
  const hardLimit = numberValue(hard?.hardLimit)
  const blocked = hard?.noUsageBasedAllowed === true || hard?.onDemandSpendDisabledByOrganization === true
  if (String(su.limitType ?? '').toLowerCase() === 'team') {
    if (individual) return individual
    const pooledLimit = numberValue(su.pooledLimit) ?? 0
    if (pooledLimit > 0) {
      const pooledUsed = numberValue(su.pooledUsed)
        ?? (numberValue(su.pooledRemaining) !== undefined ? pooledLimit - numberValue(su.pooledRemaining)! : 0)
      return { kind: 'pooled', usedCents: pooledUsed, limitCents: pooledLimit }
    }
    if (hard) return blocked || (hardLimit ?? 0) <= 0 ? { kind: 'disabled' } : { kind: 'unlimited' }
    return { kind: 'unavailable' }
  }
  if (!hard) return individual ?? { kind: 'unavailable' }
  if (blocked) return { kind: 'disabled' }
  if (hardLimit !== undefined && hardLimit >= UNLIMITED_HARD_LIMIT) return { kind: 'unlimited' }
  if (hardLimit !== undefined && hardLimit > 0) return { kind: 'fixed', limitCents: hardLimit * 100 }
  return { kind: 'disabled' }
}

function onDemandMetric(su: SpendLimitUsage, hard: HardLimitResponse | null | undefined): Metric | null {
  const state = resolveOnDemand(su, hard)
  if (state.kind === 'pooled') return dollarsMetric('On-demand', state.usedCents, state.limitCents)
  const individualUsed = numberValue(su.individualUsed)
  const usedCents = individualUsed
    ?? (numberValue(su.individualLimit) !== undefined && numberValue(su.individualRemaining) !== undefined
      ? numberValue(su.individualLimit)! - numberValue(su.individualRemaining)!
      : numberValue(su.totalSpend) ?? 0)
  if (state.kind === 'fixed') return dollarsMetric('On-demand', usedCents, state.limitCents)
  return usedCents > 0 ? dollarsMetric('On-demand', usedCents, null) : null
}

function creditsMetric(credits: CreditGrantsResponse | null | undefined): Metric | null {
  if (!credits) return null
  const total = credits.hasCreditGrants === true ? numberValue(credits.totalCents) ?? 0 : 0
  const used = credits.hasCreditGrants === true ? numberValue(credits.usedCents) ?? 0 : 0
  const grantRemaining = total > 0 ? Math.max(0, total - used) : 0
  // creditBalanceCents may restate the grant remainder or carry prepaid top-ups;
  // taking the larger never double-counts and never under-reports either one.
  const balance = Math.max(0, numberValue(credits.creditBalanceCents) ?? 0)
  const available = Math.max(grantRemaining, balance)
  if (available <= 0) return null
  return dollarsMetric('Credits', available, null)
}

export function buildCursorBilling(input: CursorBillingInputs): Pick<BillingResult, 'plan' | 'metrics' | 'error'> {
  const now = input.now ?? Date.now()
  const { usage } = input
  const info = input.planInfo?.planInfo
  const planName = info?.planName?.trim() || formatMembership(input.membership)
  const price = info?.price?.trim()
  const plan = planName ? (price ? `${planName} · ${price}` : planName) : null

  // An "untouched" cycle reports 0 (epoch); fall back to the plan's cycle end like cursor-agent.
  const endMs = timestampMs(usage.billingCycleEnd) ?? timestampMs(info?.billingCycleEnd)
  const resets = endMs === null ? null : msToIso(endMs)

  const pu = usage.planUsage
  const su = usage.spendLimitUsage
  const metrics: Metric[] = []

  const weekly = sandWindow(input.sand, now)
  const unified = input.sand?.isUnified === true || /^unified_/i.test(input.membership ?? '')
  // Unified (X Subscription) accounts draw on one shared weekly pool; the monthly
  // Auto/API breakdown no longer applies to them (CodexBar does the same).
  const sharedWeekly = unified && weekly !== null && weekly.resetsAtMs !== null && weekly.resetsAtMs - now <= WEEK_MS + 3_600_000

  if (sharedWeekly) {
    metrics.push({ ...percentMetric('Weekly', weekly!.usedPct, msToIso(weekly!.resetsAtMs!), true), key: 'cursor_weekly', role: 'weekly' })
  } else if (pu) {
    const limit = numberValue(pu.limit)
    const remaining = numberValue(pu.remaining)
    const included = numberValue(pu.includedSpend)
    const total = numberValue(pu.totalSpend)
    const fromRemaining = limit !== undefined && remaining !== undefined ? limit - remaining : undefined
    const spentCents = total ?? included ?? fromRemaining
    // Dashboard percentages include bonus usage; cursor-agent derives the fallback from includedSpend.
    const basis = included ?? total ?? fromRemaining
    const computed = limit !== undefined && limit > 0 && basis !== undefined ? (basis / limit) * 100 : undefined
    const totalPercent = numberValue(pu.totalPercentUsed) ?? computed
    const planLower = (planName ?? '').toLowerCase()
    const isTeam = planLower === 'team' || String(su?.limitType ?? '').toLowerCase() === 'team' || (numberValue(su?.pooledLimit) ?? 0) > 0

    if (isTeam && limit !== undefined && limit > 0 && spentCents !== undefined) {
      metrics.push(dollarsMetric('Usage', spentCents, limit, { resetsAt: resets, primary: true }))
    } else if (totalPercent !== undefined) {
      metrics.push(percentMetric('Usage', totalPercent, resets, true))
      if (limit !== undefined && limit > 0 && spentCents !== undefined) metrics.push(dollarsMetric('Spend', spentCents, limit))
    }
    const auto = numberValue(pu.autoPercentUsed)
    if (auto !== undefined) metrics.push({ label: 'Auto', used: auto, limit: 100, format: { kind: 'percent' }, resetsAt: resets })
    const api = numberValue(pu.apiPercentUsed)
    if (api !== undefined) metrics.push({ label: 'API', used: api, limit: 100, format: { kind: 'percent' }, resetsAt: resets })
  }

  // Enterprise members get no planUsage block; their personal cap is the headline.
  if (!metrics.some(m => m.primary) && su) {
    const overallLimit = positive(su.overallLimit)
    if (overallLimit !== undefined) {
      const used = numberValue(su.overallUsed)
        ?? (numberValue(su.overallRemaining) !== undefined ? overallLimit - numberValue(su.overallRemaining)! : 0)
      metrics.unshift(dollarsMetric('Usage', used, overallLimit, { resetsAt: resets, primary: true }))
    }
  }

  if (weekly && !sharedWeekly) {
    metrics.push({
      ...percentMetric('Grok Bot', weekly.usedPct, weekly.resetsAtMs === null ? null : msToIso(weekly.resetsAtMs)),
      key: 'cursor_grok_bot',
      role: 'other',
    })
  }

  if (su) {
    const od = onDemandMetric(su, input.hardLimit)
    if (od) metrics.push(od)
  }

  // Credits render after the plan metrics so the primary 'Usage' metric stays the headline.
  const credits = creditsMetric(input.credits)
  if (credits) metrics.push(credits)

  if (metrics.length === 0) {
    return { plan, metrics: [], error: usage.enabled === false ? 'No active subscription' : 'No usage data' }
  }
  return { plan, metrics, error: null }
}

export async function cursorBilling(account: Account, tz: string): Promise<BillingResult> {
  const [core, activity, spend] = await Promise.all([
    cursorBillingCore(account),
    cursorActivity(tz, account.homeDir),
    cursorModelSpend(account.homeDir),
  ])
  let merged = activity
  if (spend) {
    const lines = activity?.summary ?? ''
    const spendLabel = `$${Math.round(finite(spend.total))} all-time`
    merged = {
      series: activity?.series ?? [],
      summary: lines ? `${lines} · ${spendLabel}` : spendLabel,
    }
  }
  const modelSpend = spend?.models?.length
    ? spend.models.map(m => ({ name: m.name, usd: finite(m.usd), requests: finite(m.requests) }))
    : null
  return { ...core, activity: merged, modelSpend }
}

async function cursorBillingCore(account: Account): Promise<BillingResult> {
  const db = cursorStateDb(account.homeDir)
  const [cred, membershipRes, emailRes, nameRes] = await Promise.all([
    resolveCursorCredential(account.homeDir),
    readStateValue(db, 'cursorAuth/stripeMembershipType'),
    readStateValue(db, 'cursorAuth/cachedEmail'),
    readStateValue(db, 'cursorAuth/cachedName'),
  ])
  const membership = membershipRes.value ?? null
  const planFallback = formatMembership(membership)
  const tokenEmail = cred.kind === 'ok' ? jwtClaims(cred.credential.token).email ?? undefined : undefined
  const identity = identityFields({ email: emailRes.value ?? tokenEmail, displayName: nameRes.value })

  if (cred.kind !== 'ok') return { plan: planFallback, metrics: [], error: cred.message, ...identity }
  const { token, source } = cred.credential

  // The same trio cursor-agent's `/usage` reads, plus credit grants and the Grok Bot
  // weekly allowance. All are read-only Get RPCs; optional ones never fail the poll.
  const [usage, planInfo, hardLimit, credits, sand] = await Promise.all([
    dashboardRpc<UsageResponse>('GetCurrentPeriodUsage', token),
    dashboardRpc<PlanInfoResponse>('GetPlanInfo', token),
    dashboardRpc<HardLimitResponse>('GetHardLimit', token),
    dashboardRpc<CreditGrantsResponse>('GetCreditGrantsBalance', token),
    dashboardRpc<SandUsageResponse>('GetSandUsageStatus', token, {}, 5_000),
  ])
  if (!usage.ok) {
    const error = isAuthFailure(usage.status) ? expiredMessage(source) : 'Cursor API error'
    return { plan: planFallback, metrics: [], error, ...identity }
  }
  const built = buildCursorBilling({
    usage: usage.data,
    planInfo: planInfo.ok ? planInfo.data : null,
    hardLimit: hardLimit.ok ? hardLimit.data : null,
    credits: credits.ok ? credits.data : null,
    sand: sand.ok ? sand.data : null,
    membership,
  })
  return { ...built, plan: built.plan ?? planFallback, ...identity }
}
