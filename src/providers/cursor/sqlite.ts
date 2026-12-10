export { runSqlite, runSqliteSnapshot, hasNativeSqlite, type SqliteResult, type SqliteStatus } from '../_shared/sqlite'
import type { SqliteStatus } from '../_shared/sqlite'

export function sqliteStatusMessage(status: SqliteStatus): string {
  switch (status) {
    case 'missing': return 'Cursor data not found — open Cursor'
    case 'old': return 'Cursor DB unreadable'
    case 'locked': return 'Cursor DB busy — retrying next poll'
    default: return 'Cursor data unavailable'
  }
}
