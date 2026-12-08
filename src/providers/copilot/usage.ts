import { basename, dirname, join } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { type Entry, summarize, tabulate, loadCachedEntries, safeNum, dashboardSince, tableSince, collectSessionFiles } from '../usage-core'
import { readJsonLines } from '../_shared/jsonl'
import { numberValue } from '../_shared/metric'
import { timestampMs } from '../_shared/time'
import { copilotHome } from './auth'

// Copilot CLI session history, after ccusage's Copilot adapter
// (rust/adapters/copilot, MIT): `$COPILOT_HOME/session-state/<id>/events.jsonl`.
//
// - `session.usage_record` (newer CLIs) is one receipt per model call. Its
//   `accounting` (sourceSessionId, sequence) is unique across files, so a
//   receipt copied into a sub-agent's file still counts once.
// - `session.shutdown` carries per-model `modelMetrics` that are cumulative
//   for the session: a resumed session restores and extends them. Each
//   snapshot therefore reports only what it adds over the previous one.
// - Once a file has receipts (or a checkpoint whose watermarks say its totals
//   include receipts), later shutdowns would double-count and are skipped.
//
// Cost is what Copilot recorded, in nano-AIU: 1 AIU is one GitHub AI credit,
// $0.01. Calls from before token billing record none and stay at $0.
// `usage.cost` / `requests.cost` are premium-request multipliers, not money.

const SHUTDOWN = 'session.shutdown'
const CHECKPOINT = 'session.usage_checkpoint'
const RECORD = 'session.usage_record'
const NANO_AIU_PER_USD = 1e9 * 100

export function copilotSessionStateDir(homeDir?: string): string {
  return join(copilotHome(homeDir), 'session-state')
}

/** `claude-opus-4.7-1m-internal` → `claude-opus-4.7`; the 1M tier is a context option. */
export function normalizeCopilotModel(model: string): string {
  const trimmed = model.trim()
  if (trimmed.endsWith('-1m-internal')) return trimmed.slice(0, -'-1m-internal'.length)
  if (trimmed.endsWith('-1m')) return trimmed.slice(0, -'-1m'.length)
  return trimmed
}

interface Tokens {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  requests: number
  nanoAiu: number | null
}

function tokensOf(usage: any, requests: number, nanoAiu: unknown): Tokens {
  const n = numberValue(nanoAiu)
  return {
    input: safeNum(usage?.inputTokens),
    output: safeNum(usage?.outputTokens),
    cacheRead: safeNum(usage?.cacheReadTokens),
    cacheWrite: safeNum(usage?.cacheWriteTokens),
    requests,
    nanoAiu: n !== undefined && n >= 0 ? n : null,
  }
}

function costUsd(nanoAiu: number | null): number {
  return nanoAiu !== null && nanoAiu > 0 ? nanoAiu / NANO_AIU_PER_USD : 0
}

function toEntry(id: string, ts: number, model: string, t: Tokens): Entry {
  // Copilot's inputTokens include cache reads and writes; outputTokens
  // already include reasoning.
  return {
    ts,
    id,
    model,
    count: t.requests,
    cost: costUsd(t.nanoAiu),
    input: Math.max(0, t.input - t.cacheRead - t.cacheWrite),
    output: t.output,
    cacheCreate: t.cacheWrite,
    cacheRead: t.cacheRead,
    cacheSavings: 0,
  }
}

function positiveWatermark(data: any): boolean {
  const marks = data?.usageAccountingWatermarks
  if (!marks || typeof marks !== 'object') return false
  return Object.values(marks).some(v => (numberValue(v) ?? 0) > 0)
}

