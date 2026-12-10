import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { type Entry, summarize, tabulate, finitePositive, dashboardSince, tableSince, collectSessionFiles, loadCachedEntries } from '../usage-core'
import { stripBom } from '../_shared/jsonl'
import { EPOCH_SECONDS_BOUNDARY, timestampMs } from '../_shared/time'
import { runSqlite } from '../_shared/sqlite'
import { isDirectory, legacyMessageDir, opencodeDataRoots, opencodeDatabases } from './paths'

export { detectOpencode, opencodeDbPaths } from './paths'

// Sources checked 2026-12-08:
// - https://github.com/anomalyco/opencode/blob/dev/packages/core/src/session/sql.ts
//   (session_v2 with fork_session_id/fork_boundary, session_message with type/seq/data)
// - https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/token-usage.ts
//   (total = input + output + reasoning + cache: reasoning is not part of output)
// - https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/session-message.ts
//   (a completed compaction records the spend of the compaction request)
// Ported from pingdotgg/t3code packages/provider-opencode/src/server/usage.ts and
// ryoppippi/ccusage rust/adapters/opencode (both MIT).

const ID_PREFIX = 'opencode:'

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/**
 * Output tokens including reasoning. Current opencode stores reasoning beside
 * output; some 1.x builds stored the provider's output count, which already
 * contained reasoning. Those builds also stored tokens.total, which tells the
 * two apart.
 */
export function outputWithReasoning(output: number, reasoning: number, prompt: number, total: number): number {
  if (reasoning <= 0) return output
  if (total > 0 && output >= reasoning) {
    const included = prompt + output
    if (Math.abs(total - included) < Math.abs(total - (included + reasoning))) return output
  }
  return output + reasoning
}

/** One projected message row; `ts` is the row's time_created column in ms. */
export function rowToEntry(row: Record<string, unknown>, legacyTotal = 0): Entry | null {
  const ts = timestampMs(row.created) ?? finitePositive(row.ts)
  if (!ts) return null
  const input = num(row.input)
  const cacheRead = num(row.cacheRead)
  const cacheCreate = num(row.cacheWrite)
  const output = outputWithReasoning(num(row.output), num(row.reasoning), input + cacheRead + cacheCreate, num(row.total) || legacyTotal)
  if (input + output + cacheRead + cacheCreate === 0) return null
  const model = text(row.model) || text(row.modelRef) || text(row.modelID) || 'unknown'
  return {
    ts,
    model,
    cost: finitePositive(row.cost),
    input,
    output,
    cacheCreate,
    cacheRead,
    cacheSavings: 0,
  }
}

type Columns = Map<string, Set<string>>

async function readColumns(db: string): Promise<Columns | null> {
  const result = await runSqlite(db,
    "SELECT m.name AS tbl, p.name AS col FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS p " +
    "WHERE m.type = 'table' AND m.name IN ('message', 'session_message', 'session_v2')")
  if (result.status !== 'ok') return null
  const columns: Columns = new Map()
  for (const row of result.rows) {
    const table = text(row.tbl)
    if (!columns.has(table)) columns.set(table, new Set())
    columns.get(table)!.add(text(row.col))
  }
  return columns
}

type Fork = { parent: string; lastCopiedSeq: number; created: number }

// A fork copies its parent's messages up to a boundary under new IDs, keeping
// seq, creation time and data. Resolve each fork to the last copied seq so a
// copy maps back to its original (session, seq).
async function readForks(db: string, columns: Columns): Promise<Map<string, Fork>> {
  const forks = new Map<string, Fork>()
  if (!columns.get('session_message')?.has('seq') || !columns.get('session_v2')?.has('fork_boundary')) return forks
  const result = await runSqlite(db,
    `SELECT fork.id AS id, fork.fork_session_id AS parent, fork.time_created AS created,
       (SELECT MAX(copied.seq) FROM session_message AS copied
        WHERE copied.session_id = fork.fork_session_id
          AND CASE json_extract(fork.fork_boundary, '$.type')
            WHEN 'through' THEN copied.seq <= boundary.seq
            WHEN 'before' THEN copied.seq < boundary.seq
          END) AS last_copied_seq
     FROM session_v2 AS fork
     JOIN session_message AS boundary
       ON boundary.session_id = fork.fork_session_id
      AND boundary.id = json_extract(fork.fork_boundary, '$.messageID')
     WHERE fork.fork_session_id IS NOT NULL AND json_valid(fork.fork_boundary)`)
  if (result.status !== 'ok') return forks
  for (const row of result.rows) {
    if (typeof row.last_copied_seq !== 'number' || typeof row.created !== 'number') continue
    forks.set(text(row.id), { parent: text(row.parent), lastCopiedSeq: row.last_copied_seq, created: row.created })
  }
  return forks
}

