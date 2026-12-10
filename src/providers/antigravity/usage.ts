import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { computeTokenCost } from '../../pricing/types'
import {
  hasNativeSqlite,
  runSqlite,
  runSqliteSnapshot,
  type SqliteQueryFn,
  type SqliteResult,
  type SqliteStatus,
} from '../_shared/sqlite'
import { collectSessionFiles, dashboardSince, loadCachedEntries, summarize, tableSince, tabulate, type Entry } from '../usage-core'
import { antigravityConversationDirs } from './paths'
import { antigravityRate, antigravityRateModel } from './pricing'
import { bytesAt, nested, numberAt, readFields, textAt, timestampMs, type Fields } from './proto'

/**
 * Local token history from Antigravity conversation stores: one SQLite `.db`
 * per conversation (agy CLI, IDE, T3-managed ACP profiles, and their backups)
 * whose `gen_metadata` and `steps` rows carry protobuf usage blobs.
 *
 * Schema knowledge, model-id table and union-find merge rules are ported from
 * pingdotgg/t3code apps/server/src/provider/Drivers/antigravityUsageReader.ts (MIT).
 */

const ROOT_FIELDS: ReadonlySet<number> = new Set([1])
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21])
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28])
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12])
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12])
const RETRY_FIELDS: ReadonlySet<number> = new Set([2])
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4])
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2])
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2])

// Offline fallback for records without names; names seen in the same store win.
export const MODEL_IDS: Record<number, string> = {
  246: 'gemini-2.5-pro', 312: 'gemini-2.5-flash', 313: 'gemini-2.5-flash-thinking', 329: 'gemini-2.5-flash-thinking',
  330: 'gemini-2.5-flash-lite', 281: 'claude-sonnet-4', 282: 'claude-sonnet-4', 290: 'claude-opus-4', 291: 'claude-opus-4',
  333: 'claude-sonnet-4-5', 334: 'claude-sonnet-4-5', 340: 'claude-haiku-4-5', 341: 'claude-haiku-4-5',
  342: 'gpt-oss-120b-medium', 1026: 'claude-opus-4-6', 1035: 'claude-sonnet-4-6', 1016: 'gemini-3.1-pro',
  1036: 'gemini-3.1-pro', 1037: 'gemini-3.1-pro', 1018: 'gemini-3-flash-preview', 1084: 'gemini-3-flash-preview',
  1047: 'gemini-3-flash-preview', 1020: 'gemini-3.5-flash-medium', 1021: 'gemini-3.1-flash-image',
  1050: 'gemini-3.1-flash-lite', 1071: 'gemini-3.6-flash-high', 1072: 'gemini-3.6-flash-medium',
  1073: 'gemini-3.6-flash-low', 1132: 'gemini-3.5-flash-high', 1133: 'gemini-3.5-flash-high',
  1187: 'gemini-3.5-flash-extra-low', 1196: 'gemini-3.6-flash', 1266: 'gemini-3.6-flash',
  1298: 'gemini-3.7-flash-high', 1299: 'gemini-3.7-flash-medium', 1300: 'gemini-3.7-flash-low',
  1301: 'gemini-3.7-flash-tiered', 1318: 'gemini-3.8-flash-high', 1319: 'gemini-3.8-flash-medium',
  1320: 'gemini-3.8-flash-low', 1322: 'gemini-3.8-flash-tiered', 1402: 'claude-opus-5-5',
  1417: 'gemini-4-argon', 1418: 'gemini-4-argon', 1419: 'gemini-4-argon', 1427: 'gemini-4-carbon',
  1437: 'gemini-4-carbon', 1525: 'gemini-4-hydrogen', 1526: 'gemini-4-hydrogen', 1527: 'gemini-4-hydrogen',
  1532: 'gemini-4-neon', 1533: 'gemini-4-neon', 1537: 'gemini-pro-orchestrator-neon',
  1667: 'gemini-pro-orchestrator', 1669: 'gemini-4-hydrogen-orchestrator', 1681: 'gemini-pro-orchestrator-argon',
}

