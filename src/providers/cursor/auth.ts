import { execFile as execFileCb } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { envDir } from '../../config'
import { decodeBase64UrlJson } from '../_shared/jwt'
import { runSqlite, sqliteStatusMessage, type SqliteStatus } from './sqlite'

const execFile = promisify(execFileCb)

/**
 * Where Cursor keeps a signed-in session on this machine. Everything here is
 * read-only: Tokmon never refreshes, rotates or writes either credential, so it
 * cannot invalidate the session the official app or CLI depends on.
 */
export type CursorCredentialSource = 'ide' | 'cli'

export interface CursorCredential {
  token: string
  source: CursorCredentialSource
  /** Stable account subject from the JWT (`auth0|user_…` style), never sent anywhere. */
  subject: string | null
  /** JWT expiry in epoch milliseconds, when the token carries one. */
  expiresAtMs: number | null
}

export type CursorCredentialResult =
  | { kind: 'ok'; credential: CursorCredential }
  | { kind: 'missing'; message: string }
  | { kind: 'expired'; source: CursorCredentialSource; message: string }

/** Treat a token inside this margin as expired, like CodexBar's 60 s guard. */
const EXPIRY_MARGIN_MS = 60_000
const SAFE_STORAGE_PREFIX = 'cursor-safe-storage:v1:'

export function cursorStateDb(homeDir?: string): string {
  const base = homeDir ?? homedir()
  const tail = ['Cursor', 'User', 'globalStorage', 'state.vscdb']
  if (process.platform === 'darwin') {
    return join(base, 'Library', 'Application Support', ...tail)
  }
  if (process.platform === 'win32') {
    const roaming = homeDir ? join(homeDir, 'AppData', 'Roaming') : (envDir('APPDATA') ?? join(base, 'AppData', 'Roaming'))
    return join(roaming, ...tail)
  }
  const cfg = homeDir ? join(homeDir, '.config') : (envDir('XDG_CONFIG_HOME') ?? join(base, '.config'))
  return join(cfg, ...tail)
}

/**
 * `cursor-agent login` file store, mirroring the CLI's own `getAuthFilePath`:
 * `%APPDATA%\Cursor\auth.json`, `~/.cursor/auth.json` on macOS (only used when
 * `AGENT_CLI_CREDENTIAL_STORE=file`; the default there is the login keychain),
 * and `$XDG_CONFIG_HOME/cursor/auth.json` elsewhere.
 */
export function cursorAgentAuthFile(homeDir?: string, platform: NodeJS.Platform = process.platform): string {
  const base = homeDir ?? homedir()
  if (platform === 'win32') {
    const roaming = homeDir ? join(homeDir, 'AppData', 'Roaming') : (envDir('APPDATA') ?? join(base, 'AppData', 'Roaming'))
    return join(roaming, 'Cursor', 'auth.json')
  }
  if (platform === 'darwin') return join(base, '.cursor', 'auth.json')
  const cfg = homeDir ? join(homeDir, '.config') : (envDir('XDG_CONFIG_HOME') ?? join(base, '.config'))
  return join(cfg, 'cursor', 'auth.json')
}

/** Keychain service the CLI's macOS credential store writes the access token under. */
export const CURSOR_AGENT_KEYCHAIN_SERVICE = 'cursor-access-token'

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

async function macKeychainItemExists(service: string): Promise<boolean> {
  if (process.platform !== 'darwin') return false
  try {
    // Without -w this reads item metadata only, which never raises an access prompt.
    await execFile('security', ['find-generic-password', '-s', service], { timeout: 5000 })
    return true
  } catch {
    return false
  }
}

/** True when this home holds a Cursor IDE or cursor-agent sign-in Tokmon can read. */
export async function detectCursor(homeDir?: string): Promise<boolean> {
  if (await exists(cursorStateDb(homeDir))) return true
  if (await exists(cursorAgentAuthFile(homeDir))) return true
  return !homeDir && macKeychainItemExists(CURSOR_AGENT_KEYCHAIN_SERVICE)
}

export function jwtClaims(token: string): { subject: string | null; expiresAtMs: number | null; email: string | null } {
  const parts = token.split('.')
  const payload = parts.length >= 2 ? decodeBase64UrlJson(parts[1]) : null
  const subject = typeof payload?.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : null
  const exp = typeof payload?.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null
  const email = typeof payload?.email === 'string' && payload.email.trim() ? payload.email.trim() : null
  return { subject, expiresAtMs: exp, email }
}

/** The numeric-ish user id Cursor expects after the provider prefix in `sub`. */
export function cursorUserId(subject: string | null): string | null {
  if (!subject) return null
  const last = subject.split('|').filter(Boolean).pop()?.trim()
  return last && /^[A-Za-z0-9._-]+$/.test(last) ? last : null
}

