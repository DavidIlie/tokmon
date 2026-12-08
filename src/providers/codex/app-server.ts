import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

// The official Codex CLI answers `account/rateLimits/read` over its app-server
// JSON-RPC protocol (newline-delimited JSON on stdio) with the same snapshot
// its /status screen shows. Asking the CLI is preferred over calling the usage
// endpoint ourselves: the CLI owns its login, refreshes its own tokens under
// its own lock, and honours the user's config (chatgpt_base_url, keyring
// credential storage, workspace routing). t3code and CodexBar read limits the
// same way.

const INITIALIZE_TIMEOUT_MS = 8_000
const REQUEST_TIMEOUT_MS = 8_000
// Closing stdin ends the server; give its own startup work (plugin marketplace
// git fetches) time to finish before forcing it, so ssh is never stranded.
const EXIT_GRACE_MS = 60_000
const MAX_LINE_BYTES = 4 << 20
const MISSING_RETRY_MS = 10 * 60_000
/** A CLI that fails to start, or exits before answering `initialize`, is not retried every poll. */
const FAILED_RETRY_MS = 2 * 60_000

export type CodexAppServerResult =
  | { ok: true; rateLimits: Record<string, unknown>; account: Record<string, unknown> | null }
  | { ok: false; reason: 'missing' | 'unauthenticated' | 'failed'; message: string; code?: number }

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Finds `codex` on PATH, then the installers' well-known locations. No shell is spawned to look. */
export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex']
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  // GUI launches (the desktop app) often start with a minimal PATH.
  const wellKnown = process.platform === 'win32'
    ? [join(home, 'AppData', 'Roaming', 'npm'), join(home, '.local', 'bin')]
    : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin')]
  for (const dir of [...dirs, ...wellKnown]) {
    for (const name of names) {
      const candidate = join(dir, name)
      if (isExecutable(candidate)) return candidate
    }
  }
  return null
}

let missingUntil = 0
const failedUntil = new Map<string, { until: number; message: string }>()

/** Test hook. */
export function resetCodexAppServerFailuresForTests(): void {
  missingUntil = 0
  failedUntil.clear()
}

// `-s read-only` sandboxes the tools a model would run; the probe starts no
// turn, so none run. The CLI itself still writes its own state (sqlite state
// and log databases) under CODEX_HOME, as any `codex` start does. Also: no
// approvals, and none of the startup work a short probe does not need (plugin
// marketplace fetches, daemon auto-start, update checks).
// `-c features.x=false` is ignored by CLIs that do not know the flag, unlike `--disable`.
export const CODEX_APP_SERVER_ARGS = [
  '-s', 'read-only', '-a', 'never',
  '-c', 'features.plugins=false',
  '-c', 'features.remote_plugin=false',
  '-c', 'features.daemon_auto_start=false',
  '-c', 'features.in_app_updates=false',
  'app-server',
]

/**
 * `cmd.exe` invocation for a `.cmd`/`.bat` shim (the npm install on Windows).
 * `/s /c "<line>"` strips exactly the outer quotes and runs the rest verbatim,
 * so a binary under `C:\Users\Jane Doe\` stays one token. Quotes cannot be
 * escaped inside a cmd line, so a path containing one is refused.
 */
export function windowsCmdInvocation(binary: string, args: string[], comSpec = process.env.ComSpec || 'cmd.exe'): { command: string; args: string[] } | null {
  if ([binary, ...args].some(part => part.includes('"'))) return null
  const quote = (part: string) => /[\s&|<>^()%!,;=]/.test(part) || part === '' ? `"${part}"` : part
  return { command: comSpec, args: ['/d', '/s', '/c', `"${[binary, ...args].map(quote).join(' ')}"`] }
}

/**
 * Starts `codex app-server` (sandbox read-only), calls `initialize`,
 * `account/read` and `account/rateLimits/read`, then lets it exit. `codexHome`
 * points the CLI at an alternate account's CODEX_HOME; the default account
 * inherits the environment unchanged. `deadline` (epoch ms) caps every step so
 * a caller with its own time budget keeps the remainder for fallbacks.
 */
