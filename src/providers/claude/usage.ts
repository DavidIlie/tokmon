import { access, readdir } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import type { DashboardData, TableData } from '../../types'
import { envDir } from '../../config'
import { type Entry, summarize, tabulate, loadCachedEntries, dashboardSince, tableSince, hasFileMatching, collectSessionFiles } from '../usage-core'
import { readJsonLines } from '../_shared/jsonl'
import type { UsageParseResult } from '../storage/usage-shard-store'
import { ClaudeEntryCollector, type ClaudeParseState } from './transcript'

export { claudePriceFor } from './pricing'

export function claudeConfigDirs(homeDir?: string): string[] {
  if (homeDir) {
    return [join(homeDir, '.claude'), join(homeDir, '.config', 'claude')]
  }
  const home = homedir()
  const dirs = [join(home, '.claude')]
  const xdg = envDir('XDG_CONFIG_HOME')
  if (xdg) {
    dirs.push(join(xdg, 'claude'))
  }
  if (process.platform !== 'win32') {
    dirs.push(join(home, '.config', 'claude'))
  }
  const appData = envDir('APPDATA')
  if (appData) dirs.push(join(appData, 'claude'))
  dirs.push(...claudeConfigDirEnv())
  return [...new Set(dirs)]
}

/**
 * CLAUDE_CONFIG_DIR as Claude Code reads it (one literal directory), plus the
 * comma-separated list form ccusage popularised for several profiles.
 */
export function claudeConfigDirEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.CLAUDE_CONFIG_DIR
  if (!raw || !raw.trim()) return []
  const out: string[] = []
  if (isAbsolute(raw.trim())) out.push(raw.trim())
  for (const p of raw.split(process.platform === 'win32' ? ';' : ',')) {
    const t = p.trim()
    if (t && isAbsolute(t)) out.push(t)
  }
  return [...new Set(out)]
}

function getClaudeDirs(homeDir?: string): string[] {
  return claudeConfigDirs(homeDir).map(d => join(d, 'projects'))
}

// Claude Desktop (macOS) runs Claude Code sessions under its own support
// directory, each with a nested `.claude/projects` tree (CodexBar's
// ClaudeDesktopProjectsLocator). The walk is bounded and cached because it
// runs on every usage poll.
const DESKTOP_SESSION_DIRS = ['local-agent-mode-sessions', 'claude-code-sessions']
const DESKTOP_SKIP = new Set(['.build', '.git', 'build', 'DerivedData', 'node_modules', 'outputs', 'target'])
const DESKTOP_MAX_DEPTH = 4
const DESKTOP_MAX_DIRS = 2000
const DESKTOP_TTL_MS = 5 * 60_000
const desktopRootsCache = new Map<string, { at: number; roots: string[] }>()

export async function claudeDesktopProjectRoots(homeDir?: string, platform = process.platform): Promise<string[]> {
  if (platform !== 'darwin') return []
  const base = join(homeDir ?? homedir(), 'Library', 'Application Support', 'Claude')
  const cached = desktopRootsCache.get(base)
  if (cached && Date.now() - cached.at < DESKTOP_TTL_MS) return cached.roots
  const roots: string[] = []
  const queue = DESKTOP_SESSION_DIRS.map(name => ({ dir: join(base, name), depth: 0 }))
  let visited = 0
  while (queue.length > 0 && visited < DESKTOP_MAX_DIRS) {
    const { dir, depth } = queue.shift()!
    visited++
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      // Dirent reports symlinks as such, so links are never followed.
      if (!entry.isDirectory()) continue
      if (entry.name === '.claude') {
        try {
          const nested = await readdir(join(dir, entry.name), { withFileTypes: true })
          if (nested.some(e => e.isDirectory() && e.name === 'projects')) roots.push(join(dir, entry.name, 'projects'))
        } catch {}
        continue
      }
      if (depth < DESKTOP_MAX_DEPTH && !DESKTOP_SKIP.has(entry.name)) queue.push({ dir: join(dir, entry.name), depth: depth + 1 })
    }
  }
  roots.sort()
  desktopRootsCache.set(base, { at: Date.now(), roots })
  return roots
}

/** What counts as evidence of a Claude session on disk. */
export const isClaudeSessionFile = (name: string): boolean => name.endsWith('.jsonl')

export async function detectClaude(homeDir?: string): Promise<boolean> {
  for (const configDir of claudeConfigDirs(homeDir)) {
    try { await access(join(configDir, '.credentials.json')); return true } catch {}
  }
  for (const dir of getClaudeDirs(homeDir)) {
    // Keychain-only homes always reach here, and this runs at daemon start and
    // on every engine-affecting config save, so it stops at the first session
    // file rather than collecting the tree first.
    try {
      if (await hasFileMatching(dir, isClaudeSessionFile)) return true
    } catch {}
  }
  return false
}

// A byte range parses with the carry state the previous range ended with, so a
// response whose content-block lines straddle a poll boundary keys and merges
// exactly as it does in a whole-file parse. Copies across files fall to the
// shared id dedupe.
async function parseFile(path: string, start?: number, end?: number, state?: ClaudeParseState): Promise<UsageParseResult<Entry, ClaudeParseState>> {
  const collector = new ClaudeEntryCollector(state)
  for await (const obj of readJsonLines(path, line => line.includes('"usage"'), { start, end })) collector.add(obj)
  return collector.finish()
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const roots = [...getClaudeDirs(homeDir), ...await claudeDesktopProjectRoots(homeDir)]
  const files = await collectSessionFiles(roots, path => path.endsWith('.jsonl'), since)
  return loadCachedEntries(files, async path => (await parseFile(path)).entries, since, { parseResume: parseFile })
}

export async function claudeDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  const entries = await loadEntries(dashboardSince(tz), homeDir)
  return summarize(entries, tz)
}

export async function claudeTable(tz: string, homeDir?: string): Promise<TableData> {
  const entries = await loadEntries(tableSince(tz), homeDir)
  return tabulate(entries, tz)
}
