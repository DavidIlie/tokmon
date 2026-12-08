import assert from 'node:assert/strict'
import { createCipheriv, pbkdf2Sync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  cursorAgentAuthFile,
  cursorUserId,
  decodeStoredValue,
  decryptSafeStorageToken,
  detectCursor,
  resetSafeStorageKeyForTests,
  resolveCursorCredential,
} from './auth'
import { fakeJwt, writeAgentAuth, writeStateDb } from './test-helpers'

test('Electron safeStorage tokens (cursor-safe-storage:v1:) decrypt with the Cursor Safe Storage key', async () => {
  resetSafeStorageKeyForTests()
  const key = pbkdf2Sync('keychain-password', 'saltysalt', 1003, 16, 'sha1')
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  const body = Buffer.concat([Buffer.from('v10'), cipher.update('plain.jwt.token'), cipher.final()])
  const stored = `cursor-safe-storage:v1:${body.toString('base64')}`
  let lookups = 0
  const read = async (service: string) => { lookups++; assert.equal(service, 'Cursor Safe Storage'); return 'keychain-password' }
  assert.equal(await decryptSafeStorageToken(stored, read), 'plain.jwt.token')
  assert.equal(await decryptSafeStorageToken(stored, read), 'plain.jwt.token')
  assert.equal(lookups, 1)
  assert.equal(await decryptSafeStorageToken('plain', read), 'plain')
  resetSafeStorageKeyForTests()
  assert.equal(await decryptSafeStorageToken(stored, async () => null), null)
  resetSafeStorageKeyForTests()
})

test('SQLite BLOB values written as UTF-16LE decode to text', () => {
  assert.equal(decodeStoredValue(new Uint8Array(Buffer.from('abc.def', 'utf16le'))), 'abc.def')
  assert.equal(decodeStoredValue(new Uint8Array(Buffer.from('abc.def', 'utf8'))), 'abc.def')
  assert.equal(decodeStoredValue('text'), 'text')
  assert.equal(decodeStoredValue(42), null)
})

test('cursor-agent auth file follows the CLI path rules per platform', () => {
  assert.equal(cursorAgentAuthFile('/h', 'linux'), join('/h', '.config', 'cursor', 'auth.json'))
  assert.equal(cursorAgentAuthFile('/h', 'darwin'), join('/h', '.cursor', 'auth.json'))
  assert.equal(cursorAgentAuthFile('/h', 'win32'), join('/h', 'AppData', 'Roaming', 'Cursor', 'auth.json'))
})

test('user id is the last segment of the JWT subject', () => {
  assert.equal(cursorUserId('auth0|user_01ABC'), 'user_01ABC')
  assert.equal(cursorUserId('user_01ABC'), 'user_01ABC')
  assert.equal(cursorUserId('auth0|bad id'), null)
  assert.equal(cursorUserId(null), null)
})

test('an expired IDE token yields to a fresh cursor-agent token; nothing is refreshed', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-auth-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const now = Date.now()
  const stale = fakeJwt({ sub: 'auth0|user_a', exp: Math.floor(now / 1000) - 10 })
  const fresh = fakeJwt({ sub: 'auth0|user_a', exp: Math.floor(now / 1000) + 3600 })
  if (!await writeStateDb(home, { 'cursorAuth/accessToken': JSON.stringify(stale) })) return t.skip('node:sqlite unavailable')
  await writeAgentAuth(home, fresh)
  const r = await resolveCursorCredential(home, now)
  assert.equal(r.kind, 'ok')
  assert.equal(r.kind === 'ok' && r.credential.source, 'cli')
  assert.equal(r.kind === 'ok' && r.credential.token, fresh)
})

test('detect accepts either the IDE database or a cursor-agent login', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-detect-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  assert.equal(await detectCursor(home), false)
  await writeAgentAuth(home, fakeJwt({ sub: 'x' }))
  assert.equal(await detectCursor(home), true)
  const missing = await resolveCursorCredential(join(home, 'nope'))
  assert.equal(missing.kind, 'missing')
})

test('keychain reads: denial is remembered, a timeout is retried, concurrent callers share one prompt', async () => {
  const key = pbkdf2Sync('pw', 'saltysalt', 1003, 16, 'sha1')
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20))
  const stored = `cursor-safe-storage:v1:${Buffer.concat([Buffer.from('v10'), cipher.update('tok'), cipher.final()]).toString('base64')}`

  resetSafeStorageKeyForTests()
  let denied = 0
  const deny = async () => { denied++; return { kind: 'absent' } as const }
  assert.equal(await decryptSafeStorageToken(stored, deny), null)
  assert.equal(await decryptSafeStorageToken(stored, deny), null)
  assert.equal(denied, 1)

  resetSafeStorageKeyForTests()
  let attempts = 0
  const flaky = async () => { attempts++; return attempts === 1 ? { kind: 'transient' } as const : 'pw' }
  assert.equal(await decryptSafeStorageToken(stored, flaky), null)
  assert.equal(await decryptSafeStorageToken(stored, flaky), 'tok')
  assert.equal(attempts, 2)

  resetSafeStorageKeyForTests()
  let prompts = 0
  let answer!: (pw: string) => void
  const slow = () => { prompts++; return new Promise<string>(resolve => { answer = resolve }) }
  const both = Promise.all([decryptSafeStorageToken(stored, slow), decryptSafeStorageToken(stored, slow)])
  await new Promise(resolve => setImmediate(resolve))
  answer('pw')
  assert.deepEqual(await both, ['tok', 'tok'])
  assert.equal(prompts, 1)
  resetSafeStorageKeyForTests()
})

test('a valid IDE token never touches the cursor-agent keychain item; a missing item is asked for once', async (t) => {
  resetSafeStorageKeyForTests()
  t.after(() => resetSafeStorageKeyForTests())
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-keychain-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const now = Date.now()
  const valid = fakeJwt({ sub: 'auth0|user_a', exp: Math.floor(now / 1000) + 3600 })
  if (!await writeStateDb(home, { 'cursorAuth/accessToken': JSON.stringify(valid) })) return t.skip('node:sqlite unavailable')
  const services: string[] = []
  const readPassword = async (service: string) => { services.push(service); return null }
  const deps = { readPassword, agentKeychain: true }
  for (let i = 0; i < 3; i++) {
    const r = await resolveCursorCredential(home, now, deps)
    assert.equal(r.kind === 'ok' && r.credential.source, 'ide')
  }
  assert.deepEqual(services, [])

  const stale = fakeJwt({ sub: 'auth0|user_a', exp: Math.floor(now / 1000) - 10 })
  await writeStateDb(home, { 'cursorAuth/accessToken': JSON.stringify(stale) })
  assert.equal((await resolveCursorCredential(home, now, deps)).kind, 'expired')
  assert.equal((await resolveCursorCredential(home, now, deps)).kind, 'expired')
  assert.deepEqual(services, ['cursor-access-token'])
})
