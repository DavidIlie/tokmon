import { readFile, stat as fsStat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DashboardData, TableData } from '../../types'
import { type Entry, summarize, tabulate, loadCachedEntries, safeNum, dashboardSince, tableSince, collectSessionFiles } from '../usage-core'
import { readJsonLines, stripBom } from '../_shared/jsonl'
import { geminiPriceFor } from '../../pricing/google'
import { geminiDir, geminiHome } from './paths'

export { geminiPriceFor }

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
  const home = geminiHome(homeDir)
  return [geminiTmpDir(homeDir), join(home, '.cache', '.gemini', 'tmp')]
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
