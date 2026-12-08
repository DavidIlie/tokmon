import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

// Checked 2026-12-08: https://github.com/anomalyco/opencode/blob/dev/packages/util/src/global-roots.ts
// opencode keeps its data under $XDG_DATA_HOME/opencode, else ~/.local/share/opencode,
// on every platform. https://github.com/anomalyco/opencode/blob/dev/packages/cli/src/database-path.ts
// names the database `opencode.db` for released channels and `opencode-<channel>.db`
// otherwise (`opencode-next.db` is the pre-release v2 database imported on upgrade).
// OPENCODE_DB replaces the file name or path. OPENCODE_DATA_DIR is the comma-separated
// override ccusage and t3code use for opencode data roots.
const DB_NAME = /^opencode(?:-[a-zA-Z0-9._-]+)?\.db$/

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) return join(homedir(), path.slice(2))
  return path
}

/** Data roots in priority order. An explicit account home ignores the environment. */
export function opencodeDataRoots(homeDir?: string): string[] {
  const roots: string[] = []
  if (homeDir === undefined) {
    const configured = (process.env.OPENCODE_DATA_DIR ?? '').split(',').map(value => value.trim()).filter(Boolean)
    if (configured.length > 0) return [...new Set(configured.map(value => resolve(expandHome(value))))]
    const xdg = process.env.XDG_DATA_HOME?.trim()
    if (xdg && isAbsolute(xdg)) roots.push(join(xdg, 'opencode'))
  }
  const base = homeDir ?? homedir()
  roots.push(join(base, '.local', 'share', 'opencode'))
  // Not where current opencode writes, but where some older builds and ports did.
  if (process.platform === 'darwin') roots.push(join(base, 'Library', 'Application Support', 'opencode'))
  if (process.platform === 'win32') {
    const localAppData = homeDir !== undefined ? join(homeDir, 'AppData', 'Local') : process.env.LOCALAPPDATA
    if (localAppData) roots.push(join(localAppData, 'opencode'))
  }
  return [...new Set(roots)]
}

/** The OPENCODE_DB override for a root, or null when it is unset or in-memory. */
function dbOverride(root: string, homeDir?: string): string | null {
  if (homeDir !== undefined) return null
  const value = process.env.OPENCODE_DB?.trim()
  if (!value || value === ':memory:') return null
  return resolve(root, expandHome(value))
}

/** Candidate default database paths, for location listings. */
export function opencodeDbPaths(homeDir?: string): string[] {
  return [...new Set(opencodeDataRoots(homeDir).flatMap(root => {
    const override = dbOverride(root, homeDir)
    return override ? [override, join(root, 'opencode.db')] : [join(root, 'opencode.db')]
  }))]
}

async function isFile(path: string): Promise<boolean> {
  try { return (await stat(path)).isFile() } catch { return false }
}

export async function isDirectory(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory() } catch { return false }
}

/** Every database in a root, `opencode.db` first so its rows win duplicate message IDs. */
export async function opencodeDatabases(root: string, homeDir?: string): Promise<string[]> {
  let names: string[] = []
  try { names = await readdir(root) } catch {}
  const found = names.filter(name => DB_NAME.test(name))
    .sort((a, b) => a === 'opencode.db' ? -1 : b === 'opencode.db' ? 1 : a.localeCompare(b))
    .map(name => join(root, name))
  const override = dbOverride(root, homeDir)
  const paths = override ? [override, ...found] : found
  const files: string[] = []
  for (const path of new Set(paths)) if (await isFile(path)) files.push(path)
  return files
}

/** Pre-SQLite opencode kept one JSON file per message here. */
export function legacyMessageDir(root: string): string {
  return join(root, 'storage', 'message')
}

export async function detectOpencode(homeDir?: string): Promise<boolean> {
  for (const root of opencodeDataRoots(homeDir)) {
    if ((await opencodeDatabases(root, homeDir)).length > 0) return true
    if (await isDirectory(legacyMessageDir(root))) return true
  }
  return false
}
