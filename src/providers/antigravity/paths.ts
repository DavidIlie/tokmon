import { access, readdir } from 'node:fs/promises'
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
 * Directories that hold Antigravity conversation stores (`*.db` with
 * `gen_metadata` / `steps` tables): the IDE, the agy CLI, and their backups.
 * `ANTIGRAVITY_DATA_DIR` (comma-separated) replaces the defaults for the
 * default account, matching t3code.
 */
export function antigravityDataRoots(homeDir?: string): string[] {
  const home = homeDir ?? homedir()
  const configured = homeDir
    ? undefined
    : process.env.ANTIGRAVITY_DATA_DIR?.split(',').map(value => value.trim()).filter(Boolean)
  const roots = configured?.length
    ? configured.map(root => resolve(expandHome(root, home))).filter(root => isAbsolute(root))
    : [
      ...['antigravity', 'antigravity-cli', 'antigravity-ide', 'antigravity-backup'].map(name => join(home, '.gemini', name)),
      join(home, '.config', 'antigravity'),
    ]
  return [...new Set(roots)]
}

/** Prefers `<root>/conversations` when present, else the root itself (as t3code does). */
export async function antigravityConversationDirs(homeDir?: string): Promise<string[]> {
  const dirs: string[] = []
  for (const root of antigravityDataRoots(homeDir)) {
    const nestedDir = join(root, 'conversations')
    if (await exists(nestedDir)) dirs.push(nestedDir)
    else if (await exists(root)) dirs.push(root)
  }
  return [...new Set(dirs)]
}