export async function readCodexAppServerRateLimits(options: {
  binary?: string | null
  args?: string[]
  codexHome?: string
  initializeTimeoutMs?: number
  requestTimeoutMs?: number
  exitGraceMs?: number
  deadline?: number
} = {}): Promise<CodexAppServerResult> {
  if (options.binary === undefined && Date.now() < missingUntil) {
    return { ok: false, reason: 'missing', message: 'Codex CLI not found' }
  }
  const binary = options.binary === undefined ? resolveCodexBinary() : options.binary
  if (!binary) {
    if (options.binary === undefined) missingUntil = Date.now() + MISSING_RETRY_MS
    return { ok: false, reason: 'missing', message: 'Codex CLI not found' }
  }

  const env: NodeJS.ProcessEnv = { ...process.env }
  if (options.codexHome) env.CODEX_HOME = options.codexHome
  const args = options.args ?? CODEX_APP_SERVER_ARGS
  const failureKey = [binary, options.codexHome ?? '', ...args].join('\0')
  const recentFailure = failedUntil.get(failureKey)
  if (recentFailure && Date.now() < recentFailure.until) return { ok: false, reason: 'failed', message: recentFailure.message }
  const rememberFailure = (message: string) => { failedUntil.set(failureKey, { until: Date.now() + FAILED_RETRY_MS, message }) }

  // The npm shim on Windows is a .cmd, which only cmd.exe can start.
  let command = binary
  let spawnArgs = args
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    const invocation = windowsCmdInvocation(binary, args)
    if (!invocation) return { ok: false, reason: 'failed', message: 'Codex CLI path cannot be started safely' }
    command = invocation.command
    spawnArgs = invocation.args
  }

  let child: ReturnType<typeof spawn>
  try {
    child = spawn(command, spawnArgs, {
      env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, windowsVerbatimArguments: command !== binary,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Codex CLI failed to start'
    rememberFailure(message)
    return { ok: false, reason: 'failed', message }
  }

  const waiting = new Map<number, (message: Record<string, unknown>) => void>()
  let exited: string | null = null
  let initialized = false
  let finished = false
  const failAll = (why: string) => {
    // Failing to start, or quitting on its own before `initialize` answers (a
    // CLI too old for app-server, a broken install), fails the same way next poll.
    if (!initialized && !exited && !finished) rememberFailure(why)
    exited = why
    for (const resolve of waiting.values()) resolve({ error: { message: why } })
    waiting.clear()
  }
  child.on('error', err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && options.binary === undefined) missingUntil = Date.now() + MISSING_RETRY_MS
    failAll(err.message)
  })
  child.on('exit', () => failAll('Codex CLI exited'))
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
      // Notifications and server-initiated requests carry a method; they are not answers.
      if (typeof message?.method === 'string') continue
      const id = typeof message?.id === 'number' ? message.id : Number(message?.id)
      if (!Number.isFinite(id)) continue
      const resolve = waiting.get(id)
      if (resolve) { waiting.delete(id); resolve(message) }
    }
    if (buffer.length > MAX_LINE_BYTES) {
      buffer = ''
      failAll('Codex CLI response too large')
      killTree(child)
    }
  })

  let nextId = 1
  const send = (payload: Record<string, unknown>) => {
    try { child.stdin?.write(`${JSON.stringify(payload)}\n`) } catch {}
  }
  const request = (method: string, params: unknown, stepTimeoutMs: number) =>
    new Promise<Record<string, unknown>>((resolve) => {
      if (exited) { resolve({ error: { message: exited } }); return }
      const timeoutMs = options.deadline === undefined ? stepTimeoutMs : Math.min(stepTimeoutMs, options.deadline - Date.now())
      if (timeoutMs <= 0) { resolve({ error: { message: `Codex CLI ${method} timed out` } }); return }
      const id = nextId++
      const timer = setTimeout(() => {
        waiting.delete(id)
        resolve({ error: { message: `Codex CLI ${method} timed out` } })
      }, timeoutMs)
      waiting.set(id, (message) => { clearTimeout(timer); resolve(message) })
      send({ id, method, params })
    })

  let timedOut = false
  try {
    const init = await request('initialize', {
      clientInfo: { name: 'tokmon', title: 'Tokmon', version: '1' },
      capabilities: { experimentalApi: true },
    }, options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS)
    const initError = rpcError(init)
    if (initError) {
      timedOut = /timed out/.test(initError.message)
      return { ok: false, reason: 'failed', ...initError }
    }
    initialized = true
    send({ method: 'initialized' })

    const accountReply = await request('account/read', {}, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    const account = objectResult(accountReply)
    // API-key and signed-out installs have no ChatGPT allowance to read.
    if (account && !account.account && account.requiresOpenaiAuth === true) {
      return { ok: false, reason: 'unauthenticated', message: 'Codex is not signed in' }
    }

    const reply = await request('account/rateLimits/read', null, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    const error = rpcError(reply)
    if (error) {
      timedOut = /timed out/.test(error.message)
      const unauthenticated = /auth/i.test(error.message) && error.code !== undefined
      return { ok: false, reason: unauthenticated ? 'unauthenticated' : 'failed', ...error }
    }
    const rateLimits = objectResult(reply)
    if (!rateLimits) return { ok: false, reason: 'failed', message: 'Codex CLI returned no usage' }
    const accountInfo = account?.account
    return {
      ok: true,
      rateLimits,
      account: accountInfo && typeof accountInfo === 'object' ? accountInfo as Record<string, unknown> : null,
    }
  } finally {
    finished = true
    stop(child, timedOut ? 0 : options.exitGraceMs ?? EXIT_GRACE_MS)
  }
}

function objectResult(message: Record<string, unknown>): Record<string, any> | null {
  const result = message.result
  return result && typeof result === 'object' && !Array.isArray(result) ? result as Record<string, any> : null
}

function rpcError(message: Record<string, unknown>): { message: string; code?: number } | null {
  const error = message.error as { message?: unknown; code?: unknown } | undefined
  if (!error) return null
  return {
    message: typeof error.message === 'string' && error.message ? error.message.slice(0, 200) : 'Codex CLI request failed',
    ...(typeof error.code === 'number' ? { code: error.code } : {}),
  }
}

/**
 * On Windows the direct child may be the cmd.exe wrapping the npm shim; killing
 * it alone would leave codex running, so the whole tree goes.
 */
function killTree(child: ReturnType<typeof spawn>): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => {})
    return
  }
  child.kill()
}

function stop(child: ReturnType<typeof spawn>, graceMs: number): void {
  try { child.stdin?.end() } catch {}
  if (child.exitCode !== null || child.signalCode !== null) return
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) killTree(child)
  }, graceMs)
  timer.unref?.()
  child.once('exit', () => clearTimeout(timer))
}
