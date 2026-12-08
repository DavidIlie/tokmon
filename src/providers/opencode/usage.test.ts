import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { detectOpencode, opencodeTable, outputWithReasoning } from './usage'
import { opencodeDataRoots } from './paths'

async function tempHome(t: { after: (fn: () => Promise<void>) => void }, prefix: string): Promise<{ home: string; dir: string }> {
  const home = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '.local/share/opencode')
  await mkdir(dir, { recursive: true })
  return { home, dir }
}

// Shapes follow opencode's session_v2/session_message tables (packages/core/src/session/sql.ts).
function modernDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, fork_session_id TEXT, fork_boundary TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL)`)
  return db
}

function assistant(input: number, extra: Record<string, unknown> = {}) {
  return {
    model: { id: 'claude-sonnet-4-5', providerID: 'anthropic' },
    cost: 0.5,
    tokens: { input, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    ...extra,
  }
}

for (const tables of [['message'], ['session_message'], ['message', 'session_message']]) {
  test(`reads ${tables.join(' and ')} without counting migrated messages twice`, async (t) => {
    const { home, dir } = await tempHome(t, 'tokmon-opencode-')
    const db = new DatabaseSync(join(dir, 'opencode.db'))
    const ts = Date.now()
    for (const table of tables) {
      db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT${table === 'session_message' ? ', type TEXT, seq INTEGER' : ''})`)
      const insert = (id: string, input: number, cost: number, role = 'assistant', timestamp = ts) => {
        const data = { ...(table === 'message' ? { role, modelID: 'legacy-model' } : { model: { id: 'new-model' } }), cost, tokens: { input, output: 10, reasoning: 5, cache: { read: 20, write: 30 } } }
        if (table === 'message') db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(id, 'session', timestamp, JSON.stringify(data))
        else db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)').run(id, 'session', timestamp, JSON.stringify(data), role, input)
      }
      insert(table, 100, 1)
      insert('migrated', table === 'message' ? 999 : 200, table === 'message' ? 99 : 2)
      insert('user', 999, 99, 'user')
      insert('invalid-time', 999, 99, 'assistant', 0)
    }
    db.close()
    const result = await opencodeTable('UTC', home)
    assert.equal(result.daily.length, 1)
    const row = result.daily[0]
    const both = tables.length === 2
    const legacyOnly = tables[0] === 'message' && !both
    assert.equal(row.count, both ? 3 : 2)
    assert.equal(row.input, both ? 400 : legacyOnly ? 1099 : 300)
    assert.equal(row.cost, both ? 4 : legacyOnly ? 100 : 3)
    // Reasoning is stored beside output, so it is added back.
    assert.equal(row.output, row.count * 15)
    assert.equal(row.cacheRead, row.count * 20)
    assert.equal(row.cacheCreate, row.count * 30)
    assert.equal(row.total, row.input + row.output + row.cacheRead + row.cacheCreate)
    assert.deepEqual(new Set(row.models), new Set(both ? ['legacy-model', 'new-model'] : [legacyOnly ? 'legacy-model' : 'new-model']))
  })
}

test('migration preserves a recorded cost when the new row omits it, including explicit zero costs', async (t) => {
  const { home, dir } = await tempHome(t, 'tokmon-opencode-cost-')
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, time_created INTEGER, type TEXT, data TEXT)')
  const ts = Date.now()
  for (const [id, cost] of [['omitted', undefined], ['free', 0]] as const) {
    const tokens = { input: 10, output: 20, cache: { read: 0, write: 0 } }
    db.prepare('INSERT INTO message VALUES (?, ?, ?)').run(id, ts, JSON.stringify({ role: 'assistant', modelID: 'legacy', tokens, cost: 7 }))
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run(id, ts, 'assistant', JSON.stringify({ model: { id: 'modern' }, tokens, cost }))
  }
  db.close()
  const table = await opencodeTable('UTC', home)
  assert.equal(table.daily[0].count, 2)
  assert.equal(table.daily[0].cost, 7)
  assert.deepEqual(table.daily[0].models, ['modern'])
})

test('reasoning already inside output is recognised from tokens.total, also after migration', async (t) => {
  assert.equal(outputWithReasoning(100, 40, 50, 150), 100)
  assert.equal(outputWithReasoning(100, 40, 50, 190), 140)
  assert.equal(outputWithReasoning(100, 40, 50, 0), 140)
  assert.equal(outputWithReasoning(10, 40, 50, 60), 50)

  const { home, dir } = await tempHome(t, 'tokmon-opencode-reasoning-')
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  db.exec('CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT); CREATE TABLE session_message (id TEXT PRIMARY KEY, time_created INTEGER, type TEXT, data TEXT)')
  const ts = Date.now()
  // An old 1.x row whose output contained reasoning (total = prompt + output).
  const legacy = { input: 50, output: 100, reasoning: 40, total: 150, cache: { read: 0, write: 0 } }
  db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('old', ts, JSON.stringify({ role: 'assistant', modelID: 'gpt-5', tokens: legacy, cost: 1 }))
  const { total: _total, ...migrated } = legacy
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?)').run('old', ts, 'assistant', JSON.stringify({ model: { id: 'gpt-5' }, tokens: migrated, cost: 1 }))
  db.close()
  const row = (await opencodeTable('UTC', home)).daily[0]
  assert.equal(row.count, 1)
  assert.equal(row.output, 100)
})

