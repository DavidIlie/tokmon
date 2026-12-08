import type { Entry } from '../usage-core'
import { safeNum } from '../_shared/metric'
import { timestampMs } from '../_shared/time'
import { claudePriceFor, isUnbilledClaudeModel } from './pricing'

/** One billed API call as Claude Code recorded it, before pricing. */
export interface ClaudeUsageRecord {
  key: string | undefined
  ts: number
  model: string
  input: number
  output: number
  /** Total cache writes (5m + 1h). */
  cacheCreate: number
  /** The 1-hour share of `cacheCreate`, billed at 2x input. */
  cacheCreate1h: number
  cacheRead: number
  speed: string | undefined
  inferenceGeo: string | undefined
}

type Obj = Record<string, unknown>

const obj = (value: unknown): Obj | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null

const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

interface CacheSplit { total: number; oneHour: number }

function cacheSplit(usage: Obj): CacheSplit | null {
  const split = obj(usage.cache_creation)
  if (!split) return null
  const has5m = split.ephemeral_5m_input_tokens !== undefined
  const has1h = split.ephemeral_1h_input_tokens !== undefined
  if (!has5m && !has1h) return null
  const fiveMin = safeNum(split.ephemeral_5m_input_tokens)
  const oneHour = safeNum(split.ephemeral_1h_input_tokens)
  return { total: fiveMin + oneHour, oneHour }
}

// Older builds wrote the 5m/1h split only on each `message` iteration; sum it
// when every main-model iteration carries one (ccusage does the same).
function iterationCacheSplit(usage: Obj): CacheSplit | null {
  if (!Array.isArray(usage.iterations)) return null
  let total = 0
  let oneHour = 0
  let sawMessage = false
  for (const raw of usage.iterations) {
    const iteration = obj(raw)
    if (!iteration || iteration.type !== 'message') continue
    sawMessage = true
    const split = cacheSplit(iteration)
    if (!split) return null
    total += split.total
    oneHour += split.oneHour
  }
  return sawMessage ? { total, oneHour } : null
}

function tokensOf(usage: Obj, split: CacheSplit | null) {
  return {
    input: safeNum(usage.input_tokens),
    output: safeNum(usage.output_tokens),
    cacheCreate: split ? split.total : safeNum(usage.cache_creation_input_tokens),
    cacheCreate1h: split ? split.oneHour : 0,
    cacheRead: safeNum(usage.cache_read_input_tokens),
  }
}

/**
 * The assistant record a line carries: the line itself, or the subagent turn an
 * older Claude Code embedded in a `progress` line (`data.message`).
 */
function assistantRecord(line: Obj): Obj | null {
  if (line.type === 'progress') {
    const data = obj(line.data)
    const inner = obj(data?.message)
    return inner && obj(obj(inner.message)?.usage) ? inner : null
  }
  // Untyped lines are older builds; user/system lines never carry API usage.
  if (line.type !== undefined && line.type !== 'assistant') return null
  return obj(obj(line.message)?.usage) ? line : null
}

export interface ClaudeLineContext {
  /** sessionId from the enclosing line, for wrapped records that omit it. */
  sessionId?: string
  /** Requestless dedupe: the run of consecutive lines for one message id. */
  runMessageId?: string
  runTs?: number
}

/**
 * Parses one transcript line into the executor call plus any advisor calls
 * (`usage.iterations[type=advisor_message]`), which bill on their own model
 * and are absent from the top-level totals.
 */
export function parseClaudeLine(line: unknown, context: ClaudeLineContext = {}): ClaudeUsageRecord[] {
  const outer = obj(line)
  if (!outer) return []
  const record = assistantRecord(outer)
  if (!record) return []
  const message = obj(record.message)!
  const usage = obj(message.usage)!
  const ts = timestampMs(record.timestamp ?? outer.timestamp)
  if (ts === null) {
    context.runMessageId = undefined
    return []
  }
  const model = str(message.model) ?? 'unknown'
  if (isUnbilledClaudeModel(model)) return []

  const messageId = str(message.id)
  const requestId = str(record.requestId) ?? str(outer.requestId)
  const sessionId = str(record.sessionId) ?? str(outer.sessionId) ?? context.sessionId ?? ''
  let key: string | undefined
  if (messageId && requestId) {
    key = `${messageId}:${requestId}`
    context.runMessageId = undefined
  } else if (messageId) {
    // Claude Code writes one line per content block, each with its own
    // timestamp. Without a request id, blocks of one response are the
    // consecutive lines sharing a message id; some gateways reuse message ids
    // across responses, so the session and first timestamp keep those apart.
    if (context.runMessageId !== messageId || context.runTs === undefined) {
      context.runMessageId = messageId
      context.runTs = ts
    }
    key = `${messageId}:${sessionId}:${context.runTs}`
  } else {
    context.runMessageId = undefined
  }

  const speed = str(usage.speed)
  const inferenceGeo = str(usage.inference_geo)
  const executor: ClaudeUsageRecord = {
    key,
    ts,
    model,
    ...tokensOf(usage, cacheSplit(usage) ?? iterationCacheSplit(usage)),
    speed,
    inferenceGeo,
  }
  const out = [executor]
  if (Array.isArray(usage.iterations)) {
    usage.iterations.forEach((raw, index) => {
      const iteration = obj(raw)
      if (!iteration || iteration.type !== 'advisor_message') return
      const advisorModel = str(iteration.model)
      if (!advisorModel || isUnbilledClaudeModel(advisorModel)) return
      out.push({
        key: key === undefined ? undefined : `${key}:advisor:${index}`,
        ts,
        model: advisorModel,
        ...tokensOf(iteration, cacheSplit(iteration)),
        speed,
        inferenceGeo,
      })
    })
  }
  return out.filter(r => r.input + r.output + r.cacheCreate + r.cacheRead > 0)
}

