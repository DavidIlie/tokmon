import { execFile as execFileCb } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readdir } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { envDir } from '../../config'
import { readMacKeychainRaw, unwrapGoKeyringBase64 } from '../_shared/keychain'

const execFile = promisify(execFileCb)

export const DEFAULT_GITHUB_HOST = 'github.com'
const GH_KEYCHAIN_SERVICE_PREFIX = 'gh:'
// Copilot CLI stores its OAuth token with keytar under this service, one
// account per `<host>:<login>`; with `storeTokenPlaintext` (or no keychain) it
// keeps the same map in `copilotTokens` inside $COPILOT_HOME/config.json.
// Checked 2026-12-08 against @github/copilot 1.0.63 (last release shipping app.js).
const COPILOT_CLI_KEYCHAIN_SERVICE = 'copilot-cli'

export interface TokenSource {
  token: string
  source: string
}

const TOKEN_SHAPE = /^[A-Za-z0-9_.\-]{20,}$/

function cleanToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const token = value.trim()
  return TOKEN_SHAPE.test(token) ? token : null
}

/**
 * The GitHub host whose Copilot entitlement is read. GitHub Enterprise Cloud
 * with data residency (`*.ghe.com`) is honoured through GH_HOST, the same
 * variable gh and Copilot CLI read; GHES has no Copilot user endpoint.
 */
export function copilotGithubHost(homeDir?: string): string {
  if (homeDir) return DEFAULT_GITHUB_HOST
  const raw = process.env.GH_HOST?.trim().toLowerCase()
  if (!raw) return DEFAULT_GITHUB_HOST
  const host = raw.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  return host === DEFAULT_GITHUB_HOST || host.endsWith('.ghe.com') ? host : DEFAULT_GITHUB_HOST
}

/** Copilot CLI's own rule: prefix `api.` unless the host already has it. */
export function copilotApiOrigin(host: string): string {
  if (host === DEFAULT_GITHUB_HOST) return 'https://api.github.com'
  return `https://${host.startsWith('api.') ? host : `api.${host}`}`
}

function hostOf(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
}

// ── gh ──────────────────────────────────────────────────────────────────────

export function ghConfigDir(homeDir?: string): string {
  if (!homeDir) {
    const explicit = process.env.GH_CONFIG_DIR
    if (explicit && explicit.trim()) return explicit.trim()
    if (process.platform === 'win32') {
      return join(envDir('APPDATA') ?? join(homedir(), 'AppData', 'Roaming'), 'GitHub CLI')
    }
    const xdg = envDir('XDG_CONFIG_HOME')
    return xdg ? join(xdg, 'gh') : join(homedir(), '.config', 'gh')
  }
  return process.platform === 'win32'
    ? join(homeDir, 'AppData', 'Roaming', 'GitHub CLI')
    : join(homeDir, '.config', 'gh')
}

export function ghHostsPath(homeDir?: string): string {
  return join(ghConfigDir(homeDir), 'hosts.yml')
}