/** "Claude 4.5 Sonnet (Thinking)" → "claude-sonnet-4-5-thinking"; "Gemini 3.1 Pro (High)" → "gemini-3.1-pro-high". */
export function normalizeModelName(name: string): string {
  if (!name) return ''
  const normalized = name.toLowerCase().replace(/\s*\(([^)]*)\)\s*$/, '-$1').replace(/\s+/g, '-')
  if (normalized.startsWith('claude-')) {
    return normalized.replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, 'claude-$2-$1').replaceAll('.', '-')
  }
  return normalized
}

function isConcreteModel(model: string): boolean {
  return /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model)
    && !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
}

interface Metadata {
  model: string
  modelId: number
  timestampMs: number | null
  usages: Fields[]
}

/** Decodes a `gen_metadata.data` (step=false) or `steps.metadata` (step=true) blob. */
export function decodeMetadata(bytes: Uint8Array, step: boolean): Metadata | null {
  const root = readFields(bytes, step ? STEP_FIELDS : ROOT_FIELDS)
  if (!step && bytesAt(root, 1) === undefined) return null
  const data = step ? root : nested(root, 1, GEN_FIELDS)
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data
  const usage = bytesAt(data, step ? 9 : 4)
  const primaryUsage = usage === undefined ? undefined : readFields(usage, USAGE_FIELDS)
  const usages = primaryUsage === undefined ? [] : [primaryUsage]
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) continue
    const retryUsage = bytesAt(readFields(retry, RETRY_FIELDS), 2)
    if (retryUsage !== undefined) usages.push(readFields(retryUsage, USAGE_FIELDS))
  }
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(normalizeModelName)
  return {
    model: names.find(isConcreteModel) ?? names.find(name => name && !/^model[_-]/.test(name)) ?? '',
    modelId: numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestampMs(nested(data, 8, TIMESTAMP_FIELDS)) ?? timestampMs(nested(data, 1, TIMESTAMP_FIELDS)))
      : timestampMs(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
    usages,
  }
}

interface Candidate {
  ts: number
  explicitTs: boolean
  model: string
  modelId: number
  concrete: boolean
  keys: string[]
  fallbackId: string
  uncached: number
  cached: number
  cacheCreation: number
  output: number
}

export interface ConversationRows {
  generations: { idx: number; data: Uint8Array }[]
  steps: { idx: number; data: Uint8Array }[]
  trajectories: Uint8Array[]
}

const KEY_ORDER = [11, 12, 7] as const