/**
 * Copies of one call (one line per content block, stream-start placeholders,
 * resumed transcripts) count once, keeping the largest value seen on each
 * token channel and the fast-mode marker if any copy has it.
 */
export function mergeClaudeRecords(records: Iterable<ClaudeUsageRecord>): ClaudeUsageRecord[] {
  const out: ClaudeUsageRecord[] = []
  const byKey = new Map<string, number>()
  for (const record of records) {
    if (record.key === undefined) {
      out.push(record)
      continue
    }
    const at = byKey.get(record.key)
    if (at === undefined) {
      byKey.set(record.key, out.length)
      out.push({ ...record })
      continue
    }
    const held = out[at]
    held.input = Math.max(held.input, record.input)
    held.output = Math.max(held.output, record.output)
    if (record.cacheCreate > held.cacheCreate) {
      held.cacheCreate = record.cacheCreate
      held.cacheCreate1h = record.cacheCreate1h
    }
    held.cacheRead = Math.max(held.cacheRead, record.cacheRead)
    if (record.speed === 'fast') held.speed = 'fast'
    held.inferenceGeo ??= record.inferenceGeo
    held.ts = Math.min(held.ts, record.ts)
  }
  return out
}

function shortModel(model: string): string {
  return model.replace('claude-', '').replace(/-\d{8}$/, '')
}

export function claudeRecordCost(record: ClaudeUsageRecord): { cost: number; cacheSavings: number } {
  const prompt = record.input + record.cacheCreate + record.cacheRead
  const p = claudePriceFor(record.model, record.ts, record.speed, prompt, record.inferenceGeo)
  const oneHour = Math.min(record.cacheCreate1h, record.cacheCreate)
  const cost = record.input * p.i
    + record.output * p.o
    + (record.cacheCreate - oneHour) * p.cc
    + oneHour * (2 * p.i)
    + record.cacheRead * p.cr
  return { cost, cacheSavings: record.cacheRead * (p.i - p.cr) }
}

export function claudeRecordToEntry(record: ClaudeUsageRecord): Entry {
  const { cost, cacheSavings } = claudeRecordCost(record)
  return {
    id: record.key,
    ts: record.ts,
    // Fast-mode turns bill differently; keep them a distinct model row so
    // per-model tables reconcile against the invoice instead of blending.
    model: record.speed === 'fast' ? `${shortModel(record.model)} (fast)` : shortModel(record.model),
    cost,
    input: record.input,
    output: record.output,
    cacheCreate: record.cacheCreate,
    cacheRead: record.cacheRead,
    cacheSavings,
  }
}

/**
 * What a byte-range parse hands the next one: the requestless-run context, and
 * the merged records of the last assistant line so copies of that call written
 * after the range boundary merge with them exactly as a whole-file parse would.
 * The previous range's rows stay cached; a carried call that gains a copy in
 * the new range is re-emitted merged and replaces its earlier row in the shared
 * id dedupe, which keeps the last row per id.
 */
export interface ClaudeParseState {
  context: ClaudeLineContext
  tail: ClaudeUsageRecord[]
}

/** Streams decoded transcript lines (in file order) into priced, merged entries. */
export class ClaudeEntryCollector {
  private readonly context: ClaudeLineContext
  private readonly records: ClaudeUsageRecord[]
  private tailKeys: string[]
  /** Carried keys with no copy in this range yet; their rows already exist upstream. */
  private readonly untouched: Set<string>

  constructor(state?: ClaudeParseState) {
    this.context = { ...state?.context }
    this.records = state ? state.tail.map(r => ({ ...r })) : []
    this.tailKeys = state ? state.tail.map(r => r.key).filter((k): k is string => k !== undefined) : []
    this.untouched = new Set(this.tailKeys)
  }

  add(line: unknown): void {
    try {
      const sessionId = str(obj(line)?.sessionId)
      if (sessionId) this.context.sessionId = sessionId
      const parsed = parseClaudeLine(line, this.context)
      this.records.push(...parsed)
      const keys = parsed.map(r => r.key).filter((k): k is string => k !== undefined)
      for (const key of keys) this.untouched.delete(key)
      if (keys.length > 0) this.tailKeys = keys
    } catch {}
  }

  private emitted(merged: ClaudeUsageRecord[]): Entry[] {
    return merged.filter(r => r.key === undefined || !this.untouched.has(r.key)).map(claudeRecordToEntry)
  }

  entries(): Entry[] {
    return this.emitted(mergeClaudeRecords(this.records))
  }

  /** Entries plus the carry state for parsing the bytes that follow. */
  finish(): { entries: Entry[]; state: ClaudeParseState } {
    const merged = mergeClaudeRecords(this.records)
    const tailKeys = new Set(this.tailKeys)
    return {
      entries: this.emitted(merged),
      state: { context: { ...this.context }, tail: merged.filter(r => r.key !== undefined && tailKeys.has(r.key)) },
    }
  }
}

export function claudeEntriesFromLines(lines: Iterable<unknown>, state?: ClaudeParseState): Entry[] {
  const collector = new ClaudeEntryCollector(state)
  for (const line of lines) collector.add(line)
  return collector.entries()
}
