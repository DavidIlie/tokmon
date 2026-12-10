import { readFile } from 'node:fs/promises'
import { readJson } from '../../http'
import type { Account, BillingResult, Metric } from '../types'
import { numberValue, percentMetric } from '../_shared/metric'
import { stripBom } from '../_shared/jsonl'
import { kimiCredentialPath } from './paths'

// Kimi Code has no machine-readable quota command: `/usage` is a TUI panel, and its
// ACP server (`kimi acp`) does not implement ACP's unstable `quota/status` yet
// (schema 1.36.0). So this is the same read-only request the CLI's `/usage` makes,
// with the token the CLI stored. Checked 2026-12-10 against github.com/MoonshotAI/kimi-code:
// - packages/oauth/src/managed-usage.ts: GET <base>/usages, default base
//   https://api.kimi.com/coding/v1; `usages.limit_*.used_ratio` (0–1) + `reset_time`.
// - packages/oauth/src/storage.ts, types.ts: <home>/credentials/kimi-code.json with
//   access_token and expires_at (epoch seconds). The CLI refreshes and rotates it
//   under its own lock; Tokmon only reads it and never refreshes it.
// The token is only ever sent to this fixed host.
const USAGE_URL = 'https://api.kimi.com/coding/v1/usages'
const DEFAULT_OAUTH_HOST = 'https://auth.kimi.com'
const TIMEOUT_MS = 8_000
const EXPIRY_MARGIN_MS = 30_000

export interface KimiCredential {
  accessToken: string
  expiresAtMs: number | null
  revoked: boolean
}

export function parseCredential(raw: unknown): KimiCredential | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as Record<string, unknown>
  const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : ''
  if (!accessToken) return null
  const expires = numberValue(data.expires_at)
  return {
    accessToken,
    expiresAtMs: expires !== undefined && expires > 0 ? expires * 1000 : null,
    revoked: typeof data.revoked_reason_code === 'string' && data.revoked_reason_code.length > 0,
  }
}

async function readCredential(homeDir?: string): Promise<KimiCredential | null> {
  try {
    return parseCredential(JSON.parse(stripBom(await readFile(kimiCredentialPath(homeDir), 'utf8'))))
  } catch {
    return null
  }
}

const sameUrl = (value: string, expected: string) => value.trim().replace(/\/+$/, '').toLowerCase() === expected

/**
 * A custom KIMI_CODE_BASE_URL or OAuth host makes the CLI keep its sign-in under a
 * different, scoped credential file and talk to another server, so this read
 * does not apply there.
 */
export function customEndpoint(env: NodeJS.ProcessEnv = process.env): boolean {
  const base = env.KIMI_CODE_BASE_URL
  const oauth = env.KIMI_CODE_OAUTH_HOST ?? env.KIMI_OAUTH_HOST
  return (!!base?.trim() && !sameUrl(base, USAGE_URL.replace(/\/usages$/, '')))
    || (!!oauth?.trim() && !sameUrl(oauth, DEFAULT_OAUTH_HOST))
}

function resetIso(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null
  }
  const n = numberValue(value)
  if (n === undefined || n <= 0) return null
  return new Date(n < 10_000_000_000 ? n * 1000 : n).toISOString()
}

const pctFromRatio = (ratio: number) => Math.max(0, Math.min(100, ratio * 100))

const WINDOWS = [
  { field: 'limit_5h', key: 'kimi_5h', label: '5-hour', role: 'session', primary: true },
  { field: 'limit_7d', key: 'kimi_weekly', label: 'Weekly', role: 'weekly', primary: false },
  // limit_month_code is the Code share of the monthly total, not its own limit.
  { field: 'limit_month_total', key: 'kimi_monthly', label: 'Monthly', role: 'other', primary: false },
] as const

function ratioMetrics(usages: Record<string, any>): Metric[] {
  const metrics: Metric[] = []
  for (const window of WINDOWS) {
    const entry = usages[window.field]
    const ratio = numberValue(entry?.used_ratio)
    if (ratio === undefined) continue
    metrics.push({
      ...percentMetric(window.label, pctFromRatio(ratio), resetIso(entry.reset_time), window.primary),
      key: window.key,
      role: window.role,
    })
  }
  return metrics
}

/** Booster wallet amounts are fixed-point: 1e6 units per cent. */
function boosterMetric(wallet: any): Metric | null {
  const balance = wallet?.balance
  if (!balance || balance.type !== 'BOOSTER') return null
  const total = numberValue(balance.amount)
  if (total === undefined || total <= 0) return null
  const left = Math.max(0, Math.min(total, numberValue(balance.amountLeft) ?? 0))
  const currency = [wallet.monthlyChargeLimit?.currency, wallet.monthlyUsed?.currency]
    .find((value): value is string => typeof value === 'string' && value.length > 0)
  return {
    key: 'kimi_booster',
    role: 'other',
    label: 'Booster',
    used: (total - left) / 1e8,
    limit: total / 1e8,
    format: { kind: 'dollars', ...(currency ? { currency } : {}) },
  }
}

