import type { Metric } from '../types'
import { numberValue, percentMetric } from './metric'
import { openStdioJsonRpc, type JsonRpcError, type StdioJsonRpcClient } from './stdio-jsonrpc'

// Thin Agent Client Protocol (ACP) client over stdio JSON-RPC 2.0.
// Supports standard ACP `initialize`, `session/list` (when advertised),
// capability-gated `quota/status` (ACP Quotas & Limits RFD), and provider
// extension methods such as Grok's `_x.ai/billing`.

export const ACP_METHOD_NOT_FOUND = -32601
const DEFAULT_INIT_TIMEOUT_MS = 4_000
const DEFAULT_REQUEST_TIMEOUT_MS = 4_000

export interface AcpAgentInfo {
  name?: string
  version?: string
  title?: string
}

export interface AcpSessionSummary {
  sessionId: string
  cwd?: string
  title?: string
  updatedAt?: string
}

export interface AcpInitializeResult {
  protocolVersion: number | string | null
  agentInfo: AcpAgentInfo | null
  agentCapabilities: Record<string, unknown>
}

export interface AcpOpenOptions {
  binary: string
  args: readonly string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  label?: string
  /** ACP protocolVersion sent in `initialize`. Standard ACP uses numeric `1`; Grok uses string `'1'`. */
  protocolVersion?: number | string
  initializeTimeoutMs?: number
  requestTimeoutMs?: number
  deadline?: number
  maxLineBytes?: number
  onNotification?: (method: string, params: unknown) => void
  onMissing?: () => void
}

export interface AcpConnection {
  readonly init: AcpInitializeResult
  call(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: JsonRpcError }>
  listSessions(params?: { cwd?: string; cursor?: string }, timeoutMs?: number): Promise<AcpSessionSummary[] | null>
  /** Capability-gated `quota/status` (ACP Quotas & Limits RFD). Returns null if unsupported. */
  quotaStatus(timeoutMs?: number): Promise<Metric[] | null>
  close(graceMs?: number): void
}

export type AcpOpenResult =
  | { ok: true; connection: AcpConnection }
  | { ok: false; message: string; code?: number }

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function asIso(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null
  }
  const n = numberValue(value)
  if (n === undefined || n <= 0) return null
  return new Date(n < 10_000_000_000 ? n * 1000 : n).toISOString()
}

/** Parses an ACP `quota/status` response (Quotas & Limits RFD) into Tokmon Metrics. */
export function parseAcpQuotaStatus(payload: unknown): Metric[] {
  const root = asRecord(payload)
  if (!root) return []
  const rawWindows = Array.isArray(root.windows)
    ? root.windows
    : Array.isArray(root.limits)
      ? root.limits
      : Array.isArray(root.quotas)
        ? root.quotas
        : []
  const metrics: Metric[] = []
  for (const [index, entry] of rawWindows.entries()) {
    const item = asRecord(entry)
    if (!item) continue
    const label = typeof item.label === 'string' && item.label.trim()
      ? item.label.trim()
      : typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : `Quota ${index + 1}`
    const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `acp_${index}`
    const resetsAt = asIso(item.resetsAt ?? item.resetAt ?? item.reset_time ?? item.resetTime)

    let usedPct = numberValue(item.usedPercent ?? item.used_percent)
    if (usedPct === undefined) {
      const remainingFraction = numberValue(item.remainingFraction ?? item.remaining_fraction)
      if (remainingFraction !== undefined && remainingFraction >= 0 && remainingFraction <= 1) {
        usedPct = (1 - remainingFraction) * 100
      } else {
        const usedRatio = numberValue(item.usedRatio ?? item.used_ratio)
        if (usedRatio !== undefined && usedRatio >= 0) usedPct = Math.min(1, usedRatio) * 100
      }
    }
    if (usedPct === undefined) {
      const used = numberValue(item.used)
      const limit = numberValue(item.limit)
      if (used !== undefined && limit !== undefined && limit > 0) usedPct = (used / limit) * 100
    }
    if (usedPct === undefined) continue

    const rawKind = typeof item.kind === 'string' ? item.kind.toLowerCase() : typeof item.window === 'string' ? item.window.toLowerCase() : ''
    const role: Metric['role'] = rawKind === 'session' || rawKind === '5h'
      ? 'session'
      : rawKind === 'weekly' || rawKind === '7d'
        ? 'weekly'
        : 'other'
    metrics.push({
      ...percentMetric(label, usedPct, resetsAt, role === 'session' && !metrics.some(m => m.primary), { clamp: true }),
      key: id,
      role,
    })
  }
  if (metrics.length > 0 && !metrics.some(m => m.primary)) metrics[0] = { ...metrics[0], primary: true }
  return metrics
}

function advertisesCapability(capabilities: Record<string, unknown>, ...path: string[]): boolean {
  let cursor: unknown = capabilities
  for (const key of path) {
    const rec = asRecord(cursor)
    if (!rec || !(key in rec)) return false
    cursor = rec[key]
  }
  return cursor === true || (typeof cursor === 'object' && cursor !== null)
}

