import { access, open as openFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { DashboardData, TableData } from '../../types'
import { envDir } from '../../config'
import { type Entry, summarize, tabulate, loadCachedEntries, safeNum, dashboardSince, tableSince, collectSessionFiles } from '../usage-core'
import { readJsonLines } from '../_shared/jsonl'
import { modelKeyMatches } from '../_shared/metric'
import { timestampMs } from '../_shared/time'
import { claudePriceFor } from '../claude/usage'
import type { UsageParseResult } from '../storage/usage-shard-store'

// USD per token, from https://developers.openai.com/api/docs/pricing (checked
// 2026-12-08). `long` models bill a request whose input exceeds 272K tokens at
// 2x input, cached input and cache writes, and 1.5x output. `wr` is the 30-minute
// cache-write rate (1.25x input); models without one bill writes as input.
interface CodexPrice { in: number; cr: number; out: number; wr?: number; long?: true }
const PRICING: Record<string, CodexPrice> = {
  'gpt-6.2-astra': { in: 8e-6, cr: 0.4e-6, out: 40e-6, wr: 10e-6, long: true },
  'gpt-6.2-sol': { in: 2e-6, cr: 0.1e-6, out: 10e-6, wr: 2.5e-6, long: true },
  'gpt-6-astra': { in: 10e-6, cr: 1e-6, out: 50e-6, wr: 12.5e-6, long: true },
  'gpt-6.1-sol': { in: 2e-6, cr: 0.1e-6, out: 10e-6, wr: 2.5e-6, long: true },
  'gpt-6.1-terra': { in: 1e-6, cr: 0.05e-6, out: 5e-6, wr: 1.25e-6, long: true },
  'gpt-6-luna': { in: 0.1e-6, cr: 0.01e-6, out: 0.5e-6, wr: 0.125e-6, long: true },
  'gpt-6-sol': { in: 2e-6, cr: 0.2e-6, out: 10e-6, wr: 2.5e-6, long: true },
  'gpt-6-cyber': { in: 20e-6, cr: 2e-6, out: 100e-6, wr: 25e-6, long: true },
  'gpt-6-rosalind': { in: 10e-6, cr: 1e-6, out: 50e-6, wr: 12.5e-6, long: true },
  // Bare 'gpt-5.6' (no tier suffix) appears in real session logs; without an
  // explicit key it drifted to the flagship fallback. Sol's $4/$20 promotion
  // ended 2026-11-30 (see GPT_56_SOL_PROMO_END_MS); this is the list rate.
  'gpt-5.6': { in: 5e-6, cr: 0.5e-6, out: 30e-6, wr: 6.25e-6, long: true },
  'gpt-5.6-sol': { in: 5e-6, cr: 0.5e-6, out: 30e-6, wr: 6.25e-6, long: true },
  'gpt-5.6-terra': { in: 2e-6, cr: 0.2e-6, out: 12e-6, wr: 2.5e-6, long: true },
  'gpt-5.6-luna': { in: 0.2e-6, cr: 0.02e-6, out: 1.2e-6, wr: 0.25e-6, long: true },
  'gpt-5.6-cyber': { in: 12.5e-6, cr: 1.25e-6, out: 75e-6, wr: 15.625e-6 },
  'gpt-5.5-cyber': { in: 12.5e-6, cr: 1.25e-6, out: 75e-6 },
  'gpt-5.5-pro': { in: 30e-6, cr: 30e-6, out: 180e-6, long: true },
  'gpt-5.5-codex': { in: 5e-6, cr: 0.5e-6, out: 30e-6, long: true },
  'gpt-5.5': { in: 5e-6, cr: 0.5e-6, out: 30e-6, long: true },
  'gpt-5.4-mini': { in: 0.75e-6, cr: 0.075e-6, out: 4.5e-6 },
  'gpt-5.4-nano': { in: 0.2e-6, cr: 0.02e-6, out: 1.25e-6 },
  'gpt-5.4-pro': { in: 30e-6, cr: 30e-6, out: 180e-6, long: true },
  'gpt-5.4-codex': { in: 2.5e-6, cr: 0.25e-6, out: 15e-6, long: true },
  'gpt-5.4': { in: 2.5e-6, cr: 0.25e-6, out: 15e-6, long: true },
  'gpt-5.3-codex': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.3': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.2-pro': { in: 21e-6, cr: 21e-6, out: 168e-6 },
  'gpt-5.2-codex': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.2': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.1': { in: 1.25e-6, cr: 0.125e-6, out: 10e-6 },
  'gpt-5-codex': { in: 1.25e-6, cr: 0.125e-6, out: 10e-6 },
  'gpt-5-pro': { in: 15e-6, cr: 15e-6, out: 120e-6 },
  'gpt-5-mini': { in: 0.25e-6, cr: 0.025e-6, out: 2e-6 },
  'gpt-5-nano': { in: 0.05e-6, cr: 0.005e-6, out: 0.4e-6 },
  'gpt-5': { in: 1.25e-6, cr: 0.125e-6, out: 10e-6 },
  'gpt-4.1-mini': { in: 0.4e-6, cr: 0.1e-6, out: 1.6e-6 },
  'gpt-4.1': { in: 2e-6, cr: 0.5e-6, out: 8e-6 },
  'o3-pro': { in: 20e-6, cr: 20e-6, out: 80e-6 },
  'o3': { in: 2e-6, cr: 0.5e-6, out: 8e-6 },
  'o4-mini': { in: 1.1e-6, cr: 0.275e-6, out: 4.4e-6 },
  // https://platform.kimi.ai/docs/pricing/chat (checked 2026-11-09).
  'kimi-k3.1-pro-highspeed': { in: 4e-6, cr: 0.2e-6, out: 20e-6 },
  'kimi-k3.1-pro': { in: 2e-6, cr: 0.2e-6, out: 10e-6 },
  'kimi-k3': { in: 3e-6, cr: 0.3e-6, out: 15e-6 },
  // Earlier K2 versions are absent from the current price page; keep the fallback.
  'kimi-k2.7-code-highspeed': { in: 1.9e-6, cr: 0.38e-6, out: 8e-6 },
  'kimi-k2.7-code': { in: 0.95e-6, cr: 0.19e-6, out: 4e-6 },
  'kimi-k2.6': { in: 0.95e-6, cr: 0.16e-6, out: 4e-6 },
  // https://docs.z.ai/guides/overview/pricing (checked 2026-11-09).
  'glm-5.3': { in: 1.4e-6, cr: 0.26e-6, out: 4.4e-6 },
  'glm-5.3-flash': { in: 0.15e-6, cr: 0.03e-6, out: 0.5e-6 },
  'glm-5.3-flashx': { in: 0.37e-6, cr: 0.075e-6, out: 1.25e-6 },
  // https://api-docs.deepseek.com/quick_start/pricing (checked 2026-11-09).
  // Published peak rates; off-peak and Chinese public-holiday discounts are not applied.
  'deepseek-v4.1-flash': { in: 0.3e-6, cr: 0.006e-6, out: 1.2e-6 },
}
// GPT-5.6 Sol (and the bare alias) billed $4/$0.40/$20 through 2026-11-30 Pacific.
const GPT_56_SOL_PROMO: CodexPrice = { in: 4e-6, cr: 0.4e-6, out: 20e-6, wr: 5e-6, long: true }
const GPT_56_SOL_PROMO_END_MS = Date.UTC(2026, 11, 1, 8)
// Unknown/new model families are priced at the current flagship rate rather than
// $0 — a slightly-wrong estimate beats silently free usage when OpenAI ships a
// model this table doesn't know yet (the gpt-5.5 launch was 4x under-priced this way).
const FALLBACK_PRICE = PRICING['gpt-5.5']
const PRICE_KEYS = Object.keys(PRICING).sort((a, b) => b.length - a.length)

function resolvePrice(normalized: string): { key: string | null; price: CodexPrice } {
  for (const key of PRICE_KEYS) {
    if (modelKeyMatches(normalized, key)) return { key, price: PRICING[key] }
  }
  return { key: null, price: FALLBACK_PRICE }
}

export function codexHomes(homeDir?: string): string[] {
  if (homeDir) return [...new Set([join(homeDir, '.codex'), homeDir])]
  const homes: string[] = []
  const codexHome = envDir('CODEX_HOME')
  if (codexHome) homes.push(codexHome)
  homes.push(join(homedir(), '.codex'))
  homes.push(join(homedir(), '.config', 'codex'))
  return [...new Set(homes)]
}

export async function detectCodex(homeDir?: string): Promise<boolean> {
  for (const home of codexHomes(homeDir)) {
    try { await access(join(home, 'sessions')); return true } catch {}
    try { await access(join(home, 'archived_sessions')); return true } catch {}
  }
  return false
}

// The service tier applies to a whole thread and changes in
// thread_settings_applied events, not per token_count. Fast mode (called
// priority until 2026-07-30) bills at 2x (2.5x for GPT-5.5). Ultrafast bills at
// 6x, except GPT-6.2 Astra/Sol at 3x through 2027-02-28 Pacific.
const TIERS = new Set(['priority', 'fast', 'ultrafast'])
const ULTRAFAST_62_PROMO_END_MS = Date.UTC(2027, 2, 1, 8)
const GPT_56_SOL_PROMO_START_MS = Date.UTC(2026, 7, 21, 7)
const LONG_CONTEXT_INPUT = 272_000

function tierMultiplier(key: string | null, serviceTier: string | undefined, ts: number): number {
  if (!serviceTier || !TIERS.has(serviceTier)) return 1
  if (serviceTier === 'ultrafast') {
    return (key === 'gpt-6.2-astra' || key === 'gpt-6.2-sol') && ts < ULTRAFAST_62_PROMO_END_MS ? 3 : 6
  }
  return key === 'gpt-5.5' ? 2.5 : 2
}

/** The tier suffix for a model row, so tiers stay separate lines that reconcile with the invoice. */
export function codexTierLabel(serviceTier?: string): string {
  return serviceTier && TIERS.has(serviceTier) ? ` (${serviceTier})` : ''
}

/** Per-token USD for one request; `ts` selects dated promotions (defaults to now). */
export function codexPriceFor(model: string, serviceTier?: string, inputTokens = 0, ts = Date.now()) {
  const normalized = model.toLowerCase().trim().split('/').pop()!
  // https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-11-09).
  const claude = normalized.startsWith('claude-')
    ? claudePriceFor(normalized, undefined, undefined, inputTokens) : undefined
  let key: string | null = null
  let base: CodexPrice
  if (claude) {
    base = { in: claude.i, cr: claude.cr, out: claude.o, wr: claude.cc }
  } else {
    ({ key, price: base } = resolvePrice(normalized))
    if ((key === 'gpt-5.6-sol' || key === 'gpt-5.6') && ts >= GPT_56_SOL_PROMO_START_MS && ts < GPT_56_SOL_PROMO_END_MS) {
      base = GPT_56_SOL_PROMO
    }
  }
  const tier = tierMultiplier(key, serviceTier, ts)
  const long = base.long && inputTokens > LONG_CONTEXT_INPUT
  const inputScale = tier * (long ? 2 : 1)
  return {
    in: base.in * inputScale,
    cr: base.cr * inputScale,
    out: base.out * tier * (long ? 1.5 : 1),
    wr: (base.wr ?? base.in) * inputScale,
  }
}

function extractModel(obj: any): string | null {
  const p = obj?.payload ?? obj
  return p?.model
    || p?.model_name
    || p?.collaboration_mode?.settings?.model
    || p?.model_slug
    || p?.config?.model
    || p?.info?.model
    || p?.info?.model_name
    || p?.info?.model_slug
    || p?.metadata?.model
    || p?.info?.metadata?.model
    || null
}

interface CodexDelta {
  input_tokens?: number
  cached_input_tokens?: number
  cache_write_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

const DELTA_FIELDS = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'] as const

function subtractClamped(cur: CodexDelta, prev: CodexDelta | null): CodexDelta {
  const out: CodexDelta = {}
  for (const key of DELTA_FIELDS) out[key] = Math.max(0, (cur[key] ?? 0) - (prev?.[key] ?? 0))
  return out
}

function sameUsage(a: CodexDelta, b: CodexDelta): boolean {
  return DELTA_FIELDS.every(key => (a[key] ?? 0) === (b[key] ?? 0))
}

function tokenNumber(obj: any, keys: string[]): number | undefined {
  for (const key of keys) {
    const raw = obj?.[key]
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
    if (Number.isFinite(n) && n >= 0) return Math.floor(n)
  }
  return undefined
}

function normalizeUsage(obj: any): CodexDelta | undefined {
  if (!obj || typeof obj !== 'object') return undefined
  const input = tokenNumber(obj, ['input_tokens', 'prompt_tokens', 'input'])
  const cached = tokenNumber(obj, ['cached_input_tokens', 'cache_read_input_tokens', 'cached_tokens'])
  const write = tokenNumber(obj, ['cache_write_input_tokens', 'cache_creation_input_tokens'])
  const output = tokenNumber(obj, ['output_tokens', 'completion_tokens', 'output'])
  const reasoning = tokenNumber(obj, ['reasoning_output_tokens', 'reasoning_tokens'])
  let total = tokenNumber(obj, ['total_tokens'])
  const hasUsage = [input, cached, write, output, reasoning, total].some(v => v !== undefined)
  if (!hasUsage) return undefined
  if (total === undefined || (total === 0 && (input ?? 0) + (output ?? 0) + (reasoning ?? 0) > 0)) {
    total = (input ?? 0) + (output ?? 0) + (reasoning ?? 0)
  }
  return {
    input_tokens: input ?? 0,
    cached_input_tokens: cached ?? 0,
    cache_write_input_tokens: write ?? 0,
    output_tokens: output ?? 0,
    reasoning_output_tokens: reasoning ?? 0,
    total_tokens: total,
  }
}

function eventSig(last: CodexDelta | undefined, total: CodexDelta | undefined): string {
  const f = (x: CodexDelta | undefined) => x ? DELTA_FIELDS.map(key => x[key] ?? 0).join(',') : '-'
  return `${f(last)}|${f(total)}`
}

function timestampSecond(value: unknown): string | null {
  const ts = timestampMs(value)
  return ts === null ? null : new Date(ts).toISOString().slice(0, 19)
}

const FORK_PROBE_BYTES = 16 * 1024
/** Forks copy and restamp parent history in a burst (0-40ms gaps); live child usage follows a model turn (seconds). */
const FORK_COPY_MAX_GAP_MS = 1000

// A fork (`codex fork`, a rewound thread, or a subagent spawned with the
// parent's context) starts by copying the parent's history, already billed in
// the parent's own rollout. A subagent spawned fresh has `parent_thread_id`
// but no `forked_from_id`, and nothing to skip.
async function hasForkedHistory(path: string, end?: number): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof openFile>> | null = null
  try {
    handle = await openFile(path, 'r')
    const buffer = Buffer.alloc(Math.min(FORK_PROBE_BYTES, end ?? FORK_PROBE_BYTES))
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const prefix = buffer.subarray(0, bytesRead).toString('utf8')
    return prefix.includes('session_meta') && /"forked_from_id"\s*:\s*"[^"]+"/.test(prefix)
  } catch {
    return false
  } finally {
    await handle?.close().catch(() => {})
  }
}

