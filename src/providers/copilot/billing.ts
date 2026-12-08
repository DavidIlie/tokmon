import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { envDir } from '../../config'
import { readJson } from '../../http'
import type { Account, BillingResult, Metric } from '../types'
import { numberValue, percentMetric } from '../_shared/metric'
import { epochMilliseconds } from '../_shared/time'
import {
  copilotApiOrigin,
  copilotGithubHost,
  copilotHome,
  githubCopilotConfigDir,
  tokenCandidates,
  vscodeUserDir,
  type TokenSource,
} from './auth'

export { ghHostsPath } from './auth'

// Read-only entitlement endpoint that VS Code Copilot Chat, Copilot CLI and the
// editor plugins call to render their own quota UI. Copilot CLI ≥ 1.0 validates
// the response with the schema mirrored by CopilotUsage/QuotaSnapshot below.
const USAGE_PATH = '/copilot_internal/user'
// GitHub accepts any User-Agent here (checked live 2026-12-08), so Tokmon
// identifies itself rather than borrowing an editor's.
const USER_AGENT = 'tokmon'
// Same REST API version VS Code Copilot Chat pins for CopilotUserInfo.
const API_VERSION = '2025-04-01'
/** A stale credential falls through to the next source; cap the round trips. */
const MAX_TOKEN_ATTEMPTS = 3
/** Anything before this is GitHub's "unset" epoch (quota_reset_at: 0). */
const MIN_PLAUSIBLE_RESET_MS = Date.UTC(2020, 0, 1)

interface QuotaSnapshot {
  entitlement?: number | string
  remaining?: number | string
  quota_remaining?: number | string
  percent_remaining?: number | string
  unlimited?: boolean | number | string
  overage_permitted?: boolean | number | string
  overage_count?: number | string
  /** Token-based billing: AI credits (or units of this quota) consumed this cycle. */
  credits_used?: number | string
  has_quota?: boolean
  quota_id?: string
  /** Epoch seconds; 0 when GitHub has not set a per-bucket reset. */
  quota_reset_at?: number | string
  token_based_billing?: boolean
  timestamp_utc?: string
}

export interface CopilotUsage {
  copilot_plan?: string
  access_type_sku?: string
  quota_reset_date?: string
  quota_reset_date_utc?: string
  quota_snapshots?: Record<string, QuotaSnapshot | null | undefined>
  limited_user_reset_date?: string
  limited_user_quotas?: Record<string, number | string | undefined>
  monthly_quotas?: Record<string, number | string | undefined>
  token_based_billing?: boolean
  can_signup_for_limited?: boolean
}

export function copilotStateDirs(homeDir?: string): string[] {
  const home = homeDir ?? homedir()
  const candidates = [
    githubCopilotConfigDir(homeDir),
    copilotHome(homeDir),
    join(vscodeUserDir(homeDir), 'globalStorage', 'github.copilot'),
    join(vscodeUserDir(homeDir), 'globalStorage', 'github.copilot-chat'),
  ]
  if (!homeDir) candidates.push(join(home, '.config', 'github-copilot'), join(home, '.copilot'))
  if (process.platform === 'win32') {
    candidates.push(join(envDir('LOCALAPPDATA') ?? join(home, 'AppData', 'Local'), 'github-copilot'))
  }
  return [...new Set(candidates)]
}

// gh being installed (or even authenticated) only means "GitHub user" — require
// Copilot-specific state so non-Copilot developers don't get a spurious card.
export async function detectCopilot(homeDir?: string): Promise<boolean> {
  for (const path of copilotStateDirs(homeDir)) {
    try { await access(path); return true } catch {}
  }
  return false
}

function redactToken(token: string): string {
  return token.length <= 4 ? '****' : `****${token.slice(-4)}`
}

function resetDate(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const timestamp = Date.parse(value.trim())
  return Number.isFinite(timestamp) && timestamp >= MIN_PLAUSIBLE_RESET_MS ? new Date(timestamp).toISOString() : null
}

function epochReset(value: unknown): string | null {
  const n = numberValue(value)
  if (n === undefined || n <= 0) return null
  const ms = epochMilliseconds(n)
  return ms >= MIN_PLAUSIBLE_RESET_MS && ms <= 8.64e15 ? new Date(ms).toISOString() : null
}

function boolValue(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (s === 'true' || s === '1') return true
    if (s === 'false' || s === '0') return false
  }
  return undefined
}

function isUnlimited(snapshot: QuotaSnapshot): boolean {
  return boolValue(snapshot.unlimited) === true || numberValue(snapshot.entitlement) === -1 || numberValue(snapshot.remaining) === -1
}

/** Percent of the bucket used, or undefined when GitHub gave no real window. */
export function snapshotUsedPercent(snapshot: QuotaSnapshot | null | undefined): number | undefined {
  if (!snapshot || isUnlimited(snapshot)) return undefined
  const entitlement = numberValue(snapshot.entitlement)
  const remaining = numberValue(snapshot.remaining) ?? numberValue(snapshot.quota_remaining)
  // Zero-entitlement buckets are placeholders (Free's premium bucket,
  // pooled Business/Enterprise seats): GitHub may still say percent_remaining
  // 100 there, which would read as a fake "0% used".
  if (entitlement === 0) return undefined
  const percentRemaining = numberValue(snapshot.percent_remaining)
  const used = percentRemaining !== undefined
    ? 100 - percentRemaining
    : entitlement !== undefined && entitlement > 0 && remaining !== undefined
      ? 100 - (remaining / entitlement) * 100
      : undefined
  return used === undefined ? undefined : Math.round(used * 100) / 100
}