/** SQLite TEXT, or a BLOB Cursor sometimes writes as UTF-16LE (see CodexBar CursorAppAuth). */
export function decodeStoredValue(raw: unknown): string | null {
  if (typeof raw === 'string') return raw
  if (raw instanceof Uint8Array) {
    const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
    let utf16 = bytes.length > 0 && bytes.length % 2 === 0
    for (let i = 0; utf16 && i < bytes.length; i += 2) {
      if (bytes[i] === 0 || bytes[i] >= 128 || bytes[i + 1] !== 0) utf16 = false
    }
    return bytes.toString(utf16 ? 'utf16le' : 'utf8')
  }
  return null
}

export function cleanStoredString(value: string | null | undefined): string | undefined {
  if (!value) return undefined
  const text = value.trim()
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed === 'string' && parsed.trim()) return parsed.trim()
  } catch {
  }
  return text.replace(/^"|"$/g, '').trim() || undefined
}

export async function readStateValue(db: string, key: string): Promise<{ value: string | undefined; status: SqliteStatus }> {
  const r = await runSqlite(db, 'SELECT value FROM ItemTable WHERE key=? LIMIT 1;', [key])
  return { value: r.status === 'ok' ? cleanStoredString(decodeStoredValue(r.rows[0]?.value)) : undefined, status: r.status }
}

/**
 * One keychain password read. `absent` is a definitive answer (no such item, or
 * the user denied access); `transient` is a timeout or a failure to run
 * `security` at all, which a later poll may retry.
 */
export type KeychainLookup =
  | { kind: 'found'; value: string }
  | { kind: 'absent' }
  | { kind: 'transient' }

/** Reading a password (-w) can raise the macOS access prompt; leave the user time to answer it. */
const KEYCHAIN_PROMPT_TIMEOUT_MS = 60_000

export async function readMacKeychainPassword(service: string): Promise<KeychainLookup> {
  if (process.platform !== 'darwin') return { kind: 'absent' }
  try {
    const { stdout } = await execFile('security', ['find-generic-password', '-s', service, '-w'], { timeout: KEYCHAIN_PROMPT_TIMEOUT_MS })
    const value = stdout.trim()
    return value ? { kind: 'found', value } : { kind: 'absent' }
  } catch (err) {
    const e = err as { killed?: boolean; signal?: string | null; code?: unknown }
    // `security` ran and answered with a non-zero status: item not found, or
    // the user clicked Deny. A kill (our timeout) or a spawn error is not an answer.
    if (!e.killed && !e.signal && typeof e.code === 'number') return { kind: 'absent' }
    return { kind: 'transient' }
  }
}

type PasswordReader = (service: string) => Promise<string | null | KeychainLookup>

function asLookup(raw: string | null | KeychainLookup): KeychainLookup {
  if (raw === null) return { kind: 'absent' }
  if (typeof raw === 'string') return raw.trim() ? { kind: 'found', value: raw.trim() } : { kind: 'absent' }
  return raw
}

/**
 * Keychain reads that can prompt, remembered per service. A definitive answer
 * (found, missing or denied) holds for the process lifetime so polling never
 * re-raises the macOS prompt; concurrent callers share one in-flight lookup so
 * only one prompt can show. A transient failure is forgotten once it settles.
 */
const keychainLookups = new Map<string, Promise<KeychainLookup>>()

function rememberedKeychainLookup(service: string, read: PasswordReader): Promise<KeychainLookup> {
  let pending = keychainLookups.get(service)
  if (!pending) {
    pending = read(service).then(asLookup, (): KeychainLookup => ({ kind: 'transient' }))
    keychainLookups.set(service, pending)
    const settled = pending
    void settled.then(result => {
      if (result.kind === 'transient' && keychainLookups.get(service) === settled) keychainLookups.delete(service)
    })
  }
  return pending
}

const SAFE_STORAGE_SERVICE = 'Cursor Safe Storage'
let safeStorageKey: Buffer | null | undefined

/**
 * Newer macOS Cursor builds encrypt `cursorAuth/accessToken` with Electron
 * safeStorage (`cursor-safe-storage:v1:` + base64 of Chromium's `v10` format).
 * The key lives in Cursor's own "Cursor Safe Storage" keychain item, so this
 * reads the user's own Cursor credential; it never touches browser cookies.
 */
export async function decryptSafeStorageToken(
  value: string,
  readPassword: PasswordReader = readMacKeychainPassword,
): Promise<string | null> {
  if (!value.startsWith(SAFE_STORAGE_PREFIX)) return value
  let encrypted: Buffer
  try {
    encrypted = Buffer.from(value.slice(SAFE_STORAGE_PREFIX.length), 'base64')
  } catch {
    return null
  }
  if (encrypted.length <= 3 || encrypted.subarray(0, 3).toString('latin1') !== 'v10' || (encrypted.length - 3) % 16 !== 0) return null
  if (safeStorageKey === undefined) {
    const password = await rememberedKeychainLookup(SAFE_STORAGE_SERVICE, readPassword)
    if (password.kind === 'transient') return null
    // Concurrent callers awaited the same lookup; derive the key once.
    safeStorageKey ??= password.kind === 'found' ? pbkdf2Sync(password.value, 'saltysalt', 1003, 16, 'sha1') : null
  }
  if (!safeStorageKey) return null
  try {
    const decipher = createDecipheriv('aes-128-cbc', safeStorageKey, Buffer.alloc(16, 0x20))
    const plain = Buffer.concat([decipher.update(encrypted.subarray(3)), decipher.final()]).toString('utf8').trim()
    return plain || null
  } catch {
    // The key no longer matches (Cursor re-keyed): read the item again next time.
    safeStorageKey = undefined
    keychainLookups.delete(SAFE_STORAGE_SERVICE)
    return null
  }
}

