import { existsSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { Metric } from '../types'
import {
  envValue,
  resolveBinary,
  runBounded,
  type ProcessResult,
  type ProcessRunner,
} from '../_shared/binary'
import { antigravityAcpTokenPaths, antigravityCliDir } from './paths'
import { parseUsageReport, quotaGroupsToMetrics } from './quota'

export { runBounded, type ProcessResult, type ProcessRunner }

/** The first agy release with the `usage` subcommand (2026-12-02). */
export const AGY_USAGE_MIN_VERSION = '1.5.22'
export const AGY_UPDATE_MESSAGE = `Update agy to ${AGY_USAGE_MIN_VERSION}+ (run: agy update)`
export const AGY_SIGN_IN_MESSAGE = 'Not signed in — run agy to sign in'

const USAGE_TIMEOUT_MS = 30_000
// `agy usage` boots the CLI runtime; one read per minute per home is plenty
// even when several clients ask at once.
const RESULT_TTL_MS = 60_000

// Variables that would switch agy away from the user's saved Google sign-in
// (API key / ADC / Vertex) or confuse a child spawned from Electron. Mirrors
// the keys t3code removes before running `agy usage`.
const REMOVED_ENV_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ADC_AUTH',
  'GEMINI_HOME',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
])

/**
 * Locates the official `agy` CLI without a shell: `ANTIGRAVITY_CLI_PATH`
 * (same override CodexBar honours), then PATH, then the locations the
 * official installers use. Never resolves `antigravity`, which is the IDE
 * launcher and would open a window.
 */