/** Turns decoded rows into Entries: one per distinct model call, merged via union-find across step/generation copies. */
export function conversationEntries(rows: ConversationRows, sessionId: string, fallbackTs: number): Entry[] {
  const decode = (list: { idx: number; data: Uint8Array }[], step: boolean) => list.flatMap(({ idx, data }) => {
    try {
      const entry = decodeMetadata(data, step)
      return entry ? [{ idx, entry }] : []
    } catch {
      return [] // one corrupt row must not discard the conversation
    }
  }).sort((a, b) => a.idx - b.idx)
  const generations = decode(rows.generations, false)
  const steps = decode(rows.steps, true)
  let trajectoryTs: number | null = null
  for (const blob of rows.trajectories) {
    try { trajectoryTs ??= timestampMs(nested(readFields(blob, TRAJECTORY_FIELDS), 2, TIMESTAMP_FIELDS)) } catch {}
  }

  // Learn id → name from this store; ambiguous ids (two priced models) are dropped.
  const learned = new Map<number, string | null>()
  for (const { entry } of [...generations, ...steps]) {
    if (entry.modelId <= 0 || !isConcreteModel(entry.model)) continue
    const previous = learned.get(entry.modelId)
    if (previous === undefined) learned.set(entry.modelId, entry.model)
    else if (previous !== null && antigravityRateModel(previous) !== antigravityRateModel(entry.model)) learned.set(entry.modelId, null)
  }

  const generationByIdx = new Map(generations.map(({ idx, entry }) => [idx, entry]))
  const candidates: Candidate[] = []
  for (const [source, list] of [['step', steps], ['generation', generations]] as const) {
    for (const [index, { idx, entry }] of list.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId
        const generation = source === 'step' ? generationByIdx.get(idx) : undefined
        // A retry can use a different model than its enclosing generation or step.
        const matches = (m: Metadata) => modelId === 0 || m.modelId === modelId
        const named = matches(entry) && entry.model ? entry.model : generation && matches(generation) ? generation.model : ''
        const output = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10))
        const uncached = numberAt(usage, 2)
        const cached = numberAt(usage, 5)
        const cacheCreation = numberAt(usage, 4)
        if (uncached + cached + cacheCreation + output === 0) continue
        const learnedName = learned.get(modelId)
        const model = (isConcreteModel(named) ? named : '')
          || learnedName
          || (learnedName === null ? '' : MODEL_IDS[modelId])
          || named
          || (modelId > 0 ? `antigravity-model-${modelId}` : 'antigravity-unknown')
        candidates.push({
          ts: entry.timestampMs ?? trajectoryTs ?? fallbackTs,
          explicitTs: entry.timestampMs !== null,
          model,
          modelId,
          concrete: isConcreteModel(model),
          keys: KEY_ORDER.flatMap(key => { const id = textAt(usage, key); return id ? [`${key}:${id}`] : [] }),
          fallbackId: `${sessionId}:${source}:${index}:${usageIndex}`,
          uncached, cached, cacheCreation, output,
        })
      }
    }
  }

  // Union-find across all shared keys (fields 11, 12, 7) so a row that bridges
  // two previously distinct keys collapses both groups cleanly into one call.
  const parent = candidates.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]]
      i = parent[i]
    }
    return i
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }
  const ownerByKey = new Map<string, number>()
  for (let i = 0; i < candidates.length; i++) {
    for (const key of candidates[i].keys) {
      const prev = ownerByKey.get(key)
      if (prev === undefined) ownerByKey.set(key, i)
      else union(prev, i)
    }
  }

  const groups = new Map<number, Candidate>()
  for (let i = 0; i < candidates.length; i++) {
    const root = find(i)
    const candidate = candidates[i]
    const target = groups.get(root)
    if (!target) {
      groups.set(root, { ...candidate, keys: [...candidate.keys] })
      continue
    }
    target.uncached = Math.max(target.uncached, candidate.uncached)
    target.cached = Math.max(target.cached, candidate.cached)
    target.cacheCreation = Math.max(target.cacheCreation, candidate.cacheCreation)
    target.output = Math.max(target.output, candidate.output)
    if (!target.concrete && candidate.concrete) { target.model = candidate.model; target.concrete = true }
    if (candidate.explicitTs && (!target.explicitTs || candidate.ts < target.ts)) {
      target.ts = candidate.ts
      target.explicitTs = true
    } else if (!target.explicitTs && !candidate.explicitTs) {
      target.ts = Math.min(target.ts, candidate.ts)
    }
    for (const key of candidate.keys) {
      if (!target.keys.includes(key)) target.keys.push(key)
    }
  }

  return [...groups.values()].map(c => {
    const key = KEY_ORDER.map(order => c.keys.find(k => k.startsWith(`${order}:`))).find(Boolean)
    const rate = antigravityRate(c.model, c.uncached + c.cached + c.cacheCreation, c.ts)
    const { cost, cacheSavings } = computeTokenCost(
      { input: c.uncached, output: c.output, cacheRead: c.cached, cacheCreate: c.cacheCreation },
      rate,
    )
    return {
      id: `antigravity:${key ?? c.fallbackId}`,
      ts: c.ts,
      model: c.model,
      input: c.uncached,
      output: c.output,
      cacheCreate: c.cacheCreation,
      cacheRead: c.cached,
      cost,
      cacheSavings,
    }
  })
}

