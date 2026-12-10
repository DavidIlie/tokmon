import { access, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { computeTokenCost } from '../../pricing/types'
import { type Entry, collectSessionFiles, dashboardSince, loadCachedEntries, safeNum, summarize, tableSince, tabulate } from '../usage-core'
import { readJsonLines, stripBom } from '../_shared/jsonl'
import { timestampMs } from '../_shared/time'
import {
  kimiConfigPath,
  kimiCredentialPath,
  kimiLegacyConfigPath,
  kimiSessionDirs,
} from './paths'
import { kimiRate, kimiRateModel } from './pricing'

// Token history from Kimi Code's per-agent wire logs AND legacy Python kimi-cli wire logs:
// - Current (`~/.kimi-code/sessions/<workspace>/<session>/agents/<agent>/wire.jsonl`):
//   one `usage.record` line per finished LLM request, for every scope (`turn`, `session`, `prediction`).
//   `inputOther` excludes cache hits (`inputCacheRead`); `inputCacheCreation` is cache writes.
// - Legacy (`~/.kimi/sessions/<group>/<session>/wire.jsonl`):
//   `message.type === 'StatusUpdate'` with `message.payload.token_usage.{input_other,output,input_cache_read,input_cache_creation}`,
//   optional `message.payload.message_id`, and epoch-second `timestamp`.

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
  const aliases = new Map<string, string>()
  // Legacy config first, current config overrides.
  for (const configPath of [kimiLegacyConfigPath(homeDir), kimiConfigPath(homeDir)]) {
    try {
      for (const [k, v] of parseModelAliases(stripBom(await readFile(configPath, 'utf8')))) {
        aliases.set(k, v)
      }
    } catch {}
  }
  return aliases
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

function makeEntry(params: {
  id: string
  ts: number
  model: string
  input: number
  output: number
  cacheRead: number
  cacheCreate: number
}): Entry {
  const normalizedModel = kimiRateModel(params.model)
  const rate = kimiRate(params.model)
  const { cost, cacheSavings } = computeTokenCost(params, rate)
  return {
    id: params.id,
    ts: params.ts,
    model: normalizedModel,
    input: params.input,
    output: params.output,
    cacheCreate: params.cacheCreate,
    cacheRead: params.cacheRead,
    cost,
    cacheSavings,
  }
}

/**
 * Converts one wire-log line into an Entry; null for anything but a usage-bearing
 * record (`usage.record` in current kimi-code, or `StatusUpdate` in legacy kimi-cli).
 */
export function recordToEntry(
  obj: any,
  aliases: ReadonlyMap<string, string>,
  sessionKey: string,
  occurrenceKey?: string,
): Entry | null {
  if (!obj || typeof obj !== 'object') return null

  // 1. Current Kimi Code (`@moonshot-ai/kimi-code`): `{ type: 'usage.record', time, model, usage }`
  if (obj.type === 'usage.record') {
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
    const agent = typeof obj.agentId === 'string' ? obj.agentId : ''
    const requestId = typeof obj.requestId === 'string' && obj.requestId.trim() ? obj.requestId.trim() : null
    const id = requestId
      ? `kimi:req:${requestId}`
      : JSON.stringify(['kimi', sessionKey, agent, obj.time, occurrenceKey ?? '', input, cacheRead, cacheCreate, output])
    return makeEntry({ id, ts, model, input, output, cacheRead, cacheCreate })
  }

  // 2. Legacy Python `kimi-cli`: `{ timestamp, message: { type: 'StatusUpdate', payload: { token_usage, message_id } } }`
  if (obj.message && typeof obj.message === 'object' && obj.message.type === 'StatusUpdate') {
    const payload = obj.message.payload
    const usage = payload?.token_usage
    if (!usage || typeof usage !== 'object') return null
    const ts = timestampMs(obj.timestamp ?? payload?.timestamp)
    if (ts === null) return null
    const input = safeNum(usage.input_other)
    const cacheRead = safeNum(usage.input_cache_read)
    const cacheCreate = safeNum(usage.input_cache_creation)
    const output = safeNum(usage.output)
    if (input + cacheRead + cacheCreate + output === 0) return null
    const model = resolveModel(payload?.model ?? obj.model ?? 'kimi-for-coding', aliases)
    const messageId = typeof payload?.message_id === 'string' && payload.message_id.trim() ? payload.message_id.trim() : null
    const id = messageId
      ? `kimi:legacy:${sessionKey}:${messageId}`
      : JSON.stringify(['kimi-legacy', sessionKey, obj.timestamp, occurrenceKey ?? '', input, cacheRead, cacheCreate, output])
    return makeEntry({ id, ts, model, input, output, cacheRead, cacheCreate })
  }

  return null
}

/**
 * Matches both current `<workspace>/<session>/agents/<agent>/wire.jsonl`
 * and legacy `<group>/<session>/wire.jsonl` relative to a sessions directory.
 */
export const isKimiWireLog = (path: string): boolean =>
  /^[^/\\]+[/\\][^/\\]+[/\\]agents[/\\][^/\\]+[/\\]wire\.jsonl$/.test(path)
  || /^[^/\\]+[/\\][^/\\]+[/\\]wire\.jsonl$/.test(path)

function sessionKeyForPath(path: string): string {
  const parent = dirname(path)
  if (basename(dirname(parent)) === 'agents') {
    return basename(dirname(dirname(parent)))
  }
  return basename(parent)
}

const wireLineFilter = (line: string) =>
  line.includes('"usage.record"') || line.includes('"StatusUpdate"')

async function parseWireRange(
  path: string,
  aliases: ReadonlyMap<string, string>,
  start?: number,
  end?: number,
): Promise<Entry[]> {
  const sessionKey = sessionKeyForPath(path)
  const fileScope = createHash('sha256').update(path).digest('hex').slice(0, 8)
  const entries: Entry[] = []
  let seq = 0
  for await (const obj of readJsonLines(path, wireLineFilter, { start, end, ignoreReadErrors: false })) {
    const entry = recordToEntry(obj, aliases, sessionKey, `${fileScope}:${start ?? 0}:${seq++}`)
    if (entry) entries.push(entry)
  }
  return entries
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const files = await collectSessionFiles(kimiSessionDirs(homeDir), isKimiWireLog, since)
  if (files.length === 0) return []
  const aliases = await readModelAliases(homeDir)
  return loadCachedEntries(files, path => parseWireRange(path, aliases), since, {
    parseRange: (path, start, end) => parseWireRange(path, aliases, start, end),
    // A changed alias mapping reprices every cached record.
    fingerprint: { parser: `kimi-wire-v2.${aliasFingerprint(aliases)}` },
  })
}

export async function detectKimi(homeDir?: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (homeDir === undefined && env.KIMI_CODE_API_KEY?.trim()) return true
  for (const path of [...kimiSessionDirs(homeDir, env), kimiCredentialPath(homeDir, env)]) {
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