/**
 * Token billing can keep a full legacy quota and zero credits while
 * reporting overage — GitHub's numbers contradict each other, so show none.
 * (Same guard as CodexBar's `hasContradictoryZeroUsage`.)
 */
function contradictoryZeroUsage(snapshot: QuotaSnapshot | null | undefined, tokenBased: boolean): boolean {
  if (!tokenBased || !snapshot) return false
  const entitlement = numberValue(snapshot.entitlement)
  return (numberValue(snapshot.overage_count) ?? 0) > 0
    && numberValue(snapshot.credits_used) === 0
    && numberValue(snapshot.percent_remaining) === 100
    && entitlement !== undefined && entitlement > 0
    && numberValue(snapshot.remaining) === entitlement
}

function countMetric(key: string, label: string, remaining: unknown, total: unknown, reset: string | null): Metric | null {
  const remainingCount = numberValue(remaining)
  const totalCount = numberValue(total)
  if (remainingCount === undefined || totalCount === undefined || totalCount <= 0) return null
  return {
    key,
    role: 'other',
    label,
    used: Math.min(totalCount, Math.max(0, totalCount - remainingCount)),
    limit: totalCount,
    format: { kind: 'count' },
    resetsAt: reset,
  }
}

function overageMetric(snapshot: QuotaSnapshot | null | undefined, reset: string | null): Metric | null {
  if (!snapshot || boolValue(snapshot.overage_permitted) !== true) return null
  return {
    key: 'overage',
    role: 'unbounded',
    label: 'Extra',
    used: Math.max(0, numberValue(snapshot.overage_count) ?? 0),
    limit: null,
    format: { kind: 'count' },
    resetsAt: reset,
  }
}

function humanize(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').trim()
  return words ? words[0].toUpperCase() + words.slice(1) : key
}

/**
 * GitHub reports `copilot_plan: individual` for Free, Pro and Pro+ alike; the
 * SKU tells them apart (live Free account: `free_limited_copilot`).
 */
export function copilotPlanLabel(plan: unknown, sku: unknown): string | null {
  const p = typeof plan === 'string' ? plan.trim().toLowerCase() : ''
  const s = typeof sku === 'string' ? sku.trim().toLowerCase() : ''
  // Students and maintainers get Pro at no cost under `free_educational*`-style
  // SKUs, so only the "limited" SKU means Copilot Free.
  if (s.startsWith('free_limited') || p === 'free') return 'Free'
  if (p === 'individual' || p === 'pro' || p === 'individual_pro') {
    if (s.includes('plus')) return 'Pro+'
    if (/(^|_)max(_|$)/.test(s)) return 'Max'
    return 'Pro'
  }
  if (p === 'business') return 'Business'
  if (p === 'enterprise') return 'Enterprise'
  if (!p || p === 'unknown') return null
  return humanize(p)
}

const KNOWN_BUCKETS = new Set(['premium_interactions', 'chat', 'completions'])