function isLiveTaskStart(obj: any): boolean {
  if ((obj?.payload?.type ?? obj?.type) !== 'task_started') return false
  const eventSecond = timestampSecond(obj?.timestamp ?? obj?.payload?.timestamp)
  const startedSecond = timestampSecond(obj?.payload?.started_at)
  return eventSecond !== null && eventSecond === startedSecond
}

function findUsage(obj: any): CodexDelta | undefined {
  return normalizeUsage(obj?.usage)
    ?? normalizeUsage(obj?.payload?.usage)
    ?? normalizeUsage(obj?.payload?.info?.usage)
    ?? normalizeUsage(obj?.result?.usage)
    ?? normalizeUsage(obj?.response?.usage)
    ?? normalizeUsage(obj?.token_usage)
    ?? normalizeUsage(obj)
}

function findTimestamp(obj: any): number | null {
  return timestampMs(obj?.timestamp ?? obj?.payload?.timestamp ?? obj?.created_at ?? obj?.createdAt ?? obj?.time)
}

function usageEntry(id: string | null, ts: number, model: string, serviceTier: string | undefined, usage: CodexDelta): Entry | null {
  // Codex reports input_tokens inclusive of cache reads and cache writes.
  const inputTotal = safeNum(usage.input_tokens)
  const cached = Math.min(safeNum(usage.cached_input_tokens), inputTotal)
  const written = Math.min(safeNum(usage.cache_write_input_tokens), inputTotal - cached)
  const inputTokens = inputTotal - cached - written
  const output = safeNum(usage.output_tokens)
  if (inputTokens + output + cached + written === 0) return null
  const p = codexPriceFor(model, serviceTier, inputTotal, ts)
  return {
    id: id ?? `${ts}|${model}|${inputTotal}|${cached}|${output}|${safeNum(usage.reasoning_output_tokens)}|${safeNum(usage.total_tokens)}`
      + (written ? `|w${written}` : ''),
    ts,
    model: `${model}${codexTierLabel(serviceTier)}`,
    cost: inputTokens * p.in + cached * p.cr + written * p.wr + output * p.out,
    input: inputTokens,
    output,
    cacheCreate: written,
    cacheRead: cached,
    cacheSavings: cached * (p.in - p.cr),
  }
}

