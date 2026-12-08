import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Account, BillingResult, Metric } from '../types'
import { numberValue, percentMetric } from '../_shared/metric'
import { stripBom } from '../_shared/jsonl'
import { msToIso, timestampMs } from '../_shared/time'
import { runSqlite } from '../cursor/sqlite'
import { opencodeDataRoots, opencodeDatabases } from './paths'

// OpenCode Go allowance, read the way opencode's own usage dialog reads it.
// Checked 2026-12-08: https://github.com/anomalyco/opencode/blob/dev/packages/core/src/usage-limits.ts
// GET https://opencode.ai/zen/go/v1/usage with the account's own key as a bearer
// token returns { usage: { rolling, weekly, monthly } }, each { status, percent, resetsAt }.
// A key without a Go subscription gets 403. The request is read-only.
// Only stored API keys are used: OAuth credentials are never read or refreshed.
// Same method as pingdotgg/t3code packages/provider-opencode/src/server/usageLimits.ts (MIT).
export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const CONSOLE_SERVER = 'https://opencode.ai/console'
const MAX_KEYS = 3

type Fetch = typeof fetch

function apiKeyFrom(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const entry = value as Record<string, unknown>
  if (entry.type !== 'api' && entry.type !== 'key') return null
  return typeof entry.key === 'string' && entry.key.trim() ? entry.key.trim() : null
}

/** API keys in auth.json form: { "opencode-go": { type: "api", key } }. */
export function keysFromAuthJson(raw: string): string[] {
  try {
    const auth = JSON.parse(stripBom(raw))
    return ['opencode-go', 'opencode'].map(id => apiKeyFrom(auth?.[id])).filter((key): key is string => !!key)
  } catch {
    return []
  }
}

// opencode 2 keeps credentials in its database; a key whose metadata names a
// self-hosted console belongs to that server, not opencode.ai.
async function keysFromDatabase(db: string): Promise<string[]> {
  const result = await runSqlite(db,
    "SELECT integration_id AS integration, value FROM credential WHERE integration_id IN ('opencode-go', 'opencode') " +
    'AND (active IS NULL OR active != 0) ORDER BY integration_id DESC, active DESC, time_created DESC')
  if (result.status !== 'ok') return []
  const keys: string[] = []
  for (const row of result.rows) {
    try {
      const value = typeof row.value === 'string' ? JSON.parse(row.value) : null
      const server = value?.metadata?.server
      if (typeof server === 'string' && server.replace(/\/+$/, '') !== CONSOLE_SERVER) continue
      const key = apiKeyFrom(value)
      if (key) keys.push(key)
    } catch {}
  }
  return keys
}

export async function opencodeGoKeys(homeDir?: string): Promise<string[]> {
  const keys: string[] = []
  const inline = homeDir === undefined ? process.env.OPENCODE_AUTH_CONTENT : undefined
  if (inline) {
    keys.push(...keysFromAuthJson(inline))
  } else {
    for (const root of opencodeDataRoots(homeDir)) {
      const databases = await opencodeDatabases(root, homeDir)
      if (databases[0]) keys.push(...await keysFromDatabase(databases[0]))
      try { keys.push(...keysFromAuthJson(await readFile(join(root, 'auth.json'), 'utf8'))) } catch {}
    }
  }
  const envKey = homeDir === undefined ? process.env.OPENCODE_API_KEY?.trim() : undefined
  if (envKey) keys.push(envKey)
  return [...new Set(keys)].slice(0, MAX_KEYS)
}

function windowMetric(label: string, key: string, role: Metric['role'], raw: unknown, now: number, primary?: boolean): Metric | null {
  if (!raw || typeof raw !== 'object') return null
  const window = raw as Record<string, unknown>
  const percent = numberValue(window.percent ?? window.usagePercent)
  if (percent === undefined) return null
  const resetInSec = numberValue(window.resetInSec)
  const reset = timestampMs(window.resetsAt) ?? (resetInSec !== undefined && resetInSec > 0 ? now + resetInSec * 1000 : null)
  return { ...percentMetric(label, percent, reset ? msToIso(reset) : null, primary, { clamp: true }), key, role }
}

/** Parses the Go usage response; null when it has none of the windows. */
export function parseGoUsage(body: unknown, now = Date.now()): Metric[] | null {
  const root = body && typeof body === 'object' ? body as Record<string, any> : null
  const usage = root?.usage ?? root
  if (!usage || typeof usage !== 'object') return null
  const metrics = [
    windowMetric('5-hour', 'go-rolling', 'session', usage.rolling ?? usage.rollingUsage, now, true),
    windowMetric('Weekly', 'go-weekly', 'weekly', usage.weekly ?? usage.weeklyUsage, now),
    windowMetric('Monthly', 'go-monthly', 'other', usage.monthly ?? usage.monthlyUsage, now),
  ].filter((metric): metric is Metric => metric !== null)
  return metrics.length > 0 ? metrics : null
}

const NO_GO: BillingResult = { plan: null, metrics: [], error: null }

export async function opencodeGoBilling(account: Account, fetchImpl: Fetch = fetch): Promise<BillingResult> {
  const keys = await opencodeGoKeys(account.homeDir)
  if (keys.length === 0) return NO_GO
  for (const key of keys) {
    let res: Response
    try {
      res = await fetchImpl(OPENCODE_GO_USAGE_URL, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'User-Agent': 'tokmon' },
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      return { plan: null, metrics: [], error: 'OpenCode Go usage unavailable' }
    }
    // 403: a valid key without a Go subscription. 401: a revoked key. Either
    // way this key has no Go allowance to show, so try the next one.
    if (res.status === 401 || res.status === 403) continue
    if (!res.ok) return { plan: 'Go', metrics: [], error: `OpenCode Go HTTP ${res.status}` }
    let body: unknown
    try { body = await res.json() } catch { body = null }
    const metrics = parseGoUsage(body)
    if (!metrics) return { plan: 'Go', metrics: [], error: 'Unexpected OpenCode Go response' }
    return { plan: 'Go', metrics, error: null }
  }
  return NO_GO
}