export function copilotMetrics(data: CopilotUsage): { metrics: Metric[]; unavailable: boolean } {
  const tokenBased = boolValue(data.token_based_billing) === true
  const reset = resetDate(data.quota_reset_date_utc) ?? resetDate(data.quota_reset_date)
  const snapshots = data.quota_snapshots ?? {}
  const bucketReset = (snapshot: QuotaSnapshot | null | undefined) => epochReset(snapshot?.quota_reset_at) ?? reset
  const metrics: Metric[] = []

  const premiumSnapshot = snapshots.premium_interactions
  const premiumContradictory = contradictoryZeroUsage(premiumSnapshot, tokenBased)
  const premiumUsed = premiumContradictory ? undefined : snapshotUsedPercent(premiumSnapshot)
  if (premiumUsed !== undefined) {
    metrics.push({ ...percentMetric('Credits', premiumUsed, bucketReset(premiumSnapshot), true, { clamp: true }), key: 'premium', role: 'other' })
  }
  const overage = premiumContradictory ? null : overageMetric(premiumSnapshot, bucketReset(premiumSnapshot))
  if (overage) metrics.push(overage)

  const chatUsed = snapshotUsedPercent(snapshots.chat)
  if (chatUsed !== undefined) {
    metrics.push({ ...percentMetric('Chat', chatUsed, bucketReset(snapshots.chat), premiumUsed === undefined, { clamp: true }), key: 'chat', role: 'other' })
  }
  const completionsUsed = snapshotUsedPercent(snapshots.completions)
  if (completionsUsed !== undefined) {
    metrics.push({ ...percentMetric('Completions', completionsUsed, bucketReset(snapshots.completions), undefined, { clamp: true }), key: 'completions', role: 'other' })
  }

  // Future/renamed buckets: show them rather than nothing (CodexBar does the same).
  for (const [name, snapshot] of Object.entries(snapshots)) {
    if (KNOWN_BUCKETS.has(name)) continue
    const used = snapshotUsedPercent(snapshot)
    if (used === undefined) continue
    metrics.push({ ...percentMetric(humanize(name), used, bucketReset(snapshot), metrics.every(m => !m.primary), { clamp: true }), key: name, role: 'other' })
  }

  // Older Free accounts: absolute counts in monthly_quotas/limited_user_quotas,
  // where limited_user_quotas holds what is *left*.
  if (!metrics.some(m => m.format.kind === 'percent') && data.limited_user_quotas && data.monthly_quotas) {
    const limitedReset = resetDate(data.limited_user_reset_date) ?? reset
    const chat = countMetric('chat', 'Chat', data.limited_user_quotas.chat, data.monthly_quotas.chat, limitedReset)
    if (chat) metrics.push(chat)
    const completions = countMetric('completions', 'Completions', data.limited_user_quotas.completions, data.monthly_quotas.completions, limitedReset)
    if (completions) metrics.push(completions)
  }

  // AI credits consumed this cycle. Pooled Business/Enterprise seats get no
  // per-seat ceiling, so this counter is their only signal; Pro shows it next
  // to the percentage once something has been spent.
  const creditsUsed = premiumContradictory ? undefined : numberValue(premiumSnapshot?.credits_used)
  if (creditsUsed !== undefined && creditsUsed >= 0 && premiumSnapshot?.has_quota !== false) {
    const noWindow = premiumUsed === undefined
    if (creditsUsed > 0 || (noWindow && (tokenBased || isUnlimited(premiumSnapshot!)))) {
      metrics.push({
        key: 'credits-used',
        role: 'unbounded',
        label: 'Credits used',
        used: creditsUsed,
        limit: null,
        format: { kind: 'count' },
        resetsAt: bucketReset(premiumSnapshot),
      })
    }
  }

  return { metrics, unavailable: premiumContradictory }
}

type FetchOutcome =
  | { kind: 'ok'; data: CopilotUsage }
  | { kind: 'status'; status: number }
  | { kind: 'network' }

async function fetchUsage(origin: string, token: string): Promise<FetchOutcome> {
  try {
    const res = await fetch(`${origin}${USAGE_PATH}`, {
      headers: {
        'Authorization': `token ${token}`,
        'Accept': 'application/json',
        'User-Agent': USER_AGENT,
        'X-GitHub-Api-Version': API_VERSION,
      },
      signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) return { kind: 'status', status: res.status }
    const data = await readJson<CopilotUsage>(res)
    return data && typeof data === 'object' ? { kind: 'ok', data } : { kind: 'status', status: res.status }
  } catch {
    return { kind: 'network' }
  }
}

const LOGIN_HINT = 'run gh auth login or copilot login'

export async function copilotBilling(account: Account): Promise<BillingResult> {
  const origin = copilotApiOrigin(copilotGithubHost(account.homeDir))
  let rejected: TokenSource | null = null
  let outcome: FetchOutcome | null = null
  let attempts = 0
  for await (const cred of tokenCandidates(account.homeDir)) {
    if (attempts >= MAX_TOKEN_ATTEMPTS) break
    attempts++
    outcome = await fetchUsage(origin, cred.token)
    if (outcome.kind === 'status' && (outcome.status === 401 || outcome.status === 403)) {
      rejected ??= cred
      continue
    }
    break
  }

  if (!outcome) return { plan: null, metrics: [], error: `Not logged in — ${LOGIN_HINT}` }
  if (outcome.kind === 'network') return { plan: null, metrics: [], error: 'Network error' }
  if (outcome.kind === 'status') {
    if ((outcome.status === 401 || outcome.status === 403) && rejected) {
      return { plan: null, metrics: [], error: `Token invalid (${redactToken(rejected.token)}) — ${LOGIN_HINT}` }
    }
    if (outcome.status === 404) return { plan: null, metrics: [], error: 'No Copilot access for this GitHub account' }
    return { plan: null, metrics: [], error: `Copilot API ${outcome.status}` }
  }

  const data = outcome.data
  const plan = copilotPlanLabel(data.copilot_plan, data.access_type_sku)
  if (typeof data.access_type_sku === 'string' && data.access_type_sku.trim().toLowerCase() === 'subscription_ended') {
    return { plan, metrics: [], error: 'Copilot subscription ended' }
  }

  const { metrics, unavailable } = copilotMetrics(data)
  if (metrics.length > 0) return { plan, metrics, error: null }
  if (unavailable) return { plan, metrics: [], error: 'Credit usage unavailable from GitHub' }
  const tokenBased = boolValue(data.token_based_billing) === true
  const anyUnlimited = Object.values(data.quota_snapshots ?? {}).some(s => s && isUnlimited(s))
  // Token-billed seats and explicitly unlimited buckets are not metered windows:
  // show the plan without inventing usage.
  return { plan, metrics: [], error: tokenBased || anyUnlimited ? null : 'No usage data' }
}
