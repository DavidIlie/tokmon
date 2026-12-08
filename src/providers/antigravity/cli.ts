import { spawn } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Metric } from '../types'
import { antigravityCliDir } from './paths'
import { parseUsageReport, quotaGroupsToMetrics } from './quota'

/** The first agy release with the `usage` subcommand (2026-12-02). */
export const AGY_USAGE_MIN_VERSION = '1.5.22'
export const AGY_UPDATE_MESSAGE = `Update agy to ${AGY_USAGE_MIN_VERSION}+ (run: agy update)`
export const AGY_SIGN_IN_MESSAGE = 'Not signed in — run agy to sign in'

const USAGE_TIMEOUT_MS = 30_000
const MAX_STDOUT_BYTES = 256 * 1024
const MAX_STDERR_BYTES = 16 * 1024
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

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return env[name]?.trim() || undefined
  // Windows environment keys are case-insensitive.
  const key = Object.keys(env).reverse().find(k => k.toUpperCase() === name)
  return key === undefined ? undefined : env[key]?.trim() || undefined
}

/**
 * Locates the official `agy` CLI without a shell: `ANTIGRAVITY_CLI_PATH`
 * (same override CodexBar honours), then PATH, then the locations the
 * official installers use. Never resolves `antigravity`, which is the IDE
 * launcher and would open a window.
 */
export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const override = envValue(env, 'ANTIGRAVITY_CLI_PATH')
  if (override) return isAbsolute(override) && isExecutableFile(override) ? override : null
  const windows = process.platform === 'win32'
  const names = windows ? ['agy.exe'] : ['agy']
  for (const dir of (envValue(env, 'PATH') ?? '').split(delimiter)) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1')
    if (!clean || !isAbsolute(clean)) continue
    for (const name of names) {
      const candidate = join(clean, name)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  const profile = windows ? (envValue(env, 'USERPROFILE') ?? home) : (envValue(env, 'HOME') ?? home)
  const wellKnown = windows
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
  return wellKnown.find(isExecutableFile) ?? null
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

export interface ProcessResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError: boolean
}

export type ProcessRunner = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string; timeoutMs: number }) => Promise<ProcessResult>

/** Runs without a shell, stdin ignored, output bounded, killed on timeout. */
export const runBounded: ProcessRunner = (command, args, options) => new Promise(resolve => {
  let stdout = ''
  let stderr = ''
  let stdoutBytes = 0
  let stderrBytes = 0
  let timedOut = false
  let settled = false
  const finish = (result: ProcessResult) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    resolve(result)
  }
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })
  } catch {
    resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: true })
    return
  }
  const timer = setTimeout(() => {
    timedOut = true
    child.kill('SIGKILL')
  }, options.timeoutMs)
  timer.unref?.()
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length
    if (stdoutBytes > MAX_STDOUT_BYTES) { child.kill('SIGKILL'); return }
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBytes >= MAX_STDERR_BYTES) return
    stderrBytes += chunk.length
    stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES)
  })
  child.on('error', () => finish({ code: null, stdout, stderr, timedOut, spawnError: true }))
  child.on('close', code => finish({ code, stdout, stderr, timedOut, spawnError: false }))
})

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

/** Reads quota through the official `agy usage --json` (agy 1.5.22+). */
export async function readAgyQuota(homeDir?: string, options: AgyQuotaOptions = {}): Promise<AgyQuotaResult> {
  const env = options.env ?? process.env
  const binary = options.binary === undefined ? resolveAgyBinary(env) : options.binary
  if (!binary) return { kind: 'absent' }
  // agy creates this directory on first run; without it there is no sign-in to read.
  if (!existsSync(antigravityCliDir(homeDir))) return { kind: 'absent' }
  const now = options.now?.() ?? Date.now()
  const key = `${binary}\0${homeDir ?? ''}`
  const cached = cache.get(key)
  if (cached && now - cached.at < RESULT_TTL_MS) return cached.result
  const result = (options.runner ?? runBounded)(binary, ['usage', '--json'], {
    env: agyUsageEnvironment(env, homeDir),
    cwd: homeDir ?? homedir(),
    timeoutMs: USAGE_TIMEOUT_MS,
  }).then(agyOutputToResult, (): AgyQuotaResult => ({ kind: 'error', error: 'Could not run agy' }))
  cache.set(key, { at: now, result })
  return result
}