/** Test hook: forget the cached safe-storage key. */
export function resetSafeStorageKeyForTests(): void {
  safeStorageKey = undefined
  keychainLookups.clear()
}

async function readIdeToken(homeDir?: string, readPassword?: PasswordReader): Promise<{ token?: string; status: SqliteStatus; locked?: boolean }> {
  const { value, status } = await readStateValue(cursorStateDb(homeDir), 'cursorAuth/accessToken')
  if (!value) return { status }
  if (!value.startsWith(SAFE_STORAGE_PREFIX)) return { token: value, status }
  // Only the default home's login keychain can hold the Safe Storage key.
  if (process.platform !== 'darwin' || homeDir) return { status, locked: true }
  const token = await decryptSafeStorageToken(value, readPassword)
  return token ? { token, status } : { status, locked: true }
}

interface CredentialDeps {
  readPassword?: PasswordReader
  /** Whether the cursor-agent macOS keychain item belongs to this home (default: the default home on macOS). */
  agentKeychain?: boolean
}

async function readAgentToken(homeDir: string | undefined, deps: CredentialDeps): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(cursorAgentAuthFile(homeDir), 'utf8'))
    const token = typeof parsed?.accessToken === 'string' ? parsed.accessToken.trim() : ''
    if (token) return token
  } catch {
  }
  if (deps.agentKeychain ?? (process.platform === 'darwin' && !homeDir)) {
    const lookup = await rememberedKeychainLookup(CURSOR_AGENT_KEYCHAIN_SERVICE, deps.readPassword ?? readMacKeychainPassword)
    if (lookup.kind !== 'found') return undefined
    const token = cleanStoredString(lookup.value)
    // cursor-agent rotates this token; a remembered copy that has expired is
    // re-read once (one lookup, shared by concurrent callers).
    if (token && isExpired(toCredential(token, 'cli'))) keychainLookups.delete(CURSOR_AGENT_KEYCHAIN_SERVICE)
    return token
  }
  return undefined
}

function toCredential(token: string, source: CursorCredentialSource): CursorCredential {
  const { subject, expiresAtMs } = jwtClaims(token)
  return { token, source, subject, expiresAtMs }
}

export function isExpired(credential: CursorCredential, now = Date.now()): boolean {
  return credential.expiresAtMs !== null && credential.expiresAtMs - now <= EXPIRY_MARGIN_MS
}

export function expiredMessage(source: CursorCredentialSource): string {
  return source === 'cli'
    ? 'Cursor CLI session expired — run cursor-agent once to refresh it'
    : 'Cursor session expired — open Cursor to sign in again'
}

/**
 * Resolves the session in the same order CodexBar uses on Linux: the IDE's
 * state.vscdb first, then the cursor-agent login. An expired token is skipped so
 * a fresh one from the other client can be used; refreshing is left to the
 * official client (its refresh tokens are single-use).
 */
export async function resolveCursorCredential(
  homeDir?: string,
  now = Date.now(),
  deps: CredentialDeps = {},
): Promise<CursorCredentialResult> {
  const ide = await readIdeToken(homeDir, deps.readPassword)
  const candidates: CursorCredential[] = []
  if (ide.token) candidates.push(toCredential(ide.token, 'ide'))
  // A valid IDE session is enough; the cursor-agent token (a keychain read on
  // macOS) is only consulted when the IDE one is missing or expired.
  if (candidates[0] && !isExpired(candidates[0], now)) return { kind: 'ok', credential: candidates[0] }
  const agent = await readAgentToken(homeDir, deps)
  if (agent && agent !== ide.token) candidates.push(toCredential(agent, 'cli'))

  const usable = candidates.find(c => !isExpired(c, now))
  if (usable) return { kind: 'ok', credential: usable }
  if (candidates.length > 0) {
    const first = candidates[0]
    return { kind: 'expired', source: first.source, message: expiredMessage(first.source) }
  }
  if (ide.locked) return { kind: 'missing', message: 'Cursor sign-in is encrypted — allow Tokmon to read "Cursor Safe Storage" in Keychain' }
  if (ide.status !== 'ok' && ide.status !== 'missing') return { kind: 'missing', message: sqliteStatusMessage(ide.status) }
  return { kind: 'missing', message: 'Not signed in — open Cursor or run cursor-agent login' }
}
