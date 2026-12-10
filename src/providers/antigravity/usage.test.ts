import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { antigravityConversationDirs, antigravityAcpTokenPaths } from './paths'
import { antigravityRate, antigravityRateModel } from './pricing'
import { bytesField, message, timestamp, varintField } from './proto.test-helpers'
import { __setSqliteForTest, antigravityTable, conversationEntries, normalizeModelName, readConversationDb } from './usage'

const T1 = Date.parse('2026-12-07T10:00:00Z') / 1000
const T2 = Date.parse('2026-12-07T11:00:00Z') / 1000

function usage(opts: { modelId?: number; uncached?: number; output?: number; cached?: number; reasoning?: number; responseId?: string; requestId?: string; callId?: string }): Buffer {
  return message(
    ...(opts.modelId ? [varintField(1, opts.modelId)] : []),
    ...(opts.uncached ? [varintField(2, opts.uncached)] : []),
    ...(opts.output ? [varintField(3, opts.output)] : []),
    ...(opts.cached ? [varintField(5, opts.cached)] : []),
    ...(opts.reasoning ? [varintField(9, opts.reasoning)] : []),
    ...(opts.callId ? [bytesField(7, opts.callId)] : []),
    ...(opts.responseId ? [bytesField(11, opts.responseId)] : []),
    ...(opts.requestId ? [bytesField(12, opts.requestId)] : []),
  )
}

/** gen_metadata.data: {1: {3: modelId, 4: usage, 9: {4: Timestamp}, 19: name}} */
function generation(modelId: number, usageBytes: Buffer, seconds?: number, name?: string): Buffer {
  return bytesField(1, message(
    varintField(3, modelId),
    bytesField(4, usageBytes),
    ...(seconds ? [bytesField(9, bytesField(4, timestamp(seconds)))] : []),
    ...(name ? [bytesField(19, name)] : []),
  ))
}

/** steps.metadata: {8: Timestamp, 9: usage, 24: {1: modelId, 12: name}} */
function step(modelId: number, usageBytes: Buffer, seconds: number, name?: string): Buffer {
  return message(
    bytesField(8, timestamp(seconds)),
    bytesField(9, usageBytes),
    bytesField(24, message(varintField(1, modelId), ...(name ? [bytesField(12, name)] : []))),
  )
}

async function writeConversation(path: string, rows: { gens?: Buffer[]; steps?: Buffer[] }): Promise<void> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB)')
  rows.gens?.forEach((blob, idx) => db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, blob))
  rows.steps?.forEach((blob, idx) => db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(idx, blob))
  db.close()
}

test('model names and rate models follow upstream normalisation', () => {
  assert.equal(normalizeModelName('Gemini 3.1 Pro (High)'), 'gemini-3.1-pro-high')
  assert.equal(normalizeModelName('Claude 4.5 Sonnet (Thinking)'), 'claude-sonnet-4-5-thinking')
  assert.equal(antigravityRateModel('gemini-3.6-flash-high'), 'gemini-3.6-flash')
  assert.equal(antigravityRateModel('gemini-pro-orchestrator'), 'gemini-4-carbon')
  assert.equal(antigravityRateModel('gemini-3-flash-agent-a'), 'gemini-3.5-flash')
  // Flash promotion through 2026, list price from 2027.
  assert.equal(antigravityRate('gemini-3.8-flash-high', 0, Date.parse('2026-12-31T23:00:00Z')).in, 0.75e-6)
  assert.equal(antigravityRate('gemini-3.8-flash-high', 0, Date.parse('2027-01-01T00:00:00Z')).in, 1.5e-6)
  assert.equal(antigravityRate('gemini-3.1-pro-high', 250_000).in, 4e-6)
  assert.equal(antigravityRate('claude-opus-6').in, 4e-6)
  // Gemini 3.5 Flash list price, the same as gemini/usage.ts.
  assert.deepEqual(Object.values(antigravityRate('gemini-3.5-flash-high', 0, Date.parse('2026-06-01T00:00:00Z'))).map(v => Math.round(v * 1e9) / 1e3), [1.5, 9, 0.15])
})

