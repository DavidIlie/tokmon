import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { detectGemini, geminiCredsPath, geminiDir } from './billing'
import { geminiPriceFor, geminiTable, geminiTmpDir, isGeminiSessionFile } from './usage'

test('GEMINI_CLI_HOME applies to credentials and session discovery; explicit home wins', async (t) => {
  const originalEnv = ["GEMINI_CLI_HOME"].map(key => [key, process.env[key]] as const)
  t.after(() => {
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  const root = await mkdtemp(join(tmpdir(), 'tokmon-gemini-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  process.env.GEMINI_CLI_HOME = root
  assert.equal(geminiCredsPath(), join(root, '.gemini/oauth_creds.json'))
  assert.equal(geminiTmpDir(), join(root, '.gemini/tmp'))
  assert.equal(geminiDir('/account'), join('/account', '.gemini'))
  const chats = join(root, '.gemini/tmp/project/chats')
  await mkdir(chats, { recursive: true })
  await writeFile(join(chats, 'session-test.json'), JSON.stringify({ messages: [
    { id: 'before', type: 'gemini', model: 'gemini-4-argon', timestamp: '2026-11-30T23:59:59.999Z', tokens: { input: 1000, cached: 400, output: 90, thoughts: 10 } },
    { id: 'after', type: 'gemini', model: 'gemini-4-argon', timestamp: '2026-12-01T00:00:00.000Z', tokens: { input: 1000, cached: 400, output: 90, thoughts: 10 } },
  ] }))
  assert.equal(await detectGemini(), true)
  const table = await geminiTable('UTC')
  assert.equal(table.daily.length, 2)
  const before = table.daily.find(row => row.label === '2026-11-30')!
  const after = table.daily.find(row => row.label === '2026-12-01')!
  assert.ok(Math.abs(before.cost - 0.00224) < 1e-12)
  assert.ok(Math.abs(after.cost - 0.00448) < 1e-12)
  assert.equal((await geminiTable('UTC', join(root, 'other-account'))).daily.length, 0)
  process.env.GEMINI_CLI_HOME = '~/literal'
  assert.equal(geminiDir(), join('~/literal', '.gemini'))
  process.env.GEMINI_CLI_HOME = ''
  assert.equal(geminiDir(), join(homedir(), '.gemini'))
})

for (const [model, cutoff, before, after] of [
  ['gemini-4-argon', '2026-12-01T00:00:00Z', [2, 10, 0.1], [4, 20, 0.2]],
  ['gemini-3.8-flash', '2027-01-01T00:00:00Z', [0.75, 3.75, 0.075], [1.5, 7.5, 0.15]],
  ['gemini-3.6-flash', '2027-01-01T00:00:00Z', [0.75, 3.75, 0.075], [1.5, 7.5, 0.15]],
] as const) {
  test(`${model} uses the event timestamp at the promotional cutoff`, () => {
    const boundary = Date.parse(cutoff)
    for (const [ts, values] of [[boundary - 1, before], [boundary, after]] as const) {
      const price = geminiPriceFor(model, 300_000, ts)
      assert.ok(Math.abs(price.in * 1e6 - values[0]) < 1e-10)
      assert.ok(Math.abs(price.out * 1e6 - values[1]) < 1e-10)
      assert.ok(Math.abs(price.cr * 1e6 - values[2]) < 1e-10)
    }
  })
}

test('Flash-Lite resolves before Flash and Pro tiers change strictly above 200k tokens', () => {
  assert.equal(geminiPriceFor('gemini-3.5-flash-lite-preview').in, 0.3e-6)
  assert.equal(geminiPriceFor('gemini-3.5-flash-lite').out, 2.5e-6)
  for (const [model, short, long] of [
    ['gemini-3.1-pro-preview', [2, 12, 0.2], [4, 18, 0.4]],
    ['gemini-2.5-pro', [1.25, 10, 0.125], [2.5, 15, 0.25]],
  ] as const) {
    for (const [tokens, rates] of [[200_000, short], [200_001, long]] as const) {
      const price = geminiPriceFor(model, tokens)
      assert.ok(Math.abs(price.in * 1e6 - rates[0]) < 1e-10)
      assert.ok(Math.abs(price.out * 1e6 - rates[1]) < 1e-10)
      assert.ok(Math.abs(price.cr * 1e6 - rates[2]) < 1e-10)
    }
  }
})

test('session file matcher covers main, legacy and subagent recordings only', () => {
  for (const path of [
    'proj/chats/session-2026-12-08T10-00-abcd1234.jsonl',
    'proj/chats/session-2026-12-08T10-00-1-abcd1234.jsonl',
    'proj/chats/session-legacy.json',
    'proj/chats/0b6c3f2e-parent-session-id/7f1e9c4a-subagent.jsonl',
    'C:\\Users\\me\\.gemini\\tmp\\proj\\chats\\parent\\child.jsonl',
  ]) assert.equal(isGeminiSessionFile(path), true, path)
  for (const path of [
    'proj/chats/notes.jsonl',
    'proj/logs.json',
    'proj/chats/parent/deeper/child.jsonl',
    'proj/chats/parent/child.json',
  ]) assert.equal(isGeminiSessionFile(path), false, path)
})

// Fixture lines follow gemini-cli chatRecordingService (append-only JSONL with
// metadata, message, $set, $rewindTo and $patch records) as of 2026-12-08.
test('JSONL recordings: re-appended messages, $set checkpoints, subagents and token aliases', async (t) => {
  const originalEnv = process.env.GEMINI_CLI_HOME
  t.after(() => {
    if (originalEnv === undefined) delete process.env.GEMINI_CLI_HOME
    else process.env.GEMINI_CLI_HOME = originalEnv
  })
  const root = await mkdtemp(join(tmpdir(), 'tokmon-gemini-jsonl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  delete process.env.GEMINI_CLI_HOME
  const chats = join(root, '.gemini/tmp/proj/chats')
  await mkdir(join(chats, 'parent-session'), { recursive: true })
  const lines = (records: unknown[]) => records.map(r => JSON.stringify(r)).join('\n') + '\n'
  const ts = '2026-12-02T12:00:00.000Z'
  await writeFile(join(chats, 'session-2026-12-02T12-00-parent.jsonl'), lines([
    { sessionId: 'parent-session', projectHash: 'h', startTime: ts, lastUpdated: ts, kind: 'main' },
    { id: 'u1', timestamp: ts, type: 'user', content: 'hi' },
    { id: 'g1', timestamp: ts, type: 'gemini', content: '', model: 'gemini-3.8-flash' },
    // The same message re-appended once tokens arrive; the last copy wins.
    { id: 'g1', timestamp: ts, type: 'gemini', content: 'ok', model: 'gemini-3.8-flash', tokens: { input: 1000, output: 100, cached: 200, thoughts: 50, tool: 0, total: 1150 } },
    { $set: { lastUpdated: ts } },
    { $set: { messages: [
      { id: 'g0', timestamp: ts, type: 'gemini', model: 'gemini-3.8-flash', tokens: { input: 10, output: 1, cached: 0, total: 11 } },
    ] } },
    { $patch: { id: 'g1', content: 'patched' } },
    { $rewindTo: 'u1' },
    { id: 'g2', timestamp: ts, type: 'gemini', model: 'gemini-3.7-flash', tokensSummary: { inputTokens: 100, outputTokens: 10, cachedTokens: 0 } },
  ]))
  await writeFile(join(chats, 'parent-session', 'sub-1.jsonl'), lines([
    { sessionId: 'sub-1', projectHash: 'h', startTime: ts, lastUpdated: ts, kind: 'subagent' },
    { id: 's1', timestamp: ts, type: 'gemini', model: 'gemma-4-31b-it', tokens: { input: 500, output: 50, cached: 0, total: 550 } },
    { id: 's2', timestamp: ts, type: 'gemini', model: 'gemini-4-neon', tokens: { input: 1000, output: 100, cached: 0, total: 1100 } },
  ]))

  const table = await geminiTable('UTC', root)
  const day = table.daily.find(row => row.label === '2026-12-02')!
  assert.ok(day, 'expected a row for the fixture day')
  const flash = (input: number, cached: number, output: number) => (input * 0.75 + cached * 0.075 + output * 3.75) / 1e6
  const expected = flash(800, 200, 150) + flash(10, 0, 1) + flash(100, 0, 10)
    + 0
    + (1000 * 3 + 100 * 15) / 1e6
  assert.ok(Math.abs(day.cost - expected) < 1e-12, `${day.cost} vs ${expected}`)
})

test('Gemini 4 rates, free Gemma and family fallbacks for unknown models', () => {
  const rates = (model: string) => { const p = geminiPriceFor(model, 0, Date.parse('2027-02-01T00:00:00Z')); return [p.in * 1e6, p.out * 1e6, p.cr * 1e6].map(v => Math.round(v * 1e6) / 1e6) }
  assert.deepEqual(rates('gemini-4-carbon'), [4, 20, 0.2])
  assert.deepEqual(rates('gemini-4-neon'), [3, 15, 0.15])
  assert.deepEqual(rates('gemini-4-hydrogen'), [1.5, 7.5, 0.075])
  assert.deepEqual(rates('gemma-4-26b-a4b-it'), [0, 0, 0])
  assert.deepEqual(rates('gemini-3.7-flash'), [1.5, 7.5, 0.15])
  // Same list price as antigravity/pricing.ts; no dated promotion.
  assert.deepEqual(rates('gemini-3.5-flash'), [1.5, 9, 0.15])
  assert.equal(geminiPriceFor('gemini-3.5-flash', 0, Date.parse('2026-06-01T00:00:00Z')).out, 9e-6)
  assert.deepEqual(rates('gemini-9-flash-lite'), [0.3, 2.5, 0.03])
  assert.deepEqual(rates('gemini-9-ultra'), [2, 12, 0.2])
  assert.equal(geminiPriceFor('gemini-4-carbon', 900_000).in, 4e-6)
})
