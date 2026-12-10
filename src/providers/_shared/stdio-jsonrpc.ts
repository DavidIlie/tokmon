import { spawn, type ChildProcess } from 'node:child_process'
import { killProcessTree, prepareSpawnInvocation } from './binary'

export interface JsonRpcError {
  message: string
  code?: number
}

export type JsonRpcReply =
  | { ok: true; result: unknown }
  | { ok: false; error: JsonRpcError; timedOut?: boolean; exited?: boolean }

export interface StdioJsonRpcOptions {
  binary: string
  args: readonly string[]
  env?: NodeJS.ProcessEnv
  cwd?: string
  /** Include `"jsonrpc": "2.0"` on outbound requests and notifications (default true). */
  jsonrpc2?: boolean
  /** Maximum byte length of a single newline-delimited frame (default 1 MiB). */
  maxLineBytes?: number
  /** Label used in timeout/exit messages (e.g. 'Grok CLI', 'Codex CLI'). */
  label?: string
  /** Epoch ms hard cap across all requests on this transport. */
  deadline?: number
  /** Optional hook for unsolicited JSON-RPC notifications from the peer. */
  onNotification?: (method: string, params: unknown) => void
  /** Called if the child fails to start with ENOENT. */
  onMissing?: () => void
  /** Called when the child exits or errors before the caller closes it. */
  onExit?: (reason: string) => void
}

export interface StdioJsonRpcClient {
  request(method: string, params: unknown, timeoutMs: number): Promise<JsonRpcReply>
  notify(method: string, params?: unknown): void
  close(graceMs?: number, options?: { terminate?: 'immediate' | 'after-grace' }): void
}

const DEFAULT_MAX_LINE_BYTES = 1 << 20
const MAX_ERROR_MESSAGE_CHARS = 240

function extractError(message: Record<string, unknown>, label: string): JsonRpcError | null {
  const err = message.error as { message?: unknown; code?: unknown } | undefined
  if (!err || typeof err !== 'object') return null
  const text = typeof err.message === 'string' && err.message.trim()
    ? err.message.trim().slice(0, MAX_ERROR_MESSAGE_CHARS)
    : `${label} request failed`
  return {
    message: text,
    ...(typeof err.code === 'number' && Number.isFinite(err.code) ? { code: err.code } : {}),
  }
}

/**
 * Spawns a newline-delimited JSON-RPC process over stdio with byte-bounded line
 * framing, proper UTF-8 chunk decoding, strict request-id correlation, and clean
 * stdout drain before failing pending waiters on exit.
 */
