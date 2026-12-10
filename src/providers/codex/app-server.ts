import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveBinary, windowsCmdInvocation } from '../_shared/binary'
import { openStdioJsonRpc } from '../_shared/stdio-jsonrpc'

// The official Codex CLI answers `account/rateLimits/read` over its app-server
// JSON-RPC protocol (newline-delimited JSON on stdio) with the same snapshot
// its /status screen shows. Asking the CLI is preferred over calling the usage
// endpoint ourselves: the CLI owns its login, refreshes its own tokens under
// its own lock, and honours the user's config (chatgpt_base_url, keyring
// credential storage, workspace routing). t3code and CodexBar read limits the
// same way.

export { windowsCmdInvocation }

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

/** Finds `codex` via `CODEX_BIN`, PATH, then well-known install directories. No shell is spawned. */
export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  return resolveBinary({
    names: ['codex'],
    envOverride: 'CODEX_BIN',
    wellKnownDirs: process.platform === 'win32'
      ? [join(home, 'AppData', 'Roaming', 'npm'), join(home, '.local', 'bin')]
      : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', join(home, '.npm-global', 'bin'), join(home, '.bun', 'bin')],
    windowsExts: ['.exe', '.cmd'],
    env,
    home,
  })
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

function objectResult(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
}

function isUnauthenticatedError(message: string, code: number | undefined): boolean {
  if (code === undefined) return false
  return /\b(?:unauthenticated|unauthorized|not\s+(?:signed|logged)\s+in|auth(?:entication)?\s+(?:required|failed|missing|expired)|login\s+required)\b/i.test(message)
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

  let initialized = false
  let finished = false
  const opened = openStdioJsonRpc({
    binary,
    args,
    env,
    label: 'Codex CLI',
    // Codex app-server speaks JSON-RPC without requiring the `"jsonrpc":"2.0"` field.
    jsonrpc2: false,
    maxLineBytes: MAX_LINE_BYTES,
    deadline: options.deadline,
    onMissing: () => {
      if (options.binary === undefined) missingUntil = Date.now() + MISSING_RETRY_MS
    },
    onExit: (why) => {
      if (!initialized && !finished) rememberFailure(why)
    },
  })
  if (!opened.ok) {
    rememberFailure(opened.message)
    return { ok: false, reason: 'failed', message: opened.message }
  }

  const rpc = opened.client
  let timedOut = false
  try {
    const init = await rpc.request('initialize', {
      clientInfo: { name: 'tokmon', title: 'Tokmon', version: '1' },
      capabilities: { experimentalApi: true },
    }, options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS)
    if (!init.ok) {
      timedOut = !!init.timedOut
      return {
        ok: false,
        reason: 'failed',
        message: init.error.message,
        ...(init.error.code !== undefined ? { code: init.error.code } : {}),
      }
    }
    initialized = true
    rpc.notify('initialized')

    const accountReply = await rpc.request('account/read', {}, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    const account = accountReply.ok ? objectResult(accountReply.result) : null
    // API-key and signed-out installs have no ChatGPT allowance to read.
    if (account && !account.account && account.requiresOpenaiAuth === true) {
      return { ok: false, reason: 'unauthenticated', message: 'Codex is not signed in' }
    }

    const reply = await rpc.request('account/rateLimits/read', null, options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS)
    if (!reply.ok) {
      timedOut = !!reply.timedOut
      const unauthenticated = isUnauthenticatedError(reply.error.message, reply.error.code)
      return {
        ok: false,
        reason: unauthenticated ? 'unauthenticated' : 'failed',
        message: reply.error.message,
        ...(reply.error.code !== undefined ? { code: reply.error.code } : {}),
      }
    }
    const rateLimits = objectResult(reply.result)
    if (!rateLimits) return { ok: false, reason: 'failed', message: 'Codex CLI returned no usage' }
    const accountInfo = account?.account
    return {
      ok: true,
      rateLimits,
      account: accountInfo && typeof accountInfo === 'object' ? accountInfo as Record<string, unknown> : null,
    }
  } finally {
    finished = true
    rpc.close(timedOut ? 0 : options.exitGraceMs ?? EXIT_GRACE_MS, { terminate: 'after-grace' })
  }
}
