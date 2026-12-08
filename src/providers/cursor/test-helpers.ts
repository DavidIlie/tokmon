import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { cursorAgentAuthFile, cursorStateDb } from './auth'

/** An unsigned JWT-shaped token; only the payload matters to Tokmon. */
export function fakeJwt(payload: Record<string, unknown>): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url')
  return `${enc({ alg: 'none', typ: 'JWT' })}.${enc(payload)}.sig`
}

export async function writeStateDb(home: string, items: Record<string, string>): Promise<boolean> {
  let DatabaseSync: any
  try {
    DatabaseSync = (await import('node:sqlite')).DatabaseSync
  } catch {
    return false
  }
  const path = cursorStateDb(home)
  await mkdir(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    db.exec('CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)')
    const insert = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)')
    for (const [k, v] of Object.entries(items)) insert.run(k, v)
  } finally {
    db.close()
  }
  return true
}

export async function writeAgentAuth(home: string, accessToken: string): Promise<void> {
  const path = cursorAgentAuthFile(home)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ accessToken, refreshToken: 'refresh-not-used' }))
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
