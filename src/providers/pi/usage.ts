import { access, readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import type { DashboardData, TableData } from '../../types'
import { type Entry, summarize, tabulate, loadCachedEntries, safeNum, finitePositive, dashboardSince, tableSince, collectSessionFiles } from '../usage-core'
import { readJsonLines, stripBom } from '../_shared/jsonl'
import { timestampMs } from '../_shared/time'

// Checked 2026-12-08 (pi moved to https://github.com/earendil-works/pi):
// - packages/coding-agent/src/config.ts: PI_CODING_AGENT_DIR replaces ~/.pi/agent;
//   sessions live in <agent dir>/sessions.
// - packages/coding-agent/src/main.ts: session dir precedence is --session-dir, then
//   PI_CODING_AGENT_SESSION_DIR, then `sessionDir` in <agent dir>/settings.json.
// - packages/coding-agent/src/utils/paths.ts: `~` expansion and file:// URLs.
// - packages/coding-agent/src/core/session-manager.ts: usage is recorded on assistant
//   messages, `usage` entries (e.g. cache warming), and compaction/branch summaries.
// - packages/ai/src/types.ts: usage.reasoning is a subset of output; cost.total is the
//   billed cost when the provider reports it, otherwise pi's catalog estimate.
function expandPiPath(path: string, home = homedir()): string {
  if (process.platform === 'win32' && path.startsWith('/') && !path.startsWith('//') && !path.includes('\\')) {
    const drive = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i)
    if (drive) path = `${drive[1].toUpperCase()}:\\${(drive[2] ?? '').replaceAll('/', '\\')}`
  }
  if (path === '~') return home
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) return join(home, path.slice(2))
  return path.startsWith('file://') ? fileURLToPath(path) : path
}

function piAgentDir(homeDir?: string): string {
  if (homeDir !== undefined) return join(homeDir, '.pi', 'agent')
  const agent = process.env.PI_CODING_AGENT_DIR
  return agent ? expandPiPath(agent) : join(homedir(), '.pi', 'agent')
}

/** Where pi writes new sessions when no settings.json moves them. */
export function piSessionsDir(homeDir?: string): string {
  if (homeDir === undefined && process.env.PI_CODING_AGENT_SESSION_DIR) return expandPiPath(process.env.PI_CODING_AGENT_SESSION_DIR)
  return join(piAgentDir(homeDir), 'sessions')
}

async function settingsSessionDir(agentDir: string, homeDir?: string): Promise<string | null> {
  try {
    const settings = JSON.parse(stripBom(await readFile(join(agentDir, 'settings.json'), 'utf8')))
    const value = typeof settings?.sessionDir === 'string' ? settings.sessionDir.trim() : ''
    if (!value) return null
    const expanded = expandPiPath(value, homeDir ?? homedir())
    // pi resolves a relative setting against the directory it was started in,
    // which Tokmon cannot know.
    return isAbsolute(expanded) ? resolve(expanded) : null
  } catch {
    return null
  }
}

/**
 * Every directory that can hold this account's sessions. The configured one
 * comes first; the default stays listed so moving the session directory does
 * not hide earlier history.
 */
export async function piSessionDirs(homeDir?: string): Promise<string[]> {
  const agentDir = piAgentDir(homeDir)
  const envDir = homeDir === undefined ? process.env.PI_CODING_AGENT_SESSION_DIR : undefined
  const primary = envDir ? expandPiPath(envDir) : await settingsSessionDir(agentDir, homeDir)
  return [...new Set([primary, join(agentDir, 'sessions')].filter((dir): dir is string => !!dir))]
}

export async function detectPi(homeDir?: string): Promise<boolean> {
  for (const dir of await piSessionDirs(homeDir)) {
    try { await access(dir); return true } catch {}
  }
  return false
}

const SUMMARY_MODEL = 'tools/summaries'

/**
 * Pure conversion of one parsed session-log record into an Entry. Cost is
 * trusted from the log (usage.cost.total); cacheSavings is derived from the
 * input rate applied to cached reads, floored at 0. Returns null for records
 * that carry no usage.
 */
export function recordToEntry(obj: any): Entry | null {
  if (!obj || typeof obj !== 'object') return null
  let source: any
  let model: string
  if (obj.type === 'message') {
    const msg = obj.message
    if (!msg?.usage || (msg.role !== 'assistant' && msg.role !== 'toolResult')) return null
    source = msg
    model = (typeof msg.responseModel === 'string' && msg.responseModel)
      || (typeof msg.model === 'string' && msg.model)
      || (msg.role === 'assistant' ? 'unknown' : SUMMARY_MODEL)
  } else if (obj.type === 'usage') {
    source = obj
    model = typeof obj.model === 'string' && obj.model ? obj.model : 'unknown'
  } else if (obj.type === 'compaction' || obj.type === 'branch_summary') {
    source = obj
    model = SUMMARY_MODEL
  } else {
    return null
  }
  const u = source.usage
  if (!u || typeof u !== 'object') return null
  const ts = timestampMs(obj.timestamp ?? source.timestamp)
  if (ts === null) return null
  const input = safeNum(u.input)
  const output = safeNum(u.output)
  const cacheRead = safeNum(u.cacheRead)
  const cacheCreate = safeNum(u.cacheWrite)
  const c = u.cost ?? {}
  const cost = finitePositive(c.total)
  if (input + output + cacheRead + cacheCreate === 0 && cost === 0) return null
  const costInput = finitePositive(c.input)
  const cacheSavings = input > 0 && cacheRead > 0
    ? Math.max(0, cacheRead * (costInput / input) - finitePositive(c.cacheRead))
    : 0
  const entry: Entry = { ts, model, cost, input, output, cacheCreate, cacheRead, cacheSavings }
  // Forks copy entries with their IDs and timestamps; IDs are short and random,
  // so the timestamp and model keep unrelated sessions apart.
  if (typeof obj.id === 'string' && obj.id) entry.id = JSON.stringify(['pi', obj.id, typeof obj.timestamp === 'string' ? obj.timestamp : ts, model])
  return entry
}

async function parseFile(path: string): Promise<Entry[]> {
  const entries: Entry[] = []
  for await (const obj of readJsonLines(path, line => line.includes('"usage"'))) {
    const entry = recordToEntry(obj)
    if (entry) entries.push(entry)
  }
  return entries
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const files = await collectSessionFiles(await piSessionDirs(homeDir), path => path.endsWith('.jsonl'), since)
  return loadCachedEntries(files, parseFile, since)
}

export async function piDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await loadEntries(dashboardSince(tz), homeDir), tz)
}

export async function piTable(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await loadEntries(tableSince(tz), homeDir), tz)
}