test('step and generation copies of one model call merge by response id', () => {
  const shared = usage({ modelId: 1016, uncached: 1000, output: 200, cached: 500, reasoning: 50, responseId: 'resp-1' })
  const entries = conversationEntries({
    generations: [
      { idx: 0, data: generation(1016, shared, T1, 'Gemini 3.1 Pro (High)') },
      // No name, no response id: priced through the model-id table.
      { idx: 1, data: generation(1402, usage({ modelId: 1402, uncached: 10, output: 20 }), T2) },
    ],
    steps: [{ idx: 0, data: step(1016, shared, T1, 'Gemini 3.1 Pro (High)') }],
    trajectories: [],
  }, 'conv-1', 0)
  assert.equal(entries.length, 2)
  const gemini = entries.find(e => e.model === 'gemini-3.1-pro-high')!
  assert.equal(gemini.id, 'antigravity:11:resp-1')
  assert.equal(gemini.ts, T1 * 1000)
  assert.deepEqual([gemini.input, gemini.output, gemini.cacheRead], [1000, 200, 500])
  assert.ok(Math.abs(gemini.cost - (1000 * 2e-6 + 500 * 0.2e-6 + 200 * 12e-6)) < 1e-12)
  const opus = entries.find(e => e.model === 'claude-opus-5-5')!
  assert.equal(opus.id, 'antigravity:conv-1:generation:1:0')
  assert.ok(Math.abs(opus.cost - (10 * 4e-6 + 20 * 20e-6)) < 1e-12)
})

test('corrupt rows are skipped instead of discarding the conversation', () => {
  const entries = conversationEntries({
    generations: [{ idx: 0, data: Buffer.from([0xff, 0xff]) }, { idx: 1, data: generation(1427, usage({ uncached: 5, output: 5 }), T1) }],
    steps: [],
    trajectories: [],
  }, 'c', 0)
  assert.deepEqual(entries.map(e => e.model), ['gemini-4-carbon'])
})

test('conversation stores are read from every Antigravity root and deduplicated across backups', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-agy-usage-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cli = join(home, '.gemini', 'antigravity-cli', 'conversations')
  const backup = join(home, '.gemini', 'antigravity-backup', 'conversations')
  await mkdir(cli, { recursive: true })
  await mkdir(backup, { recursive: true })
  const call = usage({ modelId: 1532, uncached: 100, output: 10, responseId: 'r-1' })
  await writeConversation(join(cli, 'abc.db'), { gens: [generation(1532, call, T1, 'Gemini 4 Neon')], steps: [step(1532, call, T1)] })
  await writeConversation(join(backup, 'abc.db'), { gens: [generation(1532, call, T1, 'Gemini 4 Neon')] })
  // agy's summary index has neither table and contributes nothing.
  const { DatabaseSync } = await import('node:sqlite')
  const summary = new DatabaseSync(join(cli, 'conversation_summaries.db'))
  summary.exec('CREATE TABLE summaries (id TEXT)')
  summary.close()
  assert.deepEqual(await readConversationDb(join(cli, 'conversation_summaries.db')), [])

  const table = await antigravityTable('UTC', home)
  assert.equal(table.daily.length, 1)
  assert.equal(table.daily[0].label, '2026-12-07')
  assert.equal(table.daily[0].count, 1)
  assert.equal(table.daily[0].input, 100)
  assert.deepEqual(table.daily[0].models, ['gemini-4-neon'])
  assert.ok(Math.abs(table.daily[0].cost - (100 * 3e-6 + 10 * 15e-6)) < 1e-12)
})

