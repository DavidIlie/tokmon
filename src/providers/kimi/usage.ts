import { access, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { type Entry, collectSessionFiles, dashboardSince, loadCachedEntries, safeNum, summarize, tableSince, tabulate } from '../usage-core'
import { readJsonLines, stripBom } from '../_shared/jsonl'
import { timestampMs } from '../_shared/time'
import { kimiConfigPath, kimiCredentialPath, kimiSessionsDir } from './paths'
import { kimiRate, kimiRateModel } from './pricing'

// Token history from Kimi Code's per-agent wire logs, checked 2026-12-10 against
// github.com/MoonshotAI/kimi-code packages/agent-core-v2:
// - features/usage/agent/usageOps.ts: one `usage.record` line per finished LLM
//   request, for every scope (`turn`, `session` for compaction, `prediction`).
// - core/src/llm/builtin/protocol/openai/decode.ts: `inputOther` already excludes
//   cache hits (`inputCacheRead`); `inputCacheCreation` is cache writes.
// - `model` is the config alias (`kimi-code/k3`); config.toml maps it to the id.
// - `step.end` loop events and `subagent.completed.usage` repeat these numbers,
//   and subagents write their own `usage.record` lines, so only those are counted.

/** `[models."<alias>"]` → its `model = "<id>"`, from Kimi Code's config.toml. */
export function parseModelAliases(toml: string): Map<string, string> {
  const aliases = new Map<string, string>()
  let alias: string | null = null
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('[')) {
      const header = line.match(/^\[\s*models\s*\.\s*(?:"((?:[^"\\]|\\.)*)"|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?$/)
      alias = header ? (header[1] ?? header[2]) : null
      continue
    }
    if (alias === null) continue
    const value = line.match(/^model\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/)
    if (value) aliases.set(alias, value[1] ?? value[2])
  }
  return aliases
}

async function readModelAliases(homeDir?: string): Promise<Map<string, string>> {
  try {
    return parseModelAliases(stripBom(await readFile(kimiConfigPath(homeDir), 'utf8')))
  } catch {
    return new Map()
  }
}

function aliasFingerprint(aliases: ReadonlyMap<string, string>): string {
  const hash = createHash('sha256')
  for (const [alias, model] of [...aliases].sort(([a], [b]) => a.localeCompare(b))) hash.update(`${alias}\0${model}\0`)
  return hash.digest('hex').slice(0, 16)
}

/** The model id a record ran: config.toml's mapping, else the alias without its provider prefix. */
export function resolveModel(alias: unknown, aliases: ReadonlyMap<string, string>): string {
  if (typeof alias !== 'string' || !alias.trim()) return 'kimi-unknown'
  const mapped = aliases.get(alias)
  if (mapped?.trim()) return mapped.trim()
  return alias.trim().replace(/^(?:managed:)?kimi-code\//, '')
}

/** Converts one wire-log line into an Entry; null for anything but a usage record with tokens. */
export function recordToEntry(obj: any, aliases: ReadonlyMap<string, string>, sessionKey: string): Entry | null {
  if (!obj || typeof obj !== 'object' || obj.type !== 'usage.record') return null
  const usage = obj.usage
  if (!usage || typeof usage !== 'object') return null
  const ts = timestampMs(obj.time)
  if (ts === null) return null
  const input = safeNum(usage.inputOther)
  const cacheRead = safeNum(usage.inputCacheRead)
  const cacheCreate = safeNum(usage.inputCacheCreation)
  const output = safeNum(usage.output)
  if (input + cacheRead + cacheCreate + output === 0) return null
  const model = resolveModel(obj.model, aliases)
  const rate = kimiRate(model)
  const agent = typeof obj.agentId === 'string' ? obj.agentId : ''
  return {
    ts,
    // Records carry no request id; a session's agent never writes two at the same
    // millisecond with identical counts.
    id: JSON.stringify(['kimi', sessionKey, agent, obj.time, input, cacheRead, cacheCreate, output]),
    model: kimiRateModel(model),
    input,
    output,
    cacheCreate,
    cacheRead,
    cost: input * rate.in + cacheRead * rate.cr + cacheCreate * (rate.cw ?? rate.in) + output * rate.out,
    cacheSavings: cacheRead * Math.max(0, rate.in - rate.cr),
  }
}

/** <workspace>/<session>/agents/<agent>/wire.jsonl, relative to the sessions directory. */
const isWireLog = (path: string) => /^[^/\\]+[/\\][^/\\]+[/\\]agents[/\\][^/\\]+[/\\]wire\.jsonl$/.test(path)

async function parseWire(path: string, aliases: ReadonlyMap<string, string>): Promise<Entry[]> {
  const sessionKey = basename(dirname(dirname(dirname(path))))
  const entries: Entry[] = []
  for await (const obj of readJsonLines(path, line => line.includes('"usage.record"'))) {
    const entry = recordToEntry(obj, aliases, sessionKey)
    if (entry) entries.push(entry)
  }
  return entries
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const files = await collectSessionFiles([kimiSessionsDir(homeDir)], isWireLog, since)
  if (files.length === 0) return []
  const aliases = await readModelAliases(homeDir)
  return loadCachedEntries(files, path => parseWire(path, aliases), since, {
    // A changed alias mapping reprices every cached record.
    fingerprint: { parser: `kimi-wire-v1.${aliasFingerprint(aliases)}` },
  })
}

export async function detectKimi(homeDir?: string): Promise<boolean> {
  for (const path of [kimiSessionsDir(homeDir), kimiCredentialPath(homeDir)]) {
    try { await access(path); return true } catch {}
  }
  return false
}

export async function kimiDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await loadEntries(dashboardSince(tz), homeDir), tz)
}

export async function kimiTable(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await loadEntries(tableSince(tz), homeDir), tz)
}