test('reads channel databases, prefers opencode.db, and skips fork copies', async (t) => {
  const { home, dir } = await tempHome(t, 'tokmon-opencode-forks-')
  const ts = Date.now() - 60_000
  const main = modernDb(join(dir, 'opencode.db'))
  const insert = main.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
  main.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)').run('parent', null, null, ts - 1000, ts)
  insert.run('m1', 'parent', 'assistant', 1, ts, ts, JSON.stringify(assistant(100)))
  insert.run('m2', 'parent', 'assistant', 2, ts + 1, ts + 1, JSON.stringify(assistant(200)))
  insert.run('m3', 'parent', 'assistant', 3, ts + 2, ts + 2, JSON.stringify(assistant(400)))
  // The fork copies m1..m2 under new IDs and then adds its own turn.
  main.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?)').run('fork', 'parent', JSON.stringify({ type: 'through', messageID: 'm2' }), ts + 10, ts + 10)
  insert.run('f1', 'fork', 'assistant', 1, ts, ts, JSON.stringify(assistant(100)))
  insert.run('f2', 'fork', 'assistant', 2, ts + 1, ts + 1, JSON.stringify(assistant(200)))
  insert.run('f3', 'fork', 'assistant', 3, ts + 20, ts + 20, JSON.stringify(assistant(800)))
  // Compactions record their own request's spend; only completed ones count.
  insert.run('c1', 'parent', 'compaction', 4, ts + 30, ts + 30, JSON.stringify({ ...assistant(1600), status: 'completed', cost: 0.25 }))
  insert.run('c2', 'parent', 'compaction', 5, ts + 31, ts + 31, JSON.stringify({ tokens: { input: 3200, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, status: 'failed' }))
  insert.run('u1', 'parent', 'user', 6, ts + 32, ts + 32, JSON.stringify({ text: 'hi' }))
  main.close()
  const next = modernDb(join(dir, 'opencode-next.db'))
  const insertNext = next.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
  insertNext.run('m1', 'parent', 'assistant', 1, ts, ts, JSON.stringify(assistant(100, { cost: 9 })))
  insertNext.run('n1', 'other', 'assistant', 1, ts, ts, JSON.stringify(assistant(3, { model: { id: 'gpt-5', providerID: 'openai' } })))
  next.close()
  await writeFile(join(dir, 'opencode.db.bak'), '')

  const row = (await opencodeTable('UTC', home)).daily[0]
  assert.equal(row.count, 6)
  assert.equal(row.input, 100 + 200 + 400 + 800 + 1600 + 3)
  assert.equal(row.cost, 5 * 0.5 - 0.5 + 0.25 + 0.5)
  assert.deepEqual(row.models, ['claude-sonnet-4-5', 'gpt-5'])
})

test('the message creation time in data wins over the row column', async (t) => {
  const { home, dir } = await tempHome(t, 'tokmon-opencode-time-')
  const db = modernDb(join(dir, 'opencode.db'))
  const created = Date.UTC(2026, 0, 2, 12)
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('m', 's', 'assistant', 1, created + 86_400_000 * 3, created, JSON.stringify(assistant(5, { time: { created } })))
  db.close()
  assert.deepEqual((await opencodeTable('UTC', home)).daily.map(row => row.label), ['2026-01-02'])
})

test('a changed database is read again', async (t) => {
  const { home, dir } = await tempHome(t, 'tokmon-opencode-cache-')
  const path = join(dir, 'opencode.db')
  let db = modernDb(path)
  const ts = Date.now()
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('a', 's', 'assistant', 1, ts, ts, JSON.stringify(assistant(5)))
  db.close()
  assert.equal((await opencodeTable('UTC', home)).daily[0].count, 1)
  assert.equal((await opencodeTable('UTC', home)).daily[0].count, 1)
  db = new DatabaseSync(path)
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)').run('b', 's', 'assistant', 2, ts, ts, JSON.stringify(assistant(5)))
  db.close()
  assert.equal((await opencodeTable('UTC', home)).daily[0].count, 2)
})

test('reads pre-SQLite JSON message storage when no database exists', async (t) => {
  const { home, dir } = await tempHome(t, 'tokmon-opencode-json-')
  const session = join(dir, 'storage', 'message', 'ses_1')
  await mkdir(session, { recursive: true })
  const created = Date.now() - 1000
  await writeFile(join(session, 'msg_a.json'), JSON.stringify({
    id: 'msg_a', sessionID: 'ses_1', role: 'assistant', modelID: 'claude-opus-4-5', providerID: 'anthropic',
    cost: 0.75, tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 30, write: 40 } }, time: { created, completed: created + 10 },
  }))
  await writeFile(join(session, 'msg_b.json'), JSON.stringify({ id: 'msg_b', role: 'user', time: { created } }))
  assert.equal(await detectOpencode(home), true)
  const row = (await opencodeTable('UTC', home)).daily[0]
  assert.equal(row.count, 1)
  assert.equal(row.output, 25)
  assert.equal(row.cost, 0.75)
  assert.deepEqual(row.models, ['claude-opus-4-5'])
})

test('data roots follow OPENCODE_DATA_DIR, then an absolute XDG_DATA_HOME', (t) => {
  const keys = ['OPENCODE_DATA_DIR', 'XDG_DATA_HOME'] as const
  const saved = keys.map(key => [key, process.env[key]] as const)
  t.after(() => { for (const [key, value] of saved) value === undefined ? delete process.env[key] : process.env[key] = value })
  process.env.OPENCODE_DATA_DIR = ' /a/one , /a/two ,/a/one'
  assert.deepEqual(opencodeDataRoots(), ['/a/one', '/a/two'])
  assert.equal(opencodeDataRoots('/acct')[0], join('/acct', '.local/share/opencode'))
  process.env.OPENCODE_DATA_DIR = ''
  process.env.XDG_DATA_HOME = '/xdg'
  assert.equal(opencodeDataRoots()[0], '/xdg/opencode')
  process.env.XDG_DATA_HOME = 'relative'
  assert.ok(!opencodeDataRoots().some(root => root.startsWith('relative')))
})
