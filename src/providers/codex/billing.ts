import { readFile, readdir, stat as fsStat, access } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { readJson } from '../../http'
import type { Account, BillingResult } from '../types'
import { identityFields } from '../_shared/identity'
import { identityFromIdToken } from '../_shared/jwt'
import { numberValue } from '../_shared/metric'
import { readMacKeychainRaw } from '../_shared/keychain'
import { codexHomes } from './usage'
import { fetchQuotaSource } from '../_shared/quota-source'
import { readCodexAppServerRateLimits, type CodexAppServerResult } from './app-server'
import {
  codexLimitMetrics, codexPlanLabel, limitsFromAppServer, limitsFromRollout, limitsFromWham, rolloutLimitId,
} from './limits'

export { codexLimitMetrics, limitsFromAppServer, limitsFromWham } from './limits'

const DEFAULT_CHATGPT_BASE = 'https://chatgpt.com/backend-api'
// One budget for the whole read, inside the daemon's 30 s per-account fetch
// timeout. The CLI may use all but FALLBACK_RESERVE_MS of it, so a hung CLI
// still leaves the HTTP fallback time to answer.
const BILLING_BUDGET_MS = 20_000
const FALLBACK_RESERVE_MS = 8_000
const HTTP_TIMEOUT_MS = 10_000

interface CodexAuth {
  accessToken: string
  accountId?: string
  email?: string
  displayName?: string
  plan?: string
}

function chatGptPlanLabel(planType: unknown): string | null {
  if (typeof planType !== 'string' || !planType.trim()) return null
  const p = planType.trim().toLowerCase()
  const labels: Record<string, string> = {
    free: 'ChatGPT Free',
    go: 'ChatGPT Go',
    plus: 'ChatGPT Plus',
    pro: 'ChatGPT Pro',
    prolite: 'ChatGPT Pro Lite',
    team: 'ChatGPT Team',
    business: 'ChatGPT Business',
    enterprise: 'ChatGPT Enterprise',
    edu: 'ChatGPT Edu',
    education: 'ChatGPT Edu',
  }
  if (labels[p]) return labels[p]
  return `ChatGPT ${p.charAt(0).toUpperCase()}${p.slice(1)}`
}

function codexIdentity(idToken: unknown): Pick<CodexAuth, 'email' | 'displayName' | 'plan'> {
  const { email, displayName, payload } = identityFromIdToken(idToken)
  if (!payload) return {}
  const plan = chatGptPlanLabel(payload['https://api.openai.com/auth']?.chatgpt_plan_type)
  return { email, displayName, plan: plan ?? undefined }
}

function authFromJson(auth: any): CodexAuth | null {
  const accessToken = typeof auth?.tokens?.access_token === 'string' ? auth.tokens.access_token.trim() : ''
  if (!accessToken) return null
  const accountId = typeof auth?.tokens?.account_id === 'string' && auth.tokens.account_id.trim()
    ? auth.tokens.account_id.trim()
    : undefined
  return { accessToken, accountId, ...codexIdentity(auth?.tokens?.id_token) }
}

async function readAuthFile(home: string): Promise<CodexAuth | null> {
  try {
    return authFromJson(JSON.parse(await readFile(join(home, 'auth.json'), 'utf-8')))
  } catch {
    return null
  }
}

