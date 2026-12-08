import { execFile as execFileCb } from 'node:child_process'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)

export type SqliteStatus = 'ok' | 'missing' | 'locked' | 'old' | 'error'
export interface SqliteResult { status: SqliteStatus; rows: Record<string, unknown>[] }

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

function classify(msg: string): SqliteStatus {
  if (/database is (locked|busy)|SQLITE_(BUSY|LOCKED)|EBUSY|sharing violation|resource busy|readonly/i.test(msg)) return 'locked'
  if (/unable to open|no such file|cannot open|ENOENT/i.test(msg)) return 'missing'
  if (/no such (function|table|column)|unknown option/i.test(msg)) return 'old'
  return 'error'
}

function runNative(DB: any, target: string | URL, sql: string, params: (string | number)[]): SqliteResult {
  let handle: any
  try {
    try {
      handle = new DB(target, { readOnly: true, timeout: 1500 })
    } catch (e) {
      if (!(e instanceof TypeError)) throw e
      handle = new DB(target, { readOnly: true })
    }
    const rows = handle.prepare(sql).all(...params) as Record<string, unknown>[]
    return { status: 'ok', rows }
  } catch (e) {
    return { status: classify(String((e as Error)?.message ?? e)), rows: [] }
  } finally {
    try { handle?.close() } catch {}
  }
}

function existsSyncSafe(path: string): boolean {
  try { accessSync(path, constants.F_OK); return true } catch { return false }
}

export async function runSqlite(db: string, sql: string, params: (string | number)[] = []): Promise<SqliteResult> {
  const DB = await getNativeDb()
  if (DB) {
    const first = runNative(DB, db, sql, params)
    // An idle WAL database keeps WAL mode in its header after both sidecars are
    // gone, and a read-only open then cannot recreate -shm. Immutable mode reads
    // the main file without creating sidecars; it is only safe while no WAL
    // exists, since it would otherwise ignore uncheckpointed state (CodexBar).
    if (first.status === 'missing' && existsSyncSafe(db) && !existsSyncSafe(`${db}-wal`) && !existsSyncSafe(`${db}-shm`)) {
      try {
        const uri = pathToFileURL(db)
        uri.searchParams.set('immutable', '1')
        const retry = runNative(DB, uri, sql, params)
        if (retry.status === 'ok') return retry
      } catch {
      }
    }
    return first
  }
  return runSqliteCli(db, sql, params)
}

function isExec(p: string): boolean {
  try {
    accessSync(p, process.platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function resolveSqliteCli(): string | null {
  const names = process.platform === 'win32' ? ['sqlite3.exe', 'sqlite3.cmd', 'sqlite3.bat'] : ['sqlite3']
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const path = join(dir, name)
      if (isExec(path)) return path
    }
  }
  return null
}

function inlineParams(sql: string, params: (string | number)[]): string {
  let i = 0
  return sql.replace(/\?/g, () => {
    const p = params[i++]
    return typeof p === 'number' ? String(p) : `'${String(p).replace(/'/g, "''")}'`
  })
}

async function runSqliteCli(db: string, sql: string, params: (string | number)[]): Promise<SqliteResult> {
  const sqlite = resolveSqliteCli()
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

export function sqliteStatusMessage(status: SqliteStatus): string {
  switch (status) {
    case 'missing': return 'Cursor data not found — open Cursor'
    case 'old': return 'Cursor DB unreadable'
    case 'locked': return 'Cursor DB busy — retrying next poll'
    default: return 'Cursor data unavailable'
  }
}
