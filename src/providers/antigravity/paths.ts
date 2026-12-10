import { access, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { envDir } from '../../config'

export async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

async function firstExisting(paths: string[]): Promise<string> {
  for (const path of paths) {
    if (await exists(path)) return path
  }
  return paths[0]
}

async function canonicalPath(path: string): Promise<string> {
  try { return await realpath(path) } catch { return resolve(path) }
}

/** The Antigravity IDE's VS Code-style global state database. */
export async function antigravityStateDb(homeDir?: string): Promise<string> {
  const base = homeDir ?? homedir()
  const tail = ['User', 'globalStorage', 'state.vscdb']
  if (process.platform === 'darwin') {
    const support = join(base, 'Library', 'Application Support')
    const exact = [
      join(support, 'Antigravity IDE', ...tail),
      join(support, 'Antigravity', ...tail),
    ]
    try {
      const entries = await readdir(support, { withFileTypes: true })
      const matches = entries
        .filter(e => e.isDirectory() && e.name.includes('Antigravity'))
        .map(e => join(support, e.name, ...tail))
      return firstExisting([...exact, ...matches])
    } catch {
      return firstExisting(exact)
    }
  }
  if (process.platform === 'win32') {
    const roaming = homeDir ? join(homeDir, 'AppData', 'Roaming') : (envDir('APPDATA') ?? join(base, 'AppData', 'Roaming'))
    return firstExisting([
      join(roaming, 'Antigravity IDE', ...tail),
      join(roaming, 'Antigravity', ...tail),
    ])
  }
  const cfg = homeDir ? join(homeDir, '.config') : (envDir('XDG_CONFIG_HOME') ?? join(base, '.config'))
  return firstExisting([
    join(cfg, 'Antigravity IDE', ...tail),
    join(cfg, 'Antigravity', ...tail),
  ])
}

/**
 * The agy CLI's own home. `agy` reads its sign-in, settings and conversations
 * under `$HOME/.gemini/antigravity-cli` (it ignores GEMINI_HOME for `usage`).
 */
export function antigravityCliDir(homeDir?: string): string {
  return join(homeDir ?? homedir(), '.gemini', 'antigravity-cli')
}

function expandHome(path: string, home: string): string {
  return path === '~' ? home : path.startsWith('~/') || path.startsWith('~\\') ? join(home, path.slice(2)) : path
}

/**
 * T3 Code's home directory (`T3CODE_HOME` for the default account, else `<home>/.t3`).
 * T3 Code stores managed `agy acp` profiles under `<t3Home>/{userdata,dev}/providers/antigravity/<hash>/antigravity-acp`.
 */
export function t3CodeAntigravityProfileRoots(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homeDir ?? homedir()
  const configured = homeDir ? undefined : env.T3CODE_HOME?.trim()
  const t3Home = configured && isAbsolute(expandHome(configured, home))
    ? resolve(expandHome(configured, home))
    : join(home, '.t3')
  return [
    join(t3Home, 'userdata', 'providers', 'antigravity'),
    join(t3Home, 'dev', 'providers', 'antigravity'),
  ]
}

/** Discovers existing T3 Code managed `antigravity-acp` profile roots. */
export async function discoverT3AntigravityProfiles(homeDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const found: string[] = []
  for (const parent of t3CodeAntigravityProfileRoots(homeDir, env)) {
    let entries
    try {
      entries = await readdir(parent, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const acpDir = join(parent, entry.name, 'antigravity-acp')
      if (await exists(acpDir)) found.push(acpDir)
    }
  }
  return found
}

/**
 * Directories that hold Antigravity conversation stores (`*.db` with
 * `gen_metadata` / `steps` tables): the IDE, the agy CLI, standalone ACP,
 * and their backups. `ANTIGRAVITY_DATA_DIR` (comma-separated) replaces the
 * conventional defaults for the default account, matching t3code.
 */
export function antigravityDataRoots(homeDir?: string): string[] {
  const home = homeDir ?? homedir()
  const configured = homeDir
    ? undefined
    : process.env.ANTIGRAVITY_DATA_DIR?.split(',').map(value => value.trim()).filter(Boolean)
  const roots = configured?.length
    ? configured.map(root => resolve(expandHome(root, home))).filter(root => isAbsolute(root))
    : [
      ...['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-acp', 'antigravity-backup'].map(name => join(home, '.gemini', name)),
      join(home, '.config', 'antigravity'),
    ]
  return [...new Set(roots)]
}

/**
 * All conversation roots including T3 Code managed `antigravity-acp` profiles
 * (unless `ANTIGRAVITY_DATA_DIR` explicitly overrides the default account's roots).
 */
export async function antigravityAllDataRoots(homeDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const conventional = antigravityDataRoots(homeDir)
  const explicitOverride = !homeDir && !!env.ANTIGRAVITY_DATA_DIR?.trim()
  const managed = explicitOverride ? [] : await discoverT3AntigravityProfiles(homeDir, env)
  const seen = new Set<string>()
  const out: string[] = []
  for (const root of [...conventional, ...managed]) {
    const canon = await canonicalPath(root)
    if (seen.has(canon)) continue
    seen.add(canon)
    out.push(root)
  }
  return out
}

/** Prefers `<root>/conversations` when present, else the root itself (as t3code does). */
export async function antigravityConversationDirs(homeDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const seen = new Set<string>()
  const dirs: string[] = []
  for (const root of await antigravityAllDataRoots(homeDir, env)) {
    const nestedDir = join(root, 'conversations')
    const chosen = (await exists(nestedDir)) ? nestedDir : (await exists(root)) ? root : null
    if (!chosen) continue
    const canon = await canonicalPath(chosen)
    if (seen.has(canon)) continue
    seen.add(canon)
    dirs.push(chosen)
  }
  return dirs
}

/**
 * Discovers `antigravity-oauth-token` files inside ACP profiles (standalone
 * `~/.gemini/antigravity-acp` and T3 Code managed profiles), newest first.
 * Strictly read-only: used to stage a temporary home for `agy usage --json`
 * when `~/.gemini/antigravity-cli` itself is not signed in.
 */
export async function antigravityAcpTokenPaths(homeDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const home = homeDir ?? homedir()
  const candidates = [
    join(home, '.gemini', 'antigravity-acp', 'antigravity-oauth-token'),
    ...(await discoverT3AntigravityProfiles(homeDir, env)).map(dir => join(dir, 'antigravity-oauth-token')),
  ]
  const found: Array<{ path: string; mtimeMs: number }> = []
  const seen = new Set<string>()
  for (const path of candidates) {
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size === 0) continue
      const canon = await canonicalPath(path)
      if (seen.has(canon)) continue
      seen.add(canon)
      found.push({ path, mtimeMs: info.mtimeMs })
    } catch {}
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path))
  return found.map(item => item.path)
}
