import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { readJson } from '../../http'
import { expandHome } from '../../config'
import type { Account, BillingResult, Metric } from '../types'
import { identityFields } from '../_shared/identity'
import { finite, numberValue, percentMetric } from '../_shared/metric'
import { epochMilliseconds, msToIso } from '../_shared/time'
import { readMacKeychainFileRaw, readMacKeychainRaw } from '../_shared/keychain'
import { readClaudeIdentity } from './identity'
import { claudeConfigDirEnv, claudeConfigDirs } from './usage'
import { fetchQuotaSource } from '../_shared/quota-source'

interface UsageWindow {
  utilization?: unknown
  resets_at?: unknown
}

interface OAuthLimit {
  kind?: unknown
  group?: unknown
  percent?: unknown
  resets_at?: unknown
  scope?: {
    model?: {
      id?: unknown
      display_name?: unknown
    } | null
    surface?: unknown
  } | null
  severity?: unknown
  is_active?: unknown
}

interface OAuthResponse {
  limits?: OAuthLimit[] | null
  extra_usage?: {
    is_enabled?: unknown
    monthly_limit?: unknown
    used_credits?: unknown
    decimal_places?: unknown
    currency?: string | null
  } | null
  spend?: unknown
  [key: string]: unknown
}

interface ClaudeAuth {
  token: string
  subscriptionType?: string
  rateLimitTier?: string
  expiresAt?: number
}

function parseAuth(raw: string): ClaudeAuth | null {
  try {
    const creds = JSON.parse(raw)
    const o = creds?.claudeAiOauth ?? creds
    const token = typeof o?.accessToken === 'string' ? o.accessToken.trim() : ''
    if (!token) return null
    return {
      token,
      subscriptionType: typeof o.subscriptionType === 'string' ? o.subscriptionType : undefined,
      rateLimitTier: typeof o.rateLimitTier === 'string' ? o.rateLimitTier : undefined,
      expiresAt: typeof o.expiresAt === 'number' && Number.isFinite(o.expiresAt) ? o.expiresAt : undefined,
    }
  } catch {
    return null
  }
}

/**
 * Where Claude Code writes `.credentials.json`, most authoritative first. For the
 * default account that is CLAUDE_SECURESTORAGE_CONFIG_DIR (empty means
 * ~/.claude), else CLAUDE_CONFIG_DIR, else ~/.claude; the remaining config dirs
 * follow for older layouts.
 */
export function claudeCredentialDirs(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  if (homeDir) return claudeConfigDirs(homeDir)
  const dirs: string[] = []
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  if (secure !== undefined) {
    if (!secure.trim()) dirs.push(join(homedir(), '.claude'))
    else if (isAbsolute(secure.trim())) dirs.push(secure.trim())
  }
  dirs.push(...claudeConfigDirEnv(env), ...claudeConfigDirs())
  return [...new Set(dirs)]
}

/**
 * Claude Code's macOS keychain item. A profile selected through
 * CLAUDE_CONFIG_DIR (or a non-empty CLAUDE_SECURESTORAGE_CONFIG_DIR) gets its own
 * item, suffixed with the first 8 hex chars of the directory's SHA-256.
 */
export function claudeKeychainServices(env: NodeJS.ProcessEnv = process.env): string[] {
  const base = 'Claude Code-credentials'
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR
  const configDir = env.CLAUDE_CONFIG_DIR
  const scoped = secure !== undefined ? secure : configDir
  if (!scoped) return [base]
  const digest = createHash('sha256').update(scoped.normalize('NFC')).digest('hex').slice(0, 8)
  return [`${base}-${digest}`, base]
}

async function readCredentialsFile(homeDir?: string): Promise<ClaudeAuth | null> {
  for (const dir of claudeCredentialDirs(homeDir)) {
    try {
      const auth = parseAuth(await readFile(join(dir, '.credentials.json'), 'utf-8'))
      if (auth) return auth
    } catch {}
  }
  return null
}