/** Opens an ACP stdio process and completes the `initialize` handshake. */
export async function openAcpConnection(options: AcpOpenOptions): Promise<AcpOpenResult> {
  const opened = openStdioJsonRpc({
    binary: options.binary,
    args: options.args,
    env: options.env,
    cwd: options.cwd,
    label: options.label ?? 'ACP agent',
    jsonrpc2: true,
    deadline: options.deadline,
    maxLineBytes: options.maxLineBytes,
    onNotification: options.onNotification,
    onMissing: options.onMissing,
  })
  if (!opened.ok) return { ok: false, message: opened.message }
  const rpc: StdioJsonRpcClient = opened.client

  const initReply = await rpc.request('initialize', {
    protocolVersion: options.protocolVersion ?? 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'tokmon', title: 'Tokmon', version: '1' },
  }, options.initializeTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS)

  if (!initReply.ok) {
    rpc.close(0)
    return { ok: false, message: initReply.error.message, code: initReply.error.code }
  }

  const initRecord = asRecord(initReply.result) ?? {}
  const agentInfoRaw = asRecord(initRecord.agentInfo)
  const agentCapabilities = asRecord(initRecord.agentCapabilities) ?? {}
  const init: AcpInitializeResult = {
    protocolVersion: typeof initRecord.protocolVersion === 'number' || typeof initRecord.protocolVersion === 'string'
      ? initRecord.protocolVersion
      : null,
    agentInfo: agentInfoRaw
      ? {
        ...(typeof agentInfoRaw.name === 'string' ? { name: agentInfoRaw.name } : {}),
        ...(typeof agentInfoRaw.version === 'string' ? { version: agentInfoRaw.version } : {}),
        ...(typeof agentInfoRaw.title === 'string' ? { title: agentInfoRaw.title } : {}),
      }
      : null,
    agentCapabilities,
  }
  const defaultReqTimeout = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS

  const call: AcpConnection['call'] = async (method, params = {}, timeoutMs = defaultReqTimeout) => {
    const reply = await rpc.request(method, params, timeoutMs)
    if (!reply.ok) return { ok: false, error: reply.error }
    const rec = asRecord(reply.result)
    if (!rec) return { ok: false, error: { message: `${options.label ?? 'ACP agent'} returned no result for ${method}` } }
    return { ok: true, result: rec }
  }

  const connection: AcpConnection = {
    init,
    call,
    async listSessions(params = {}, timeoutMs = defaultReqTimeout) {
      if (
        !advertisesCapability(agentCapabilities, 'sessionCapabilities', 'list')
        && !advertisesCapability(agentCapabilities, 'loadSession')
      ) {
        return null
      }
      const reply = await call('session/list', params, timeoutMs)
      if (!reply.ok) return null
      const rawSessions = Array.isArray(reply.result.sessions) ? reply.result.sessions : []
      const out: AcpSessionSummary[] = []
      for (const entry of rawSessions) {
        const rec = asRecord(entry)
        if (!rec || typeof rec.sessionId !== 'string' || !rec.sessionId) continue
        out.push({
          sessionId: rec.sessionId,
          ...(typeof rec.cwd === 'string' ? { cwd: rec.cwd } : {}),
          ...(typeof rec.title === 'string' ? { title: rec.title } : {}),
          ...(typeof rec.updatedAt === 'string' ? { updatedAt: rec.updatedAt } : {}),
        })
      }
      return out
    },
    async quotaStatus(timeoutMs = defaultReqTimeout) {
      const supported = advertisesCapability(agentCapabilities, 'quota')
        || advertisesCapability(agentCapabilities, 'quotaStatus')
        || advertisesCapability(agentCapabilities, '_meta', 'quota')
      if (!supported) return null
      const reply = await call('quota/status', {}, timeoutMs)
      if (!reply.ok) return null
      const metrics = parseAcpQuotaStatus(reply.result)
      return metrics.length > 0 ? metrics : null
    },
    close(graceMs) {
      rpc.close(graceMs)
    },
  }

  return { ok: true, connection }
}

/** One-shot helper: initialize ACP, call a single method, and tear down cleanly. */
export async function callAcpMethod(
  options: AcpOpenOptions & { method: string; params?: Record<string, unknown>; exitGraceMs?: number },
): Promise<{ ok: true; result: Record<string, unknown>; init: AcpInitializeResult } | { ok: false; message: string; code?: number }> {
  const opened = await openAcpConnection(options)
  if (!opened.ok) return opened
  try {
    const reply = await opened.connection.call(options.method, options.params ?? {}, options.requestTimeoutMs)
    if (!reply.ok) return { ok: false, message: reply.error.message, code: reply.error.code }
    return { ok: true, result: reply.result, init: opened.connection.init }
  } finally {
    opened.connection.close(options.exitGraceMs)
  }
}
