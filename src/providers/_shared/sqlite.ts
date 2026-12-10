import { execFile as execFileCb } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolveBinary } from './binary'

const execFile = promisify(execFileCb)

export type SqliteStatus = 'ok' | 'missing' | 'locked' | 'old' | 'error'
export interface SqliteResult { status: SqliteStatus; rows: Record<string, unknown>[] }
export type SqliteQueryFn = (sql: string, params?: (string | number)[]) => Promise<SqliteResult>

let nativeDb: unknown
async function getNativeDb(): Promise<any> {
  if (nativeDb !== undefined) return nativeDb
  try {
    nativeDb = (await import('node:sqlite')).DatabaseSync
  } catch {
    nativeDb = null
  }
  return nativeDb
}

export async function hasNativeSqlite(): Promise<boolean> {
  return (await getNativeDb()) !== null
}

function classify(msg: string): SqliteStatus {
  if (/database is (locked|busy)|SQLITE_(BUSY|LOCKED)|EBUSY|sharing violation|resource busy|readonly/i.test(msg)) return 'locked'
  if (/unable to open|no such file|cannot open|ENOENT/i.test(msg)) return 'missing'
  if (/no such (function|table|column)|unknown option/i.test(msg)) return 'old'
  return 'error'
}

function existsSyncSafe(path: string): boolean {
  try { accessSync(path, constants.F_OK); return true } catch { return false }
}

function openNativeHandle(DB: any, target: string | URL): { ok: true; handle: any } | { ok: false; status: SqliteStatus } {
  try {
    try {
      return { ok: true, handle: new DB(target, { readOnly: true, timeout: 1500 }) }
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      return { ok: true, handle: new DB(target, { readOnly: true }) }
    }
  } catch (e) {
    return { ok: false, status: classify(String((e as Error)?.message ?? e)) }
  }
}

function canRetryImmutable(db: string, status: SqliteStatus): boolean {
  return (status === 'missing' || status === 'locked' || status === 'error')
    && existsSyncSafe(db)
    && !existsSyncSafe(`${db}-wal`)
    && !existsSyncSafe(`${db}-shm`)
}

function immutableUri(db: string): URL | null {
  try {
    const uri = pathToFileURL(db)
    uri.searchParams.set('immutable', '1')
    return uri
  } catch {
    return null
  }
}

function runNativeQuery(handle: any, sql: string, params: (string | number)[]): SqliteResult {
  try {
    const rows = handle.prepare(sql).all(...params) as Record<string, unknown>[]
    return { status: 'ok', rows }
  } catch (e) {
    return { status: classify(String((e as Error)?.message ?? e)), rows: [] }
  }
}

export async function runSqlite(db: string, sql: string, params: (string | number)[] = []): Promise<SqliteResult> {
  const DB = await getNativeDb()
  if (DB) {
    const runTarget = (target: string | URL): SqliteResult => {
      const opened = openNativeHandle(DB, target)
      if (!opened.ok) return { status: opened.status, rows: [] }
      try {
        return runNativeQuery(opened.handle, sql, params)
      } finally {
        try { opened.handle.close() } catch {}
      }
    }
    const first = runTarget(db)
    if (first.status !== 'ok' && canRetryImmutable(db, first.status)) {
      const uri = immutableUri(db)
      if (uri) {
        const retry = runTarget(uri)
        if (retry.status === 'ok') return retry
      }
    }
    return first
  }
  return runSqliteCli(db, sql, params)
}

/**
 * Runs a series of read-only queries against `db` on ONE SQLite connection inside
 * a `BEGIN` / `ROLLBACK` snapshot when native `node:sqlite` is available, so multi-table
 * reads (`gen_metadata` + `steps`) never observe a half-committed write. Retries with
 * `immutable=1` when an idle WAL database has no sidecars and fails on open or first read.
 */
export async function runSqliteSnapshot<T>(
  db: string,
  fn: (query: SqliteQueryFn) => Promise<T>,
  customRunner?: (db: string, sql: string, params?: (string | number)[]) => Promise<SqliteResult>,
): Promise<{ ok: true; value: T } | { ok: false; status: SqliteStatus }> {
  if (customRunner) {
    return { ok: true, value: await fn((sql, params = []) => customRunner(db, sql, params)) }
  }
  const DB = await getNativeDb()
  if (!DB) {
    return { ok: true, value: await fn((sql, params = []) => runSqliteCli(db, sql, params)) }
  }
  const attempt = async (target: string | URL): Promise<{ ok: true; value: T } | { ok: false; status: SqliteStatus }> => {
    const opened = openNativeHandle(DB, target)
    if (!opened.ok) return { ok: false, status: opened.status }
    let inTx = false
    try {
      try {
        opened.handle.exec('BEGIN')
        inTx = true
      } catch (e) {
        const status = classify(String((e as Error)?.message ?? e))
        if (status === 'locked') return { ok: false, status }
      }
      const value = await fn(async (sql, params = []) => runNativeQuery(opened.handle, sql, params))
      return { ok: true, value }
    } finally {
      if (inTx) {
        try { opened.handle.exec('ROLLBACK') } catch {}
      }
      try { opened.handle.close() } catch {}
    }
  }
  const first = await attempt(db)
  if (!first.ok && canRetryImmutable(db, first.status)) {
    const uri = immutableUri(db)
    if (uri) {
      const retry = await attempt(uri)
      if (retry.ok) return retry
    }
  }
  return first
}

function inlineParams(sql: string, params: (string | number)[]): string {
  let i = 0
  return sql.replace(/\?/g, () => {
    const p = params[i++]
    return typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`
  })
}

async function runSqliteCli(db: string, sql: string, params: (string | number)[]): Promise<SqliteResult> {
  const sqlite = resolveBinary({ names: ['sqlite3'] })
  if (!sqlite) return { status: 'missing', rows: [] }
  try {
    const { stdout } = await execFile(
      sqlite,
      ['-readonly', '-json', '-cmd', '.timeout 1500', db, inlineParams(sql, params)],
      { timeout: 10000, maxBuffer: 8 << 20 },
    )
    const text = stdout.trim()
    if (!text) return { status: 'ok', rows: [] }
    try {
      return { status: 'ok', rows: JSON.parse(text) }
    } catch {
      return { status: 'error', rows: [] }
    }
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string }
    if (err?.code === 'ENOENT') return { status: 'missing', rows: [] }
    return { status: classify(String(err?.stderr ?? err?.message ?? '')), rows: [] }
  }
}
