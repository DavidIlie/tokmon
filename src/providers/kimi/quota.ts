import { readFile } from 'node:fs/promises'
import { readJson } from '../../http'
import type { Account, BillingResult, Metric } from '../types'
import { numberValue, percentMetric } from '../_shared/metric'
import { stripBom } from '../_shared/jsonl'
import { kimiCredentialPath } from './paths'

// Kimi Code has no machine-readable quota command: `/usage` is a TUI panel, and its
// ACP server (`kimi acp`) does not implement ACP's unstable `quota/status` yet.
// So this is the same read-only request the CLI's `/usage` makes, with the CLI's
// stored token (read-only, never refreshed) or an explicit KIMI_CODE_API_KEY.
// Checked 2026-12-10 against github.com/MoonshotAI/kimi-code packages/oauth/src/managed-usage.ts.

const CHINA_BASE_URL = 'https://api.kimi.com/coding/v1'
const GLOBAL_BASE_URL = 'https://api.kimi.ai/coding/v1'
const OFFICIAL_BASE_URLS = new Set([CHINA_BASE_URL, GLOBAL_BASE_URL])
const OFFICIAL_OAUTH_HOSTS = new Set(['https://auth.kimi.com', 'https://auth.kimi.ai'])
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

async function readCredential(homeDir?: string, env?: NodeJS.ProcessEnv): Promise<KimiCredential | null> {
  try {
    return parseCredential(JSON.parse(stripBom(await readFile(kimiCredentialPath(homeDir, env), 'utf8'))))
  } catch {
    return null
  }
}

const normalizeUrl = (value: string) => value.trim().replace(/\/+$/, '').toLowerCase()

/**
 * Resolves the verified official Kimi Code base URL (`api.kimi.com` or `api.kimi.ai`).
 * Returns null if the user pointed KIMI_CODE_BASE_URL or OAuth host at an unrecognized
 * third-party endpoint so credentials are never sent off-origin.
 */
export function resolveOfficialKimiBaseUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const oauthRaw = env.KIMI_CODE_OAUTH_HOST?.trim() || env.KIMI_OAUTH_HOST?.trim()
  const oauth = oauthRaw ? normalizeUrl(oauthRaw) : null
  if (oauth && !OFFICIAL_OAUTH_HOSTS.has(oauth)) return null
  const base = env.KIMI_CODE_BASE_URL?.trim()
  if (!base) return oauth === 'https://auth.kimi.ai' ? GLOBAL_BASE_URL : CHINA_BASE_URL
  const normalized = normalizeUrl(base)
  return OFFICIAL_BASE_URLS.has(normalized) ? normalized : null
}

/** True when env redirects Kimi Code away from the official kimi.com / kimi.ai hosts. */
export function customEndpoint(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveOfficialKimiBaseUrl(env) === null
}

function resetIso(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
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

const V1_PLAN_NAMES: Record<string, string> = {
  LEVEL_FREE: 'Adagio',
  LEVEL_TRIAL: 'Andante',
  LEVEL_BASIC: 'Moderato',
  LEVEL_INTERMEDIATE: 'Allegretto',
  LEVEL_ADVANCED: 'Allegro',
}

function planName(payload: any): string | null {
  const raw = payload?.user?.membership?.level
  if (typeof raw !== 'string') return null
  const level = raw.trim()
  if (!level || level === 'LEVEL_UNSPECIFIED') return null
  const version = payload?.version
  if (version === undefined || version === null || version === 'GOODS_VERSION_V1') {
    if (level in V1_PLAN_NAMES) return V1_PLAN_NAMES[level]
  }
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
  const env = deps.env ?? process.env
  const baseUrl = account.homeDir === undefined ? resolveOfficialKimiBaseUrl(env) : CHINA_BASE_URL
  if (!baseUrl) {
    return fail('Kimi Code quota is only read for official kimi.com / kimi.ai endpoints')
  }

  const now = (deps.now ?? Date.now)()
  // Unscoped `credentials/kimi-code.json` is China-host scoped; never send it to api.kimi.ai.
  const credential = baseUrl === CHINA_BASE_URL ? await readCredential(account.homeDir, env) : null
  const apiKey = account.homeDir === undefined ? env.KIMI_CODE_API_KEY?.trim() || null : null

  let token: string | null = null
  let authSource: 'oauth' | 'apikey' = 'oauth'
  if (credential && !credential.revoked && (credential.expiresAtMs === null || credential.expiresAtMs - EXPIRY_MARGIN_MS > now)) {
    token = credential.accessToken
    authSource = 'oauth'
  } else if (apiKey) {
    token = apiKey
    authSource = 'apikey'
  } else if (credential?.revoked) {
    return fail('Kimi Code sign-in was revoked — run `kimi` and use /login')
  } else if (credential) {
    return fail('Kimi Code sign-in expired — open `kimi` to refresh it')
  } else {
    return fail('Not signed in — run `kimi` and use /login (or set KIMI_CODE_API_KEY)')
  }

  try {
    const res = await (deps.fetch ?? fetch)(`${baseUrl}/usages`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'User-Agent': 'tokmon',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (res.status === 401 || res.status === 403) {
      return fail(authSource === 'apikey'
        ? 'KIMI_CODE_API_KEY was rejected — check your Kimi Code API key'
        : 'Kimi Code sign-in was rejected — open `kimi` to refresh it')
    }
    if (res.status === 429) return fail('Kimi Code usage rate-limited — retrying next poll')
    if (!res.ok) return fail(`Kimi Code usage HTTP ${res.status}`)
    const { plan, metrics } = parseKimiUsages(await readJson<unknown>(res))
    return { plan, metrics, error: metrics.length > 0 ? null : 'Kimi Code reported no usage limits' }
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'Kimi Code usage request failed')
  }
}
