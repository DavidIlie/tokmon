import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Account, BillingResult } from '../types'
import { decodeBase64UrlJson } from '../_shared/jwt'
import { hasFileMatching } from '../usage-core'
import { cloudCodeBucketsToMetrics, fetchCloudCodeQuota } from '../cloud-code'
import { geminiTmpDir, isGeminiSessionFile } from './usage'
import { geminiDir } from './paths'

export { geminiDir } from './paths'

export function geminiCredsPath(homeDir?: string): string {
  return join(geminiDir(homeDir), 'oauth_creds.json')
}

type GeminiAuthMethod = 'api-key' | 'vertex' | 'cloud-shell' | 'none'

// settings.json security.auth.selectedType values (Gemini CLI AuthType):
// oauth-personal, gemini-api-key, vertex-ai, compute-default-credentials.
export function authTypeFromSettings(settings: any): GeminiAuthMethod {
  const raw = settings?.security?.auth?.selectedType ?? settings?.selectedAuthType
  if (typeof raw !== 'string') return 'none'
  const value = raw.trim().toLowerCase()
  if (!value) return 'none'
  if (value.includes('vertex') || value.includes('use_vertex_ai')) return 'vertex'
  if (value.includes('gemini-api-key') || value.includes('api-key') || value.includes('use_gemini')) return 'api-key'
  if (value.includes('compute-default') || value.includes('cloud-shell') || value.includes('cloud_shell')) return 'cloud-shell'
  return 'none'
}

async function authMethodFromSettings(homeDir?: string): Promise<GeminiAuthMethod> {
  try {
    const raw = await readFile(join(geminiDir(homeDir), 'settings.json'), 'utf8')
    return authTypeFromSettings(JSON.parse(raw))
  } catch {
    return 'none'
  }
}

async function hasGeminiApiKeyFile(homeDir?: string): Promise<boolean> {
  try { await access(join(geminiDir(homeDir), 'api_key')); return true } catch {}
  try {
    const env = await readFile(join(geminiDir(homeDir), '.env'), 'utf8')
    return /^\s*GEMINI_API_KEY\s*=/m.test(env)
  } catch {
    return false
  }
}

function hasGeminiApiKeyEnv(): boolean {
  return ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY']
    .some(name => typeof process.env[name] === 'string' && process.env[name]!.trim() !== '')
}

async function noOAuthAuthMessage(homeDir?: string): Promise<string> {
  const settingsMethod = await authMethodFromSettings(homeDir)
  if (settingsMethod === 'api-key') return 'API key auth — quota needs Google login (run gemini)'
  if (settingsMethod === 'vertex') return 'Vertex AI auth — quota needs Google login (run gemini)'
  if (settingsMethod === 'cloud-shell') return 'Cloud Shell credentials — quota needs Google login (run gemini)'
  if (await hasGeminiApiKeyFile(homeDir) || hasGeminiApiKeyEnv()) {
    return 'API key auth — quota needs Google login (run gemini)'
  }
  // GEMINI_FORCE_ENCRYPTED_FILE_STORAGE=true keeps the sign-in in the OS
  // keychain instead of oauth_creds.json; Tokmon does not read keychains here.
  if (!homeDir && process.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE === 'true') {
    return 'Gemini sign-in is in encrypted storage — quota unavailable'
  }
  return 'Not signed in — run gemini and log in with Google'
}

export async function detectGemini(homeDir?: string): Promise<boolean> {
  let oauthOk = false
  try { await access(geminiCredsPath(homeDir)); oauthOk = true } catch {}
  return oauthOk || await hasGeminiChatSessions(homeDir)
}

async function hasGeminiChatSessions(homeDir?: string): Promise<boolean> {
  return hasFileMatching(geminiTmpDir(homeDir), isGeminiSessionFile, { maxDirs: 512 })
}

interface GeminiCreds {
  access_token?: string
  refresh_token?: string
  expiry_date?: number | string
  id_token?: string
  email?: string
  displayName?: string
  name?: string
}

function idTokenPayload(creds: GeminiCreds | null): any {
  return typeof creds?.id_token === 'string' && creds.id_token.includes('.')
    ? decodeBase64UrlJson(creds.id_token.split('.')[1])
    : null
}

function hostedDomain(creds: GeminiCreds | null): string | null {
  const hd = idTokenPayload(creds)?.hd
  return typeof hd === 'string' && hd.trim() ? hd.trim() : null
}

function geminiIdentity(creds: GeminiCreds | null): Pick<BillingResult, 'email' | 'displayName'> {
  const tokenPayload = idTokenPayload(creds)
  const email =
    (typeof creds?.email === 'string' && creds.email.trim())
    || (typeof tokenPayload?.email === 'string' && tokenPayload.email.trim())
    || null
  const displayName =
    (typeof creds?.displayName === 'string' && creds.displayName.trim())
    || (typeof creds?.name === 'string' && creds.name.trim())
    || (typeof tokenPayload?.name === 'string' && tokenPayload.name.trim())
    || null
  return { email, displayName }
}

// google-auth-library stores expiry_date in epoch milliseconds; tolerate a
// seconds value or a numeric string from hand-edited or older files.
function expirySeconds(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return null
  return Math.floor(n > 1e11 ? n / 1000 : n)
}

async function readGeminiCreds(path: string): Promise<GeminiCreds | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as GeminiCreds
  } catch {
    return null
  }
}

export async function geminiBilling(account: Account): Promise<BillingResult> {
  try {
    const creds = await readGeminiCreds(geminiCredsPath(account.homeDir))
    const identity = geminiIdentity(creds)
    const accessToken = typeof creds?.access_token === 'string' ? creds.access_token.trim() : ''
    const refreshToken = typeof creds?.refresh_token === 'string' ? creds.refresh_token.trim() : null
    if (!creds || (!accessToken && !refreshToken)) {
      return {
        plan: null,
        metrics: [],
        error: await noOAuthAuthMessage(account.homeDir),
        ...identity,
      }
    }
    const quota = await fetchCloudCodeQuota({
      accessToken: accessToken || null,
      refreshToken,
      expirySeconds: expirySeconds(creds.expiry_date),
    }, 'Token expired — run gemini', { hostedDomain: hostedDomain(creds) })
    if (!quota.ok) return { plan: quota.plan, metrics: [], error: quota.error, ...identity }
    return {
      plan: quota.plan,
      metrics: cloudCodeBucketsToMetrics(quota.buckets, { separateFlashLite: true }),
      error: null,
      ...identity,
    }
  } catch {
    return { plan: null, metrics: [], error: 'Gemini billing unavailable' }
  }
}
