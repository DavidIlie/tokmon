import { access, readdir, readFile, stat as fsStat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import {
  type Entry,
  summarize,
  tabulate,
  loadCachedEntries,
  collectSessionFiles,
  dedupe,
  safeNum,
  dashboardSince,
  tableSince,
} from '../usage-core'
import { readJsonLines } from '../_shared/jsonl'
import { modelKeyMatches } from '../_shared/metric'
import { makePriceResolver } from '../_shared/pricing'
import { grokHomes } from './identity'

type Price = { in: number; cr: number; out: number }
// Checked 2026-12-08: https://docs.grok.com/developers/models (formerly docs.x.ai) lists
// grok-4.7/4.6/4.5/4.3/4.20 and their "≥ 200k prompt tokens" rates. Grok 4.7 Fast is only
// served inside Grok Build and Cursor; its $4/$1/$12 rate is from the Grok 4.7 launch notes.
const PRICING: Record<string, Price & { long?: Price }> = {
  'grok-4.7-fast': { in: 4e-6, cr: 1e-6, out: 12e-6 },
  'grok-4.7': { in: 2e-6, cr: 0.5e-6, out: 6e-6, long: { in: 4e-6, cr: 1e-6, out: 12e-6 } },
  'grok-4.6': { in: 2e-6, cr: 0.5e-6, out: 6e-6, long: { in: 4e-6, cr: 1e-6, out: 12e-6 } },
  'grok-build-latest': { in: 2e-6, cr: 0.3e-6, out: 6e-6, long: { in: 4e-6, cr: 0.6e-6, out: 12e-6 } },
  'grok-4.5': { in: 2e-6, cr: 0.3e-6, out: 6e-6, long: { in: 4e-6, cr: 0.6e-6, out: 12e-6 } },
  // No current primary-source listing for this historical alias; retain its rate.
  'grok-composer-2.5-fast': { in: 2e-6, cr: 0.5e-6, out: 6e-6 },
  'grok-4.3': { in: 1.25e-6, cr: 0.2e-6, out: 2.5e-6, long: { in: 2.5e-6, cr: 0.4e-6, out: 5e-6 } },
  'grok-4.20': { in: 1.25e-6, cr: 0.2e-6, out: 2.5e-6, long: { in: 2.5e-6, cr: 0.4e-6, out: 5e-6 } },
  // Retired 2026-11-19; kept so older history still prices at its listed rate.
  'grok-build-0.1': { in: 1e-6, cr: 0.2e-6, out: 2e-6, long: { in: 2e-6, cr: 0.4e-6, out: 4e-6 } },
  'grok-code-fast-1': { in: 1e-6, cr: 0.2e-6, out: 2e-6, long: { in: 2e-6, cr: 0.4e-6, out: 4e-6 } },
  'grok-code-fast': { in: 1e-6, cr: 0.2e-6, out: 2e-6, long: { in: 2e-6, cr: 0.4e-6, out: 4e-6 } },
  // Preserve the unlisted bare alias without inferring a long-context rate.
  'grok-build': { in: 1e-6, cr: 0.2e-6, out: 2e-6 },
}
const FALLBACK_PRICE = PRICING['grok-4.5']
const resolvePrice = makePriceResolver(PRICING, { fallback: FALLBACK_PRICE, matches: modelKeyMatches })
/** xAI bills every token of a request at the long rate once its prompt reaches 200k. */
const LONG_CONTEXT_TOKENS = 200_000
/** Grok bills in ticks of 1e-10 USD (`costUsdTicks`). */
export const GROK_TICKS_PER_USD = 1e10
const MAX_SESSION_GROUPS = 128
const MAX_SESSIONS_PER_GROUP = 512
const MAX_MODEL_FINGERPRINT_ENTRIES = MAX_SESSION_GROUPS * MAX_SESSIONS_PER_GROUP * 2

/** Grok Build serves models under SKU names (`grok-4.6-build`, `grok-4.7-build-fast`). */
export function grokPricingModel(model: string): string {
  const m = model.trim().toLowerCase().replace(/^(?:xai|x-ai)\//, '')
  if (m.endsWith('-build-fast')) return `${m.slice(0, -'-build-fast'.length)}-fast`
  if (m.endsWith('-build') && m !== 'grok-build') return m.slice(0, -'-build'.length)
  return m
}

function priceFor(model: string, promptTokensPerRequest: number): Price {
  const price = resolvePrice(grokPricingModel(model))
  return promptTokensPerRequest >= LONG_CONTEXT_TOKENS && price.long ? price.long : price
}

export async function detectGrok(homeDir?: string): Promise<boolean> {
  for (const home of grokHomes(homeDir)) {
    for (const p of [join(home, 'sessions'), join(home, 'logs', 'unified.jsonl'), join(home, 'auth.json')]) {
      try { await access(p); return true } catch { /* next */ }
    }
  }
  return false
}

/** Most-recently-modified first; ties broken by name for determinism. */
async function byMtimeDesc(dir: string, names: string[]): Promise<string[]> {
  const stated = await Promise.all(names.map(async (name) => {
    const st = await fsStat(join(dir, name)).catch(() => null)
    return { name, mtimeMs: st ? st.mtimeMs : -Infinity }
  }))
  stated.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
  return stated.map((s) => s.name)
}

/** summary.json `current_model_id` per session, for the legacy unified log. */
async function loadSessionModels(home: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const sessionsRoot = join(home, 'sessions')
  let groups: string[]
  try { groups = await readdir(sessionsRoot) } catch { return out }
  const groupNames = groups.filter((g) => g !== 'session_search.sqlite' && !g.startsWith('.'))
  const orderedGroups = (await byMtimeDesc(sessionsRoot, groupNames)).slice(0, MAX_SESSION_GROUPS)
  for (const group of orderedGroups) {
    const groupDir = join(sessionsRoot, group)
    let sessions: string[]
    try { sessions = await readdir(groupDir) } catch { continue }
    const sessionNames = sessions.filter((s) => !s.startsWith('.'))
    const orderedSessions = (await byMtimeDesc(groupDir, sessionNames)).slice(0, MAX_SESSIONS_PER_GROUP)
    for (const sid of orderedSessions) {
      const model = await readSummaryModel(join(groupDir, sid))
      if (model) out.set(sid, model)
    }
  }
  return out
}

async function readSummaryModel(sessionDir: string): Promise<string | null> {
  try {
    const raw = JSON.parse(await readFile(join(sessionDir, 'summary.json'), 'utf-8'))
    return typeof raw?.current_model_id === 'string' && raw.current_model_id.trim()
      ? raw.current_model_id.trim()
      : null
  } catch {
    return null
  }
}

export function grokModelMapFingerprint(
  modelByLog: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string {
  const hash = createHash('sha256')
  let remaining = MAX_MODEL_FINGERPRINT_ENTRIES
  const field = (value: string) => {
    hash.update(String(Buffer.byteLength(value))).update(':').update(value).update('\0')
  }
  for (const [logPath, models] of [...modelByLog].sort(([left], [right]) => left.localeCompare(right))) {
    field(logPath)
    const entries = [...models].sort(([left], [right]) => left.localeCompare(right))
    for (const [sessionId, model] of entries.slice(0, remaining)) {
      field(sessionId)
      field(model)
    }
    remaining -= Math.min(entries.length, remaining)
    if (remaining === 0) break
  }
  return hash.digest('hex').slice(0, 24)
}

function costOf(
  model: string,
  input: number,
  cacheRead: number,
  cacheCreate: number,
  output: number,
  requests = 1,
): { cost: number; cacheSavings: number } {
  const p = priceFor(model, (input + cacheRead + cacheCreate) / Math.max(1, requests))
  // xAI publishes no separate cache-write rate; written prompt tokens bill as input.
  const cost = (input + cacheCreate) * p.in + cacheRead * p.cr + output * p.out
  const cacheSavings = cacheRead * Math.max(0, p.in - p.cr)
  return { cost, cacheSavings }
}

// ---------------------------------------------------------------------------
// Current source: sessions/<encoded-cwd>/<session-id>/updates.jsonl
//
// The CLI's authoritative ACP update log. Each completed turn appends
//   {"timestamp":<unix s>,"method":"_x.ai/session/update","params":{"sessionId":"…",
//    "update":{"sessionUpdate":"turn_completed","prompt_id":"…","usage":{"inputTokens":…,
//    "outputTokens":…,"cachedReadTokens":…,"cacheCreationTokens":…,"reasoningTokens":…,
//    "costUsdTicks":…,"modelCalls":…,"modelUsage":{"<model>":{…same keys…}}}},
//    "_meta":{"eventId":"…","agentTimestampMs":<ms>}}}
// inputTokens includes cache reads and writes; reasoningTokens is inside outputTokens.
// ---------------------------------------------------------------------------

interface GrokTurnTotals {
  input: number
  output: number
  cachedRead: number
  cacheCreate: number
  modelCalls: number
  /** Billed USD from costUsdTicks; null when unstamped (missing or 0). */
  costUsd: number | null
}

function readTotals(value: unknown): GrokTurnTotals | null {
  if (!value || typeof value !== 'object') return null
  const r = value as Record<string, unknown>
  const ticks = typeof r.costUsdTicks === 'number' && Number.isFinite(r.costUsdTicks) && r.costUsdTicks > 0
    ? r.costUsdTicks
    : typeof r.costUsdTicks === 'string' && Number(r.costUsdTicks) > 0 ? Number(r.costUsdTicks) : null
  return {
    input: safeNum(r.inputTokens),
    output: safeNum(r.outputTokens),
    cachedRead: safeNum(r.cachedReadTokens),
    cacheCreate: safeNum(r.cacheCreationTokens),
    modelCalls: safeNum(r.modelCalls),
    costUsd: ticks === null ? null : ticks / GROK_TICKS_PER_USD,
  }
}

function splitTokens(t: GrokTurnTotals): { input: number; cacheRead: number; cacheCreate: number; output: number } {
  const cacheRead = Math.min(t.cachedRead, t.input)
  const cacheCreate = Math.min(t.cacheCreate, t.input - cacheRead)
  return { input: t.input - cacheRead - cacheCreate, cacheRead, cacheCreate, output: t.output }
}

function turnTimestamp(obj: any): number | null {
  const agentMs = obj?.params?._meta?.agentTimestampMs
  if (typeof agentMs === 'number' && Number.isFinite(agentMs) && agentMs > 0) return agentMs
  const ts = obj?.timestamp
  if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) return ts > 1e12 ? ts : ts * 1000
  if (typeof ts === 'string') {
    const parsed = Date.parse(ts)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

/** Parses completed turns. `fallbackModel` covers old turns that recorded no modelUsage. */
export async function parseUpdatesLog(
  path: string,
  fallbackModel?: string | null,
  start?: number,
  end?: number,
): Promise<Entry[]> {
  const entries: Entry[] = []
  const dirSession = basename(dirname(path))
  const isTurn = (line: string) => line.includes('"turn_completed"')
  for await (const obj of readJsonLines(path, isTurn, { start, end })) {
    try {
      const params = obj?.params
      const update = params?.update
      if (update?.sessionUpdate !== 'turn_completed') continue
      const top = readTotals(update.usage)
      if (!top) continue
      const ts = turnTimestamp(obj)
      if (ts === null) continue
      const sid = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : dirSession
      const promptId = typeof update.prompt_id === 'string' && update.prompt_id ? update.prompt_id : null
      const eventId = typeof params._meta?.eventId === 'string' && params._meta.eventId ? params._meta.eventId : null

      const models: { model: string; totals: GrokTurnTotals }[] = []
      const modelUsage = update.usage.modelUsage
      if (modelUsage && typeof modelUsage === 'object') {
        for (const [model, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
          const totals = readTotals(raw)
          if (model.trim() && totals) models.push({ model: model.trim(), totals })
        }
      }
      if (models.length === 0) models.push({ model: fallbackModel || DEFAULT_MODEL, totals: top })

      // A top-level cost with unstamped models is shared by token weight (as T3 Code does).
      const tokensOf = (t: GrokTurnTotals) => t.input + t.output
      const stampedUsd = models.reduce((sum, m) => sum + (m.totals.costUsd ?? 0), 0)
      const unstampedTokens = models.reduce((sum, m) => sum + (m.totals.costUsd === null ? tokensOf(m.totals) : 0), 0)
      const remainingUsd = top.costUsd === null || models.length === 1 && models[0].totals === top
        ? null
        : Math.max(0, top.costUsd - stampedUsd)

      for (const { model, totals } of models) {
        const split = splitTokens(totals)
        if (split.input + split.cacheRead + split.cacheCreate + split.output <= 0) continue
        const calls = totals.modelCalls > 0 ? totals.modelCalls : models.length === 1 ? top.modelCalls : 0
        // A turn spans many requests; without a call count the per-request prompt size is
        // unknown, so the long-context tier is only applied when modelCalls says so.
        const estimate = costOf(model, split.input, split.cacheRead, split.cacheCreate, split.output,
          calls > 0 ? calls : Number.POSITIVE_INFINITY)
        let billed = totals.costUsd
        if (billed === null && models.length === 1 && models[0].totals !== top) billed = top.costUsd
        if (billed === null && remainingUsd !== null && unstampedTokens > 0) {
          billed = remainingUsd * tokensOf(totals) / unstampedTokens
        }
        // Forked and resumed sessions copy their parent's turns; a copy keeps its event id and
        // time. The time stays in the key because event and prompt ids have been seen reused.
        const id = eventId
          ? `grok:e:${eventId}:${ts}:${model}`
          : `grok:${sid}:${promptId ?? `${split.input}:${split.cacheRead}:${split.output}`}:${ts}:${model}`
        entries.push({
          ts,
          id,
          model,
          ...(calls > 1 ? { count: calls } : {}),
          input: split.input,
          output: split.output,
          cacheCreate: split.cacheCreate,
          cacheRead: split.cacheRead,
          cost: billed ?? estimate.cost,
          cacheSavings: estimate.cacheSavings,
        })
      }
    } catch { /* bad line */ }
  }
  return entries
}

// ---------------------------------------------------------------------------
// Legacy source: logs/unified.jsonl (written until ~Aug 2026; no per-request model).
// ---------------------------------------------------------------------------

// The default when a turn's model can't be determined from log or summary.
const DEFAULT_MODEL = 'grok-4.5'

/** A model-change event's new active model, if this line is one. */
function modelChangeFrom(obj: { msg?: unknown; ctx?: unknown }): string | null {
  if (obj?.msg !== 'model changed' && obj?.msg !== 'backend_search: model switch') return null
  const ctx = obj.ctx
  if (!ctx || typeof ctx !== 'object') return null
  const c = ctx as { model?: unknown; new_model?: unknown }
  const model = typeof c.model === 'string' ? c.model : typeof c.new_model === 'string' ? c.new_model : null
  return model && model.trim() ? model : null
}

export async function parseUnifiedLog(path: string, models: Map<string, string>): Promise<Entry[]> {
  const entries: Entry[] = []
  // Per-session running model, updated as "model changed" events stream past in log order.
  // inference_done carries no model field, so the active model is derived from these events;
  // before the first such event we fall back to summary.json, then the default tier.
  const activeModel = new Map<string, string>()
  const relevantLine = (line: string) =>
    line.includes('shell.turn.inference_done')
    || line.includes('model changed')
    || line.includes('model switch')
  for await (const obj of readJsonLines(path, relevantLine, { ignoreReadErrors: false })) {
    try {
      const sid = typeof obj.sid === 'string' ? obj.sid : 'unknown'
      const switched = modelChangeFrom(obj)
      if (switched) { activeModel.set(sid, switched); continue }
      if (obj?.msg !== 'shell.turn.inference_done' || !obj.ctx) continue
      const ts = Date.parse(String(obj.ts ?? ''))
      if (!Number.isFinite(ts)) continue
      const ctx = obj.ctx
      const prompt = safeNum(ctx.prompt_tokens)
      const cached = safeNum(ctx.cached_prompt_tokens)
      const completion = safeNum(ctx.completion_tokens)
      // cached ⊂ prompt; reasoning ⊂ completion — do not add them.
      const inputTokens = Math.max(0, prompt - cached)
      const cacheRead = Math.min(cached, prompt)
      const output = completion
      if (inputTokens + cacheRead + output <= 0) continue
      const model = activeModel.get(sid) ?? models.get(sid) ?? DEFAULT_MODEL
      // One inference_done is one request, so its prompt decides the context tier.
      const { cost, cacheSavings } = costOf(model, inputTokens, cacheRead, 0, output)
      const loop = safeNum(ctx.loop_index)
      entries.push({
        ts,
        id: `${sid}#${obj.ts}#${loop}`,
        model,
        input: inputTokens,
        output,
        cacheCreate: 0,
        cacheRead,
        cost,
        cacheSavings,
      })
    } catch { /* bad line */ }
  }
  return entries
}

const isSessionUpdatesLog = (path: string) => /^[^/\\]+[/\\][^/\\]+[/\\]updates\.jsonl$/.test(path)

async function loadHomeEntries(home: string, since: number): Promise<Entry[]> {
  const updatesFiles = await collectSessionFiles([join(home, 'sessions')], isSessionUpdatesLog, since)
  const parseUpdates = async (path: string, start?: number, end?: number) =>
    parseUpdatesLog(path, await readSummaryModel(dirname(path)), start, end)
  const current = updatesFiles.length === 0 ? [] : await loadCachedEntries(
    updatesFiles,
    path => parseUpdates(path),
    since,
    { fingerprint: { parser: 'grok-updates-v1' }, parseRange: parseUpdates },
  )

  const logPath = join(home, 'logs', 'unified.jsonl')
  const st = await fsStat(logPath).catch(() => null)
  if (!st || st.mtimeMs < since) return current
  const models = new Map([[logPath, await loadSessionModels(home)]])
  const legacy = await loadCachedEntries(
    [{ path: logPath, mtimeMs: st.mtimeMs, size: st.size }],
    path => parseUnifiedLog(path, models.get(path) ?? new Map()),
    since,
    { fingerprint: { parser: `grok-unified-v4.${grokModelMapFingerprint(models)}` } },
  )
  // CLIs that write turn_completed usage report the same turns the unified log saw, so the
  // unified log only counts up to the first turn the session logs recorded.
  const cutover = current.reduce((min, e) => Math.min(min, e.ts), Number.POSITIVE_INFINITY)
  return [...current, ...legacy.filter(e => e.ts < cutover)]
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const all: Entry[] = []
  for (const home of grokHomes(homeDir)) all.push(...await loadHomeEntries(home, since))
  return dedupe(all)
}

export async function grokDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await loadEntries(dashboardSince(tz), homeDir), tz)
}

export async function grokTable(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await loadEntries(tableSince(tz), homeDir), tz)
}