type SqliteRunner = (db: string, sql: string, params?: (string | number)[]) => Promise<SqliteResult>
let customSqlite: SqliteRunner | null = null
let rawBlobsOverride: Promise<boolean> | null = null

function rawBlobs(): Promise<boolean> {
  return rawBlobsOverride ?? hasNativeSqlite()
}

/** Test hook: swap the SQLite runner (and whether it returns raw blobs); clears failure memory. */
export function __setSqliteForTest(runner: SqliteRunner | null, raw?: boolean): void {
  customSqlite = runner
  rawBlobsOverride = runner && raw !== undefined ? Promise.resolve(raw) : null
  failures.clear()
}

class StoreUnreadable extends Error {
  constructor(readonly status: SqliteStatus) {
    super(`Antigravity store unreadable (${status})`)
  }
}

// gen_metadata rows can be several MB each. Through the CLI they double as hex
// inside JSON, so one row per page keeps a read under the CLI's output cap.
const PAGE_ROWS = {
  raw: { generations: 8, steps: 256 },
  hex: { generations: 1, steps: 64 },
} as const
const MAX_TRAJECTORY_ROWS = 16

function blobBytes(value: unknown, raw: boolean): Uint8Array | null {
  if (value instanceof Uint8Array) return value
  if (typeof value !== 'string') return null
  if (raw) return Buffer.from(value, 'utf8') // a TEXT value; hex() would have encoded its UTF-8 bytes
  return value.length % 2 === 0 ? Buffer.from(value, 'hex') : null
}

async function queryRows(run: SqliteQueryFn, sql: string, params: (string | number)[] = []): Promise<Record<string, unknown>[]> {
  const result = await run(sql, params)
  // Throwing keeps an unreadable store out of the shard cache.
  if (result.status !== 'ok') throw new StoreUnreadable(result.status)
  return result.rows
}

async function pagedBlobs(run: SqliteQueryFn, table: string, column: string, pageRows: number, raw: boolean): Promise<{ idx: number; data: Uint8Array }[]> {
  const out: { idx: number; data: Uint8Array }[] = []
  const value = raw ? column : `hex(${column})`
  let after = -1
  let limit = pageRows
  for (;;) {
    const result = await run(`SELECT rowid AS row_id, idx, ${value} AS data FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ?`, [after, limit])
    // An oversized page (CLI output cap) is retried smaller before giving up.
    if (result.status === 'error' && limit > 1) { limit = Math.max(1, Math.floor(limit / 2)); continue }
    if (result.status !== 'ok') throw new StoreUnreadable(result.status)
    for (const row of result.rows) {
      if (typeof row.row_id === 'number') after = row.row_id
      const data = blobBytes(row.data, raw)
      if (typeof row.idx === 'number' && data && data.length > 0) out.push({ idx: row.idx, data })
    }
    if (result.rows.length < limit) return out
  }
}

/** Only a fallback timestamp, so a read failure other than a lock is not fatal. */
async function trajectoryBlobs(run: SqliteQueryFn, raw: boolean): Promise<Uint8Array[]> {
  const out: Uint8Array[] = []
  const value = raw ? 'data' : 'hex(data)'
  for (let offset = 0; offset < MAX_TRAJECTORY_ROWS; offset++) {
    const result = await run(`SELECT ${value} AS data FROM trajectory_metadata_blob LIMIT 1 OFFSET ?`, [offset])
    if (result.status === 'locked') throw new StoreUnreadable(result.status)
    if (result.status !== 'ok' || result.rows.length === 0) break
    const data = blobBytes(result.rows[0].data, raw)
    if (data) out.push(data)
  }
  return out
}

// A store that fails for a reason other than a lock (corrupt file, a row too
// large for the CLI) would otherwise be re-read on every few-second poll.
// It is retried when the file changes, and at most every MIN_RETRY_MS even
// while a conversation keeps writing to it.
const FAILURE_RETRY_MS = 5 * 60_000
const MIN_RETRY_MS = 30_000
const MAX_FAILURES = 1024
const failures = new Map<string, { revision: string; at: number }>()