function windowLabel(window: any, index: number): { label: string; minutes: number | null } {
  const duration = numberValue(window?.duration)
  const unit = typeof window?.timeUnit === 'string' ? window.timeUnit : ''
  const minutes = duration === undefined ? null
    : /MINUTE/.test(unit) ? duration
    : /HOUR/.test(unit) ? duration * 60
    : /DAY/.test(unit) ? duration * 1440
    : null
  if (minutes === null) return { label: `Limit ${index + 1}`, minutes }
  if (minutes % 1440 === 0) return { label: minutes === 10080 ? 'Weekly' : `${minutes / 1440}-day`, minutes }
  if (minutes % 60 === 0) return { label: `${minutes / 60}-hour`, minutes }
  return { label: `${minutes}-minute`, minutes }
}

function countPercent(detail: any): number | null {
  const limit = numberValue(detail?.limit)
  if (limit === undefined || limit <= 0) return null
  let used = numberValue(detail.used)
  if (used === undefined) {
    const remaining = numberValue(detail.remaining)
    if (remaining === undefined) return null
    used = limit - remaining
  }
  return Math.max(0, Math.min(100, (used / limit) * 100))
}

const resetOf = (detail: any) =>
  resetIso(detail?.resetTime ?? detail?.reset_time ?? detail?.resetAt ?? detail?.reset_at)

/** The pre-September 2026 shape: counts as strings, plus a list of windowed limits. */
function countMetrics(payload: any): Metric[] {
  const metrics: Metric[] = []
  const limits = Array.isArray(payload.limits) ? payload.limits : []
  for (const [index, item] of limits.entries()) {
    const detail = item?.detail && typeof item.detail === 'object' ? item.detail : item
    const pct = countPercent(detail)
    if (pct === null) continue
    const { label, minutes } = windowLabel(item?.window, index)
    const session = minutes !== null && minutes <= 1440
    metrics.push({
      ...percentMetric(label, pct, resetOf(detail), session && !metrics.some(m => m.primary)),
      key: `kimi_limit_${minutes ?? index}`,
      role: session ? 'session' : minutes === 10080 ? 'weekly' : 'other',
    })
  }
  const summary = countPercent(payload.usage)
  if (summary !== null && !metrics.some(m => m.role === 'weekly')) {
    metrics.push({ ...percentMetric('Weekly', summary, resetOf(payload.usage), false), key: 'kimi_weekly', role: 'weekly' })
  }
  if (metrics.length > 0 && !metrics.some(m => m.primary)) metrics[0] = { ...metrics[0], primary: true }
  return metrics
}

function planName(payload: any): string | null {
  const level = payload?.user?.membership?.level
  if (typeof level !== 'string' || !level.trim()) return null
  const name = level.replace(/^LEVEL_/, '').toLowerCase().replace(/_/g, ' ')
  return name ? name.replace(/\b\w/g, c => c.toUpperCase()) : null
}

export function parseKimiUsages(payload: unknown): { plan: string | null; metrics: Metric[] } {
  if (!payload || typeof payload !== 'object') return { plan: null, metrics: [] }
  const data = payload as Record<string, any>
  const metrics = data.usages && typeof data.usages === 'object' && !Array.isArray(data.usages)
    ? ratioMetrics(data.usages)
    : countMetrics(data)
  const booster = boosterMetric(data.boosterWallet)
  return { plan: planName(data), metrics: booster ? [...metrics, booster] : metrics }
}

export interface KimiQuotaDeps {
  fetch?: typeof fetch
  now?: () => number
  env?: NodeJS.ProcessEnv
}

export async function kimiBilling(account: Account, deps: KimiQuotaDeps = {}): Promise<BillingResult> {
  const fail = (error: string): BillingResult => ({ plan: null, metrics: [], error })
  if (account.homeDir === undefined && customEndpoint(deps.env ?? process.env)) {
    return fail('Kimi Code quota is only read for the default kimi.com endpoint')
  }
  const credential = await readCredential(account.homeDir)
  if (!credential) return fail('Not signed in — run `kimi` and use /login')
  if (credential.revoked) return fail('Kimi Code sign-in was revoked — run `kimi` and use /login')
  const now = (deps.now ?? Date.now)()
  // The CLI refreshes its short-lived token while it runs; an expired one is left for it.
  if (credential.expiresAtMs !== null && credential.expiresAtMs - EXPIRY_MARGIN_MS <= now) {
    return fail('Kimi Code sign-in expired — open `kimi` to refresh it')
  }
  try {
    const res = await (deps.fetch ?? fetch)(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${credential.accessToken}`,
        Accept: 'application/json',
        'User-Agent': 'tokmon',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 401 || res.status === 403) return fail('Kimi Code sign-in was rejected — open `kimi` to refresh it')
    if (!res.ok) return fail(`Kimi Code usage HTTP ${res.status}`)
    const { plan, metrics } = parseKimiUsages(await readJson<unknown>(res))
    return { plan, metrics, error: metrics.length > 0 ? null : 'Kimi Code reported no usage limits' }
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Kimi Code usage request failed')
  }
}
