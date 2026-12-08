import { type Entry, summarize, tabulate, dashboardSince, tableSince } from '../usage-core'
import { dayKey } from '../../tz'
import { cursorUsageTable } from './composer'
import type { DashboardData, TableData } from '../../types'
import { resolveCursorCredential } from './auth'
import { fetchScope, fetchTeamScopes, httpPageFetcher, scopeEntries, scopeKey, type Scope } from './events'

const DAY_MS = 86_400_000
const WINDOW_DAYS = 90
const CACHE_TTL_MS = 60_000
/** Re-read the whole window this often so late-arriving or corrected events heal. */
const FULL_REFRESH_MS = 6 * 3_600_000
/** Incremental refreshes re-read this much history before the last covered instant. */
const INCREMENTAL_OVERLAP_MS = 2 * 3_600_000
const TEAM_SCOPES_TTL_MS = 3_600_000

interface CacheSlot {
  /** Account the rows belong to; a different signed-in account starts over. */
  subject: string | null
  at: number
  fullAt: number
  coveredUntil: number
  scopes: Scope[]
  scopesAt: number
  entries: Map<string, Entry[]>
}
const apiCache = new Map<string, CacheSlot>()
const apiInflight = new Map<string, Promise<{ entries: Entry[]; complete: boolean }>>()

/** Test hook. */
export function resetCursorUsageCacheForTests(): void {
  apiCache.clear()
  apiInflight.clear()
}

function flatten(map: Map<string, Entry[]>): Entry[] {
  return [...map.values()].flat()
}

async function refreshApiEntries(homeDir: string | undefined): Promise<{ entries: Entry[]; complete: boolean }> {
  const cacheKey = homeDir ?? ''
  const cached = apiCache.get(cacheKey)
  // Checked before the credential: resolving it reads SQLite and, on macOS,
  // possibly the keychain, which a 2 s usage tick must not repeat.
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return { entries: flatten(cached.entries), complete: true }
  const cred = await resolveCursorCredential(homeDir)
  if (cred.kind !== 'ok') return { entries: [], complete: true }
  const { token } = cred.credential
  const subject = cred.credential.subject ?? null
  const now = Date.now()
  const slot = cached && cached.subject === subject ? cached : undefined

  const windowStart = now - WINDOW_DAYS * DAY_MS
  const incremental = slot !== undefined && now - slot.fullAt < FULL_REFRESH_MS
  const since = incremental ? Math.max(windowStart, slot!.coveredUntil - INCREMENTAL_OVERLAP_MS) : windowStart

  let teams = slot && now - slot.scopesAt < TEAM_SCOPES_TTL_MS ? slot.scopes : null
  let scopesAt = slot?.scopesAt ?? 0
  if (teams === null) {
    const fetched = await fetchTeamScopes(token)
    teams = fetched ?? slot?.scopes ?? []
    if (fetched) scopesAt = now
  }

  const scopes: Scope[] = [{}, ...teams]
  const fetchPage = httpPageFetcher(token, since, now)
  const next = new Map<string, Entry[]>()
  let complete = true
  // Scopes run one after another: a team member typically has one or two, and
  // sequential paging keeps the request rate to the dashboard modest.
  for (const scope of scopes) {
    const key = scopeKey(scope)
    const result = await fetchScope(fetchPage, scope)
    if (result.authFailed) {
      // Expired or revoked session: surface what we already had, refresh nothing.
      return { entries: slot ? flatten(slot.entries) : [], complete: false }
    }
    if (!result.complete) complete = false
    const fresh = scopeEntries(result.events, key, since, now)
    const kept = incremental ? (slot!.entries.get(key) ?? []).filter(e => e.ts >= windowStart && e.ts < since) : []
    next.set(key, [...kept, ...fresh])
  }

  // Only cache complete reads so a blip can't suppress local composer rows for a minute.
  if (complete) {
    apiCache.set(cacheKey, {
      subject,
      at: now,
      fullAt: incremental ? slot!.fullAt : now,
      coveredUntil: now,
      scopes: teams,
      scopesAt,
      entries: next,
    })
  }
  return { entries: flatten(next), complete }
}

