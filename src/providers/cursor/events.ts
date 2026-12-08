import type { Entry } from '../usage-core'
import { numberValue, safeNum } from '../_shared/metric'
import { timestampMs } from '../_shared/time'
import { dashboardRpc, isAuthFailure } from './api'

/**
 * Account usage history from DashboardService.GetFilteredUsageEvents, ported
 * from t3code (packages/provider-cursor/src/server/accountUsage.ts) and CodexBar
 * (CursorUsageEventsFetcher.swift): personal scope plus each team scope, page
 * boundary reconciliation against `totalUsageEventsCount`, and
 * `cacheWriteTokens` as cache-creation input.
 */
export const PAGE_SIZE = 1000
/** Per scope; 50k events per refresh window is far beyond a single developer's 90 days. */
export const MAX_PAGES = 50

/** Cursor bills these at zero; they never reach the plan. */
const SKIP_KINDS = new Set(['USAGE_EVENT_KIND_ABORTED_NOT_CHARGED', 'USAGE_EVENT_KIND_ERRORED_NOT_CHARGED'])

export interface TokenUsage {
  inputTokens?: number | string
  outputTokens?: number | string
  cacheWriteTokens?: number | string
  cacheReadTokens?: number | string
  totalCents?: number | string
}
export interface UsageEvent {
  timestamp?: string | number
  model?: string
  kind?: string
  chargedCents?: number | string
  conversationId?: string
  tokenUsage?: TokenUsage | null
  [key: string]: unknown
}
export interface EventsResponse { totalUsageEventsCount?: number | string; usageEventsDisplay?: UsageEvent[] }

export interface Scope { teamId?: number; userId?: number }

export interface ScopeResult {
  events: UsageEvent[]
  complete: boolean
  authFailed: boolean
}

export type PageFetcher = (scope: Scope, page: number) => Promise<
  { ok: true; data: EventsResponse } | { ok: false; status: number | null }
>

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Longest suffix of `previous` that equals a prefix of `current`. */
export function boundaryOverlap(previous: readonly string[], current: readonly string[]): number {
  const limit = Math.min(previous.length, current.length)
  for (let n = limit; n > 0; n--) {
    let match = true
    for (let i = 0; i < n && match; i++) match = previous[previous.length - n + i] === current[i]
    if (match) return n
  }
  return 0
}

/**
 * Pages one scope. The endpoint has no event id and can repeat rows across a
 * page boundary while new events arrive, so rows are only dropped when the
 * authoritative total count proves the duplicates.
 */
export async function fetchScope(fetchPage: PageFetcher, scope: Scope): Promise<ScopeResult> {
  const pages: UsageEvent[][] = []
  let total: number | undefined
  let complete = false
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchPage(scope, page)
    if (!res.ok) return { events: pages.flat(), complete: false, authFailed: isAuthFailure(res.status) }
    const body = res.data
    const keys = Object.keys(body)
    const count = keys.length === 0 ? 0 : numberValue(body.totalUsageEventsCount)
    if (count !== undefined) {
      if (total !== undefined && count !== total) {
        // The window moved under us (new events). Keep what we have; do not cache.
        return { events: pages.flat(), complete: false, authFailed: false }
      }
      total = count
    }
    const events = Array.isArray(body.usageEventsDisplay) ? body.usageEventsDisplay : []
    if (events.length === 0) { complete = true; break }
    pages.push(events)
    // A full page never proves completion: rows can repeat at boundaries, so
    // only a short or empty page ends the scope (CodexBar does the same).
    if (events.length < PAGE_SIZE) { complete = true; break }
  }
  const raw = pages.flat()
  if (!complete || total === undefined || raw.length <= total) return { events: raw, complete: complete && (total === undefined || raw.length >= total), authFailed: false }

  let removals = raw.length - total
  const out: UsageEvent[] = [...(pages[0] ?? [])]
  for (let i = 1; i < pages.length; i++) {
    const overlap = removals > 0
      ? boundaryOverlap(pages[i - 1].map(canonicalJson), pages[i].map(canonicalJson))
      : 0
    const drop = Math.min(overlap, removals)
    removals -= drop
    out.push(...pages[i].slice(drop))
  }
  return { events: out, complete: removals === 0, authFailed: false }
}

