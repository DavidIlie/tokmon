import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { detectPi, piSessionDirs, piSessionsDir, piTable, recordToEntry } from './usage'

const ENV_KEYS = ['PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'] as const

function restoreEnv(t: { after: (fn: () => void) => void }): void {
  const saved = ENV_KEYS.map(key => [key, process.env[key]] as const)
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

test('pi directory overrides follow upstream precedence and discover sessions', async (t) => {
  restoreEnv(t)
  const root = await mkdtemp(join(tmpdir(), 'tokmon-pi-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  process.env.PI_CODING_AGENT_DIR = join(root, 'agent')
  process.env.PI_CODING_AGENT_SESSION_DIR = ''
  assert.equal(piSessionsDir(), join(root, 'agent/sessions'))
  const sessions = join(root, 'custom-sessions')
  process.env.PI_CODING_AGENT_SESSION_DIR = pathToFileURL(sessions).href
  assert.equal(piSessionsDir(), sessions)
  assert.deepEqual(await piSessionDirs(), [sessions, join(root, 'agent/sessions')])
  assert.equal(piSessionsDir('/account'), join('/account', '.pi/agent/sessions'))
  await mkdir(sessions)
  await writeFile(join(sessions, 'session.jsonl'), JSON.stringify({
    type: 'message', id: 'a1', timestamp: new Date().toISOString(),
    message: { role: 'assistant', model: 'test', usage: { input: 10, output: 20, cost: { total: 0.75 } } },
  }))
  assert.equal(await detectPi(), true)
  assert.equal((await piTable('UTC')).daily[0].cost, 0.75)
  assert.equal(await detectPi(join(root, 'other-account')), false)
  process.env.PI_CODING_AGENT_SESSION_DIR = '~/pi-sessions'
  assert.equal(piSessionsDir(), join(homedir(), 'pi-sessions'))
  process.env.PI_CODING_AGENT_SESSION_DIR = ''
  process.env.PI_CODING_AGENT_DIR = '~/pi-agent'
  assert.equal(piSessionsDir(), join(homedir(), 'pi-agent/sessions'))
  process.env.PI_CODING_AGENT_DIR = ''
  assert.equal(piSessionsDir(), join(homedir(), '.pi/agent/sessions'))
})

test('a sessionDir in the agent settings is read beside the default directory', async (t) => {
  restoreEnv(t)
  delete process.env.PI_CODING_AGENT_SESSION_DIR
  const home = await mkdtemp(join(tmpdir(), 'tokmon-pi-settings-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const agent = join(home, '.pi/agent')
  await mkdir(join(agent, 'sessions/--project--'), { recursive: true })
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ sessionDir: '~/moved' }))
  assert.deepEqual(await piSessionDirs(home), [join(home, 'moved'), join(agent, 'sessions')])
  await mkdir(join(home, 'moved'))
  const ts = new Date().toISOString()
  const line = (id: string, input: number) => JSON.stringify({ type: 'message', id, parentId: null, timestamp: ts, message: { role: 'assistant', provider: 'anthropic', model: 'claude-sonnet-4-5', usage: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: input + 1, cost: { total: 0.01 } } } })
  await writeFile(join(agent, 'sessions/--project--/old.jsonl'), line('old', 5))
  await writeFile(join(home, 'moved/new.jsonl'), line('new', 7))
  assert.equal((await piTable('UTC', home)).daily[0].input, 12)
  await writeFile(join(agent, 'settings.json'), JSON.stringify({ sessionDir: 'relative/dir' }))
  assert.deepEqual(await piSessionDirs(home), [join(agent, 'sessions')])
})

// Entry shapes follow pi's session-manager.ts (SessionEntryBase + message/usage/compaction).
test('reads every usage-bearing entry type and skips fork copies', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-pi-entries-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '.pi/agent/sessions/--work--')
  await mkdir(dir, { recursive: true })
  const ts = new Date().toISOString()
  const usage = (input: number, total: number) => ({ input, output: 100, reasoning: 40, cacheRead: 0, cacheWrite: 0, totalTokens: input + 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total } })
  const parent = [
    { type: 'session', version: 3, id: 'sess-1', timestamp: ts, cwd: '/work' },
    { type: 'message', id: 'u1', parentId: null, timestamp: ts, message: { role: 'user', content: 'hi', timestamp: Date.now() } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: ts, message: { role: 'assistant', provider: 'openai', model: 'gpt-5', responseModel: 'gpt-5-2025-08-07', usage: usage(10, 1), stopReason: 'stop', timestamp: Date.now() } },
    { type: 'usage', id: 'w1', parentId: 'a1', timestamp: ts, kind: 'cache_warm', provider: 'anthropic', model: 'claude-sonnet-4-5', usage: usage(20, 0.5) },
    { type: 'compaction', id: 'c1', parentId: 'w1', timestamp: ts, summary: 's', firstKeptEntryId: 'a1', tokensBefore: 1000, usage: usage(30, 0.25) },
    { type: 'branch_summary', id: 'b1', parentId: 'c1', timestamp: ts, fromId: 'a1', summary: 's' },
    { type: 'message', id: 't1', parentId: 'c1', timestamp: ts, message: { role: 'toolResult', toolCallId: 'x', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0.125 } } } },
  ]
  await writeFile(join(dir, 'parent.jsonl'), parent.map(line => JSON.stringify(line)).join('\n'))
  // A fork copies the parent's entries with their IDs and timestamps.
  const fork = [{ type: 'session', version: 3, id: 'sess-2', timestamp: ts, cwd: '/work', parentSession: join(dir, 'parent.jsonl') }, ...parent.slice(1)]
  await writeFile(join(dir, 'fork.jsonl'), fork.map(line => JSON.stringify(line)).join('\n'))

  const row = (await piTable('UTC', home)).daily[0]
  assert.equal(row.count, 4)
  assert.equal(row.input, 60)
  // Reasoning is a subset of pi's output, so output is taken as recorded.
  assert.equal(row.output, 300)
  assert.equal(row.cost, 1 + 0.5 + 0.25 + 0.125)
  assert.deepEqual(row.models, ['claude-sonnet-4-5', 'gpt-5-2025-08-07', 'tools/summaries'])
})

test('records without usage or with nothing billed are ignored', () => {
  const ts = new Date().toISOString()
  assert.equal(recordToEntry({ type: 'model_change', id: 'm', timestamp: ts, provider: 'x', modelId: 'y' }), null)
  assert.equal(recordToEntry({ type: 'message', id: 'u', timestamp: ts, message: { role: 'user', usage: { input: 5 } } }), null)
  assert.equal(recordToEntry({ type: 'compaction', id: 'c', timestamp: ts, usage: { input: 0, output: 0, cost: { total: 0 } } }), null)
  assert.equal(recordToEntry({ type: 'message', id: 'a', timestamp: 'never', message: { role: 'assistant', usage: { input: 5 } } }), null)
})
