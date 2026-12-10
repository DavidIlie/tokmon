import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

/** Case-insensitive environment lookup on Windows, exact on POSIX. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== 'win32') return env[name]?.trim() || undefined
  const upper = name.toUpperCase()
  const key = Object.keys(env).reverse().find(k => k.toUpperCase() === upper)
  return key === undefined ? undefined : env[key]?.trim() || undefined
}

/** True only when `path` is an existing regular file executable by this user. */
export function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Standard directories to check beyond PATH (GUI desktop apps often inherit a minimal PATH). */
export function defaultSearchDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  const windows = process.platform === 'win32'
  const profile = windows ? (envValue(env, 'USERPROFILE') ?? home) : (envValue(env, 'HOME') ?? home)
  const fromPath = (envValue(env, 'PATH') ?? '')
    .split(delimiter)
    .map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(dir => dir.length > 0 && isAbsolute(dir))
  const extra = windows
    ? [
      join(envValue(env, 'APPDATA') ?? join(profile, 'AppData', 'Roaming'), 'npm'),
      join(envValue(env, 'LOCALAPPDATA') ?? join(profile, 'AppData', 'Local'), 'pnpm'),
      join(profile, 'scoop', 'shims'),
      join(profile, '.local', 'bin'),
    ]
    : [
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      '/opt/local/bin',
      join(profile, '.local', 'bin'),
      join(profile, 'bin'),
      join(profile, '.npm-global', 'bin'),
      join(profile, '.bun', 'bin'),
      join(profile, '.local', 'share', 'pnpm'),
    ]
  return [...new Set([...fromPath, ...extra])]
}

export interface ResolveBinaryOptions {
  /** Base executable names (e.g. `['codex']` or `['cursor', 'cursor-agent']`). */
  names: readonly string[]
  /** Optional environment variable holding an explicit absolute path to the binary. */
  envOverride?: string
  /** Extra absolute directories or full executable paths checked after PATH. */
  wellKnownDirs?: readonly string[]
  /** Extra full executable file paths checked after PATH + wellKnownDirs. */
  wellKnownPaths?: readonly string[]
  /** Windows extensions to try when a name has no extension (defaults to PATHEXT / .exe,.cmd,.bat,.com). */
  windowsExts?: readonly string[]
  env?: NodeJS.ProcessEnv
  home?: string
}

/**
 * Resolves an executable on PATH and well-known install directories without
 * spawning a shell. Rejects directories and relative env overrides.
 */
export function resolveBinary(options: ResolveBinaryOptions): string | null {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  if (options.envOverride) {
    const override = envValue(env, options.envOverride)
    if (override) return isAbsolute(override) && isExecutableFile(override) ? override : null
  }

  const windows = process.platform === 'win32'
  const exts = windows
    ? (options.windowsExts ?? (envValue(env, 'PATHEXT') ?? '.EXE;.CMD;.BAT;.COM').split(';').map(e => e.toLowerCase()).filter(Boolean))
    : ['']

  const pathDirs = (envValue(env, 'PATH') ?? '')
    .split(delimiter)
    .map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(dir => dir.length > 0 && isAbsolute(dir))
  const dirs = [...new Set([...pathDirs, ...(options.wellKnownDirs ?? []), ...defaultSearchDirs(env, home)])]

  const candidatesFor = (dir: string): string[] => {
    const out: string[] = []
    for (const name of options.names) {
      if (windows && /\.[a-z0-9]+$/i.test(name)) {
        out.push(join(dir, name))
      } else {
        for (const ext of exts) out.push(join(dir, name + ext))
      }
    }
    return out
  }

  for (const dir of dirs) {
    for (const candidate of candidatesFor(dir)) {
      if (isExecutableFile(candidate)) return candidate
    }
  }
  for (const path of options.wellKnownPaths ?? []) {
    if (path && isAbsolute(path) && isExecutableFile(path)) return path
  }
  return null
}

/**
 * `cmd.exe` invocation for a `.cmd`/`.bat` shim (npm installs on Windows).
 * `/s /c "<line>"` strips exactly the outer quotes and runs the rest verbatim,
 * so a binary under `C:\Users\Jane Doe\` stays one token. Quotes cannot be
 * escaped inside a cmd line, so any argument containing `"` is refused.
 */