export function eventToEntry(e: UsageEvent): Omit<Entry, 'id'> & { key: string } | null {
  if (e.kind && SKIP_KINDS.has(e.kind)) return null
  const ts = timestampMs(e.timestamp)
  if (ts === null) return null
  const tu = e.tokenUsage ?? {}
  const input = safeNum(numberValue(tu.inputTokens))
  const output = safeNum(numberValue(tu.outputTokens))
  const cacheCreate = safeNum(numberValue(tu.cacheWriteTokens))
  const cacheRead = safeNum(numberValue(tu.cacheReadTokens))
  // tokenUsage.totalCents is the vendor list-price cost (what ccusage, CodexBar
  // and t3code report); chargedCents is the plan-metered amount and only stands
  // in when an event carries no token cost (e.g. request-priced legacy events).
  const listCents = numberValue(tu.totalCents)
  const charged = numberValue(e.chargedCents)
  const cents = listCents !== undefined && listCents > 0
    ? listCents
    : (charged !== undefined && charged > 0 ? charged : 0)
  const cost = cents / 100
  if (cost <= 0 && input + output + cacheCreate + cacheRead === 0) return null
  const model = typeof e.model === 'string' && e.model.trim() ? e.model.trim() : 'unknown'
  return {
    ts,
    key: `${ts}|${model}|${e.conversationId ?? ''}|${input}|${output}|${cacheCreate}|${cacheRead}|${cents}`,
    model,
    cost,
    input,
    output,
    cacheCreate,
    cacheRead,
    cacheSavings: 0,
    count: 1,
  }
}

/** Normalizes events of one scope; identical billed rows stay distinct via an occurrence index. */
export function scopeEntries(events: readonly UsageEvent[], scopeKey: string, sinceMs = -Infinity, untilMs = Infinity): Entry[] {
  const seen = new Map<string, number>()
  const out: Entry[] = []
  for (const e of events) {
    const n = eventToEntry(e)
    if (!n || n.ts < sinceMs || n.ts > untilMs) continue
    const occurrence = seen.get(n.key) ?? 0
    seen.set(n.key, occurrence + 1)
    const { key, ...entry } = n
    out.push({ ...entry, id: `cursor:${scopeKey}:${key}#${occurrence}` })
  }
  return out
}

export function scopeKey(scope: Scope): string {
  return scope.teamId === undefined ? 'me' : `t${scope.teamId}`
}

export function pageBody(scope: Scope, page: number, sinceMs: number, untilMs: number): Record<string, unknown> {
  return {
    page,
    pageSize: PAGE_SIZE,
    // Cursor decodes both dates as int64 and rejects fractional milliseconds.
    startDate: String(Math.max(0, Math.floor(sinceMs))),
    endDate: String(Math.ceil(untilMs)),
    // Omitting teamId returns personal history; a team scope also needs the user filter.
    ...(scope.teamId === undefined ? {} : { teamId: scope.teamId, userId: scope.userId }),
  }
}

export function httpPageFetcher(token: string, sinceMs: number, untilMs: number): PageFetcher {
  return async (scope, page) => {
    const res = await dashboardRpc<EventsResponse>('GetFilteredUsageEvents', token, pageBody(scope, page, sinceMs, untilMs), 15_000)
    return res.ok ? { ok: true, data: res.data } : { ok: false, status: res.status }
  }
}

/** Team scopes for the signed-in user (GetTeams + GetMe), or [] when they are not on a team. */
export async function fetchTeamScopes(token: string): Promise<Scope[] | null> {
  const [teams, me] = await Promise.all([
    dashboardRpc<{ teams?: { id?: number | string }[] }>('GetTeams', token),
    dashboardRpc<{ userId?: number | string }>('GetMe', token),
  ])
  if (!teams.ok || !me.ok) return null
  const userId = numberValue(me.data.userId)
  if (userId === undefined || !Number.isSafeInteger(userId) || userId <= 0) return []
  const ids = new Set<number>()
  for (const t of teams.data.teams ?? []) {
    const id = numberValue(t?.id)
    if (id !== undefined && Number.isSafeInteger(id) && id > 0) ids.add(id)
  }
  return [...ids].map(teamId => ({ teamId, userId }))
}
