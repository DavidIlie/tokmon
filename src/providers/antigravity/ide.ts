import { readJson } from '../../http'
import { runSqlite, type SqliteStatus } from '../_shared/sqlite'
import type { Metric } from '../types'
import { bytesAt, numberAt, tryReadFields } from './proto'
import { parseQuotaSummaryResponse, quotaGroupsToMetrics } from './quota'

/**
 * Fallback for IDE-only users (no agy CLI): the Antigravity IDE's own access
 * token from its state.vscdb, sent to the read-only Cloud Code quota
 * endpoints the IDE itself calls to draw its quota panel.
 *
 * Strictly read-only: never refreshes the token (an expired token means
 * "open Antigravity", which refreshes it itself) and never calls onboarding.
 */

const OAUTH_TOKEN_KEY = 'antigravityUnifiedStateSync.oauthToken'
const OAUTH_TOKEN_SENTINEL = 'oauthTokenInfoSentinelKey'
export const IDE_EXPIRED_MESSAGE = 'Antigravity sign-in expired — open Antigravity'

const PROD = 'https://cloudcode-pa.googleapis.com'
const DAILY = 'https://daily-cloudcode-pa.googleapis.com'
// Honest client identification; `ideType: 'ANTIGRAVITY'` in the request body
// selects the Antigravity quota pool rather than Gemini CLI's.
const USER_AGENT = 'tokmon'
const CLIENT_METADATA = { ideType: 'ANTIGRAVITY', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' }

// Internal/placeholder models Antigravity lists but never meters for users.
const MODEL_BLACKLIST = new Set([
  'MODEL_CHAT_20706', 'MODEL_CHAT_23310', 'MODEL_GOOGLE_GEMINI_2_5_FLASH', 'MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING',
  'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE', 'MODEL_GOOGLE_GEMINI_2_5_PRO', 'MODEL_PLACEHOLDER_M19', 'MODEL_PLACEHOLDER_M9', 'MODEL_PLACEHOLDER_M12',
])

export interface IdeToken {
  accessToken: string | null
  expirySeconds: number | null
}

const decoder = new TextDecoder()
const utf8 = (data: Uint8Array) => decoder.decode(data)

function decodeBase64(text: string): Uint8Array | null {
  const clean = text.trim()
  if (!clean) return null
  const bytes = Buffer.from(clean, 'base64')
  return bytes.length > 0 ? bytes : null
}

function unwrapKeyringBase64(raw: string): string {
  const text = raw.trim()
  if (!text.startsWith('go-keyring-base64:')) return text
  const decoded = decodeBase64(text.slice('go-keyring-base64:'.length))
  return decoded ? utf8(decoded).trim() : text
}

/** Unwraps the IDE's unified-state envelope down to the OAuthTokenInfo message. */
export function decodeIdeOAuthToken(raw: string): IdeToken | null {
  const outerBytes = decodeBase64(unwrapKeyringBase64(raw))
  if (!outerBytes) return null
  const outer = tryReadFields(outerBytes)
  const wrapperBytes = outer && bytesAt(outer, 1)
  const wrapper = wrapperBytes && tryReadFields(wrapperBytes)
  if (!wrapper) return null
  const sentinel = bytesAt(wrapper, 1)
  const payload = bytesAt(wrapper, 2)
  if (!sentinel || utf8(sentinel) !== OAUTH_TOKEN_SENTINEL || !payload) return null
  const payloadFields = tryReadFields(payload)
  const innerText = payloadFields && bytesAt(payloadFields, 1)
  const inner = innerText && decodeBase64(utf8(innerText))
  const fields = inner && tryReadFields(inner)
  if (!fields) return null
  const access = bytesAt(fields, 1)
  const expiry = bytesAt(fields, 4)
  const expiryFields = expiry && tryReadFields(expiry)
  const accessToken = access ? utf8(access).trim() || null : null
  if (!accessToken && !bytesAt(fields, 3)) return null
  return { accessToken, expirySeconds: expiryFields ? numberAt(expiryFields, 1) || null : null }
}

export async function readIdeOAuthToken(db: string): Promise<{ token: IdeToken | null; status: SqliteStatus }> {
  const r = await runSqlite(db, 'SELECT value FROM ItemTable WHERE key=? LIMIT 1;', [OAUTH_TOKEN_KEY])
  if (r.status !== 'ok') return { token: null, status: r.status }
  const raw = r.rows[0]?.value
  return { token: typeof raw === 'string' && raw.trim() ? decodeIdeOAuthToken(raw) : null, status: 'ok' }
}

export function ideSqliteError(status: SqliteStatus): string {
  switch (status) {
    case 'ok': return 'Not signed in — open Antigravity'
    case 'missing': return 'Antigravity data not found — open Antigravity'
    case 'old': return 'Antigravity DB unreadable'
    case 'locked': return 'Antigravity DB busy — retrying next poll'
    default: return 'Antigravity data unavailable'
  }
}

type Post = { ok: true; json: any } | { ok: false; status: 'auth' | 'denied' | 'error' }

async function post(bases: string[], path: string, token: string, body: unknown): Promise<Post> {
  let last: Post = { ok: false, status: 'error' }
  for (const base of bases) {
    try {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(15000),
      })
      if (res.status === 401) return { ok: false, status: 'auth' }
      if (res.status === 403) { last = { ok: false, status: 'denied' }; continue }
      if (!res.ok) continue
      const json = await readJson(res)
      if (json && typeof json === 'object') return { ok: true, json }
    } catch {}
  }
  return last
}

