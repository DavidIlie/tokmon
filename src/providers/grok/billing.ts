import { readJson } from '../../http'
import type { Account, BillingResult } from '../types'
import { identityFields } from '../_shared/identity'
import { ACP_METHOD_NOT_FOUND, fetchGrokAcpBilling, type GrokAcpResult } from './acp'
import { grokCreditMetrics, grokPlanName, parseGrokCredits, type GrokCreditsSnapshot } from './credits'
import {
  grokAuthExpired,
  grokAuthHome,
  grokClientVersion,
  isGrokApiKey,
  readGrokAuth,
  readGrokIdentity,
  type GrokAuthEntry,
  type GrokIdentity,
} from './identity'

// The Grok CLI's own billing backend. Fixed host: the session bearer is never sent anywhere
// else (GROK_CLI_CHAT_PROXY_BASE_URL redirects inference, not this read).
const PROXY_BASE = 'https://cli-chat-proxy.grok.com'
const BILLING_URL = `${PROXY_BASE}/v1/billing?format=credits`
const SETTINGS_URL = `${PROXY_BASE}/v1/settings`
const BILLING_TIMEOUT_MS = 12_000
const SETTINGS_TIMEOUT_MS = 2_000

export interface GrokBillingDeps {
  acp?: (grokHome: string | undefined) => Promise<GrokAcpResult>
  fetch?: typeof fetch
}

function proxyHeaders(auth: GrokAuthEntry, homeDir?: string): Record<string, string> {
  const version = grokClientVersion(homeDir)
  return {
    Authorization: `Bearer ${auth.key}`,
    // The CLI-proxy only accepts the CLI's OIDC token when told which auth scheme it is.
    'x-xai-token-auth': 'xai-grok-cli',
    ...(version ? { 'x-grok-client-version': version } : {}),
    Accept: 'application/json',
    'User-Agent': 'tokmon',
  }
}

type ProxyOutcome =
  | { ok: true; snapshot: GrokCreditsSnapshot }
  | { ok: false; error: string; auth?: boolean }

async function fetchProxyBilling(auth: GrokAuthEntry, homeDir: string | undefined, doFetch: typeof fetch): Promise<ProxyOutcome> {
  try {
    const res = await doFetch(BILLING_URL, {
      headers: proxyHeaders(auth, homeDir),
      signal: AbortSignal.timeout(BILLING_TIMEOUT_MS),
    })
    if (res.status === 401 || res.status === 403) {
      return { ok: false, auth: true, error: 'Grok sign-in was rejected — open `grok` (or run `grok login`) to refresh it' }
    }
    if (!res.ok) return { ok: false, error: `Billing HTTP ${res.status}` }
    const snapshot = parseGrokCredits(await readJson<unknown>(res))
    return snapshot ? { ok: true, snapshot } : { ok: false, error: 'Grok billing returned no usage' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Billing request failed' }
  }
}

/** Plan names live on /v1/settings, not on the credits payload. Best effort, short budget. */
async function fetchSettingsTier(auth: GrokAuthEntry, homeDir: string | undefined, doFetch: typeof fetch): Promise<string | null> {
  try {
    const res = await doFetch(SETTINGS_URL, {
      headers: proxyHeaders(auth, homeDir),
      signal: AbortSignal.timeout(SETTINGS_TIMEOUT_MS),
    })
    if (!res.ok) return null
    const data = await readJson<any>(res)
    return grokPlanName(data?.subscription_tier_display)
  } catch {
    return null
  }
}

function fallbackPlan(identity: GrokIdentity): string {
  if (identity.authMode?.toLowerCase() === 'oidc') return 'SuperGrok'
  return identity.tier !== undefined ? `Tier ${identity.tier}` : 'Grok'
}

function result(snapshot: GrokCreditsSnapshot, plan: string, identity: GrokIdentity): BillingResult {
  const metrics = grokCreditMetrics(snapshot)
  return {
    plan,
    metrics,
    error: metrics.length ? null : 'Grok billing reported no usage',
    ...identityFields(identity),
  }
}

export async function grokBilling(account: Account, deps: GrokBillingDeps = {}): Promise<BillingResult> {
  const doFetch = deps.fetch ?? fetch
  const identity = readGrokIdentity(account.homeDir)
  const auth = readGrokAuth(account.homeDir)
  const usableAuth = auth && !isGrokApiKey(auth.key) ? auth : null
  const isTeam = identity.principalType?.toLowerCase() === 'team'
  const fail = (error: string, plan: string | null = null): BillingResult =>
    ({ plan, metrics: [], error, ...identityFields(identity) })

  // 1. The official CLI over ACP. It reads and refreshes its own login. An alternate account
  // runs it against that account's GROK_HOME; without one the CLI would answer for the default login.
  const grokHome = account.homeDir ? grokAuthHome(account.homeDir) ?? null : undefined
  const acp: GrokAcpResult = grokHome === null
    ? { ok: false, reason: 'missing', message: 'No Grok login for this account' }
    : await (deps.acp ?? (home => fetchGrokAcpBilling({ grokHome: home })))(grokHome)
  if (acp.ok) {
    const snapshot = parseGrokCredits(acp.result)
    if (snapshot && (snapshot.usedPercent !== null || snapshot.prepaidUsd !== null)) {
      const tier = snapshot.subscriptionTier
        ?? (usableAuth && !grokAuthExpired(usableAuth) ? await fetchSettingsTier(usableAuth, account.homeDir, doFetch) : null)
      return result(snapshot, tier ?? fallbackPlan(identity), identity)
    }
  }
  const acpUnsupported = !acp.ok && acp.code === ACP_METHOD_NOT_FOUND

  // 2. The same read-only endpoint the CLI calls, with the CLI's stored login. Never refreshed here.
  if (!usableAuth) {
    if (!acp.ok && acp.reason === 'failed' && !acpUnsupported) return fail(acp.message)
    return fail(auth ? 'Grok billing needs a grok.com login — run `grok login`' : 'Not signed in — run `grok login`')
  }
  if (grokAuthExpired(usableAuth)) {
    return fail('Grok sign-in expired — open `grok` to refresh it')
  }
  const [proxy, tier] = await Promise.all([
    fetchProxyBilling(usableAuth, account.homeDir, doFetch),
    fetchSettingsTier(usableAuth, account.homeDir, doFetch),
  ])
  if (proxy.ok) {
    return result(proxy.snapshot, tier ?? proxy.snapshot.subscriptionTier ?? fallbackPlan(identity), identity)
  }
  if (isTeam && (acpUnsupported || !proxy.auth)) {
    return fail('Grok team usage is not available from the CLI billing surface', tier ?? fallbackPlan(identity))
  }
  return fail(proxy.error, tier)
}
