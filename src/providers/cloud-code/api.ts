import { readJson } from '../../http'
import {
  cachedRefreshedAccessToken,
  forgetRefreshedAccessToken,
  isConsumerShutdownSignal,
  refreshAccessTokenDetailed,
  type CloudCodeToken,
} from './auth'

// Gemini CLI talks only to the production host.
const GEMINI_CLOUD_CODE_URL = 'https://cloudcode-pa.googleapis.com'
const API_VERSION = 'v1internal'
const LOAD_CODE_ASSIST = 'loadCodeAssist'
const RETRIEVE_QUOTA = 'retrieveUserQuota'

export const ACCESS_DENIED_MESSAGE = 'Gemini access denied — check your Google account or project'
export const CONSUMER_SHUTDOWN_MESSAGE =
  'Google ended Gemini CLI sign-in for personal, AI Pro and Ultra accounts — use Antigravity'

export interface CloudCodeBucket {
  modelId: string
  remainingFraction: number
  resetTime?: string
}

export type CloudCodeResult =
  | { ok: true; plan: string | null; buckets: CloudCodeBucket[] }
  | { ok: false; plan: string | null; error: string }

/**
 * Requests mirror Gemini CLI's own `setupUser` / `refreshUserQuota` calls:
 * production host only, Gemini client metadata, the configured Google Cloud
 * project, and Google's consumer-shutdown detection.
 */
export interface CloudCodeQuotaOptions {
  /** Google Workspace `hd` claim from the id_token; Workspace accounts are outside the consumer shutdown. */
  hostedDomain?: string | null
  /** Overrides GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_PROJECT_ID. */
  project?: string | null
}

type CloudCodeResponse =
  | { kind: 'ok'; json: any }
  | { kind: 'auth'; status: number; shutdown: boolean }
  | { kind: 'error'; status: number | null; shutdown: boolean }

interface RequestContext {
  bases: string[]
  userAgent: string
}

function redact(token: string | null | undefined): string {
  if (!token) return 'none'
  return `...${token.slice(-4)}`
}

function trimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

/**
 * Gemini CLI honours CODE_ASSIST_ENDPOINT / CODE_ASSIST_API_VERSION. The
 * override carries the Google bearer token, so it is followed only to an https
 * Google API host (`*.googleapis.com`); anything else is ignored.
 */
export function geminiBases(endpoint = process.env.CODE_ASSIST_ENDPOINT): string[] {
  const override = trimmed(endpoint)
  if (!override) return [GEMINI_CLOUD_CODE_URL]
  let url: URL
  try { url = new URL(override) } catch { return [GEMINI_CLOUD_CODE_URL] }
  const host = url.hostname.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || !host.endsWith('.googleapis.com')) {
    return [GEMINI_CLOUD_CODE_URL]
  }
  return [`${url.origin}${url.pathname.replace(/\/+$/, '')}`]
}

function apiVersion(): string {
  const version = trimmed(process.env.CODE_ASSIST_API_VERSION)
  return version && /^[A-Za-z0-9_]+$/.test(version) ? version : API_VERSION
}

async function bodyText(res: Response): Promise<string> {
  try { return await res.text() } catch { return '' }
}

async function requestCloudCodeJson(
  ctx: RequestContext,
  path: string,
  token: string,
  body: unknown,
): Promise<CloudCodeResponse> {
  let last: CloudCodeResponse = { kind: 'error', status: null, shutdown: false }
  for (const base of ctx.bases) {
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      }
      headers['User-Agent'] = ctx.userAgent
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(15000),
      })
      if (res.status === 401) {
        return { kind: 'auth', status: 401, shutdown: isConsumerShutdownSignal(await bodyText(res)) }
      }
      if (res.status === 403) {
        const shutdown = isConsumerShutdownSignal(await bodyText(res))
        // A 403 on one host is a real answer about this account, not an outage.
        return { kind: 'auth', status: 403, shutdown }
      }
      if (!res.ok) {
        last = { kind: 'error', status: res.status, shutdown: isConsumerShutdownSignal(await bodyText(res)) }
        continue
      }
      const json = await readJson(res)
      if (json && typeof json === 'object') return { kind: 'ok', json }
    } catch {
    }
  }
  return last
}

function cleanPlanName(raw: string): string {
  return raw
    .replace(/^Gemini Code Assist (?:in|for)\s+/i, '')
    .replace(/^Gemini Code Assist\s+(?=\S)/i, '')
    .replace(/^Gemini Code Assist$/i, 'Code Assist')
}

