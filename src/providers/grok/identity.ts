import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { envDir, expandHome } from '../../config'
import { decodeBase64UrlJson } from '../_shared/jwt'

export interface GrokIdentity {
  email?: string
  displayName?: string
  userId?: string
  teamId?: string
  tier?: number
  expiresAt?: number
  /** `team` for team principals, whose billing surface reports no personal quota. */
  principalType?: string
  authMode?: string
}

export interface GrokAuthEntry {
  key: string
  refresh_token?: string
  expires_at?: string
  create_time?: string
  email?: string
  first_name?: string
  last_name?: string
  user_id?: string
  team_id?: string
  principal_type?: string
  auth_mode?: string
  oidc_issuer?: string
  oidc_client_id?: string
}

/** GROK_HOME wins; alt accounts pass homeDir (either a grok home or a user home containing `.grok`). */
export function grokHomes(homeDir?: string): string[] {
  if (homeDir) {
    const base = expandHome(homeDir)
    return [...new Set([join(base, '.grok'), base])]
  }
  const homes: string[] = []
  const env = envDir('GROK_HOME')
  if (env) homes.push(env)
  homes.push(join(homedir(), '.grok'))
  return [...new Set(homes)]
}

export function grokAuthPaths(homeDir?: string): string[] {
  const explicit = homeDir ? undefined : process.env.GROK_AUTH_PATH
  const paths = grokHomes(homeDir).map(h => join(h, 'auth.json'))
  return explicit ? [explicit, ...paths] : paths
}

/** The grok home that holds this account's auth.json, so a spawned CLI reads the same login. */
export function grokAuthHome(homeDir?: string): string | undefined {
  for (const home of grokHomes(homeDir)) {
    try {
      readFileSync(join(home, 'auth.json'))
      return home
    } catch { /* next */ }
  }
  return undefined
}

function isAuthEntry(v: unknown): v is GrokAuthEntry {
  return !!v && typeof v === 'object' && typeof (v as GrokAuthEntry).key === 'string' && !!(v as GrokAuthEntry).key
}

/** Prefer grok.com OIDC session over API-key scopes (billing needs session auth). */
export function readGrokAuth(homeDir?: string): GrokAuthEntry | null {
  const inline = homeDir ? undefined : process.env.GROK_AUTH?.trim()
  if (inline) {
    try {
      const parsed = JSON.parse(inline)
      const fromInline = pickAuthEntry(parsed)
      if (fromInline) return fromInline
    } catch { /* fall through to files */ }
  }

  for (const path of grokAuthPaths(homeDir)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8'))
      const entry = pickAuthEntry(parsed)
      if (entry) return entry
    } catch { /* try next */ }
  }
  return null
}

// `grok login` keys auth.json by scope. Current builds write `https://auth.x.ai::<client-id>`;
// older ones wrote `https://auth.x.ai` or the legacy `https://accounts.x.ai/sign-in` session.
const OIDC_SCOPE_PREFIX = 'https://auth.x.ai::'
const OIDC_SCOPE = 'https://auth.x.ai'
const LEGACY_SESSION_SCOPE = 'https://accounts.x.ai/sign-in'

export function pickAuthEntry(parsed: unknown): GrokAuthEntry | null {
  if (!parsed || typeof parsed !== 'object') return null
  const map = parsed as Record<string, unknown>

  // Flat single-entry shape (defensive)
  if (isAuthEntry(map)) return map

  const entries = Object.entries(map)
    .filter(([, v]) => isAuthEntry(v))
    .map(([k, v]) => ({ key: k, entry: v as GrokAuthEntry }))
  if (entries.length === 0) return null

  const authTime = (entry: GrokAuthEntry): number => {
    const value = Date.parse(entry.create_time ?? entry.expires_at ?? '')
    return Number.isFinite(value) ? value : 0
  }
  const newest = (pool: typeof entries) =>
    [...pool].sort((a, b) => authTime(b.entry) - authTime(a.entry))[0]?.entry ?? null

  const rank = (scope: string): number => {
    if (scope.startsWith(OIDC_SCOPE_PREFIX)) return 0
    if (scope === OIDC_SCOPE) return 1
    if (scope === LEGACY_SESSION_SCOPE || scope.includes('/sign-in')) return 2
    // API-key scopes (`xai::api_key`) last: they bill the API, not the subscription.
    if (scope.startsWith('xai::')) return 4
    return 3
  }
  const best = Math.min(...entries.map(e => rank(e.key)))
  return newest(entries.filter(e => rank(e.key) === best))
}

/** API keys (`xai-…`) authenticate the public API, never the CLI billing surface. */
export function isGrokApiKey(key: string): boolean {
  return key.trim().toLowerCase().startsWith('xai-')
}

export function grokAuthExpired(entry: GrokAuthEntry, now = Date.now()): boolean {
  const expires = entry.expires_at ? Date.parse(entry.expires_at) : NaN
  return Number.isFinite(expires) && now >= expires
}

export function readGrokIdentity(homeDir?: string): GrokIdentity {
  const entry = readGrokAuth(homeDir)
  if (!entry) return {}
  const payload = entry.key.includes('.') ? decodeBase64UrlJson(entry.key.split('.')[1]) : null
  const tier = typeof payload?.tier === 'number' ? payload.tier : undefined
  const expiresAt = entry.expires_at ? Date.parse(entry.expires_at) : undefined
  const str = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined
  const name = [str(entry.first_name), str(entry.last_name)].filter(Boolean).join(' ')
  return {
    email: str(entry.email),
    displayName: name || undefined,
    userId: str(entry.user_id),
    teamId: str(entry.team_id),
    tier,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : undefined,
    principalType: str(entry.principal_type),
    authMode: str(entry.auth_mode),
  }
}

/** The installed CLI's version when it recorded one; never a guessed value. */
export function grokClientVersion(homeDir?: string): string | undefined {
  for (const home of grokHomes(homeDir)) {
    try {
      const v = readFileSync(join(home, '.metadata_version'), 'utf-8').trim()
      if (/^\d+\.\d+\.\d+/.test(v)) return v
    } catch { /* next */ }
  }
  return undefined
}
