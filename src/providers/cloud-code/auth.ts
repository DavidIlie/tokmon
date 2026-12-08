import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readJson } from '../../http'

const GOOGLE_OAUTH_URL = 'https://oauth2.googleapis.com/token'

const GOOGLE_OAUTH_CLIENT_REGEX =
  /OAUTH_CLIENT_ID\s*=\s*["']([0-9]{6,}-[a-z0-9]+\.apps\.googleusercontent\.com)["']\s*;?\s*(?:var|const|let)?\s*OAUTH_CLIENT_SECRET\s*=\s*["'](GOCSPX-[A-Za-z0-9_-]+)["']/s
const MAX_BUNDLE_READ = 32 * 1024 * 1024

interface GoogleOAuthClient {
  clientId: string
  clientSecret: string
}
// Only a *successful* discovery is memoized.  A transient failure (gemini-cli
// not installed yet, spawnSync timeout under load) must be retried on the next
// call, or one blip permanently breaks token refresh in the long-running daemon.
let cachedClient: GoogleOAuthClient | undefined

export interface CloudCodeToken {
  accessToken: string | null
  refreshToken?: string | null
  expirySeconds?: number | null
}

// Unbundled gemini-cli-core keeps the constants in their own module, separated
// by comments, so the adjacent-pair regex above cannot match. Accept the file
// only when it names exactly one client id and one secret, so an id is never
// paired with an unrelated secret.
const OAUTH_CLIENT_ID_REGEX = /OAUTH_CLIENT_ID\s*=\s*["']([0-9]{6,}-[a-z0-9]+\.apps\.googleusercontent\.com)["']/g
const OAUTH_CLIENT_SECRET_REGEX = /OAUTH_CLIENT_SECRET\s*=\s*["'](GOCSPX-[A-Za-z0-9_-]+)["']/g
const CORE_OAUTH_MODULE = join('dist', 'src', 'code_assist', 'oauth2.js')

export function parseGoogleOAuthClient(contents: string): GoogleOAuthClient | null {
  const paired = GOOGLE_OAUTH_CLIENT_REGEX.exec(contents)
  if (paired) return { clientId: paired[1], clientSecret: paired[2] }
  const ids = [...new Set([...contents.matchAll(OAUTH_CLIENT_ID_REGEX)].map(m => m[1]))]
  const secrets = [...new Set([...contents.matchAll(OAUTH_CLIENT_SECRET_REGEX)].map(m => m[1]))]
  return ids.length === 1 && secrets.length === 1 ? { clientId: ids[0], clientSecret: secrets[0] } : null
}

function geminiPackageRoots(): string[] {
  const roots: string[] = []
  const addRoot = (nodeModulesRoot: string) => {
    if (nodeModulesRoot) roots.push(join(nodeModulesRoot, '@google', 'gemini-cli'))
  }
  const home = homedir()
  if (process.platform === 'win32') {
    addRoot(join(process.env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'npm', 'node_modules'))
  } else {
    addRoot('/opt/homebrew/lib/node_modules')
    addRoot('/usr/local/lib/node_modules')
    addRoot('/opt/homebrew/opt/gemini-cli/libexec/lib/node_modules')
    addRoot('/usr/local/opt/gemini-cli/libexec/lib/node_modules')
    addRoot(join(home, '.npm-global', 'lib', 'node_modules'))
    addRoot(join(home, '.local', 'share', 'node_modules'))
    addRoot(join(home, '.bun', 'install', 'global', 'node_modules'))
  }

  try {
    const prefix = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['config', 'get', 'prefix'], {
      encoding: 'utf8',
      timeout: 5000,
      shell: process.platform === 'win32',
    })
    const root = typeof prefix.stdout === 'string' ? prefix.stdout.trim() : ''
    if (root && root !== 'undefined') {
      addRoot(process.platform === 'win32' ? join(root, 'node_modules') : join(root, 'lib', 'node_modules'))
    }
  } catch {
  }
  return roots
}

function resolvedGeminiBinary(): string | null {
  try {
    const which = process.platform === 'win32'
      ? spawnSync('where', ['gemini'], { encoding: 'utf8', timeout: 5000 })
      : spawnSync('sh', ['-lc', 'command -v gemini'], { encoding: 'utf8', timeout: 5000 })
    const resolved = typeof which.stdout === 'string' ? which.stdout.trim().split('\n')[0]?.trim() : ''
    return resolved || null
  } catch {
    return null
  }
}

// Walks up from the real `gemini` binary to the @google/gemini-cli package root.
// Bounded so an unrelated install higher up the tree cannot be picked instead.
async function packageRootFromBinary(binary: string): Promise<string | null> {
  let dir: string
  try { dir = dirname(await realpath(binary)) } catch { return null }
  for (let i = 0; i < 8; i++) {
    try {
      const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
      if (pkg?.name === '@google/gemini-cli') return dir
    } catch {}
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

async function readSmallFile(path: string): Promise<string | null> {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > MAX_BUNDLE_READ) return null
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function scanBundleDir(dir: string): Promise<GoogleOAuthClient | null> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return null
  }
  const targets = entries.filter(name => name === 'gemini.js' || (name.endsWith('.js') && name.startsWith('chunk-')))
  for (const name of targets) {
    const contents = await readSmallFile(join(dir, name))
    if (!contents || !contents.includes('OAUTH_CLIENT_SECRET')) continue
    const found = parseGoogleOAuthClient(contents)
    if (found) return found
  }
  return null
}

async function scanPackageRoot(root: string): Promise<GoogleOAuthClient | null> {
  for (const file of [
    join(root, CORE_OAUTH_MODULE),
    join(root, 'node_modules', '@google', 'gemini-cli-core', CORE_OAUTH_MODULE),
    join(dirname(root), 'gemini-cli-core', CORE_OAUTH_MODULE),
  ]) {
    const contents = await readSmallFile(file)
    const found = contents ? parseGoogleOAuthClient(contents) : null
    if (found) return found
  }
  return scanBundleDir(join(root, 'bundle'))
}

async function discoverGoogleOAuthClient(): Promise<GoogleOAuthClient | null> {
  try {
    const binary = resolvedGeminiBinary()
    if (binary) {
      const root = await packageRootFromBinary(binary)
      const found = root ? await scanPackageRoot(root) : null
      if (found) return found
      // Older layouts symlink straight into the bundle directory.
      try {
        const fromBundle = await scanBundleDir(dirname(await realpath(binary)))
        if (fromBundle) return fromBundle
      } catch {}
    }
    for (const root of [...new Set(geminiPackageRoots())]) {
      const found = await scanPackageRoot(root)
      if (found) return found
    }
  } catch {
  }
  return null
}

// Indirection so tests can drive discovery deterministically without spawning
// npm/gemini or touching the filesystem.
let discoverClient: () => Promise<GoogleOAuthClient | null> = discoverGoogleOAuthClient

function envClient(): GoogleOAuthClient | null {
  for (const [idKey, secretKey] of [
    ['TOKMON_GOOGLE_CLIENT_ID', 'TOKMON_GOOGLE_CLIENT_SECRET'],
    ['GEMINI_OAUTH_CLIENT_ID', 'GEMINI_OAUTH_CLIENT_SECRET'],
  ] as const) {
    const clientId = process.env[idKey]?.trim()
    const clientSecret = process.env[secretKey]?.trim()
    if (clientId && clientSecret) return { clientId, clientSecret }
  }
  return null
}

export async function resolveGoogleClient(): Promise<GoogleOAuthClient | null> {
  const fromEnv = envClient()
  if (fromEnv) return fromEnv
  if (cachedClient == null) {
    const client = await discoverClient()
    if (client) cachedClient = client
    return client
  }
  return cachedClient
}

/** Test-only: override discovery and clear the memoized client. */
export function __setDiscoverClientForTest(fn: (() => Promise<GoogleOAuthClient | null>) | null): void {
  discoverClient = fn ?? discoverGoogleOAuthClient
  cachedClient = undefined
  refreshedTokens.clear()
}

export type RefreshFailure = 'no-refresh-token' | 'no-client' | 'rejected' | 'unsupported-client' | 'network'

export type RefreshResult =
  | { ok: true; accessToken: string; expiresAtMs: number | null }
  | { ok: false; reason: RefreshFailure }

// Access tokens minted by a refresh live only in this process, keyed by a hash
// of the refresh token. Google refresh tokens for installed-app clients are not
// rotated by a refresh, and nothing here is written back to the tool's own
// credential file, so the official client's stored sign-in stays valid. The
// cache keeps a long-running daemon from asking Google for a new access token
// on every poll.
const refreshedTokens = new Map<string, { accessToken: string; expiresAtMs: number }>()
const REFRESH_SKEW_MS = 60_000
const DEFAULT_ACCESS_TOKEN_LIFETIME_MS = 55 * 60_000

function refreshKey(refreshToken: string): string {
  return createHash('sha256').update(refreshToken).digest('hex')
}

export function cachedRefreshedAccessToken(refreshToken: string | null | undefined, now = Date.now()): string | null {
  if (!refreshToken) return null
  const key = refreshKey(refreshToken)
  const hit = refreshedTokens.get(key)
  if (!hit) return null
  if (hit.expiresAtMs - REFRESH_SKEW_MS <= now) {
    refreshedTokens.delete(key)
    return null
  }
  return hit.accessToken
}

export function forgetRefreshedAccessToken(refreshToken: string | null | undefined): void {
  if (refreshToken) refreshedTokens.delete(refreshKey(refreshToken))
}

/** Google's shutdown of consumer Gemini CLI sign-in (June 2026) answers with these markers. */
export function isConsumerShutdownSignal(text: string): boolean {
  const normalized = text.toLowerCase()
  if (normalized.includes('unsupported_client') || normalized.includes('ineligibletiererror')) return true
  if (normalized.includes('no longer supported') && normalized.includes('gemini code assist')) return true
  return normalized.includes('migrate') && normalized.includes('antigravity') && normalized.includes('gemini')
}

export async function refreshAccessTokenDetailed(refreshToken: string | null | undefined): Promise<RefreshResult> {
  if (!refreshToken) return { ok: false, reason: 'no-refresh-token' }
  const client = await resolveGoogleClient()
  if (!client) return { ok: false, reason: 'no-client' }
  const body = new URLSearchParams({
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  })
  try {
    const res = await fetch(GOOGLE_OAUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      return { ok: false, reason: isConsumerShutdownSignal(text) ? 'unsupported-client' : 'rejected' }
    }
    const json = await readJson<{ access_token?: string; expires_in?: number }>(res)
    const accessToken = typeof json?.access_token === 'string' ? json.access_token.trim() : ''
    if (!accessToken) return { ok: false, reason: 'rejected' }
    const lifetimeMs = typeof json?.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in * 1000
      : DEFAULT_ACCESS_TOKEN_LIFETIME_MS
    const expiresAtMs = Date.now() + lifetimeMs
    refreshedTokens.set(refreshKey(refreshToken), { accessToken, expiresAtMs })
    return { ok: true, accessToken, expiresAtMs }
  } catch {
    return { ok: false, reason: 'network' }
  }
}

export async function refreshAccessToken(refreshToken: string | null | undefined): Promise<string | null> {
  const result = await refreshAccessTokenDetailed(refreshToken)
  return result.ok ? result.accessToken : null
}