export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const windows = process.platform === 'win32'
  const profile = windows ? (envValue(env, 'USERPROFILE') ?? home) : (envValue(env, 'HOME') ?? home)
  const wellKnownPaths = windows
    ? [
      join(envValue(env, 'LOCALAPPDATA') ?? join(profile, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe'),
      join(profile, '.local', 'bin', 'agy.exe'),
    ]
    : [
      join(profile, '.local', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      ...(process.platform === 'darwin'
        ? ['/Applications/Gemini.app/Contents/Helpers/agy', join(profile, 'Applications', 'Gemini.app', 'Contents', 'Helpers', 'agy')]
        : []),
    ]
  return resolveBinary({
    names: ['agy'],
    envOverride: 'ANTIGRAVITY_CLI_PATH',
    wellKnownPaths,
    windowsExts: ['.exe'],
    env,
    home,
  })
}

/** Bundled Python in agy may look for CA certificates at paths absent on this distro. */
function linuxCaBundle(env: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== 'linux') return undefined
  for (const candidate of [
    env.NIX_SSL_CERT_FILE,
    '/etc/ssl/certs/ca-bundle.crt',
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/pki/tls/certs/ca-bundle.crt',
    '/etc/ssl/cert.pem',
  ]) {
    if (candidate && isAbsolute(candidate) && existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * The user's own environment, minus auth-mode overrides. A configured account
 * with its own home points HOME there and keeps agy on that home's token file
 * (the 1.5 CLI otherwise shares one OS keyring entry across homes).
 */
export function agyUsageEnvironment(base: NodeJS.ProcessEnv, homeDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(base)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value
  }
  const ca = linuxCaBundle(base)
  if (ca && base.SSL_CERT_FILE === undefined && base.SSL_CERT_DIR === undefined) env.SSL_CERT_FILE = ca
  // A background read must never self-update the user's binary.
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
  if (homeDir) {
    env.HOME = homeDir
    env.USERPROFILE = homeDir
    env.SSH_CONNECTION = base.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0'
    env.AGY_ACP_FORCE_FILE_STORAGE = '1'
  }
  return env
}

export type AgyQuotaResult =
  | { kind: 'ok'; metrics: Metric[] }
  /** agy is not installed or has never been run for this home. */
  | { kind: 'absent' }
  | { kind: 'error'; error: string }

/** Classifies a failed `agy usage` run into a fixed message; raw stderr is never surfaced. */
export function classifyAgyFailure(result: ProcessResult): string {
  if (result.spawnError) return 'Could not run agy'
  if (result.timedOut) return 'agy usage timed out'
  const output = `${result.stderr}\n${result.stdout}`
  if (/please sign in|not signed in|sign in to view|login required/i.test(output)) return AGY_SIGN_IN_MESSAGE
  if (/unexpected argument ["']?usage|unknown (sub)?command ["']?usage|unrecognized (sub)?command/i.test(output)) return AGY_UPDATE_MESSAGE
  if (/api key/i.test(output)) return 'agy usage is unavailable with a Gemini API key sign-in'
  return 'agy usage failed'
}

export function agyOutputToResult(result: ProcessResult): AgyQuotaResult {
  if (result.code !== 0 || result.timedOut || result.spawnError) return { kind: 'error', error: classifyAgyFailure(result) }
  const parsed = parseUsageReport(result.stdout)
  if (!parsed.ok) {
    // Some builds exit 0 while printing a sign-in prompt or error message.
    if (/please sign in|not signed in|sign in to view|login required/i.test(`${result.stderr}\n${result.stdout}`)) {
      return { kind: 'error', error: AGY_SIGN_IN_MESSAGE }
    }
    return { kind: 'error', error: parsed.reason === 'empty' ? 'agy reported no quota' : 'Unexpected agy usage output' }
  }
  const metrics = quotaGroupsToMetrics(parsed.groups)
  return metrics.length > 0 ? { kind: 'ok', metrics } : { kind: 'error', error: 'agy reported no quota' }
}

const cache = new Map<string, { at: number; result: Promise<AgyQuotaResult> }>()

/** Test hook: forget memoized reads. */
export function __resetAgyCacheForTest(): void {
  cache.clear()
}

export interface AgyQuotaOptions {
  env?: NodeJS.ProcessEnv
  runner?: ProcessRunner
  binary?: string | null
  now?: () => number
}

/**
 * Stages a read-only copy of an ACP profile's `antigravity-oauth-token` into a
 * private temporary HOME (0o700 dir, 0o600 token), runs `agy usage --json`, and
 * removes the temporary directory unconditionally. Never mutates the live profile.
 */
async function readAgyQuotaWithStagedToken(
  binary: string,
  tokenPath: string,
  env: NodeJS.ProcessEnv,
  runner: ProcessRunner,
): Promise<AgyQuotaResult> {
  const stageHome = await mkdtemp(join(tmpdir(), 'tokmon-agy-'))
  try {
    await chmod(stageHome, 0o700).catch(() => {})
    const cliDir = join(stageHome, '.gemini', 'antigravity-cli')
    await mkdir(cliDir, { recursive: true, mode: 0o700 })
    const stagedToken = join(cliDir, 'antigravity-oauth-token')
    await copyFile(tokenPath, stagedToken)
    await chmod(stagedToken, 0o600).catch(() => {})
    const res = await runner(binary, ['usage', '--json'], {
      env: agyUsageEnvironment(env, stageHome),
      cwd: stageHome,
      timeoutMs: USAGE_TIMEOUT_MS,
    })
    return agyOutputToResult(res)
  } catch {
    return { kind: 'error', error: 'Could not run agy' }
  } finally {
    await rm(stageHome, { recursive: true, force: true }).catch(() => {})
  }
}

/** Reads quota through the official `agy usage --json` (agy 1.5.22+). */
export async function readAgyQuota(homeDir?: string, options: AgyQuotaOptions = {}): Promise<AgyQuotaResult> {
  const env = options.env ?? process.env
  const binary = options.binary === undefined ? resolveAgyBinary(env) : options.binary
  if (!binary) return { kind: 'absent' }
  const hasCliDir = existsSync(antigravityCliDir(homeDir))
  const acpTokens = await antigravityAcpTokenPaths(homeDir, env)
  if (!hasCliDir && acpTokens.length === 0) return { kind: 'absent' }

  const now = options.now?.() ?? Date.now()
  const key = `${binary}\0${homeDir ?? ''}\0${hasCliDir ? '1' : '0'}\0${acpTokens[0] ?? ''}`
  const cached = cache.get(key)
  if (cached && now - cached.at < RESULT_TTL_MS) return cached.result

  const runner = options.runner ?? runBounded
  const run = async (): Promise<AgyQuotaResult> => {
    let primary: AgyQuotaResult = { kind: 'absent' }
    if (hasCliDir) {
      primary = await runner(binary, ['usage', '--json'], {
        env: agyUsageEnvironment(env, homeDir),
        cwd: homeDir ?? homedir(),
        timeoutMs: USAGE_TIMEOUT_MS,
      }).then(agyOutputToResult, (): AgyQuotaResult => ({ kind: 'error', error: 'Could not run agy' }))
      if (primary.kind === 'ok') return primary
    }

    // If the standalone CLI isn't signed in (or absent), try discovered ACP
    // profile tokens (e.g. T3 Code's managed `antigravity-acp` profiles).
    if (acpTokens.length > 0 && (primary.kind === 'absent' || primary.error === AGY_SIGN_IN_MESSAGE)) {
      for (const tokenPath of acpTokens) {
        const bridged = await readAgyQuotaWithStagedToken(binary, tokenPath, env, runner)
        if (bridged.kind === 'ok') return bridged
        if (primary.kind === 'absent') primary = bridged
      }
    }
    return primary
  }

  const result = run()
  cache.set(key, { at: now, result })
  return result
}