export function readPlan(loadData: any): string | null {
  const paid = typeof loadData?.paidTier?.name === 'string' ? loadData.paidTier.name.trim() : ''
  const current = typeof loadData?.currentTier?.name === 'string' ? loadData.currentTier.name.trim() : ''
  const raw = paid || current
  if (!raw) return null
  return raw.replace(/^Gemini Code Assist (?:in|for)\s+/i, '').replace(/^Gemini Code Assist$/i, 'Code Assist')
}

interface ModelQuota { label: string; remainingFraction: number; resetTime: string | null }

function validFraction(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null
}

export function parseAvailableModels(data: any): ModelQuota[] {
  const models = data?.models
  if (!models || typeof models !== 'object') return []
  return Object.keys(models).flatMap(key => {
    const model = models[key]
    if (!model || typeof model !== 'object' || model.isInternal) return []
    const id = typeof model.model === 'string' && model.model.trim() ? model.model.trim() : key
    if (MODEL_BLACKLIST.has(id)) return []
    const label = [model.displayName, model.label].find((v): v is string => typeof v === 'string' && !!v.trim())?.trim()
    const remainingFraction = validFraction(model.quotaInfo?.remainingFraction)
    if (!label || remainingFraction === null) return []
    return [{ label, remainingFraction, resetTime: typeof model.quotaInfo?.resetTime === 'string' ? model.quotaInfo.resetTime : null }]
  })
}

export function parseQuotaBuckets(data: any): ModelQuota[] {
  if (!Array.isArray(data?.buckets)) return []
  return data.buckets.flatMap((bucket: any) => {
    const label = typeof bucket?.modelId === 'string' ? bucket.modelId.trim() : ''
    const remainingFraction = validFraction(bucket?.remainingFraction)
    if (!label || remainingFraction === null) return []
    return [{ label, remainingFraction, resetTime: typeof bucket.resetTime === 'string' ? bucket.resetTime : null }]
  })
}

function poolLabel(label: string): string {
  const lower = label.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase()
  if (lower.includes('claude')) return 'Claude'
  if (/\bgpt\b|gpt-/.test(lower)) return 'GPT'
  if (lower.includes('gemini') && lower.includes('pro')) return 'Gemini Pro'
  if (lower.includes('gemini') && lower.includes('flash')) return 'Gemini Flash'
  if (lower.includes('gemini')) return 'Gemini'
  return label.replace(/\s*\([^)]*\)\s*$/, '').trim() || 'Other'
}