async function readKeychainAuth(): Promise<CodexAuth | null> {
  try {
    const raw = await readMacKeychainRaw('Codex Auth')
    return raw ? authFromJson(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

/** The stored login and the CODEX_HOME it belongs to, whose config.toml then applies to it. */
async function getAuth(homeDir?: string): Promise<{ auth: CodexAuth; home: string } | null> {
  const homes = codexHomes(homeDir)
  for (const home of homes) {
    const auth = await readAuthFile(home)
    if (auth) return { auth, home }
  }
  // The keychain "Codex Auth" item is a single machine-wide slot that belongs to
  // the default account — never attribute it to a custom-home (alt) account.
  // It pairs with the CLI's own home: CODEX_HOME, else ~/.codex.
  if (!homeDir && process.platform === 'darwin') {
    const auth = await readKeychainAuth()
    return auth ? { auth, home: homes[0] } : null
  }
  return null
}

/** The CODEX_HOME an alternate account's CLI should run against; undefined for the default account. */
async function appServerHome(homeDir?: string): Promise<string | null | undefined> {
  if (!homeDir) return undefined
  for (const home of codexHomes(homeDir)) {
    for (const marker of ['auth.json', 'config.toml', 'sessions']) {
      try { await access(join(home, marker)); return home } catch {}
    }
  }
  // Not a Codex home: starting the CLI there would only create one.
  return null
}

/**
 * Honour `chatgpt_base_url` from config.toml as the CLI does (self-hosted or
 * regional backends), read from the same home the login came from.
 */
async function chatGptBaseUrl(home: string): Promise<string> {
  let contents: string
  try { contents = await readFile(join(home, 'config.toml'), 'utf-8') } catch { return DEFAULT_CHATGPT_BASE }
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim()
    if (line.startsWith('[')) break
    const match = /^chatgpt_base_url\s*=\s*["']?([^"']+)["']?$/.exec(line)
    if (!match) continue
    let base = match[1].trim().replace(/\/+$/, '')
    if (!/^https:\/\//.test(base)) return DEFAULT_CHATGPT_BASE
    if (/^https:\/\/(chatgpt\.com|chat\.openai\.com)$/.test(base)) base += '/backend-api'
    return base
  }
  return DEFAULT_CHATGPT_BASE
}

function usageUrl(base: string): string {
  // ChatGPT backends serve /wham/usage; a Codex API gateway serves /api/codex/usage.
  return base.includes('/backend-api') ? `${base}/wham/usage` : `${base}/api/codex/usage`
}

export type AppServerReader = (options: { codexHome?: string; deadline?: number }) => Promise<CodexAppServerResult>

async function appServerBilling(
  account: Account, auth: CodexAuth | null, read: AppServerReader, deadline: number,
): Promise<{ result: BillingResult | null; failure?: string }> {
  const home = await appServerHome(account.homeDir)
  if (home === null) return { result: null, failure: 'missing' }
  const reply = await read(home ? { codexHome: home, deadline } : { deadline })
  if (!reply.ok) return { result: null, failure: reply.reason }
  const limits = limitsFromAppServer(reply.rateLimits)
  const metrics = codexLimitMetrics(limits)
  if (metrics.length === 0) return { result: null, failure: 'empty' }
  const accountPlan = typeof reply.account?.planType === 'string' ? reply.account.planType : undefined
  const accountEmail = typeof reply.account?.email === 'string' ? reply.account.email : undefined
  return {
    result: {
      plan: auth?.plan ?? codexPlanLabel(limits.planType ?? accountPlan),
      metrics,
      error: null,
      ...identityFields({ email: auth?.email ?? accountEmail, displayName: auth?.displayName }),
    },
  }
}

function remainingTimeout(deadline: number): number {
  return Math.min(HTTP_TIMEOUT_MS, deadline - Date.now())
}

async function fetchResetCredits(base: string, headers: Record<string, string>, deadline: number): Promise<number | undefined> {
  const timeout = remainingTimeout(deadline)
  if (timeout <= 0) return undefined
  try {
    const res = await fetch(`${base}/wham/rate-limit-reset-credits`, {
      headers: {
        ...headers,
        'OpenAI-Beta': 'codex-1',
        'originator': 'Codex Desktop',
      },
      signal: AbortSignal.timeout(timeout),
    })
    if (!res.ok) return undefined
    const data = await readJson<any>(res)
    const count = numberValue(data?.available_count ?? data?.available ?? data?.remaining)
    return count !== undefined && count >= 0 ? count : undefined
  } catch {
    return undefined
  }
}

// Fallback when the CLI cannot be started (not on PATH, older than app-server) or does not answer in time:
// the same read-only endpoint the CLI calls, with the CLI's own stored token.
// Tokmon never refreshes that token, so it can never rotate the CLI's login away.
async function liveBilling(
  auth: CodexAuth, home: string, deadline: number, failure?: { status?: number },
): Promise<BillingResult | null> {
  try {
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${auth.accessToken}`,
      'Accept': 'application/json',
      'User-Agent': 'tokmon',
    }
    if (auth.accountId) headers['ChatGPT-Account-Id'] = auth.accountId

    const base = await chatGptBaseUrl(home)
    const timeout = remainingTimeout(deadline)
    if (timeout <= 0) return null
    const res = await fetch(usageUrl(base), { headers, signal: AbortSignal.timeout(timeout) })
    if (!res.ok) {
      if (failure) failure.status = res.status
      return null
    }
    const data = await readJson<any>(res)
    if (!data || typeof data !== 'object') return null

    const headerPct = (name: string): number | undefined => {
      const h = res.headers.get(name)
      if (h === null || h.trim() === '') return undefined
      const n = Number(h)
      return Number.isFinite(n) ? n : undefined
    }
    const limits = limitsFromWham(data, headerPct)
    // Prefer the value already in the usage response; only pay for a second round-trip when absent.
    if (limits.resetCredits === undefined && base.includes('/backend-api')) {
      limits.resetCredits = await fetchResetCredits(base, headers, deadline)
    }
    const metrics = codexLimitMetrics(limits)
    if (metrics.length === 0) return null
    return { plan: auth.plan ?? codexPlanLabel(limits.planType), metrics, error: null, ...identityFields(auth) }
  } catch {
    return null
  }
}

const SNAPSHOT_CANDIDATES = 8
const SNAPSHOT_STALE_MS = 24 * 3_600_000
const MAX_SNAPSHOT_SCAN_DIRS = 512
const MAX_SNAPSHOT_SCAN_FILES = 4096
const MAX_SNAPSHOT_TAIL_BYTES = 8 * 1024 * 1024

async function newestRolloutFiles(homeDir?: string): Promise<{ path: string; mtime: number }[]> {
  const all: { path: string; mtime: number }[] = []
  for (const home of codexHomes(homeDir)) {
    const stack = [join(home, 'sessions')]
    let visitedDirs = 0
    let visitedFiles = 0
    while (stack.length > 0 && visitedDirs < MAX_SNAPSHOT_SCAN_DIRS && visitedFiles < MAX_SNAPSHOT_SCAN_FILES) {
      const dir = stack.pop()!
      let entries
      try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
      entries.sort((a, b) => a.name.localeCompare(b.name))
      visitedDirs++
      for (const entry of entries) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) {
          stack.push(path)
          continue
        }
        visitedFiles++
        if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !entry.name.includes('rollout-')) continue
        try {
          const s = await fsStat(path)
          // Floored: mtimeMs is fractional, and asOfMs crosses the RPC boundary
          // whose wire schema requires an integer — a fraction would fail the
          // snapshot encode for every subscriber, not just this account.
          all.push({ path, mtime: Math.floor(s.mtimeMs) })
        } catch {}
        if (visitedFiles >= MAX_SNAPSHOT_SCAN_FILES) break
      }
    }
  }
  return all.sort((a, b) => b.mtime - a.mtime).slice(0, SNAPSHOT_CANDIDATES)
}

/** The newest `rate_limits` snapshot per limit id. Model-specific ids must not overwrite the main allowance. */
export async function lastRateLimits(path: string): Promise<Map<string, Record<string, any>> | null> {
  const byId = new Map<string, Record<string, any>>()
  try {
    const size = (await fsStat(path)).size
    const input = createReadStream(path, { start: Math.max(0, size - MAX_SNAPSHOT_TAIL_BYTES) })
    input.on('error', () => {})
    const rl = createInterface({ input, crlfDelay: Infinity })
    for await (const line of rl) {
      if (!line.includes('rate_limits')) continue
      try {
        const snapshot = JSON.parse(line)?.payload?.rate_limits
        if (!snapshot || typeof snapshot !== 'object') continue
        // Proxied sessions record an empty shell (every window null); it says nothing.
        if (!snapshot.primary && !snapshot.secondary && !snapshot.credits && !snapshot.individual_limit) continue
        byId.set(rolloutLimitId(snapshot), snapshot)
      } catch {}
    }
  } catch {
    return null
  }
  return byId.size > 0 ? byId : null
}

// A brand-new session file has no rate_limits yet, so walk newest-first until one does.
async function snapshotBilling(homeDir?: string, auth: CodexAuth | null = null): Promise<(BillingResult & { asOfMs: number }) | null> {
  for (const file of await newestRolloutFiles(homeDir)) {
    const byId = await lastRateLimits(file.path)
    if (!byId) continue
    const limits = limitsFromRollout(byId)
    if (!limits) continue
    const metrics = codexLimitMetrics(limits)
    if (metrics.length === 0) continue
    return { plan: auth?.plan ?? codexPlanLabel(limits.planType), metrics, error: null, asOfMs: file.mtime, ...identityFields(auth) }
  }
  return null
}

export async function codexBilling(
  account: Account,
  deps: { readAppServer?: AppServerReader; budgetMs?: number; fallbackReserveMs?: number } = {},
): Promise<BillingResult> {
  if (account.quotaSource) {
    const fetched = await fetchQuotaSource(account.quotaSource, {
      'OpenAI-Beta': 'codex-1',
      originator: 'Codex Desktop',
    })
    if (!fetched.ok) return { plan: null, metrics: [], error: fetched.error }
    const res = fetched.response
    if (res.status === 429) return { plan: null, metrics: [], error: 'Rate limited — retrying next poll' }
    if (res.status === 401) return { plan: null, metrics: [], error: 'API key rejected' }
    if (!res.ok) return { plan: null, metrics: [], error: `API ${res.status}` }
    const data = await readJson<any>(res)
    if (!data || typeof data !== 'object') return { plan: null, metrics: [], error: 'Unexpected API response' }
    const limits = limitsFromWham(data)
    const metrics = codexLimitMetrics(limits)
    if (metrics.length === 0) return { plan: chatGptPlanLabel(limits.planType), metrics: [], error: 'Unexpected API response' }
    return { plan: chatGptPlanLabel(limits.planType), metrics, error: null }
  }
  const deadline = Date.now() + (deps.budgetMs ?? BILLING_BUDGET_MS)
  const stored = await getAuth(account.homeDir)
  const auth = stored?.auth ?? null

  // 1. The official CLI's own answer (it owns and refreshes the login).
  const viaCli = await appServerBilling(
    account, auth, deps.readAppServer ?? readCodexAppServerRateLimits, deadline - (deps.fallbackReserveMs ?? FALLBACK_RESERVE_MS),
  )
  if (viaCli.result) return viaCli.result

  // 2. The endpoint the CLI itself calls, with its stored token, read-only.
  const failure: { status?: number } = {}
  if (stored) {
    const live = await liveBilling(stored.auth, stored.home, deadline, failure)
    if (live) return live
  }

  // 3. The newest snapshot the CLI wrote into a rollout log.
  const snap = await snapshotBilling(account.homeDir, auth)
  // Serve offline snapshots while they're plausibly current; a day-old snapshot
  // behind a failing live API is misinformation, not data. asOfMs stays on the
  // result so the UI can flag how old the served numbers really are.
  if (snap && Date.now() - snap.asOfMs < SNAPSHOT_STALE_MS) {
    return snap
  }
  // Without a token file the CLI may still be signed in (keyring storage); only
  // its own "not signed in" answer, or no CLI at all, means logged out.
  const signedOut = viaCli.failure === 'unauthenticated' || (!auth && viaCli.failure === 'missing')
  return {
    plan: auth?.plan ?? snap?.plan ?? null,
    metrics: [],
    error: signedOut
      ? 'Not logged in — run codex'
      : failure.status === 401
        ? 'Codex login expired — open codex to sign in again'
        : auth
          ? `Usage API failed${failure.status ? ` (HTTP ${failure.status})` : ''} — run codex to refresh`
          : 'Codex did not report usage — run codex to refresh',
    ...identityFields(auth),
  }
}