async function readMacKeychain(): Promise<ClaudeAuth | null> {
  for (const service of claudeKeychainServices()) {
    const raw = await readMacKeychainRaw(service)
    const auth = raw ? parseAuth(raw) : null
    if (auth) return auth
  }
  return null
}

// Alternate accounts are typically launched with HOME=<altHome> and an isolated
// login keychain inside that home (so Claude Code's keychain writes don't fight
// over the single machine-wide slot). On macOS Claude Code prefers the keychain
// over .credentials.json, so that per-home keychain file is often the ONLY
// place the account's OAuth token lives.
async function readHomeKeychain(homeDir: string): Promise<ClaudeAuth | null> {
  if (process.platform !== 'darwin') return null
  const keychainPath = join(homeDir, 'Library', 'Keychains', 'login.keychain-db')
  try {
    await access(keychainPath)
  } catch {
    return null
  }
  const raw = await readMacKeychainFileRaw('Claude Code-credentials', keychainPath)
  return raw ? parseAuth(raw) : null
}

interface AuthCandidate {
  auth: ClaudeAuth
  // The keychain item is a single machine-wide slot shared by every Claude Code
  // instance, so a keychain token may belong to a different account than the
  // one being polled; file creds live inside the account's own home dir.
  shared: boolean
}

async function authCandidates(homeDir?: string): Promise<AuthCandidate[]> {
  const expandedHomeDir = homeDir ? expandHome(homeDir) : undefined
  const isDefault = !expandedHomeDir || expandedHomeDir === homedir()
  const out: AuthCandidate[] = []
  const file = await readCredentialsFile(isDefault ? undefined : expandedHomeDir)
  const keychain = process.platform === 'darwin' ? await readMacKeychain() : null
  const homeKeychain = !isDefault && expandedHomeDir ? await readHomeKeychain(expandedHomeDir) : null
  // Default account: keychain first (Claude Code keeps it fresher than the file).
  // Alt accounts: their own home's keychain first (same freshness argument), then
  // their own file creds, then the shared machine slot as a last resort.
  const ordered = isDefault
    ? [keychain && { auth: keychain, shared: false }, file && { auth: file, shared: false }]
    : [
        homeKeychain && { auth: homeKeychain, shared: false },
        file && { auth: file, shared: false },
        keychain && { auth: keychain, shared: true },
      ]
  for (const c of ordered) if (c) out.push(c)
  return out
}

interface TokenIdentity {
  accountUuid: string
  email: string | null
}

// A token's binding to its account never changes, so cache verdicts for the process lifetime.
const tokenIdentityCache = new Map<string, TokenIdentity | null>()