function unquoteYamlValue(value: string): string {
  const trimmed = value.replace(/\s+#.*$/, '').trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Reads the active account's plaintext token for `host` from gh's hosts.yml.
 * gh ≥ 2.40 keeps every login under `users:` and mirrors the active one at the
 * host level (`user:` + `oauth_token:`); older files only have the host-level
 * pair. A token nested under a non-active user is used only as a last resort.
 */
export function tokenFromHostsYaml(raw: string, host = DEFAULT_GITHUB_HOST): string | null {
  const stack: { indent: number; key: string }[] = []
  let hostLevel: string | null = null
  let activeUser: string | null = null
  const perUser = new Map<string, string>()
  let anyToken: string | null = null

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const match = line.match(/^(\s*)([^:#][^:]*):\s*(.*)$/)
    if (!match) continue
    const indent = match[1].length
    const key = unquoteYamlValue(match[2])
    const value = unquoteYamlValue(match[3])
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop()
    const path = stack.map(s => s.key)
    if (!value) {
      stack.push({ indent, key })
      continue
    }
    if (hostOf(path[0] ?? key) !== host || path.length === 0) continue
    if (path.length === 1 && key === 'oauth_token') hostLevel = value
    else if (path.length === 1 && key === 'user') activeUser = value
    else if (path.length === 3 && path[1] === 'users' && key === 'oauth_token') perUser.set(path[2], value)
    if (key === 'oauth_token') anyToken ??= value
  }

  return cleanToken(hostLevel)
    ?? (activeUser ? cleanToken(perUser.get(activeUser)) : null)
    ?? cleanToken(anyToken)
}

async function loadTokenFromHosts(host: string, homeDir?: string): Promise<TokenSource | null> {
  try {
    const token = tokenFromHostsYaml(await readFile(ghHostsPath(homeDir), 'utf-8'), host)
    return token ? { token, source: 'gh-hosts' } : null
  } catch {
    return null
  }
}

/** Finds `gh` on PATH, then installers' well-known locations; no shell is spawned. */
export function findGhBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const exe = process.platform === 'win32' ? 'gh.exe' : 'gh'
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  // GUI launches (the desktop app) often start with a minimal PATH.
  if (process.platform === 'win32') {
    const programFiles = env.ProgramFiles ?? 'C:\\Program Files'
    dirs.push(join(programFiles, 'GitHub CLI'))
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI'))
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', join(homedir(), '.local', 'bin'), '/home/linuxbrew/.linuxbrew/bin')
  }
  for (const dir of dirs) {
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  return null
}

/**
 * `gh auth token` is gh's own documented way to hand its credential to
 * another tool. It resolves GH_TOKEN, hosts.yml and the system keyring
 * (libsecret, macOS Keychain, Windows Credential Manager) for the active
 * account, none of which Tokmon then has to read directly. Read-only.
 */
async function loadTokenFromGhCli(host: string): Promise<TokenSource | null> {
  const gh = findGhBinary()
  if (!gh) return null
  try {
    const { stdout } = await execFile(gh, ['auth', 'token', '--hostname', host], {
      timeout: 5000,
      windowsHide: true,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' },
    })
    const token = cleanToken(stdout)
    return token ? { token, source: 'gh-cli' } : null
  } catch {
    return null
  }
}

async function loadTokenFromGhKeychain(host: string): Promise<TokenSource | null> {
  const raw = await readMacKeychainRaw(`${GH_KEYCHAIN_SERVICE_PREFIX}${host}`)
  const token = raw ? cleanToken(unwrapGoKeyringBase64(raw)) : null
  return token ? { token, source: 'gh-keychain' } : null
}

// ── Copilot CLI ─────────────────────────────────────────────────────────────

/** `$COPILOT_HOME`, else `~/.copilot` (Copilot CLI's own resolution). */
export function copilotHome(homeDir?: string): string {
  if (homeDir) return join(homeDir, '.copilot')
  return envDir('COPILOT_HOME') ?? join(homedir(), '.copilot')
}

function parseJsonLenient(raw: string): any {
  try { return JSON.parse(raw) } catch {}
  // Copilot CLI prefixes some config files with `//` comment lines.
  try { return JSON.parse(raw.split(/\r?\n/).filter(line => !line.trimStart().startsWith('//')).join('\n')) } catch {}
  return null
}

export function tokenFromCopilotCliConfig(config: any, host = DEFAULT_GITHUB_HOST): string | null {
  const tokens = config?.copilotTokens
  if (!tokens || typeof tokens !== 'object') return null
  const entries = Object.entries(tokens as Record<string, unknown>).filter(([key]) => {
    const sep = key.lastIndexOf(':')
    return sep > 0 && hostOf(key.slice(0, sep)) === host
  })
  const last = config?.lastLoggedInUser
  if (last && typeof last.login === 'string' && hostOf(String(last.host ?? '')) === host) {
    const preferred = entries.find(([key]) => key.slice(key.lastIndexOf(':') + 1) === last.login)
    const token = preferred ? cleanToken(preferred[1]) : null
    if (token) return token
  }
  for (const [, value] of entries) {
    const token = cleanToken(value)
    if (token) return token
  }
  return null
}

async function loadTokenFromCopilotCliConfig(host: string, homeDir?: string): Promise<TokenSource | null> {
  try {
    const config = parseJsonLenient(await readFile(join(copilotHome(homeDir), 'config.json'), 'utf-8'))
    const token = tokenFromCopilotCliConfig(config, host)
    return token ? { token, source: 'copilot-cli-config' } : null
  } catch {
    return null
  }
}

async function loadTokenFromCopilotCliKeychain(): Promise<TokenSource | null> {
  const token = cleanToken(await readMacKeychainRaw(COPILOT_CLI_KEYCHAIN_SERVICE))
  return token ? { token, source: 'copilot-cli-keychain' } : null
}

// ── Editor plugins (copilot.vim/lua, JetBrains, Xcode, Visual Studio) ──────

export function githubCopilotConfigDir(homeDir?: string): string {
  if (process.platform === 'win32') {
    return homeDir
      ? join(homeDir, 'AppData', 'Local', 'github-copilot')
      : join(envDir('LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local'), 'github-copilot')
  }
  if (homeDir) return join(homeDir, '.config', 'github-copilot')
  return join(envDir('XDG_CONFIG_HOME') ?? join(homedir(), '.config'), 'github-copilot')
}

/**
 * The Copilot language server writes `apps.json` (keys `<host>:<appId>`) and
 * older plugins `hosts.json` (keys `<host>`), each value `{ user, oauth_token }`.
 */
export function tokenFromCopilotAppsJson(json: any, host = DEFAULT_GITHUB_HOST): string | null {
  if (!json || typeof json !== 'object') return null
  for (const [key, value] of Object.entries(json as Record<string, any>)) {
    const keyHost = hostOf(key.includes(':') ? key.slice(0, key.indexOf(':')) : key)
    if (keyHost !== host) continue
    const token = cleanToken(value?.oauth_token)
    if (token) return token
  }
  return null
}

async function loadTokenFromCopilotPlugins(host: string, homeDir?: string): Promise<TokenSource | null> {
  const dir = githubCopilotConfigDir(homeDir)
  for (const name of ['apps.json', 'hosts.json']) {
    try {
      const token = tokenFromCopilotAppsJson(parseJsonLenient(await readFile(join(dir, name), 'utf-8')), host)
      if (token) return { token, source: 'copilot-plugin' }
    } catch {}
  }
  return null
}

// ── VS Code ─────────────────────────────────────────────────────────────────

export function vscodeUserDir(homeDir?: string): string {
  const home = homeDir ?? homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Code', 'User')
  if (process.platform === 'win32') return join(home, 'AppData', 'Roaming', 'Code', 'User')
  return join(home, '.config', 'Code', 'User')
}

function tokenFromText(raw: string): string | null {
  const patterns = [
    /github\.com[^A-Za-z0-9_]+oauth_token[^A-Za-z0-9_]+([A-Za-z0-9_]{20,})/i,
    /github\.com[^A-Za-z0-9_]+(gh[opusr]_[A-Za-z0-9_]{20,})/i,
    /\b(gh[opusr]_[A-Za-z0-9_]{20,})\b/,
  ]
  for (const pattern of patterns) {
    const token = raw.match(pattern)?.[1]
    if (token) return token
  }
  return null
}

async function loadTokenFromVsCode(homeDir?: string): Promise<TokenSource | null> {
  const userDir = vscodeUserDir(homeDir)
  const candidates = [
    join(userDir, 'globalStorage', 'github.copilot-chat', 'auth.json'),
    join(userDir, 'globalStorage', 'github.copilot', 'auth.json'),
    join(userDir, 'globalStorage', 'state.vscdb'),
  ]

  try {
    for (const dirent of await readdir(join(userDir, 'globalStorage'), { withFileTypes: true })) {
      if (dirent.isDirectory() && dirent.name.toLowerCase().includes('github')) {
        candidates.push(join(userDir, 'globalStorage', dirent.name, 'auth.json'))
      }
    }
  } catch {}

  for (const path of candidates) {
    try {
      const token = tokenFromText(await readFile(path, 'utf-8'))
      if (token) return { token, source: 'vscode' }
    } catch {}
  }

  return null
}

/**
 * Yields candidate GitHub tokens, cheapest and most authoritative first, so a
 * caller can stop at the first one GitHub accepts. Nothing here refreshes,
 * mints or writes a credential.
 *
 * Machine-wide stores (env vars, `gh auth token`, the macOS keychain) belong
 * to the default login and are never attributed to a custom-home account.
 */
export async function* tokenCandidates(homeDir?: string): AsyncGenerator<TokenSource> {
  const host = copilotGithubHost(homeDir)
  const seen = new Set<string>()
  const sources: (() => Promise<TokenSource | null>)[] = [
    async () => {
      if (homeDir) return null
      const token = cleanToken(process.env.COPILOT_GITHUB_TOKEN)
      return token ? { token, source: 'env' } : null
    },
    () => loadTokenFromHosts(host, homeDir),
    async () => homeDir ? null : loadTokenFromGhCli(host),
    () => loadTokenFromCopilotCliConfig(host, homeDir),
    () => loadTokenFromCopilotPlugins(host, homeDir),
    async () => homeDir ? null : loadTokenFromGhKeychain(host),
    async () => homeDir ? null : loadTokenFromCopilotCliKeychain(),
    () => loadTokenFromVsCode(homeDir),
  ]
  for (const load of sources) {
    const found = await load()
    if (!found || seen.has(found.token)) continue
    seen.add(found.token)
    yield found
  }
}