async function fetchApiEntries(homeDir?: string): Promise<{ entries: Entry[]; complete: boolean }> {
  const inflightKey = homeDir ?? ''
  const existing = apiInflight.get(inflightKey)
  if (existing) return existing
  const promise = refreshApiEntries(homeDir)
  apiInflight.set(inflightKey, promise)
  try {
    return await promise
  } finally {
    apiInflight.delete(inflightKey)
  }
}

export interface LocalDayEntry {
  /** Timezone-local day label from composer (YYYY-MM-DD) — keep as-is for overlay. */
  day: string
  entry: Entry
}

export function localDayTimestamp(label: string, tz: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(label)) return null
  const [year, month, date] = label.split('-').map(Number)
  const base = Date.UTC(year, month - 1, date)
  if (!Number.isFinite(base)) return null
  for (let hour = -14; hour <= 26; hour += 2) {
    const ts = base + hour * 3_600_000
    if (dayKey(ts, tz) === label) return ts
  }
  return null
}

/** Local composer spend as Entry[] (cost + request count; no token breakdown). */
async function fetchLocalEntries(tz: string, homeDir?: string): Promise<LocalDayEntry[]> {
  const table = await cursorUsageTable(tz, homeDir)
  if (!table) return []
  // composer table is already bucketed by tz-local dayKey. Keep the label for overlay
  // instead of round-tripping through Date.UTC noon (breaks UTC+12…+14).
  const out: LocalDayEntry[] = []
  for (const day of table.daily) {
    const ts = localDayTimestamp(day.label, tz)
    if (ts === null) continue
    for (const b of day.breakdown) {
      out.push({
        day: day.label,
        entry: {
          ts,
          model: b.name,
          cost: b.cost,
          count: Math.max(1, b.count),
          input: 0,
          output: 0,
          cacheCreate: 0,
          cacheRead: 0,
          cacheSavings: 0,
        },
      })
    }
  }
  return out
}

export function overlayEntries(api: Entry[], local: LocalDayEntry[], tz: string): Entry[] {
  if (api.length === 0) return local.map(l => l.entry)
  if (local.length === 0) return api
  // The API is authoritative for the window it actually covers. It buckets every
  // charged request by real event time, so any conversation whose usage lands in
  // that window is already counted there. Local composer rows, by contrast, bucket
  // a conversation's whole-lifetime spend onto its createdAt day. Suppressing local
  // rows only on days that happen to carry an API event (the old behaviour) double-
  // counted a conversation created on a quiet day but billed by the API on later
  // days inside the window. So treat [minApiDay, maxApiDay] as authoritative and let
  // local rows contribute only for days entirely outside it (older history the API
  // window predates, or very recent days the API hasn't caught up on yet).
  //
  // NOTE (documented limitation): local spend is still bucketed by createdAt because
  // composer usageData is a per-model lifetime aggregate with no per-usage timestamp,
  // so a single conversation straddling the window edge can still be partially
  // double-counted. The overlay bound above removes the common in-window case.
  let apiMin = Infinity
  let apiMax = -Infinity
  for (const e of api) {
    if (e.ts < apiMin) apiMin = e.ts
    if (e.ts > apiMax) apiMax = e.ts
  }
  const minDay = dayKey(apiMin, tz)
  const maxDay = dayKey(apiMax, tz)
  // day labels are YYYY-MM-DD, so lexicographic compare == chronological compare.
  return [...api, ...local.filter(l => l.day < minDay || l.day > maxDay).map(l => l.entry)]
}

async function cursorEntries(since: number, tz: string, homeDir?: string): Promise<Entry[]> {
  const [apiResult, local] = await Promise.all([fetchApiEntries(homeDir), fetchLocalEntries(tz, homeDir)])
  // Incomplete fetches still contribute the days they cover; they just aren't cached
  // and only suppress local rows for those days (not the whole window).
  return overlayEntries(apiResult.entries, local, tz).filter(e => e.ts >= since)
}

export async function cursorDashboard(tz: string, homeDir?: string): Promise<DashboardData> {
  return summarize(await cursorEntries(dashboardSince(tz), tz, homeDir), tz)
}

export async function cursorTableFull(tz: string, homeDir?: string): Promise<TableData> {
  return tabulate(await cursorEntries(tableSince(tz), tz, homeDir), tz)
}