export function windowsCmdInvocation(
  binary: string,
  args: readonly string[],
  comSpec = process.env.ComSpec || 'cmd.exe',
): { command: string; args: string[] } | null {
  if ([binary, ...args].some(part => part.includes('"'))) return null
  const quote = (part: string) => /[\s&|<>^()%!,;=]/.test(part) || part === '' ? `"${part}"` : part
  return { command: comSpec, args: ['/d', '/s', '/c', `"${[binary, ...args].map(quote).join(' ')}"`] }
}

/**
 * Prepares `{ command, args, verbatim }` for spawning `binary`, wrapping `.cmd`/`.bat`
 * shims via `cmd.exe` on Windows. Returns null if the shim path cannot be quoted safely.
 */
export function prepareSpawnInvocation(
  binary: string,
  args: readonly string[],
): { command: string; args: string[]; verbatim: boolean } | null {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    const wrapped = windowsCmdInvocation(binary, args)
    if (!wrapped) return null
    return { command: wrapped.command, args: wrapped.args, verbatim: true }
  }
  return { command: binary, args: [...args], verbatim: false }
}

/** Kills a child process, including its entire process tree on Windows (for cmd.exe shims). */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32' && child.pid !== undefined) {
    execFile('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true }, () => {})
    return
  }
  try { child.kill(signal) } catch {}
}

export interface ProcessResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError: boolean
}

export interface BoundedRunOptions {
  env: NodeJS.ProcessEnv
  cwd: string
  timeoutMs: number
  maxStdoutBytes?: number
  maxStderrBytes?: number
}

export type ProcessRunner = (command: string, args: string[], options: BoundedRunOptions) => Promise<ProcessResult>

const DEFAULT_MAX_STDOUT_BYTES = 256 * 1024
const DEFAULT_MAX_STDERR_BYTES = 16 * 1024

/** Runs an executable without a shell, stdin ignored, stdout/stderr bounded, killed on timeout. */
export const runBounded: ProcessRunner = (command, args, options) => new Promise(resolve => {
  const maxStdout = options.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
  const maxStderr = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES
  const invocation = prepareSpawnInvocation(command, args)
  if (!invocation) {
    resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: true })
    return
  }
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
  let child: ChildProcess
  try {
    child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      windowsVerbatimArguments: invocation.verbatim,
    })
  } catch {
    resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: true })
    return
  }
  const timer = setTimeout(() => {
    timedOut = true
    child.stdout?.destroy()
    child.stderr?.destroy()
    killProcessTree(child, 'SIGKILL')
    finish({ code: null, stdout, stderr, timedOut: true, spawnError: false })
  }, options.timeoutMs)
  timer.unref?.()
  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutBytes += chunk.length
    if (stdoutBytes > maxStdout) {
      child.stdout?.destroy()
      child.stderr?.destroy()
      killProcessTree(child, 'SIGKILL')
      finish({ code: null, stdout, stderr, timedOut, spawnError: false })
      return
    }
    stdout += chunk.toString('utf8')
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBytes >= maxStderr) return
    stderrBytes += chunk.length
    stderr += chunk.toString('utf8').slice(0, maxStderr)
  })
  child.on('error', () => finish({ code: null, stdout, stderr, timedOut, spawnError: true }))
  child.on('close', code => finish({ code, stdout, stderr, timedOut, spawnError: false }))
})

/**
 * Simple TTL + failure-backoff cache for expensive CLI / ACP probes so repeated
 * polling or multiple clients never thrash subprocesses.
 */
export class ProbeCache<T> {
  private readonly entries = new Map<string, { until: number; promise: Promise<T> }>()

  constructor(
    private readonly okTtlMs: number,
    private readonly failTtlMs: number,
    private readonly isOk: (value: T) => boolean,
    private readonly maxEntries = 64,
  ) {}

  get(key: string, load: () => Promise<T>, now = Date.now()): Promise<T> {
    const hit = this.entries.get(key)
    if (hit && now < hit.until) return hit.promise
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    const record = { until: now + this.okTtlMs, promise: load() }
    record.promise = record.promise.then(value => {
      record.until = now + (this.isOk(value) ? this.okTtlMs : this.failTtlMs)
      return value
    })
    this.entries.set(key, record)
    return record.promise
  }

  clear(): void {
    this.entries.clear()
  }
}
