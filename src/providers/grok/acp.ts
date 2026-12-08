import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

// The official Grok CLI exposes billing to editors over ACP: `grok agent stdio` speaks
// newline-delimited JSON-RPC 2.0 and answers the `_x.ai/billing` extension method with the
// same credits payload its /usage screen shows. Asking the CLI is preferred over calling the
// billing endpoint ourselves: the CLI owns (and refreshes) its own login.

const INITIALIZE_TIMEOUT_MS = 4_000
const REQUEST_TIMEOUT_MS = 3_000
const MAX_LINE_BYTES = 1 << 20
export const ACP_METHOD_NOT_FOUND = -32601

export type GrokAcpResult =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; reason: 'missing' | 'failed'; message: string; code?: number }

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Finds `grok` on PATH, then the installer's well-known locations. No shell is spawned. */
export function resolveGrokBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const names = process.platform === 'win32' ? ['grok.exe'] : ['grok']
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  const wellKnown = process.platform === 'win32'
    ? [join(home, '.grok', 'bin'), join(home, '.local', 'bin')]
    : [join(home, '.grok', 'bin'), join(home, '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin']
  for (const dir of [...dirs, ...wellKnown]) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return candidate
    }
  }
  return null
}

/**
 * Runs `grok agent stdio`, calls `initialize` then `_x.ai/billing`, and stops the CLI.
 * `grokHome` points the CLI at an alternate account's GROK_HOME.
 */
export async function fetchGrokAcpBilling(options: {
  binary?: string | null
  grokHome?: string
  initializeTimeoutMs?: number
  requestTimeoutMs?: number
} = {}): Promise<GrokAcpResult> {
  const binary = options.binary === undefined ? resolveGrokBinary() : options.binary
  if (!binary) return { ok: false, reason: 'missing', message: 'Grok CLI not found' }

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (options.grokHome) env.GROK_HOME = options.grokHome

  let child: ReturnType<typeof spawn>
  try {
    child = spawn(binary, ['agent', 'stdio'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  } catch (err) {
    return { ok: false, reason: 'failed', message: err instanceof Error ? err.message : 'Grok CLI failed to start' }
  }

  const waiting = new Map<number, (message: Record<string, unknown>) => void>()
  let exited: string | null = null
  const failAll = (why: string) => {
    exited = why
    for (const resolve of waiting.values()) resolve({ error: { message: why } })
    waiting.clear()
  }
  child.on('error', err => failAll(err.message))
  child.on('exit', () => failAll('Grok CLI exited'))
  child.stdin?.on('error', () => {})

  let buffer = ''
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (!line) continue
      let message: any
      try { message = JSON.parse(line) } catch { continue }
      const id = typeof message?.id === 'number' ? message.id : Number(message?.id)
      // Requests from the agent (they carry a method) and notifications are not answers.
      if (!Number.isFinite(id) || typeof message?.method === 'string') continue
      const resolve = waiting.get(id)
      if (resolve) { waiting.delete(id); resolve(message) }
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = ''
      failAll('Grok CLI response too large')
      child.kill()
    }
  })

  let nextId = 1
  const request = (method: string, params: Record<string, unknown>, timeoutMs: number) =>
    new Promise<Record<string, unknown>>((resolve) => {
      if (exited) { resolve({ error: { message: exited } }); return }
      const id = nextId++
      const timer = setTimeout(() => {
        waiting.delete(id)
        resolve({ error: { message: `Grok CLI ${method} timed out` } })
      }, timeoutMs)
      waiting.set(id, (message) => { clearTimeout(timer); resolve(message) })
      child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  try {
    const init = await request('initialize', {
      protocolVersion: '1',
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    }, options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS)
    const initError = rpcError(init)
    if (initError) return { ok: false, reason: 'failed', ...initError }

    const billing = await request('_x.ai/billing', {}, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    const billingError = rpcError(billing)
    if (billingError) return { ok: false, reason: 'failed', ...billingError }
    const result = billing.result
    if (!result || typeof result !== 'object') {
      return { ok: false, reason: 'failed', message: 'Grok CLI returned no billing result' }
    }
    return { ok: true, result: result as Record<string, unknown> }
  } finally {
    stop(child)
  }
}

function rpcError(message: Record<string, unknown>): { message: string; code?: number } | null {
  const error = message.error as { message?: unknown; code?: unknown } | undefined
  if (!error) return null
  return {
    message: typeof error.message === 'string' && error.message ? error.message : 'Grok CLI request failed',
    ...(typeof error.code === 'number' ? { code: error.code } : {}),
  }
}

function stop(child: ReturnType<typeof spawn>): void {
  try { child.stdin?.end() } catch { /* already closed */ }
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const force = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }, 1_000)
  force.unref()
  child.once('exit', () => clearTimeout(force))
}