test('sqlite3 CLI fallback reads gen_metadata one hex row per page', async (t) => {
  t.after(() => __setSqliteForTest(null))
  const call = usage({ modelId: 1532, uncached: 100, output: 10, responseId: 'r-1' })
  const gens = [generation(1532, call, T1, 'Gemini 4 Neon'), generation(1532, usage({ uncached: 7, output: 3, responseId: 'r-2' }), T1, 'Gemini 4 Neon')]
  const limits: number[] = []
  __setSqliteForTest(async (_db, sql, params = []) => {
    if (sql.includes('sqlite_master')) return { status: 'ok', rows: [{ name: 'gen_metadata' }] }
    const [after, limit] = params as number[]
    limits.push(limit)
    assert.match(sql, /hex\(data\)/)
    const rows = gens.map((blob, i) => ({ row_id: i + 1, idx: i, data: blob.toString('hex').toUpperCase() }))
      .filter(row => row.row_id > after).slice(0, limit)
    return { status: 'ok', rows }
  }, false)
  const entries = await readConversationDb(join(tmpdir(), 'tokmon-missing-conv.db'))
  assert.deepEqual(entries.map(e => e.input).sort((a, b) => a - b), [7, 100])
  assert.ok(limits.length >= 2 && limits.every(limit => limit === 1), String(limits))
})

test('an unreadable store is not re-read every poll; a locked one is', async (t) => {
  t.after(() => __setSqliteForTest(null))
  const db = join(tmpdir(), 'tokmon-broken-conv.db')
  let reads = 0
  let status: 'error' | 'locked' = 'error'
  __setSqliteForTest(async () => { reads++; return { status, rows: [] } }, true)
  await assert.rejects(readConversationDb(db))
  await assert.rejects(readConversationDb(db))
  assert.equal(reads, 1)
  __setSqliteForTest(async () => { reads++; return { status, rows: [] } }, true)
  status = 'locked'
  reads = 0
  await assert.rejects(readConversationDb(db))
  await assert.rejects(readConversationDb(db))
  assert.equal(reads, 2)
})

test('union-find merges two previously distinct groups when a later row bridges both keys', () => {
  const entries = conversationEntries({
    generations: [
      { idx: 1, data: generation(1532, usage({ uncached: 100, output: 10, responseId: 'resp-a' }), T1, 'Gemini 4 Neon') },
      { idx: 2, data: generation(1532, usage({ uncached: 200, output: 20, requestId: 'req-b' }), T2, 'Gemini 4 Neon') },
      { idx: 3, data: generation(1532, usage({ uncached: 300, output: 30, responseId: 'resp-a', requestId: 'req-b' }), T2, 'Gemini 4 Neon') },
    ],
    steps: [],
    trajectories: [],
  }, 'bridge-test', T2 * 1000)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].input, 300)
  assert.equal(entries[0].output, 30)
  assert.equal(entries[0].id, 'antigravity:11:resp-a')
})

test('discovers T3-managed antigravity-acp profiles and standalone ~/.gemini/antigravity-acp', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-agy-t3-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const t3Conv = join(home, '.t3', 'userdata', 'providers', 'antigravity', 'abc123', 'antigravity-acp', 'conversations')
  const t3Token = join(home, '.t3', 'userdata', 'providers', 'antigravity', 'abc123', 'antigravity-acp', 'antigravity-oauth-token')
  const standaloneAcp = join(home, '.gemini', 'antigravity-acp', 'conversations')
  await mkdir(t3Conv, { recursive: true })
  await mkdir(standaloneAcp, { recursive: true })
  await writeFile(t3Token, 'token-data')

  const dirs = await antigravityConversationDirs(home, {})
  assert.ok(dirs.includes(t3Conv), `expected ${t3Conv} in ${dirs}`)
  assert.ok(dirs.includes(standaloneAcp), `expected ${standaloneAcp} in ${dirs}`)

  const tokens = await antigravityAcpTokenPaths(home, {})
  assert.deepEqual(tokens, [t3Token])
})
