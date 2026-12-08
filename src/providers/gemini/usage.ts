import { readFile, stat as fsStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { type Entry, summarize, tabulate, loadCachedEntries, safeNum, dashboardSince, tableSince, collectSessionFiles } from '../usage-core'
import { readJsonLines, stripBom } from '../_shared/jsonl'
import { makePriceResolver } from '../_shared/pricing'
import { geminiDir } from './paths'

type Price = { in: number; out: number; cr: number }
type ModelPrice = Price & { long?: Price; promotion?: { until: number; price: Price } }
// `long` is the >200k-prompt-token tier for models that publish long-context
// pricing; it is selected uniformly in geminiPriceFor when promptTokens > 200_000.
// Promotional end dates use midnight UTC on the first full-price day.
// Standard text rates, checked 2026-12-08: https://aistudio.google.com/docs/pricing
// (formerly ai.google.dev/gemini-api/docs/pricing). Gemini 4 models have no
// long-context tier and bill cached reads at the implicit-cache rate.
const PRICING: Record<string, ModelPrice> = {
  'gemini-4-carbon': { in: 4e-6, out: 20e-6, cr: 0.2e-6 },
  'gemini-4-neon': { in: 3e-6, out: 15e-6, cr: 0.15e-6 },
  'gemini-4-hydrogen': { in: 1.5e-6, out: 7.5e-6, cr: 0.075e-6 },
  // Deprecated; from 2026-12-15 requests route to gemini-4-carbon at the same rate.
  'gemini-4-argon': { in: 4e-6, out: 20e-6, cr: 0.2e-6, promotion: { until: Date.parse('2026-12-01T00:00:00Z'), price: { in: 2e-6, out: 10e-6, cr: 0.1e-6 } } },
  'gemini-3.8-flash': { in: 1.5e-6, out: 7.5e-6, cr: 0.15e-6, promotion: { until: Date.parse('2027-01-01T00:00:00Z'), price: { in: 0.75e-6, out: 3.75e-6, cr: 0.075e-6 } } },
  'gemini-3.6-flash': { in: 1.5e-6, out: 7.5e-6, cr: 0.15e-6, promotion: { until: Date.parse('2027-01-01T00:00:00Z'), price: { in: 0.75e-6, out: 3.75e-6, cr: 0.075e-6 } } },
  'gemini-3.5-flash-lite': { in: 0.3e-6, out: 2.5e-6, cr: 0.03e-6 },
  'gemini-3.1-pro-preview': { in: 2e-6, out: 12e-6, cr: 0.2e-6, long: { in: 4e-6, out: 18e-6, cr: 0.4e-6 } },
  'gemini-3.1-pro': { in: 2e-6, out: 12e-6, cr: 0.2e-6, long: { in: 4e-6, out: 18e-6, cr: 0.4e-6 } },
  'gemini-3-pro-preview': { in: 2e-6, out: 12e-6, cr: 0.2e-6, long: { in: 4e-6, out: 18e-6, cr: 0.4e-6 } },
  'gemini-3-pro': { in: 2e-6, out: 12e-6, cr: 0.2e-6, long: { in: 4e-6, out: 18e-6, cr: 0.4e-6 } },
  // No longer on Google's page; list rate from the models.dev / LiteLLM catalogs
  // (as in antigravity/pricing.ts). $0.75/$4.50 is the batch rate, not a promotion.
  'gemini-3.5-flash': { in: 1.5e-6, out: 9e-6, cr: 0.15e-6 },
  'gemini-3-flash-preview': { in: 0.5e-6, out: 3e-6, cr: 0.05e-6 },
  'gemini-3-flash': { in: 0.5e-6, out: 3e-6, cr: 0.05e-6 },
  'gemini-2.5-flash-lite': { in: 0.1e-6, out: 0.4e-6, cr: 0.01e-6 },
  'gemini-3.1-flash-lite': { in: 0.25e-6, out: 1.5e-6, cr: 0.025e-6 },
  'gemini-2.5-flash': { in: 0.3e-6, out: 2.5e-6, cr: 0.03e-6 },
  'gemini-2.5-pro': { in: 1.25e-6, out: 10e-6, cr: 0.125e-6, long: { in: 2.5e-6, out: 15e-6, cr: 0.25e-6 } },
  'gemini-2.0-flash': { in: 0.1e-6, out: 0.4e-6, cr: 0.025e-6 },
  // Gemma 4 (selectable in Gemini CLI) is free of charge on the Gemini API and
  // has no paid tier.
  'gemma-4': { in: 0, out: 0, cr: 0 },
}
// Unknown/new Gemini models are priced at the newest model of the same family
// (Flash-Lite, Flash, otherwise the flagship Pro rate) rather than $0 — a
// slightly-wrong estimate beats silently free usage when Google ships a model
// this table doesn't know yet (e.g. Antigravity's gemini-3.7-flash).
const FALLBACK_PRICE = PRICING['gemini-3.1-pro']
const FLASH_LITE_FALLBACK = PRICING['gemini-3.5-flash-lite']
const FLASH_FALLBACK = PRICING['gemini-3.8-flash']
const resolveKnownPrice = makePriceResolver<ModelPrice | null>(PRICING, { fallback: null })

function resolvePrice(model: string): ModelPrice {
  const known = resolveKnownPrice(model)
  if (known) return known
  const lower = model.toLowerCase()
  if (/flash[-_ ]?lite/.test(lower)) return FLASH_LITE_FALLBACK
  if (lower.includes('flash')) return FLASH_FALLBACK
  return FALLBACK_PRICE
}
const MAX_SESSION_FILE_BYTES = 16 * 1024 * 1024
const MAX_JSON_ENTRIES = 100_000

export function geminiTmpDir(homeDir?: string): string {
  return join(geminiDir(homeDir), 'tmp')
}

/**
 * Every directory Gemini CLI may record chats under. Under macOS Seatbelt
 * (SANDBOX=sandbox-exec) runtime state moves to <home>/.cache/.gemini, so that
 * tree is read as well. Message ids dedupe any overlap.
 */
export function geminiTmpDirs(homeDir?: string): string[] {
  const home = homeDir ?? (process.env.GEMINI_CLI_HOME || homedir())
  return [geminiTmpDir(homeDir), join(home, '.cache', '.gemini', 'tmp')]
}

export function geminiPriceFor(model: string, promptTokens = 0, timestamp = Date.now()): Price {
  const p = resolvePrice(model)
  if (p.promotion && timestamp < p.promotion.until) return p.promotion.price
  if (promptTokens > 200_000 && p.long) return p.long
  return { in: p.in, out: p.out, cr: p.cr }
}

function shortModel(model: string): string {
  return model.replace(/(-preview|-customtools)+$/, '')
}

/**
 * Main sessions: chats/session-<time>-<id>.jsonl (legacy: .json).
 * Subagent recordings: chats/<parentSessionId>/<sessionId>.jsonl.
 * Checked 2026-12-08 against gemini-cli chatRecordingService.ts and
 * usageAggregator.ts (the `/stats heatmap` reader).
 */
export function isGeminiSessionFile(path: string): boolean {
  return /(^|[\\/])chats[\\/]session-[^\\/]*\.jsonl?$/.test(path)
    || /(^|[\\/])chats[\\/][^\\/]+[\\/][^\\/]+\.jsonl$/.test(path)
}

function tokenCount(t: any, ...keys: string[]): number {
  for (const key of keys) {
    if (t[key] !== undefined && t[key] !== null) return safeNum(t[key])
  }
  return 0
}

function entryFromObject(obj: any): Entry | null {
  if ((obj.sessionId && obj.kind) || obj.$set || obj.$rewindTo || obj.$patch) return null
  const t = obj.tokens && typeof obj.tokens === 'object'
    ? obj.tokens
    : obj.tokensSummary && typeof obj.tokensSummary === 'object' ? obj.tokensSummary : null
  if (obj.type !== 'gemini' || !t) return null

  const ts = Date.parse(obj.timestamp ?? '')
  if (!Number.isFinite(ts)) return null

  const cached = tokenCount(t, 'cached', 'cachedTokens')
  const promptTokens = tokenCount(t, 'input', 'inputTokens') + safeNum(t.tool)
  const input = Math.max(0, promptTokens - cached)
  const output = tokenCount(t, 'output', 'outputTokens') + safeNum(t.thoughts)
  const cacheRead = cached
  if (input + output + cacheRead === 0) return null

  const model = typeof obj.model === 'string' && obj.model ? obj.model : 'unknown'
  const p = geminiPriceFor(model, promptTokens, ts)
  return {
    id: typeof obj.id === 'string' ? obj.id : undefined,
    ts,
    model: shortModel(model),
    cost: input * p.in + cacheRead * p.cr + output * p.out,
    input,
    output,
    cacheCreate: 0,
    cacheRead,
    cacheSavings: cacheRead * (p.in - p.cr),
  }
}

function entriesFromJson(value: unknown): Entry[] {
  const entries: Entry[] = []
  const visit = (v: unknown) => {
    if (entries.length >= MAX_JSON_ENTRIES) return
    if (Array.isArray(v)) {
      for (const item of v) visit(item)
      return
    }
    if (!v || typeof v !== 'object') return
    const obj = v as Record<string, unknown>
    const entry = entryFromObject(obj)
    if (entry) {
      entries.push(entry)
      return
    }
    for (const key of ['events', 'messages', 'entries', 'records']) {
      const nested = obj[key]
      if (Array.isArray(nested)) visit(nested)
    }
  }
  visit(value)
  return entries
}

async function parseLineFile(path: string): Promise<Entry[]> {
  const entries: Entry[] = []
  const push = (value: unknown) => {
    if (!value || typeof value !== 'object' || entries.length >= MAX_JSON_ENTRIES) return
    try {
      const entry = entryFromObject(value)
      if (entry) entries.push(entry)
    } catch {}
  }
  for await (const obj of readJsonLines(path)) {
    if (!obj || typeof obj !== 'object') continue
    // Older builds checkpointed the full history as {$set: {messages}}; a line
    // may also carry a whole conversation record. Message ids dedupe repeats.
    const nested = Array.isArray(obj.$set?.messages) ? obj.$set.messages
      : Array.isArray(obj.messages) ? obj.messages
      : null
    if (nested) {
      for (const message of nested) push(message)
      continue
    }
    push(obj)
  }
  return entries
}

async function parseFile(path: string): Promise<Entry[]> {
  if (path.endsWith('.json')) {
    try {
      if ((await fsStat(path)).size > MAX_SESSION_FILE_BYTES) return []
      const raw = await readFile(path, 'utf-8')
      return entriesFromJson(JSON.parse(stripBom(raw)))
    } catch {}
  }
  return parseLineFile(path)
}

async function loadEntries(since: number, homeDir?: string): Promise<Entry[]> {
  const files = await collectSessionFiles(geminiTmpDirs(homeDir), isGeminiSessionFile, since)
  return loadCachedEntries(files, parseFile, since)
}

export async function geminiDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  const entries = await loadEntries(dashboardSince(tz), homeDir)
  return summarize(entries, tz)
}

export async function geminiTable(tz: string, homeDir?: string): Promise<TableData> {
  const entries = await loadEntries(tableSince(tz), homeDir)
  return tabulate(entries, tz)
}