const POOL_ORDER = ['Gemini Pro', 'Gemini Flash', 'Gemini', 'Claude', 'GPT']

/** Legacy per-model quota (pre-summary endpoints): one row per pool, tightest model wins. */
export function modelQuotasToMetrics(quotas: ModelQuota[]): Metric[] {
  const pooled = new Map<string, ModelQuota>()
  for (const quota of quotas) {
    const label = poolLabel(quota.label)
    const existing = pooled.get(label)
    if (!existing || quota.remainingFraction < existing.remainingFraction) pooled.set(label, { ...quota, label })
  }
  const rank = (label: string) => { const i = POOL_ORDER.indexOf(label); return i < 0 ? POOL_ORDER.length : i }
  return [...pooled.values()]
    .sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label))
    .map((quota, i) => {
      const reset = quota.resetTime ? Date.parse(quota.resetTime) : NaN
      return {
        key: `model:${quota.label.toLowerCase()}`,
        role: 'model',
        label: quota.label,
        used: Math.round((1 - quota.remainingFraction) * 1000) / 10,
        limit: 100,
        format: { kind: 'percent' },
        resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset).toISOString() : null,
        primary: i === 0,
      } satisfies Metric
    })
}

export type IdeQuotaResult =
  | { ok: true; plan: string | null; metrics: Metric[] }
  | { ok: false; plan: string | null; error: string }

export async function fetchIdeQuota(token: IdeToken, nowMs = Date.now()): Promise<IdeQuotaResult> {
  const accessToken = token.accessToken
  if (!accessToken) return { ok: false, plan: null, error: IDE_EXPIRED_MESSAGE }
  if (token.expirySeconds && token.expirySeconds * 1000 <= nowMs) return { ok: false, plan: null, error: IDE_EXPIRED_MESSAGE }

  const load = await post([PROD, DAILY], '/v1internal:loadCodeAssist', accessToken, { metadata: CLIENT_METADATA })
  if (!load.ok && load.status === 'auth') return { ok: false, plan: null, error: IDE_EXPIRED_MESSAGE }
  const loadData = load.ok ? load.json : null
  const plan = readPlan(loadData)
  const project = typeof loadData?.cloudaicompanionProject === 'string' && loadData.cloudaicompanionProject.trim()
    ? loadData.cloudaicompanionProject.trim()
    : typeof loadData?.cloudaicompanionProject?.id === 'string' ? loadData.cloudaicompanionProject.id.trim() || null : null
  const body = project ? { project } : {}

  // 1. The grouped 5-hour/weekly summary that `agy usage` and the IDE render (production first).
  const summary = await post([PROD, DAILY], '/v1internal:retrieveUserQuotaSummary', accessToken, body)
  if (!summary.ok && summary.status === 'auth') return { ok: false, plan, error: IDE_EXPIRED_MESSAGE }
  if (summary.ok) {
    const metrics = quotaGroupsToMetrics(parseQuotaSummaryResponse(summary.json))
    if (metrics.length > 0) return { ok: true, plan, metrics }
  }

  // 2. Older per-model quota, for accounts or builds without the summary.
  const models = await post([PROD, DAILY], '/v1internal:fetchAvailableModels', accessToken, body)
  if (!models.ok && models.status === 'auth') return { ok: false, plan, error: IDE_EXPIRED_MESSAGE }
  let quotas = models.ok ? parseAvailableModels(models.json) : []
  if (quotas.length === 0) {
    const buckets = await post([PROD, DAILY], '/v1internal:retrieveUserQuota', accessToken, body)
    if (!buckets.ok && buckets.status === 'auth') return { ok: false, plan, error: IDE_EXPIRED_MESSAGE }
    quotas = buckets.ok ? parseQuotaBuckets(buckets.json) : []
  }
  if (quotas.length === 0) return { ok: false, plan, error: load.ok ? 'No quota data' : 'Cloud Code quota unavailable' }
  return { ok: true, plan, metrics: modelQuotasToMetrics(quotas) }
}
