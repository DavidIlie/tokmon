import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claudePriceFor } from '../claude/usage'
import { dedupe, loadCachedEntries } from '../usage-core'
import { codexPriceFor, parseFile } from './usage'

const line = (obj: unknown) => JSON.stringify(obj) + '\n'
const event = (type: string, fields: object = {}, second = 0) => line({
  timestamp: `2026-11-09T12:00:${String(second).padStart(2, '0')}Z`,
  type: 'event_msg', payload: { type, ...fields },
})
const total = (input: number, cached: number, output: number) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output,
  reasoning_output_tokens: 2, total_tokens: input + output,
})
const count = (usage: ReturnType<typeof total>, second: number, last?: ReturnType<typeof total>) =>
  event('token_count', { info: { total_token_usage: usage, last_token_usage: last } }, second)
const context = (model: string) => line({ type: 'turn_context', payload: { model } })
const tier = (service_tier: string) => event('thread_settings_applied', { thread_settings: { service_tier } })

test('Codex cached appends equal full parses through replay, tier changes, totals, and a split line', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-resume-'))
  try {
    const path = join(dir, 'rollout.jsonl')
    const u1 = total(100, 20, 10)
    const u2 = total(250, 50, 30)
    const split = count(total(400, 70, 60), 4)
    const boundary = split.indexOf('cached_input_tokens') + 9
    const parts = [
      line({ type: 'session_meta', payload: { source: 'thread_spawn', forked_from_id: 'parent' } })
        + context('gpt-5') + tier('ultrafast') + count(total(9000, 0, 500), 0),
      event('task_started', { started_at: '2026-11-09T12:00:01Z' }, 1)
        + context('gpt-6.1-sol') + tier('default') + count(u1, 2, u1) + tier('fast'),
      count(u1, 3, u1) + count(u2, 3)
        + context('vercel/kimi-k3') + split.slice(0, boundary),
      split.slice(boundary) + count(total(50, 5, 7), 5)
        + event('response', { model: 'claude-opus-5-5', usage: total(20, 5, 4) }, 6)
        + context('gpt-6-luna') + tier('ultrafast')
        + count(total(75, 10, 12), 7, total(25, 5, 5)),
    ]
    const ranges: [number, number][] = []
    const states: unknown[] = []
    const parseResume: typeof parseFile = async (file, start = 0, end, state) => {
      assert.equal(file, path)
      assert.notEqual(end, undefined)
      ranges.push([start, end!])
      states.push(state)
      // The carry is portable JSON data and must not depend on object identity.
      return parseFile(file, start, end, state && JSON.parse(JSON.stringify(state)))
    }
    const options = { storageDir: join(dir, 'cache'), parseResume }
    const full = async () => dedupe((await parseFile(path)).entries)
    let size = 0
    for (const [index, part] of parts.entries()) {
      if (index === 0) await writeFile(path, part)
      else await appendFile(path, part)
      size += Buffer.byteLength(part)
      const entries = await loadCachedEntries([{ path, size, mtimeMs: Date.now() + index }],
        async file => (await parseFile(file)).entries, 0, options)
      assert.deepEqual(entries, await full(), `revision ${index}`)
      if (index === 0) assert.deepEqual(entries, [])
    }
    assert.deepEqual(ranges.map(([start]) => start), [0, Buffer.byteLength(parts[0]), Buffer.byteLength(parts[0] + parts[1]), 0])
    assert.equal((states[1] as { skipReplay: boolean }).skipReplay, true)
    assert.equal((states[2] as { skipReplay: boolean }).skipReplay, false)
    const entries = await full()
    assert.deepEqual(entries.map(e => [e.model, e.input, e.cacheRead, e.output]), [
      ['gpt-6.1-sol', 80, 20, 10],
      ['gpt-6.1-sol (fast)', 120, 30, 20],
      ['vercel/kimi-k3 (fast)', 130, 20, 30],
      ['vercel/kimi-k3 (fast)', 45, 5, 7],
      ['claude-opus-5-5 (fast)', 15, 5, 4],
      ['gpt-6-luna (ultrafast)', 20, 5, 5],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ordinary Codex rollouts resume after the fork-detection prefix', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-prefix-'))
  try {
    const path = join(dir, 'rollout.jsonl')
    const starts: number[] = []
    const parseResume: typeof parseFile = (file, start = 0, end, state) => {
      starts.push(start)
      return parseFile(file, start, end, state)
    }
    const load = async (mtimeMs: number) => {
      const { size } = await stat(path)
      return loadCachedEntries([{ path, size, mtimeMs }], async file => (await parseFile(file)).entries,
        0, { storageDir: join(dir, 'cache'), parseResume })
    }
    await writeFile(path, line({ type: 'session_meta', payload: { instructions: 'x'.repeat(16 * 1024) } })
      + context('gpt-6.1-sol') + count(total(100, 20, 10), 1))
    await load(Date.now())
    const firstSize = (await stat(path)).size
    await appendFile(path, count(total(150, 30, 15), 2))
    const result = await load(Date.now() + 1)
    assert.deepEqual(result, (await parseFile(path)).entries)
    assert.deepEqual(result.map(e => e.input), [80, 40])
    assert.deepEqual(starts, [0, firstSize])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a short prefix is reparsed if later bytes reveal forked history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-fork-'))
  try {
    const path = join(dir, 'rollout.jsonl')
    const load = async () => {
      const { size, mtimeMs } = await stat(path)
      return loadCachedEntries([{ path, size, mtimeMs }], async file => (await parseFile(file)).entries,
        0, { storageDir: join(dir, 'cache'), parseResume: parseFile })
    }
    await writeFile(path, context('gpt-6-sol') + count(total(100, 0, 10), 1))
    assert.equal((await load()).length, 1)
    await appendFile(path, line({ type: 'session_meta', payload: { source: 'thread_spawn', forked_from_id: 'parent' } }))
    assert.deepEqual(await load(), (await parseFile(path)).entries)
    assert.deepEqual(await load(), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

for (const [model, input, cached, output] of [
  ['kimi-k3', 3, 0.3, 15], ['kimi-k3.1-pro', 2, 0.2, 10],
  ['kimi-k3.1-pro-highspeed', 4, 0.2, 20], ['kimi-k2.6', 0.95, 0.16, 4],
  ['kimi-k2.7-code', 0.95, 0.19, 4], ['kimi-k2.7-code-highspeed', 1.9, 0.38, 8],
  ['glm-5.3', 1.4, 0.26, 4.4], ['glm-5.3-flash', 0.15, 0.03, 0.5],
  ['glm-5.3-flashx', 0.37, 0.075, 1.25], ['deepseek-v4.1-flash', 0.3, 0.006, 1.2],
] as const) {
  test(`Codex uses published prices for ${model} with or without a vendor prefix`, () => {
    // No published cache-write rate: writes bill as uncached input.
    const expected = { in: Number(`${input}e-6`), cr: Number(`${cached}e-6`), out: Number(`${output}e-6`), wr: Number(`${input}e-6`) }
    for (const name of [model, `vercel/${model}`, ` VENDOR/${model.toUpperCase()} `]) {
      assert.deepEqual(codexPriceFor(name), expected)
    }
  })
}

test('Codex reuses Claude pricing including the long-prompt tier', () => {
  for (const model of ['claude-opus-5-5', 'claude-fable-5-1', 'claude-haiku-5-5']) {
    for (const input of [100, 100_001]) {
      const p = claudePriceFor(model, undefined, undefined, input)
      assert.deepEqual(codexPriceFor(`anthropic/${model}`, undefined, input), { in: p.i, cr: p.cr, out: p.o, wr: p.cc })
    }
  }
})

test('unknown vendor models retain the flagship fallback', () => {
  assert.deepEqual(codexPriceFor('vendor/unknown-model'), codexPriceFor('gpt-5.5'))
  assert.deepEqual(codexPriceFor('kimi-k2.5'), codexPriceFor('gpt-5.5'))
  assert.deepEqual(codexPriceFor('kimi-k3.2'), codexPriceFor('gpt-5.5'))
})

// Modeled on a CLI 0.17x rollout: every model request writes a `token_usage_record`
// (with a unique response_id) followed by a `token_count` snapshot of the same request.
const record = (responseId: string, usage: object, at: string) => line({
  timestamp: at, type: 'token_usage_record',
  payload: { thread_id: 't', turn_id: 'turn', session_id: 't', response_id: responseId, usage, turn_token_usage: usage, thread_token_usage: usage },
})
const snapshot = (totalUsage: object, lastUsage: object, at: string) => line({
  timestamp: at, type: 'event_msg',
  payload: { type: 'token_count', info: { total_token_usage: totalUsage, last_token_usage: lastUsage, last_usage_includes_reasoning: true, model_context_window: 475000 },
    rate_limits: { limit_id: 'codex', limit_name: null, primary: null, secondary: null, credits: null, plan_type: null } },
})
const usage = (input: number, cached: number, write: number, output: number) => ({
  input_tokens: input, cached_input_tokens: cached, cache_write_input_tokens: write,
  output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output,
})

test('request-ledger rollouts bill each response once, not once more per token_count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-ledger-'))
  try {
    const path = join(dir, 'rollout.jsonl')
    const r1 = usage(22091, 0, 1000, 63)
    const r2 = usage(30000, 21000, 0, 120)
    await writeFile(path,
      line({ timestamp: '2026-12-05T20:14:54.300Z', type: 'session_meta', payload: { id: 't', model_provider: 'openai', history_mode: 'paginated' } })
      + line({ timestamp: '2026-12-05T20:14:54.317Z', type: 'event_msg', payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.2-sol', service_tier: 'ultrafast' } } })
      + line({ timestamp: '2026-12-05T20:14:54.400Z', type: 'turn_context', payload: { model: 'gpt-6.2-sol', turn_id: 'turn' } })
      + record('resp_1', r1, '2026-12-05T20:14:56.996Z')
      + snapshot(r1, r1, '2026-12-05T20:14:57.000Z')
      + record('resp_2', r2, '2026-12-05T20:15:02.000Z')
      + snapshot(usage(52091, 21000, 1000, 183), r2, '2026-12-05T20:15:02.004Z'))
    const { entries } = await parseFile(path)
    assert.deepEqual(entries.map(e => [e.id, e.model, e.input, e.cacheRead, e.cacheCreate, e.output]), [
      ['codex:resp_1', 'gpt-6.2-sol (ultrafast)', 21091, 0, 1000, 63],
      ['codex:resp_2', 'gpt-6.2-sol (ultrafast)', 9000, 21000, 0, 120],
    ])
    // GPT-6.2 Ultrafast is 3x Standard during the promotion; writes use the 30-minute rate.
    const expected = 3 * (21091 * 2e-6 + 1000 * 2.5e-6 + 63 * 10e-6)
    assert.ok(Math.abs(entries[0]!.cost - expected) < 1e-12)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a session resumed by an older CLI falls back to token_count snapshots at the next turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-mixed-'))
  try {
    const path = join(dir, 'rollout.jsonl')
    const r1 = usage(1000, 0, 0, 10)
    const r2 = usage(500, 100, 0, 20)
    await writeFile(path,
      context('gpt-6.1-sol')
      + record('resp_a', r1, '2026-12-01T10:00:00.000Z')
      + snapshot(r1, r1, '2026-12-01T10:00:00.010Z')
      + context('gpt-6.1-sol')
      + snapshot(usage(1500, 100, 0, 30), r2, '2026-12-01T10:05:00.000Z')
      // The same snapshot re-emitted after a reconnect must not bill again.
      + snapshot(usage(1500, 100, 0, 30), r2, '2026-12-01T10:05:03.000Z')
      // Anonymous ledger rows are left to their snapshot.
      + line({ timestamp: '2026-12-01T10:06:00.000Z', type: 'token_usage_record', payload: { usage: r1 } }))
    const { entries } = await parseFile(path)
    assert.deepEqual(entries.map(e => [e.id?.startsWith('codex:') ? e.id : 'snapshot', e.input, e.cacheRead, e.output]), [
      ['codex:resp_a', 1000, 0, 10],
      ['snapshot', 400, 100, 20],
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a user fork without a subagent spawn still skips the copied parent history', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-codex-userfork-'))
  try {
    const path = join(dir, 'rollout.jsonl')
    const parent = usage(9000, 0, 0, 500)
    const child = usage(1200, 900, 0, 40)
    await writeFile(path,
      line({ timestamp: '2026-12-02T09:00:00.000Z', type: 'session_meta', payload: { id: 'child', forked_from_id: 'parent', source: 'cli' } })
      + line({ timestamp: '2026-12-02T09:00:00.001Z', type: 'session_meta', payload: { id: 'parent', source: 'cli' } })
      + line({ timestamp: '2026-12-02T09:00:00.002Z', type: 'turn_context', payload: { model: 'gpt-6-astra' } })
      + record('resp_parent', parent, '2026-12-02T09:00:00.003Z')
      + snapshot(parent, parent, '2026-12-02T09:00:00.004Z')
      // No live task_started survives here: the gap after the burst ends the copy.
      + line({ timestamp: '2026-12-02T09:00:00.020Z', type: 'turn_context', payload: { model: 'gpt-6-astra' } })
      + record('resp_child', child, '2026-12-02T09:00:06.000Z')
      + snapshot(usage(10200, 900, 0, 540), child, '2026-12-02T09:00:06.004Z'))
    const { entries } = await parseFile(path)
    assert.deepEqual(entries.map(e => [e.id, e.input, e.cacheRead, e.output]), [['codex:resp_child', 300, 900, 40]])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Codex pricing follows the published December 2026 table and dated promotions', () => {
  const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-15, `${actual} != ${expected}`)
  const dec = Date.UTC(2026, 11, 8)
  // GPT-6.2 Astra list rate and its long-context tier.
  close(codexPriceFor('gpt-6.2-astra', undefined, 0, dec).in, 8e-6)
  close(codexPriceFor('gpt-6.2-astra', undefined, 300_000, dec).out, 60e-6)
  close(codexPriceFor('gpt-6.2-sol', undefined, 300_000, dec).cr, 0.2e-6)
  // Ultrafast: 3x for GPT-6.2 until March 2027 Pacific, 6x after; 6x for GPT-6 Astra.
  close(codexPriceFor('gpt-6.2-sol', 'ultrafast', 0, dec).in, 6e-6)
  close(codexPriceFor('gpt-6.2-sol', 'ultrafast', 0, Date.UTC(2027, 2, 1, 9)).in, 12e-6)
  close(codexPriceFor('gpt-6-astra', 'ultrafast', 0, dec).out, 300e-6)
  // Fast: 2x, except GPT-5.5 at 2.5x.
  close(codexPriceFor('gpt-6.1-terra', 'fast', 0, dec).in, 2e-6)
  close(codexPriceFor('gpt-5.5', 'priority', 0, dec).in, 12.5e-6)
  // GPT-5.6 Sol's $4/$20 promotion ended with November 2026.
  close(codexPriceFor('gpt-5.6-sol', undefined, 0, Date.UTC(2026, 10, 15)).out, 20e-6)
  close(codexPriceFor('gpt-5.6-sol', undefined, 0, dec).out, 30e-6)
  // Industry configurations price as their base model.
  close(codexPriceFor('gpt-6.2-sol-healthcare', undefined, 0, dec).in, 2e-6)
})
