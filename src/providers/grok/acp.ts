import { homedir } from 'node:os'
import { join } from 'node:path'
import { ACP_METHOD_NOT_FOUND, callAcpMethod } from '../_shared/acp'
import { ProbeCache, resolveBinary } from '../_shared/binary'

// The official Grok CLI exposes billing to editors over ACP: `grok agent stdio` speaks
// newline-delimited JSON-RPC 2.0 and answers the `_x.ai/billing` extension method with the
// same credits payload its /usage screen shows. Asking the CLI is preferred over calling the
// billing endpoint ourselves: the CLI owns (and refreshes) its own login.

export { ACP_METHOD_NOT_FOUND }

const INITIALIZE_TIMEOUT_MS = 4_000
const REQUEST_TIMEOUT_MS = 3_000
const MAX_LINE_BYTES = 1 << 20
// Cache successful probes for 60s and failures/missing binaries for 2m so repeated
// polls across multiple clients never thrash `grok agent stdio`.
const OK_TTL_MS = 60_000
const FAIL_TTL_MS = 2 * 60_000

export type GrokAcpResult =
  | { ok: true; result: Record<string, unknown> }
  | { ok: false; reason: 'missing' | 'failed'; message: string; code?: number }

const probeCache = new ProbeCache<GrokAcpResult>(OK_TTL_MS, FAIL_TTL_MS, res => res.ok)

/** Test hook: clear memoized ACP probe results. */
export function resetGrokAcpCacheForTests(): void {
  probeCache.clear()
}

/** Finds `grok` on PATH, then the installer's well-known locations. No shell is spawned. */
export function resolveGrokBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  return resolveBinary({
    names: ['grok'],
    envOverride: 'GROK_BIN',
    wellKnownDirs: [join(home, '.grok', 'bin'), join(home, '.local', 'bin')],
    windowsExts: ['.exe'],
    env,
    home,
  })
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
  bypassCache?: boolean
} = {}): Promise<GrokAcpResult> {
  const binary = options.binary === undefined ? resolveGrokBinary() : options.binary
  if (!binary) return { ok: false, reason: 'missing', message: 'Grok CLI not found' }

  const run = async (): Promise<GrokAcpResult> => {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (options.grokHome) env.GROK_HOME = options.grokHome
    const reply = await callAcpMethod({
      binary,
      args: ['agent', 'stdio'],
      env,
      label: 'Grok CLI',
      // Grok's ACP server historically expects string protocolVersion '1'.
      protocolVersion: '1',
      method: '_x.ai/billing',
      params: {},
      initializeTimeoutMs: options.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
      maxLineBytes: MAX_LINE_BYTES,
    })
    if (!reply.ok) {
      return {
        ok: false,
        reason: 'failed',
        message: reply.message,
        ...(reply.code !== undefined ? { code: reply.code } : {}),
      }
    }
    return { ok: true, result: reply.result }
  }

  // Explicit binary injections (tests) bypass the global probe cache so each test runs fresh.
  if (options.binary !== undefined || options.bypassCache) return run()
  return probeCache.get(`${binary}\0${options.grokHome ?? ''}`, run)
}