/**
 * Plan label, most specific first (matches Gemini CLI's `userTierName` and
 * CodexBar's resolver): paidTier.name, then currentTier.name, then a label
 * derived from the tier id. `free-tier` with a Workspace `hd` claim is a
 * Workspace account.
 */
export function readCloudCodePlan(loadData: any, hostedDomain?: string | null): string | null {
  const named = trimmed(loadData?.paidTier?.name) ?? trimmed(loadData?.currentTier?.name)
  if (named) return cleanPlanName(named)
  const tierId = trimmed(loadData?.paidTier?.id) ?? trimmed(loadData?.currentTier?.id)
  switch (tierId) {
    case 'standard-tier': return 'Paid'
    case 'free-tier': return hostedDomain ? 'Workspace' : 'Free'
    case 'legacy-tier': return 'Legacy'
    default: return null
  }
}

function readProject(loadData: any): string | null {
  const project = loadData?.cloudaicompanionProject
  if (typeof project === 'string') return trimmed(project)
  if (project && typeof project === 'object') return trimmed(project.id) ?? trimmed(project.projectId)
  return null
}

function hasUnsupportedClientTier(loadData: any): boolean {
  const tiers = loadData?.ineligibleTiers
  if (!Array.isArray(tiers)) return false
  return tiers.some((tier: any) =>
    [tier?.reasonCode, tier?.reasonMessage].some(value => typeof value === 'string' && isConsumerShutdownSignal(value)))
}

/**
 * Google's June 2026 consumer shutdown answers loadCodeAssist with HTTP 200,
 * no currentTier, and an ineligible tier carrying UNSUPPORTED_CLIENT. A named
 * paid tier or a Workspace `hd` claim means the account is not covered.
 */
export function isConsumerClientUnsupported(loadData: any, hostedDomain?: string | null): boolean {
  return !trimmed(loadData?.paidTier?.name) && !hostedDomain && hasUnsupportedClientTier(loadData)
}

function readRemainingFraction(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

// Untouched buckets sometimes carry a zero/epoch reset time; that is "no reset
// scheduled", not a reset in 1970.
const MIN_RESET_MS = Date.UTC(2001, 0, 1)

function readResetTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms >= MIN_RESET_MS ? value : undefined
}

export function parseCloudCodeBuckets(data: any): CloudCodeBucket[] {
  if (!Array.isArray(data?.buckets)) return []
  return data.buckets.flatMap((bucket: any) => {
    const modelId = trimmed(bucket?.modelId)
    if (!modelId) return []
    const remainingFraction = readRemainingFraction(bucket.remainingFraction)
    if (remainingFraction === null) return []
    return [{ modelId, remainingFraction, resetTime: readResetTime(bucket.resetTime) }]
  })
}

type Attempt = CloudCodeResult & { authFailed?: boolean }

function configuredProject(options: CloudCodeQuotaOptions): string | null {
  return trimmed(options.project)
    ?? trimmed(process.env.GOOGLE_CLOUD_PROJECT)
    ?? trimmed(process.env.GOOGLE_CLOUD_PROJECT_ID)
}