function originalOf(forks: Map<string, Fork>, sessionId: string, seq: number, created: number): string {
  const visited = new Set<string>()
  let session = sessionId
  for (let fork = forks.get(session); fork && seq <= fork.lastCopiedSeq && created < fork.created && !visited.has(session); fork = forks.get(session)) {
    visited.add(session)
    session = fork.parent
  }
  return `${session}\0${seq}`
}

function messageQuery(table: 'message' | 'session_message', columns: Set<string>): { sql: string; timed: boolean } {
  const modern = table === 'session_message'
  const has = (name: string) => columns.has(name)
  const created = has('time_created')
    ? `CASE WHEN time_created < ${EPOCH_SECONDS_BOUNDARY} THEN time_created * 1000 ELSE time_created END`
    : 'NULL'
  const filters = [
    'json_valid(data)',
    "json_type(data, '$.tokens') = 'object'",
    modern && has('type')
      ? "(type = 'assistant' OR (type = 'compaction' AND json_extract(data, '$.status') = 'completed'))"
      : "(json_extract(data, '$.role') IS NULL OR json_extract(data, '$.role') = 'assistant')",
  ]
  if (created !== 'NULL') filters.push(`(${created}) >= ?`)
  const sql = `SELECT rowid AS row_id, id, ${has('session_id') ? 'session_id' : 'NULL'} AS session_id, ` +
    `${modern && has('seq') ? 'seq' : 'NULL'} AS seq, ${created} AS ts, ` +
    "json_extract(data, '$.time.created') AS created, " +
    "json_extract(data, '$.model.id') AS model, json_extract(data, '$.model.modelID') AS modelRef, " +
    "json_extract(data, '$.modelID') AS modelID, json_extract(data, '$.cost') AS cost, " +
    "json_extract(data, '$.tokens.input') AS input, json_extract(data, '$.tokens.output') AS output, " +
    "json_extract(data, '$.tokens.reasoning') AS reasoning, json_extract(data, '$.tokens.total') AS total, " +
    "json_extract(data, '$.tokens.cache.read') AS cacheRead, json_extract(data, '$.tokens.cache.write') AS cacheWrite " +
    `FROM ${table} WHERE ${filters.join(' AND ')} ORDER BY rowid`
  return { sql, timed: created !== 'NULL' }
}

/** Entries of one database keyed by message ID; null when it could not be read. */
async function readDatabase(db: string, since: number): Promise<Map<string, Entry> | null> {
  const columns = await readColumns(db)
  if (!columns) return null
  const forks = await readForks(db, columns)
  const entriesById = new Map<string, Entry>()
  const legacyTotals = new Map<string, number>()
  const originals = new Set<string>()
  let read = false
  // Migrations keep message IDs, so a current row replaces its legacy copy.
  for (const table of ['message', 'session_message'] as const) {
    const tableColumns = columns.get(table)
    if (!tableColumns?.has('data') || !tableColumns.has('id')) continue
    const query = messageQuery(table, tableColumns)
    const result = await runSqlite(db, query.sql, query.timed ? [Math.floor(since)] : [])
    if (result.status !== 'ok') continue
    read = true
    for (const row of result.rows) {
      const id = text(row.id)
      if (!id) continue
      if (table === 'message' && num(row.total) > 0) legacyTotals.set(id, num(row.total))
      const entry = rowToEntry(row, legacyTotals.get(id) ?? 0)
      if (!entry || entry.ts < since) continue
      if (typeof row.seq === 'number' && forks.size > 0) {
        const original = originalOf(forks, text(row.session_id), row.seq, entry.ts)
        if (originals.has(original)) continue
        originals.add(original)
      }
      const previous = entriesById.get(id)
      if (row.cost == null && previous) entry.cost = previous.cost
      entry.id = ID_PREFIX + id
      entriesById.set(id, entry)
    }
  }
  return read ? entriesById : null
}