export function openStdioJsonRpc(options: StdioJsonRpcOptions): { ok: true; client: StdioJsonRpcClient } | { ok: false; message: string } {
  const label = options.label ?? 'CLI'
  const jsonrpc2 = options.jsonrpc2 ?? true
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES

  const invocation = prepareSpawnInvocation(options.binary, options.args)
  if (!invocation) {
    return { ok: false, message: `${label} path cannot be started safely` }
  }

  let child: ChildProcess
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim,
    })
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : `${label} failed to start` }
  }

  const waiting = new Map<number, (reply: JsonRpcReply) => void>()
  let closed = false
  let terminalReason: string | null = null

  const failAll = (why: string) => {
    if (terminalReason === null) {
      terminalReason = why
      if (!closed) options.onExit?.(why)
    }
    for (const resolve of waiting.values()) {
      resolve({ ok: false, error: { message: why }, exited: true })
    }
    waiting.clear()
  }

  // Wait for stdout to drain (`close` fires after stdio streams end) rather than
  // failing immediately on `exit`, so a peer that prints its final reply and
  // exits synchronously never drops the answer.
  child.on('error', err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') options.onMissing?.()
    failAll(err.message.slice(0, MAX_ERROR_MESSAGE_CHARS))
  })
  child.on('close', () => failAll(`${label} exited`))
  child.stdin?.on('error', err => {
    if (!closed) failAll(err.message.slice(0, MAX_ERROR_MESSAGE_CHARS))
  })

  let rawBuffer: Buffer = Buffer.alloc(0)
  let oversized = false

  const handleLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let message: any
    try { message = JSON.parse(trimmed) } catch { return }
    if (!message || typeof message !== 'object' || Array.isArray(message)) return

    if (typeof message.method === 'string') {
      // Unsolicited notification (no id) vs server-initiated request (has id).
      if (message.id === undefined) {
        try { options.onNotification?.(message.method, message.params) } catch {}
      }
      return
    }

    if (typeof message.id !== 'number' || !Number.isSafeInteger(message.id)) return
    const resolve = waiting.get(message.id)
    if (!resolve) return
    waiting.delete(message.id)
    const err = extractError(message, label)
    if (err) {
      resolve({ ok: false, error: err })
    } else {
      resolve({ ok: true, result: message.result })
    }
  }

  const drainBuffer = (flush: boolean) => {
    if (oversized) return
    let offset = 0
    while (offset < rawBuffer.length) {
      const nl = rawBuffer.indexOf(0x0a, offset)
      if (nl < 0) break
      const lineBytes = nl - offset
      if (lineBytes > maxLineBytes) {
        oversized = true
        rawBuffer = Buffer.alloc(0)
        failAll(`${label} response too large`)
        killProcessTree(child, 'SIGKILL')
        return
      }
      const line = rawBuffer.subarray(offset, nl).toString('utf8')
      offset = nl + 1
      handleLine(line)
    }
    if (offset > 0) rawBuffer = rawBuffer.subarray(offset)
    if (rawBuffer.length > maxLineBytes) {
      oversized = true
      rawBuffer = Buffer.alloc(0)
      failAll(`${label} response too large`)
      killProcessTree(child, 'SIGKILL')
      return
    }
    if (flush && rawBuffer.length > 0) {
      const rest = rawBuffer.toString('utf8')
      rawBuffer = Buffer.alloc(0)
      handleLine(rest)
    }
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    if (oversized) return
    rawBuffer = rawBuffer.length === 0 ? chunk : Buffer.concat([rawBuffer, chunk])
    drainBuffer(false)
  })
  child.stdout?.on('end', () => {
    if (oversized) return
    drainBuffer(true)
  })

  let nextId = 1
  const send = (payload: Record<string, unknown>): boolean => {
    if (closed || terminalReason !== null || !child.stdin || child.stdin.destroyed) return false
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`)
      return true
    } catch {
      return false
    }
  }

  const client: StdioJsonRpcClient = {
    request(method, params, stepTimeoutMs) {
      return new Promise<JsonRpcReply>(resolve => {
        if (terminalReason !== null) {
          resolve({ ok: false, error: { message: terminalReason }, exited: true })
          return
        }
        const timeoutMs = options.deadline === undefined
          ? stepTimeoutMs
          : Math.min(stepTimeoutMs, options.deadline - Date.now())
        if (timeoutMs <= 0) {
          resolve({ ok: false, error: { message: `${label} ${method} timed out` }, timedOut: true })
          return
        }
        const id = nextId++
        const timer = setTimeout(() => {
          waiting.delete(id)
          resolve({ ok: false, error: { message: `${label} ${method} timed out` }, timedOut: true })
        }, timeoutMs)
        timer.unref?.()
        waiting.set(id, reply => {
          clearTimeout(timer)
          resolve(reply)
        })
        const envelope: Record<string, unknown> = jsonrpc2
          ? { jsonrpc: '2.0', id, method, params }
          : { id, method, params }
        if (!send(envelope)) {
          clearTimeout(timer)
          waiting.delete(id)
          resolve({ ok: false, error: { message: terminalReason ?? `${label} stdin unavailable` }, exited: true })
        }
      })
    },

    notify(method, params) {
      const envelope: Record<string, unknown> = jsonrpc2
        ? (params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params })
        : (params === undefined ? { method } : { method, params })
      send(envelope)
    },

    close(graceMs = 1_000, closeOptions?: { terminate?: 'immediate' | 'after-grace' }) {
      if (closed) return
      closed = true
      try { child.stdin?.end() } catch {}
      if (child.exitCode !== null || child.signalCode !== null) return
      if (graceMs <= 0) {
        killProcessTree(child, 'SIGKILL')
        return
      }
      const mode = closeOptions?.terminate ?? 'immediate'
      if (mode === 'immediate') {
        killProcessTree(child, 'SIGTERM')
      }
      let hardKill: ReturnType<typeof setTimeout> | undefined
      const force = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        if (mode === 'after-grace') {
          killProcessTree(child, 'SIGTERM')
          hardKill = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) killProcessTree(child, 'SIGKILL')
          }, 1_000)
          hardKill.unref?.()
        } else {
          killProcessTree(child, 'SIGKILL')
        }
      }, graceMs)
      force.unref?.()
      child.once('exit', () => {
        clearTimeout(force)
        if (hardKill) clearTimeout(hardKill)
      })
    },
  }

  return { ok: true, client }
}