async function storeRevision(db: string): Promise<string> {
  // Never include `-shm` here: SQLite updates `-shm` mtime on read-only opens,
  // which would make every WAL read look like a concurrent write.
  const parts = await Promise.all([db, `${db}-wal`].map(path =>
    stat(path).then(info => `${info.mtimeMs}:${info.size}`, () => '-')))
  return parts.join('|')
}

export async function readConversationDb(db: string): Promise<Entry[]> {
  const revision = await storeRevision(db)
  const now = Date.now()
  const failed = failures.get(db)
  if (failed && (now - failed.at < MIN_RETRY_MS || (failed.revision === revision && now - failed.at < FAILURE_RETRY_MS))) {
    throw new Error('Antigravity store unreadable (retrying later)')
  }
  try {
    const entries = await readConversationRows(db)
    // If the DB/WAL/SHM advanced while reading, treat as mid-write so the shard
    // cache never persists a pre-commit snapshot under the post-commit revision.
    if ((await storeRevision(db)) !== revision) throw new StoreUnreadable('locked')
    failures.delete(db)
    return entries
  } catch (error) {
    // A locked store is mid-write and is retried on the next poll.
    if (!(error instanceof StoreUnreadable && error.status === 'locked')) {
      if (failures.size >= MAX_FAILURES) failures.delete(failures.keys().next().value as string)
      failures.set(db, { revision, at: now })
    }
    throw error
  }
}

async function readConversationRows(db: string): Promise<Entry[]> {
  const raw = await rawBlobs()
  const pages = raw ? PAGE_ROWS.raw : PAGE_ROWS.hex
  const snap = await runSqliteSnapshot(db, async run => {
    const tables = new Set((await queryRows(run, "SELECT name FROM sqlite_master WHERE type='table'")).map(row => row.name))
    // Not a conversation store (e.g. agy's conversation_summaries.db index).
    if (!tables.has('gen_metadata') && !tables.has('steps')) return null
    const rows: ConversationRows = {
      generations: tables.has('gen_metadata') ? await pagedBlobs(run, 'gen_metadata', 'data', pages.generations, raw) : [],
      steps: tables.has('steps') ? await pagedBlobs(run, 'steps', 'metadata', pages.steps, raw) : [],
      trajectories: tables.has('trajectory_metadata_blob') ? await trajectoryBlobs(run, raw) : [],
    }
    return rows
  }, customSqlite ?? undefined)

  if (!snap.ok) throw new StoreUnreadable(snap.status)
  if (snap.value === null) return []

  const [dbStat, walStat] = await Promise.all([
    stat(db).catch(() => null),
    stat(`${db}-wal`).catch(() => null),
  ])
  const fallbackTs = Math.max(dbStat?.mtimeMs ?? 0, walStat?.mtimeMs ?? 0) || Date.now()
  return conversationEntries(snap.value, basename(db, '.db'), fallbackTs)
}

const isConversationDb = (path: string) => path.endsWith('.db')

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const dirs = await antigravityConversationDirs(homeDir)
  if (dirs.length === 0) return []
  const files = await collectSessionFiles(dirs, isConversationDb, 0)
  // New rows land in -wal first, so its presence, mtime, and size are folded
  // into each store's revision (excluding -shm, which read-only opens touch).
  const revisions = await Promise.all(files.map(async file => {
    try {
      const wal = await stat(`${file.path}-wal`)
      return { path: file.path, mtimeMs: Math.max(file.mtimeMs, wal.mtimeMs), size: file.size + wal.size + 1 }
    } catch {
      return file
    }
  }))
  return loadCachedEntries(revisions.filter(file => file.mtimeMs >= since), readConversationDb, since)
}

export async function antigravityDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await loadEntries(dashboardSince(tz), homeDir), tz)
}

export async function antigravityTable(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await loadEntries(tableSince(tz), homeDir), tz)
}

// Keep runSqlite referenced so tree-shakers/tests retain _shared/sqlite.
export { runSqlite as __antigravityDefaultSqlite }