// Re-reading an unchanged database every poll costs a full table scan, so each
// database's rows are kept until its main file or WAL changes. File times tick
// coarsely, so a database written in the last few seconds is never cached:
// a second write in the same tick would leave the stamp unchanged.
const snapshots = new Map<string, { stamp: string; since: number; entries: Map<string, Entry> }>()
const MAX_SNAPSHOTS = 16
const SETTLE_MS = 3_000

async function stampOf(db: string): Promise<{ stamp: string; changedAt: number }> {
  let changedAt = 0
  const part = async (path: string) => {
    try {
      const s = await stat(path)
      changedAt = Math.max(changedAt, s.mtimeMs, s.ctimeMs)
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
    } catch {
      return 'none'
    }
  }
  const stamp = `${await part(db)}/${await part(`${db}-wal`)}`
  return { stamp, changedAt }
}

async function databaseEntries(db: string, since: number): Promise<Map<string, Entry>> {
  const { stamp, changedAt } = await stampOf(db)
  const cached = snapshots.get(db)
  if (cached && cached.stamp === stamp && cached.since <= since) {
    if (cached.since === since) return cached.entries
    return new Map([...cached.entries].filter(([, entry]) => entry.ts >= since))
  }
  const entries = await readDatabase(db, since)
  if (!entries) return new Map()
  snapshots.delete(db)
  if (Date.now() - changedAt >= SETTLE_MS) {
    if (snapshots.size >= MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value as string)
    snapshots.set(db, { stamp, since, entries })
  }
  return entries
}

/** One message file from opencode's pre-SQLite JSON storage. */
export function legacyMessageToEntry(message: any, fileId: string): Entry | null {
  if (!message || typeof message !== 'object' || message.role !== 'assistant') return null
  const tokens = message.tokens
  if (!tokens || typeof tokens !== 'object') return null
  const entry = rowToEntry({
    created: message.time?.created,
    model: message.model?.id,
    modelRef: message.model?.modelID,
    modelID: message.modelID,
    cost: message.cost,
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    total: tokens.total,
    cacheRead: tokens.cache?.read,
    cacheWrite: tokens.cache?.write,
  })
  if (!entry) return null
  entry.id = ID_PREFIX + (text(message.id) || fileId)
  return entry
}

async function parseLegacyMessage(path: string): Promise<Entry[]> {
  try {
    const entry = legacyMessageToEntry(JSON.parse(stripBom(await readFile(path, 'utf8'))), basename(path, '.json'))
    return entry ? [entry] : []
  } catch {
    return []
  }
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const byId = new Map<string, Entry>()
  const legacyDirs: string[] = []
  for (const root of opencodeDataRoots(homeDir)) {
    const databases = await opencodeDatabases(root, homeDir)
    for (const db of databases) {
      for (const [id, entry] of await databaseEntries(db, since)) {
        if (!byId.has(id)) byId.set(id, entry)
      }
    }
    // opencode imports its JSON storage into SQLite with the same IDs, so the
    // JSON tree only matters for installs that never ran a SQLite version.
    if (databases.length === 0 && await isDirectory(legacyMessageDir(root))) legacyDirs.push(legacyMessageDir(root))
  }
  if (legacyDirs.length > 0) {
    const files = await collectSessionFiles(legacyDirs, path => path.endsWith('.json'), since)
    for (const entry of await loadCachedEntries(files, parseLegacyMessage, since)) {
      const id = entry.id?.slice(ID_PREFIX.length) ?? ''
      if (!id || !byId.has(id)) byId.set(id || `${entry.ts}:${byId.size}`, entry)
    }
  }
  return [...byId.values()]
}

export async function opencodeDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await loadEntries(dashboardSince(tz), homeDir), tz)
}

export async function opencodeTable(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await loadEntries(tableSince(tz), homeDir), tz)
}