async function fetchWithAccessToken(accessToken: string, options: CloudCodeQuotaOptions): Promise<Attempt> {
  const ctx: RequestContext = { bases: geminiBases(), userAgent: 'tokmon' }
  const path = (method: string) => `/${apiVersion()}:${method}`
  const envProject = configuredProject(options)

  // Same request Gemini CLI's setupUser sends.
  const loadBody = {
    ...(envProject ? { cloudaicompanionProject: envProject } : {}),
    metadata: {
      ideType: 'IDE_UNSPECIFIED',
      platform: 'PLATFORM_UNSPECIFIED',
      pluginType: 'GEMINI',
      ...(envProject ? { duetProject: envProject } : {}),
    },
  }
  const load = await requestCloudCodeJson(ctx, path(LOAD_CODE_ASSIST), accessToken, loadBody)
  if (load.kind === 'auth') {
    if (load.shutdown) return { ok: false, plan: null, error: CONSUMER_SHUTDOWN_MESSAGE }
    // A 403 is an answer about this account or project, not a stale token.
    if (load.status === 403) return { ok: false, plan: null, error: ACCESS_DENIED_MESSAGE }
    return { ok: false, plan: null, error: 'Token expired', authFailed: true }
  }
  if (load.kind === 'error') {
    if (load.shutdown) return { ok: false, plan: null, error: CONSUMER_SHUTDOWN_MESSAGE }
    return { ok: false, plan: null, error: 'Cloud Code API error' }
  }
  const loadData = load.json

  const consumerUnsupported = isConsumerClientUnsupported(loadData, options.hostedDomain)
  if (consumerUnsupported && !loadData?.currentTier) {
    return { ok: false, plan: null, error: CONSUMER_SHUTDOWN_MESSAGE }
  }

  const plan = readCloudCodePlan(loadData, options.hostedDomain)
  const project = readProject(loadData) ?? envProject

  let quota = project
    ? await requestCloudCodeJson(ctx, path(RETRIEVE_QUOTA), accessToken, { project })
    : null
  if (!quota || quota.kind !== 'ok') {
    const retry = await requestCloudCodeJson(ctx, path(RETRIEVE_QUOTA), accessToken, {})
    // Keep the first answer when the bare retry is no more informative.
    if (!quota || retry.kind === 'ok' || quota.kind === 'error') quota = retry
  }
  if (quota.kind === 'auth') {
    const tierId = trimmed(loadData?.currentTier?.id)
    if (quota.shutdown || (quota.status === 403 && consumerUnsupported && tierId !== 'standard-tier')) {
      return { ok: false, plan, error: CONSUMER_SHUTDOWN_MESSAGE }
    }
    if (quota.status === 403) return { ok: false, plan, error: 'Cloud Code quota denied (HTTP 403)' }
    return { ok: false, plan, error: 'Token expired', authFailed: true }
  }
  if (quota.kind === 'error') {
    if (quota.shutdown) return { ok: false, plan, error: CONSUMER_SHUTDOWN_MESSAGE }
    return { ok: false, plan, error: 'Cloud Code quota unavailable' }
  }

  const buckets = parseCloudCodeBuckets(quota.json)
  if (buckets.length === 0) return { ok: false, plan, error: 'No quota data' }
  return { ok: true, plan, buckets }
}

function strip(result: Attempt): CloudCodeResult {
  return result.ok
    ? { ok: true, plan: result.plan, buckets: result.buckets }
    : { ok: false, plan: result.plan, error: result.error }
}

/**
 * Reads quota with the locally stored credential. When the stored access token
 * has expired, it is exchanged for a fresh one using the stored refresh token;
 * the new token is held in memory only and never written back, and Google does
 * not rotate installed-app refresh tokens, so the official client's sign-in is
 * left untouched.
 */
export async function fetchCloudCodeQuota(
  token: CloudCodeToken,
  expiredMessage = 'Token expired',
  options: CloudCodeQuotaOptions = {},
): Promise<CloudCodeResult> {
  const nowSec = Math.floor(Date.now() / 1000)
  const refreshError = (reason: string) => {
    if (reason === 'unsupported-client') return CONSUMER_SHUTDOWN_MESSAGE
    return expiredMessage
  }

  let accessToken = token.accessToken?.trim() || null
  const stale = !accessToken || (token.expirySeconds != null && token.expirySeconds > 0 && token.expirySeconds <= nowSec)
  let usedRefresh = false
  if (stale) {
    const cached = cachedRefreshedAccessToken(token.refreshToken)
    if (cached) {
      accessToken = cached
      usedRefresh = true
    } else {
      const hadAccess = !!accessToken
      const refreshed = await refreshAccessTokenDetailed(token.refreshToken)
      if (!refreshed.ok) {
        return {
          ok: false,
          plan: null,
          error: hadAccess || refreshed.reason !== 'no-refresh-token'
            ? refreshError(refreshed.reason)
            : `Missing credentials (${redact(token.accessToken)})`,
        }
      }
      accessToken = refreshed.accessToken
      usedRefresh = true
    }
  }

  const result = await fetchWithAccessToken(accessToken!, options)
  if (result.ok || !result.authFailed) return strip(result)

  // The token was rejected: drop any in-memory copy and try one fresh exchange.
  if (usedRefresh) forgetRefreshedAccessToken(token.refreshToken)
  const refreshed = await refreshAccessTokenDetailed(token.refreshToken)
  if (!refreshed.ok) return { ok: false, plan: result.plan, error: refreshError(refreshed.reason) }
  const retried = await fetchWithAccessToken(refreshed.accessToken, options)
  if (!retried.ok && retried.authFailed) {
    forgetRefreshedAccessToken(token.refreshToken)
    return { ok: false, plan: retried.plan ?? result.plan, error: expiredMessage }
  }
  return strip(retried)
}