/** Parses one session's events.jsonl. Exported for tests. */
export function parseCopilotSessionEvents(events: Iterable<any>, sessionId: string): Entry[] {
  const entries: Entry[] = []
  const previous = new Map<string, Tokens>()
  let coveredByReceipts = false
  let line = 0

  for (const event of events) {
    line++
    const type = event?.type
    if (type !== RECORD && type !== SHUTDOWN && type !== CHECKPOINT) continue
    const ts = timestampMs(event?.timestamp)
    const data = event?.data
    const eventId = typeof event?.id === 'string' && event.id ? event.id : null

    if (type === RECORD) {
      const usage = data?.usage
      const rawModel = typeof usage?.model === 'string' ? usage.model : ''
      const model = normalizeCopilotModel(rawModel)
      if (!usage || !model) continue
      coveredByReceipts = true
      if (ts === null) continue
      const source = typeof usage.accounting?.sourceSessionId === 'string' ? usage.accounting.sourceSessionId : ''
      const sequence = numberValue(usage.accounting?.sequence) ?? 0
      const id = source && sequence > 0
        ? `copilot:receipt:${source}:${sequence}`
        : `copilot:receipt:${sessionId}:${eventId ?? `line${line}`}`
      entries.push(toEntry(id, ts, model, tokensOf(usage, 1, usage.copilotUsage?.totalNanoAiu)))
      continue
    }

    if (positiveWatermark(data)) coveredByReceipts = true
    if (coveredByReceipts || type !== SHUTDOWN || ts === null) continue

    const metrics = data?.modelMetrics
    if (!metrics || typeof metrics !== 'object') continue
    // Several raw ids can share one canonical model (`x` and `x-1m`).
    const current = new Map<string, Tokens>()
    for (const [rawModel, m] of Object.entries(metrics as Record<string, any>)) {
      const model = normalizeCopilotModel(rawModel)
      if (!model || !m?.usage) continue
      const t = tokensOf(m.usage, safeNum(m.requests?.count), m.totalNanoAiu)
      const sum = current.get(model)
      current.set(model, sum ? {
        input: sum.input + t.input,
        output: sum.output + t.output,
        cacheRead: sum.cacheRead + t.cacheRead,
        cacheWrite: sum.cacheWrite + t.cacheWrite,
        requests: sum.requests + t.requests,
        nanoAiu: sum.nanoAiu !== null && t.nanoAiu !== null ? sum.nanoAiu + t.nanoAiu : null,
      } : t)
    }
    for (const [model, total] of current) {
      const base = previous.get(model)
      previous.set(model, total)
      const interval: Tokens = base ? {
        input: Math.max(0, total.input - base.input),
        output: Math.max(0, total.output - base.output),
        cacheRead: Math.max(0, total.cacheRead - base.cacheRead),
        cacheWrite: Math.max(0, total.cacheWrite - base.cacheWrite),
        requests: Math.max(0, total.requests - base.requests),
        nanoAiu: total.nanoAiu !== null && base.nanoAiu !== null ? Math.max(0, total.nanoAiu - base.nanoAiu) : null,
      } : total
      if (interval.input + interval.output + interval.cacheRead + interval.cacheWrite === 0 && interval.requests === 0 && !interval.nanoAiu) continue
      entries.push(toEntry(`copilot:shutdown:${sessionId}:${eventId ?? ts}:${model}`, ts, model, interval))
    }
  }
  return entries
}

async function parseFile(path: string): Promise<Entry[]> {
  const events: any[] = []
  for await (const obj of readJsonLines(path, line => line.includes(RECORD) || line.includes(SHUTDOWN) || line.includes(CHECKPOINT))) {
    events.push(obj)
  }
  return parseCopilotSessionEvents(events, basename(dirname(path)))
}

// Paths are relative to session-state: only `<id>/events.jsonl`, never deeper.
const isSessionEvents = (path: string) => /^[^\\/]+[\\/]events\.jsonl$/.test(path)

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const files = await collectSessionFiles([copilotSessionStateDir(homeDir)], isSessionEvents, since)
  return loadCachedEntries(files, parseFile, since)
}

export async function copilotDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await loadEntries(dashboardSince(tz), homeDir), tz)
}

export async function copilotTable(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await loadEntries(tableSince(tz), homeDir), tz)
}