export interface CodexParseState {
  model: string
  serviceTier?: string
  prevTotal: CodexDelta | null
  prevSig: string | null
  skipReplay: boolean
  /** The current turn bills from `token_usage_record` lines; its token_count snapshots are context, not spend. */
  ledger?: boolean
  /** Timestamp of the latest copied fork line, to notice the end of the copy burst. */
  forkAnchorMs?: number
}

// Two generations of rollout coexist:
// - CLIs since autumn 2026 write a `token_usage_record` per model request with
//   a unique `response_id`. That ledger is authoritative (t3code, CodexBar):
//   each id is billed exactly once, across files too, and the `token_count`
//   snapshots that follow are context-window bookkeeping that would double it.
// - Older CLIs only write `token_count` events, billed from `last_token_usage`
//   (or the growth of `total_token_usage`), skipping repeated snapshots.
// A turn_context ends a ledger turn, so a session resumed by an older CLI
// falls back to snapshots.
export async function parseFile(
  path: string, start = 0, end?: number, state?: CodexParseState,
): Promise<UsageParseResult<Entry, CodexParseState>> {
  const entries: Entry[] = []
  let model = state?.model ?? 'gpt-5'
  let serviceTier = state?.serviceTier
  let prevTotal = state?.prevTotal ?? null
  let prevSig = state?.prevSig ?? null
  let skipReplay = state?.skipReplay ?? await hasForkedHistory(path, end)
  let ledger = state?.ledger ?? false
  let forkAnchorMs = state?.forkAnchorMs
  // A later append within the initial probe can still reveal forked history.
  const canResume = state !== undefined || skipReplay || (end ?? Infinity) >= FORK_PROBE_BYTES
  const relevantLine = (line: string) =>
    line.includes('token_count')
    || line.includes('token_usage_record')
    || line.includes('task_started')
    || line.includes('turn_context')
    || line.includes('thread_settings')
    || line.includes('"usage"')
    || line.includes('input_tokens')
    || line.includes('prompt_tokens')
  for await (const obj of readJsonLines(path, relevantLine, { start, end })) {
    try {
      const recordType = obj?.type
      const payloadType = obj?.payload?.type ?? recordType
      if (skipReplay) {
        const ts = findTimestamp(obj)
        const isUsage = recordType === 'token_usage_record' || payloadType === 'token_count'
        const burstEnded = isUsage && ts !== null && forkAnchorMs !== undefined && ts - forkAnchorMs >= FORK_COPY_MAX_GAP_MS
        if (isLiveTaskStart(obj)) {
          skipReplay = false
          forkAnchorMs = undefined
          continue
        }
        if (!burstEnded) {
          if (ts !== null) forkAnchorMs = ts
          // Copied snapshots still set the baseline the child's counters continue from.
          if (payloadType === 'token_count') {
            const total = normalizeUsage(obj?.payload?.info?.total_token_usage)
            if (total) prevTotal = total
            prevSig = eventSig(normalizeUsage(obj?.payload?.info?.last_token_usage), total)
          }
          continue
        }
        skipReplay = false
        forkAnchorMs = undefined
      }
      if (payloadType === 'turn_context') {
        ledger = false
        const m = extractModel(obj)
        if (typeof m === 'string' && m.trim()) model = m
        continue
      }
      if (payloadType === 'thread_settings_applied') {
        const settings = obj?.payload?.thread_settings
        const tier = settings?.service_tier
        if (typeof tier === 'string') serviceTier = tier
        if (typeof settings?.model === 'string' && settings.model.trim()) model = settings.model
        continue
      }
      if (recordType === 'token_usage_record') {
        const responseId = obj?.payload?.response_id
        const usage = normalizeUsage(obj?.payload?.usage)
        const ts = findTimestamp(obj)
        // Anonymous records cannot be told apart from their snapshot; let the snapshot bill them.
        if (typeof responseId !== 'string' || !responseId || !usage || ts === null) continue
        ledger = true
        const entry = usageEntry(`codex:${responseId}`, ts, model, serviceTier, usage)
        if (entry) entries.push(entry)
        continue
      }
      if (payloadType !== 'token_count') {
        const usage = findUsage(obj)
        if (!usage) continue
        const m = extractModel(obj)
        if (typeof m === 'string' && m.trim()) model = m
        const ts = findTimestamp(obj)
        if (ts === null) continue
        const entry = usageEntry(null, ts, model, serviceTier, usage)
        if (entry) entries.push(entry)
        continue
      }

      const info = obj?.payload?.info
      const total = normalizeUsage(info?.total_token_usage)
      const last = normalizeUsage(info?.last_token_usage)
      const tsValue = obj.timestamp ?? obj?.payload?.timestamp

      const sig = eventSig(last, total)
      if (sig === prevSig) continue
      prevSig = sig
      const previous = prevTotal
      if (total) prevTotal = total
      if (ledger) continue
      // A re-emitted snapshot (resume, model switch) repeats counters already billed.
      if (total && previous && sameUsage(total, previous)) continue

      let d: CodexDelta | undefined = last
      if (!d && total) {
        const reset = !!previous && (total.input_tokens ?? 0) < (previous.input_tokens ?? 0)
        d = reset ? total : subtractClamped(total, previous)
      }
      if (!d) continue

      const ts = timestampMs(tsValue)
      if (ts === null) continue

      const m = extractModel(obj)
      if (typeof m === 'string' && m.trim()) model = m
      const entry = usageEntry(null, ts, model, serviceTier, d)
      if (entry) entries.push(entry)
    } catch {}
  }
  return {
    entries,
    state: canResume
      ? { model, serviceTier, prevTotal, prevSig, skipReplay, ...(ledger ? { ledger } : {}), ...(forkAnchorMs !== undefined ? { forkAnchorMs } : {}) }
      : undefined,
  }
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const roots = codexHomes(homeDir).flatMap(home => [join(home, 'sessions'), join(home, 'archived_sessions')])
  const files = await collectSessionFiles(roots, path => path.endsWith('.jsonl'), since)
  return loadCachedEntries(files, async path => (await parseFile(path)).entries, since, { parseResume: parseFile })
}

export async function codexDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  const entries = await loadEntries(dashboardSince(tz), homeDir)
  return summarize(entries, tz)
}

export async function codexTable(tz: string, homeDir?: string): Promise<TableData> {
  const entries = await loadEntries(tableSince(tz), homeDir)
  return tabulate(entries, tz)
}
