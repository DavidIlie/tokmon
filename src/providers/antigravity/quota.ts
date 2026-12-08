import type { Metric } from '../types'

/**
 * Antigravity's quota summary: model groups ("Gemini Models", "Claude and GPT
 * models"), each metered by its own 5-hour and weekly buckets. The same shape
 * comes from `agy usage --json` (wrapped in a command envelope) and from the
 * Cloud Code `retrieveUserQuotaSummary` response the clients render.
 *
 * Mapping follows pingdotgg/t3code antigravityUsageLimits.ts and
 * steipete/CodexBar AntigravityQuotaSummaryParser.swift (both MIT).
 */

export interface QuotaBucket {
  id: string
  name: string
  window: string | null
  remainingFraction: number
  resetTime: string | null
}

export interface QuotaGroup {
  name: string
  buckets: QuotaBucket[]
}

type Json = Record<string, unknown>

const record = (value: unknown): Json | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null

const text = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

function fraction(bucket: Json): number | null {
  const direct = bucket.remaining_fraction ?? bucket.remainingFraction
  if (typeof direct === 'number') return direct
  // protobuf-JSON oneof form: { remaining: { remainingFraction } } or { case, value }.
  const remaining = record(bucket.remaining)
  if (!remaining) return null
  if (typeof remaining.remainingFraction === 'number') return remaining.remainingFraction
  if (typeof remaining.remaining_fraction === 'number') return remaining.remaining_fraction
  if (remaining.case === 'remainingFraction' && typeof remaining.value === 'number') return remaining.value
  return null
}

function parseGroups(value: unknown): QuotaGroup[] {
  if (!Array.isArray(value)) return []
  const groups: QuotaGroup[] = []
  for (const rawGroup of value) {
    const group = record(rawGroup)
    if (!group) continue
    const buckets: QuotaBucket[] = []
    for (const rawBucket of Array.isArray(group.buckets) ? group.buckets : []) {
      const bucket = record(rawBucket)
      if (!bucket || bucket.disabled === true) continue
      const id = text(bucket.id, bucket.bucket_id, bucket.bucketId)
      const remainingFraction = fraction(bucket)
      if (!id || remainingFraction === null || !Number.isFinite(remainingFraction)) continue
      // A fraction outside [0, 1] is corrupt data, not a convincing 0%/100%.
      if (remainingFraction < -1e-6 || remainingFraction > 1 + 1e-6) continue
      buckets.push({
        id,
        name: text(bucket.name, bucket.display_name, bucket.displayName),
        window: text(bucket.window) || null,
        remainingFraction: Math.max(0, Math.min(1, remainingFraction)),
        resetTime: text(bucket.reset_time, bucket.resetTime) || null,
      })
    }
    if (buckets.length > 0) groups.push({ name: text(group.name, group.display_name, group.displayName), buckets })
  }
  return groups
}

export type UsageReportParse =
  | { ok: true; groups: QuotaGroup[] }
  | { ok: false; reason: 'invalid' | 'unsuccessful' | 'empty' }

/** Parses `agy usage --json` stdout. */
export function parseUsageReport(stdout: string): UsageReportParse {
  let json: unknown
  try {
    json = JSON.parse(stdout.trim())
  } catch {
    // stream-json or stray log lines: use the last line that is a complete report.
    const lines = stdout.trim().split(/\r?\n/).reverse()
    json = undefined
    for (const line of lines) {
      try {
        const candidate = JSON.parse(line)
        if (record(candidate)?.command) { json = candidate; break }
      } catch {}
    }
    if (json === undefined) return { ok: false, reason: 'invalid' }
  }
  const root = record(json)
  const command = record(root?.command)
  if (!root || !command) return { ok: false, reason: 'invalid' }
  if (root.status !== 'SUCCESS' || (command.name !== undefined && command.name !== 'usage')) {
    return { ok: false, reason: 'unsuccessful' }
  }
  const groups = parseGroups(record(command.data)?.groups)
  return groups.length > 0 ? { ok: true, groups } : { ok: false, reason: 'empty' }
}

/** Parses a Cloud Code `retrieveUserQuotaSummary` response. */
export function parseQuotaSummaryResponse(json: unknown): QuotaGroup[] {
  const root = record(json)
  if (!root) return []
  const payload = record(root.response) ?? record(root.summary) ?? root
  return parseGroups(payload.groups)
}

const WINDOWS: Record<string, { role: 'session' | 'weekly'; label: string; order: number }> = {
  '5h': { role: 'session', label: '5-hour', order: 0 },
  five_hour: { role: 'session', label: '5-hour', order: 0 },
  weekly: { role: 'weekly', label: 'Weekly', order: 1 },
  '7d': { role: 'weekly', label: 'Weekly', order: 1 },
}

/** "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude/GPT". */
export function shortGroupName(name: string): string {
  const short = name.trim().replace(/\s+models?$/i, '').replace(/\s+and\s+/gi, '/').trim()
  return short || 'Antigravity'
}

function isGeminiGroup(group: QuotaGroup): boolean {
  return /gemini/i.test(group.name) || group.buckets.some(bucket => /gemini/i.test(bucket.id))
}

/** An untouched bucket reports the Unix epoch: its window has not started. */
function resetIso(value: string | null): string | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
}

/**
 * Gemini, Antigravity's default family, carries the session/weekly roles that
 * drive headroom. Other families are separate pools and render as per-family
 * model rows, so two "session" windows never collide in cross-account pooling.
 */
export function quotaGroupsToMetrics(groups: QuotaGroup[]): Metric[] {
  const primaryIndex = Math.max(0, groups.findIndex(isGeminiGroup))
  const ordered = groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => (a.index === primaryIndex ? -1 : b.index === primaryIndex ? 1 : a.index - b.index))
  const metrics: Metric[] = []
  for (const { group, index } of ordered) {
    const family = shortGroupName(group.name)
    // Two buckets on one window (e.g. a model-specific weekly cap beside the
    // family's) must not share a role: readers take the first weekly row, so
    // only the most constrained one keeps the window; the rest are model rows.
    const binding = new Map<string, QuotaBucket>()
    for (const bucket of group.buckets) {
      const role = WINDOWS[bucket.window ?? '']?.role
      if (!role) continue
      const current = binding.get(role)
      if (!current || bucket.remainingFraction < current.remainingFraction) binding.set(role, bucket)
    }
    const isBinding = (bucket: QuotaBucket) => binding.get(WINDOWS[bucket.window ?? '']?.role ?? '') === bucket
    const buckets = [...group.buckets].sort((a, b) =>
      (WINDOWS[a.window ?? '']?.order ?? 2) - (WINDOWS[b.window ?? '']?.order ?? 2)
      || Number(isBinding(b)) - Number(isBinding(a)))
    for (const bucket of buckets) {
      const found = WINDOWS[bucket.window ?? '']
      const window = found && isBinding(bucket) ? found : undefined
      const isPrimaryFamily = index === primaryIndex
      metrics.push({
        key: bucket.id,
        role: isPrimaryFamily && window ? window.role : 'model',
        label: window ? `${family} · ${window.label}` : found ? (bucket.name || bucket.id) : `${family} · ${bucket.name || 'Quota'}`,
        used: Math.round((1 - bucket.remainingFraction) * 1000) / 10,
        limit: 100,
        format: { kind: 'percent' },
        resetsAt: resetIso(bucket.resetTime),
        primary: isPrimaryFamily && window?.role === 'session',
      })
    }
  }
  if (metrics.length > 0 && !metrics.some(metric => metric.primary)) metrics[0].primary = true
  return metrics
}