async function tokenIdentity(token: string): Promise<TokenIdentity | null | undefined> {
  if (tokenIdentityCache.has(token)) return tokenIdentityCache.get(token)
  try {
    const res = await fetch('https://api.anthropic.com/api/oauth/profile', {
      headers: {
        'Authorization': `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'tokmon',
      },
      signal: AbortSignal.timeout(10000),
    })
    if (res.status === 401 || res.status === 403) {
      tokenIdentityCache.set(token, null)
      return null
    }
    if (!res.ok) return undefined // transient — do not cache
    const data = await readJson<{ account?: { uuid?: unknown; email?: unknown } }>(res)
    const uuid = data?.account?.uuid
    if (typeof uuid !== 'string' || !uuid) return undefined
    const identity: TokenIdentity = {
      accountUuid: uuid,
      email: typeof data?.account?.email === 'string' ? data.account.email : null,
    }
    if (tokenIdentityCache.size > 64) tokenIdentityCache.clear()
    tokenIdentityCache.set(token, identity)
    return identity
  } catch {
    return undefined // transient — do not cache
  }
}

interface ResolvedAuth {
  auth: ClaudeAuth | null
  // Set when the shared macOS keychain holds a credential for another account.
  sharedAccountEmail?: string | null
  expired?: boolean
}

export function sharedClaudeCredentialMatches(expectedUuid: string | undefined, identity: TokenIdentity | null | undefined): boolean {
  return typeof expectedUuid === 'string' && expectedUuid.length > 0 && identity?.accountUuid === expectedUuid
}

async function getAuth(homeDir: string | undefined, expectedUuid: string | undefined): Promise<ResolvedAuth> {
  const candidates = await authCandidates(homeDir)
  let sharedAccountEmail: string | null | undefined
  let sawExpired = false
  let sawExpiredOwn = false
  for (const { auth, shared } of candidates) {
    if (auth.expiresAt !== undefined && auth.expiresAt < Date.now() - 60_000) {
      sawExpired = true
      if (!shared) sawExpiredOwn = true
      continue
    }
    // Account-scoped file creds are trusted as-is; the shared keychain slot must
    // prove it holds THIS account's token before we attribute its data here.
    if (!shared) return { auth }
    const identity = await tokenIdentity(auth.token)
    if (sharedClaudeCredentialMatches(expectedUuid, identity)) return { auth }
    if (!identity) continue
    sharedAccountEmail = identity.email
  }
  // The account's OWN (non-shared) creds being expired is the actionable state;
  // reporting the shared keychain's foreign identity instead would mis-diagnose.
  if (sawExpiredOwn) return { auth: null, expired: true }
  if (sharedAccountEmail !== undefined) return { auth: null, sharedAccountEmail }
  return { auth: null, expired: sawExpired }
}

function planLabel(auth: ClaudeAuth): string | null {
  const sub = auth.subscriptionType
  if (!sub) return null
  const base = sub.charAt(0).toUpperCase() + sub.slice(1)
  const tier = (auth.rateLimitTier ?? '').match(/(\d+)x/)
  return tier ? `${base} ${tier[1]}x` : base
}

const pct = (used: number, resets?: string | null, primary?: boolean): Metric =>
  percentMetric('', used, resets ?? null, primary)

function boolValue(value: unknown): boolean {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true' || value.trim() === '1'
  return false
}

// A window nobody has used yet can come back with a zero/epoch reset; that is
// "no reset scheduled", not 1970.
export function resetFrom(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() && !/^[-+]?\d+(?:\.\d+)?$/.test(value.trim())) {
    const timestamp = Date.parse(value)
    return Number.isFinite(timestamp) && timestamp > 0 ? new Date(timestamp).toISOString() : null
  }
  const n = numberValue(value)
  if (n === undefined || n <= 0) return null
  return msToIso(epochMilliseconds(n))
}

export function usageMetric(label: string, window: UsageWindow | null | undefined, primary?: boolean): Metric | null {
  const used = numberValue(window?.utilization)
  if (used === undefined) return null
  return { ...pct(used, resetFrom(window?.resets_at), primary), label }
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function titleCaseWords(value: string): string {
  return value
    .split('_')
    .filter(Boolean)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ')
}

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

// A "scope" naming every model is the plain weekly window, not a model carve-out.
function isAllModelsScope(id: string | null, name: string | null): boolean {
  const ids = [id, name].filter((v): v is string => !!v).map(slug)
  return ids.some(v => v === 'all-models' || v.endsWith('-all-models'))
}

function scopedModel(entry: Record<string, unknown>): { id: string | null; name: string | null } | null {
  const model = recordValue(recordValue(entry.scope)?.model)
  if (!model) return null
  const id = nonEmptyString(model.id)
  const name = nonEmptyString(model.display_name)
  if (!id && !name) return null
  return isAllModelsScope(id, name) ? null : { id, name }
}

function scopedSurface(entry: Record<string, unknown>): string | null {
  return nonEmptyString(recordValue(recordValue(entry.scope)?.surface)?.display_name)
}

function limitLabel(entry: Record<string, unknown>): string | null {
  const displayName = scopedModel(entry)?.name ?? scopedSurface(entry)
  if (displayName) return displayName

  const kind = nonEmptyString(entry.kind)
  const normalizedKind = kind?.toLowerCase()
  if (normalizedKind === 'session') return 'Session'
  if (normalizedKind === 'weekly_all') return 'Weekly'

  const source = kind ?? nonEmptyString(entry.group)
  return source ? titleCaseWords(source) : null
}

function limitIsSession(entry: unknown): boolean {
  const o = recordValue(entry)
  if (!o) return false
  return nonEmptyString(o.group)?.toLowerCase() === 'session'
    || nonEmptyString(o.kind)?.toLowerCase() === 'session'
}

export function limitMetric(entry: unknown, primary?: boolean): Metric | null {
  const o = recordValue(entry)
  if (!o) return null
  const used = numberValue(o.percent)
  if (used === undefined) return null
  const label = limitLabel(o)
  if (!label) return null
  const model = scopedModel(o)
  const modelId = model?.id ?? null
  const surface = model ? null : scopedSurface(o)
  const kind = nonEmptyString(o.kind)?.toLowerCase() ?? ''
  const modelScoped = !!model && (kind === 'weekly_scoped' || kind.startsWith('weekly_model') || !!modelId)
  const role: Metric['role'] = kind === 'session' || nonEmptyString(o.group)?.toLowerCase() === 'session'
    ? 'session'
    : kind === 'weekly_all' ? 'weekly' : modelScoped ? 'model' : 'other'
  return {
    ...percentMetric(label, used, resetFrom(o.resets_at), primary),
    key: modelId ? `model:${modelId}` : modelScoped
      ? `model:${slug(label)}`
      : surface ? `${kind || 'limit'}:${slug(surface)}` : kind || label.toLowerCase(),
    role,
    modelId: modelId ?? (modelScoped ? slug(label) : null),
    active: boolValue(o.is_active),
  }
}

function limitMetrics(limits: unknown): Metric[] {
  if (!Array.isArray(limits)) return []
  const metrics: Metric[] = []
  let sawSession = false
  const seen = new Set<string>()
  for (const entry of limits) {
    const primary = limitIsSession(entry) && !sawSession
    const metric = limitMetric(entry, primary ? true : undefined)
    if (limitIsSession(entry)) sawSession = true
    if (!metric) continue
    const key = metric.key ?? metric.label
    if (seen.has(key)) continue
    seen.add(key)
    metrics.push(metric)
  }
  return metrics
}

function usageLabelFromKey(key: string): string {
  if (key === 'five_hour') return 'Session'
  if (key === 'seven_day') return 'Weekly'
  if (key.startsWith('seven_day_')) return titleCaseWords(key.slice('seven_day_'.length))
  return titleCaseWords(key)
}

function topLevelUsageMetrics(data: OAuthResponse): Metric[] {
  const metrics: Metric[] = []
  for (const [key, value] of Object.entries(data)) {
    if (key === 'extra_usage' || key === 'spend' || key === 'cedar_ember' || key === 'limits') continue
    const window = recordValue(value)
    if (!window || numberValue(window.utilization) === undefined) continue
    const metric = usageMetric(usageLabelFromKey(key), window, key === 'five_hour' ? true : undefined)
    if (metric) metrics.push({
      ...metric,
      key,
      role: key === 'five_hour' ? 'session' : key === 'seven_day' ? 'weekly' : key.startsWith('seven_day_') ? 'model' : 'other',
      modelId: key.startsWith('seven_day_') ? key.slice('seven_day_'.length) : null,
    })
  }
  return metrics
}

function decimalScale(value: unknown): number {
  const n = numberValue(value)
  const places = n !== undefined && Number.isInteger(n) ? Math.min(4, Math.max(0, n)) : 2
  return 10 ** places
}

interface Money { amount: number; currency: string; exponent: number }

function moneyValue(value: unknown): Money | null {
  const o = recordValue(value)
  const amount = numberValue(o?.amount_minor)
  const exponent = numberValue(o?.exponent)
  const currency = nonEmptyString(o?.currency)
  if (amount === undefined || amount < 0 || exponent === undefined || !Number.isInteger(exponent) || exponent < 0 || exponent > 4 || !currency) return null
  return { amount, currency: currency.toUpperCase(), exponent }
}

/**
 * The plan's monthly spend: the exact `spend` budget (Enterprise seats and
 * newer plans) when used and limit agree on currency and scale, else the older
 * `extra_usage` block. Both are minor units.
 */
export function spendMetric(data: Record<string, unknown>): Metric | null {
  const spend = recordValue(data.spend)
  if (spend && boolValue(spend.enabled)) {
    const used = moneyValue(spend.used)
    const limit = moneyValue(spend.limit)
    if (used && (!limit || (limit.currency === used.currency && limit.exponent === used.exponent))) {
      const scale = 10 ** used.exponent
      if (used.amount > 0 || (limit && limit.amount > 0)) {
        return {
          key: 'extra_usage', role: 'unbounded', label: 'Spend', used: used.amount / scale,
          limit: limit && limit.amount > 0 ? limit.amount / scale : null,
          format: { kind: 'dollars', currency: used.currency },
        }
      }
    }
  }
  const extra = recordValue(data.extra_usage)
  if (!extra || !boolValue(extra.is_enabled)) return null
  const usedCredits = numberValue(extra.used_credits)
  const monthlyLimit = numberValue(extra.monthly_limit)
  if (usedCredits === undefined || !(usedCredits > 0 || (monthlyLimit !== undefined && monthlyLimit > 0))) return null
  const scale = decimalScale(extra.decimal_places)
  return {
    key: 'extra_usage', role: 'unbounded', label: 'Extra', used: finite(usedCredits) / scale,
    limit: monthlyLimit !== undefined && monthlyLimit > 0 ? monthlyLimit / scale : null,
    format: { kind: 'dollars', currency: nonEmptyString(extra.currency) ?? 'USD' },
  }
}

// Observed grants hold a reset or two; a larger inventory is treated as malformed.
const MAX_RESET_CREDITS = 50

/**
 * Free limit resets ("Reset for free" in Claude's usage settings) from the
 * `cedar_ember` block. Only the count is kept: grant ids are redemption
 * handles and never leave this function. Tokmon never redeems them.
 */
export function resetCreditCount(block: unknown, nowMs = Date.now()): number | null {
  const o = recordValue(block)
  if (!o || o.eligible !== true || !Array.isArray(o.grants)) return null
  let count = 0
  for (const raw of o.grants.slice(0, 200)) {
    const grant = recordValue(raw)
    const left = numberValue(grant?.resets_left)
    if (!grant || left === undefined || !Number.isInteger(left) || left <= 0) continue
    if (grant.paused !== false) continue
    const startsAt = typeof grant.starts_at === 'string' ? Date.parse(grant.starts_at) : NaN
    if (Number.isFinite(startsAt) && startsAt > nowMs) continue
    const endsAt = typeof grant.ends_at === 'string' ? Date.parse(grant.ends_at) : NaN
    if (Number.isFinite(endsAt) && endsAt <= nowMs) continue
    count += left
    if (count > MAX_RESET_CREDITS) return null
  }
  return count
}

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
// Remember tokens whose account rejects `?cedar_ember=1` with 400 so we don't
// double-request on every billing poll.
const noCedarEmberTokens = new Set<string>()
const MAX_NO_CEDAR_TOKENS = 128

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16)
}

function usageRequest(token: string, url: string): Promise<Response> {
  return fetch(url, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'anthropic-beta': 'oauth-2025-04-20',
      'Accept': 'application/json',
      'User-Agent': 'tokmon',
    },
    signal: AbortSignal.timeout(10000),
  })
}

// `cedar_ember=1` adds the reset-credit inventory, the same read Claude Code's
// /usage makes. An account the server will not answer that for gets one retry
// without it and is memoized per token; a token missing the profile scope fails either way.
async function fetchUsage(token: string): Promise<Response> {
  const hash = tokenHash(token)
  if (noCedarEmberTokens.has(hash)) return usageRequest(token, USAGE_URL)
  const res = await usageRequest(token, `${USAGE_URL}?cedar_ember=1`)
  if (res.status !== 400 && res.status !== 403) return res
  const body = await res.text().catch(() => '')
  if (res.status === 403 && body.includes('user:profile')) return new Response(body, { status: 403 })
  const retry = await usageRequest(token, USAGE_URL)
  if (retry.ok && res.status === 400) {
    if (noCedarEmberTokens.size >= MAX_NO_CEDAR_TOKENS) noCedarEmberTokens.clear()
    noCedarEmberTokens.add(hash)
  }
  return retry
}

export async function claudeBilling(account: Account): Promise<BillingResult> {
  const identity = readClaudeIdentity(account.homeDir)
  if (account.quotaSource) {
    const fetched = await fetchQuotaSource(account.quotaSource, { 'anthropic-beta': 'oauth-2025-04-20' })
    const plan = identity.plan ?? null
    if (!fetched.ok) return { plan, metrics: [], error: fetched.error, ...identityFields(identity) }
    return claudeUsageResponse(fetched.response, plan, identity, 'API key rejected')
  }
  const { auth, sharedAccountEmail, expired } = await getAuth(account.homeDir, identity.accountUuid)
  if (!auth) {
    const error = sharedAccountEmail !== undefined
      ? `This Claude home is logged out — shared keychain is ${sharedAccountEmail ?? 'another account'}; run claude here`
      : expired
        ? 'Token expired — run claude to refresh'
        : 'No OAuth token — run claude and log in'
    return { plan: identity.plan ?? null, metrics: [], error, ...identityFields(identity) }
  }
  const plan = identity.plan ?? planLabel(auth)

  try {
    const res = await fetchUsage(auth.token)
    return claudeUsageResponse(res, plan, identity, 'Token expired — run claude to refresh')
  } catch {
    return { plan, metrics: [], error: 'Network error', ...identityFields(identity) }
  }
}

export async function claudeUsageResponse(
  res: Response,
  plan: string | null,
  identity: ReturnType<typeof readClaudeIdentity>,
  unauthorizedError: string,
  nowMs = Date.now(),
): Promise<BillingResult> {
  if (res.status === 429) {
    const retryAfter = numberValue(res.headers.get('retry-after'))
    const retryText = retryAfter !== undefined ? ` — retry in ~${Math.ceil(retryAfter / 60)}m` : ' — retrying next poll'
    return { plan, metrics: [], error: `Rate limited${retryText}`, ...identityFields(identity) }
  }
  if (res.status === 401) return { plan, metrics: [], error: unauthorizedError, ...identityFields(identity) }
  if (res.status === 403) {
    const body = await res.text().catch(() => '')
    // Long-lived `claude setup-token` tokens carry only user:inference.
    const error = body.includes('user:profile')
      ? 'Token lacks the user:profile scope — run claude and log in (setup tokens cannot read usage)'
      : 'API 403'
    return { plan, metrics: [], error, ...identityFields(identity) }
  }
  if (!res.ok) return { plan, metrics: [], error: `API ${res.status}`, ...identityFields(identity) }

  const data = await readJson<OAuthResponse>(res)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { plan, metrics: [], error: 'Unexpected API response', ...identityFields(identity) }
  const metrics: Metric[] = limitMetrics(data.limits)
  if (metrics.length === 0) metrics.push(...topLevelUsageMetrics(data))
  const spend = spendMetric(data)
  if (spend) metrics.push(spend)
  const resets = resetCreditCount(data.cedar_ember, nowMs)
  if (resets !== null && resets > 0) {
    metrics.push({ key: 'reset_credits', role: 'unbounded', label: 'Resets', used: resets, limit: null, format: { kind: 'count', suffix: 'available' } })
  }
  return { plan, metrics, error: null, ...identityFields(identity) }
}
