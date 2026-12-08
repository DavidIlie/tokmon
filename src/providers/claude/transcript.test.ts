import test from 'node:test'
import assert from 'node:assert/strict'
import { ClaudeEntryCollector, claudeEntriesFromLines, parseClaudeLine, type ClaudeParseState } from './transcript'
import { dedupe } from '../usage-core'
import { claudePriceFor, isClaude46OrLater } from './pricing'

const close = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`)

// Shape of a current Claude Code (2.1.3xx) assistant line, content omitted.
function line(overrides: {
  id?: string; requestId?: string | null; ts?: string; model?: string; usage?: Record<string, unknown>; type?: string; sessionId?: string
} = {}) {
  return {
    type: overrides.type ?? 'assistant',
    timestamp: overrides.ts ?? '2026-12-01T10:00:00.000Z',
    sessionId: overrides.sessionId ?? 'session-a',
    ...(overrides.requestId === null ? {} : { requestId: overrides.requestId ?? 'req_1' }),
    message: {
      id: overrides.id ?? 'msg_1',
      model: overrides.model ?? 'claude-opus-5-5',
      usage: {
        input_tokens: 10,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        output_tokens: 100,
        output_tokens_details: { thinking_tokens: 0 },
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        inference_geo: 'global',
        iterations: [],
        speed: 'standard',
        fallback_credit: null,
        ...overrides.usage,
      },
    },
  }
}

test('copies of one response count once at the largest value of each channel', () => {
  const entries = claudeEntriesFromLines([
    line({ usage: { output_tokens: 1 } }), // stream-start placeholder
    line({ usage: { output_tokens: 250, cache_read_input_tokens: 4000 } }),
    line({ usage: { output_tokens: 250, cache_read_input_tokens: 4000 } }),
  ])
  assert.equal(entries.length, 1)
  assert.equal(entries[0].id, 'msg_1:req_1')
  assert.equal(entries[0].output, 250)
  assert.equal(entries[0].cacheRead, 4000)
  close(entries[0].cost, 10 * 4e-6 + 250 * 20e-6 + 4000 * 0.2e-6)
})

test('synthetic placeholders and zero-token records are skipped', () => {
  const entries = claudeEntriesFromLines([
    line({ model: '<synthetic>', usage: { input_tokens: 0, output_tokens: 0 } }),
    line({ id: 'msg_2', usage: { input_tokens: 0, output_tokens: 0 } }),
    { type: 'user', message: { role: 'user', content: 'has "usage" in text' } },
  ])
  assert.equal(entries.length, 0)
})

test('advisor iterations bill on their own model next to the executor', () => {
  const entries = claudeEntriesFromLines([line({
    model: 'claude-sonnet-5-5',
    usage: {
      input_tokens: 100, output_tokens: 1,
      iterations: [
        { type: 'message', input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        { type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 2 },
      ],
    },
  })])
  assert.equal(entries.length, 2)
  const advisor = entries.find(e => e.model === 'opus-5-5')!
  assert.equal(advisor.id, 'msg_1:req_1:advisor:1')
  assert.equal(advisor.input, 10)
  close(advisor.cost, 10 * 4e-6 + 2 * 20e-6)
  assert.equal(entries.find(e => e.model === 'sonnet-5-5')!.input, 100)
})

test('subagent turns embedded in progress lines are unwrapped', () => {
  const nested = line({ id: 'msg_sub', requestId: 'req_sub', model: 'claude-haiku-5-5' })
  const entries = claudeEntriesFromLines([
    { type: 'progress', sessionId: 'session-a', data: { type: 'agent_progress', message: nested } },
  ])
  assert.equal(entries.length, 1)
  assert.equal(entries[0].id, 'msg_sub:req_sub')
  assert.equal(entries[0].model, 'haiku-5-5')
})

test('requestless content blocks of one response merge; reused message ids elsewhere stay apart', () => {
  const entries = claudeEntriesFromLines([
    line({ requestId: null, ts: '2026-12-01T10:00:00.000Z', usage: { output_tokens: 5 } }),
    line({ requestId: null, ts: '2026-12-01T10:00:01.000Z', usage: { output_tokens: 40 } }),
    line({ requestId: null, id: 'other', ts: '2026-12-01T10:00:02.000Z' }),
    // A gateway reusing msg_1 for an independent later response.
    line({ requestId: null, ts: '2026-12-01T11:00:00.000Z', usage: { output_tokens: 7 } }),
  ])
  const first = entries.filter(e => e.id?.startsWith('msg_1:'))
  assert.equal(first.length, 2)
  assert.deepEqual(first.map(e => e.output).sort((a, b) => a - b), [7, 40])
})

test('1-hour cache writes bill at 2x input; the iteration split backs up a missing top-level split', () => {
  const [direct] = claudeEntriesFromLines([line({
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 400, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 } },
  })])
  close(direct.cost, 100 * 5e-6 + 300 * 8e-6)
  const [fromIterations] = claudeEntriesFromLines([line({
    usage: {
      input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 400, cache_creation: null,
      iterations: [{ type: 'message', input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 300 } }],
    },
  })])
  close(fromIterations.cost, direct.cost)
})

test('fast mode and US-only inference stack on the base rate', () => {
  const [fast] = claudeEntriesFromLines([line({ usage: { speed: 'fast', inference_geo: 'us', input_tokens: 1000, output_tokens: 1000 } })])
  assert.equal(fast.model, 'opus-5-5 (fast)')
  close(fast.cost, (1000 * 4e-6 + 1000 * 20e-6) * 2 * 1.1)
})

test('prices: fast multipliers, geo eligibility, legacy and long-context tiers', () => {
  close(claudePriceFor('claude-opus-4-6', 0, 'fast').o, 150e-6)
  close(claudePriceFor('claude-opus-4-8[1m]', 0, 'fast').o, 50e-6)
  close(claudePriceFor('claude-fable-5-2', 0, 'fast').i, 16e-6)
  // inference_geo is a 4.6+ feature; older models never carry the premium.
  close(claudePriceFor('claude-sonnet-4-5-20250929', 0, undefined, 0, 'us').i, 3e-6)
  close(claudePriceFor('claude-sonnet-4-6', 0, undefined, 0, 'us').i, 3.3e-6)
  close(claudePriceFor('claude-sonnet-4-5-20250929', 0, undefined, 250_000).o, 22.5e-6)
  close(claudePriceFor('claude-sonnet-4-6', 0, undefined, 900_000).o, 15e-6)
  close(claudePriceFor('claude-haiku-5-5', 0, undefined, 150_000).i, 0.5e-6)
  close(claudePriceFor('claude-3-5-haiku-20241022').i, 0.8e-6)
  close(claudePriceFor('us.anthropic.claude-opus-4-5-20251101-v1:0').i, 5e-6)
  close(claudePriceFor('claude-opus-4-5@20251101').i, 5e-6)
  close(claudePriceFor('fable-5-1').cr, 0.25e-6)
  assert.equal(isClaude46OrLater('claude-sonnet-4-20250514'), false)
  assert.equal(isClaude46OrLater('claude-opus-5'), true)
  assert.equal(isClaude46OrLater('claude-mythos-5-2'), true)
})

test('lines without a usable timestamp are ignored', () => {
  assert.deepEqual(parseClaudeLine(line({ ts: 'not a date' })), [])
})

test('bare family aliases still bill, at the family\'s newest model; <synthetic> stays skipped', () => {
  const entries = claudeEntriesFromLines([
    line({ id: 'msg_a', model: 'opus', usage: { input_tokens: 1000, output_tokens: 100 } }),
    line({ id: 'msg_b', model: 'sonnet' }),
    line({ id: 'msg_c', model: 'haiku' }),
    line({ id: 'msg_d', model: '<synthetic>' }),
  ])
  assert.deepEqual(entries.map(e => e.model), ['opus', 'sonnet', 'haiku'])
  assert.equal(entries[0].input, 1000)
  close(entries[0].cost, 1000 * 4e-6 + 100 * 20e-6)
  close(claudePriceFor('sonnet').i, 2e-6)
  close(claudePriceFor('haiku').i, 0.1e-6)
})

test('a transcript parsed in byte ranges yields the same entries as one whole-file parse', () => {
  const lines = [
    // Gateway transcript: no request id, one line per content block.
    line({ requestId: null, ts: '2026-12-01T10:00:00.000Z', usage: { output_tokens: 1, cache_read_input_tokens: 100000 } }),
    line({ requestId: null, ts: '2026-12-01T10:00:03.000Z', usage: { output_tokens: 500, cache_read_input_tokens: 100000 } }),
    { type: 'user', sessionId: 'session-a', message: { role: 'user', content: 'tool result' } },
    line({ requestId: null, id: 'msg_2', ts: '2026-12-01T10:00:05.000Z', usage: { output_tokens: 20 } }),
    line({ requestId: null, id: 'msg_2', ts: '2026-12-01T10:00:06.000Z', usage: { output_tokens: 80 } }),
    // A gateway reusing msg_1 for a later, independent response.
    line({ requestId: null, ts: '2026-12-01T11:00:00.000Z', usage: { output_tokens: 7 } }),
    line({ requestId: null, ts: '2026-12-01T11:00:01.000Z', usage: { output_tokens: 9 } }),
    // Claude Code transcript with request ids: a placeholder, then the final copies.
    line({ id: 'msg_3', requestId: 'req_3', ts: '2026-12-01T12:00:00.000Z', usage: { output_tokens: 1 } }),
    line({ id: 'msg_3', requestId: 'req_3', ts: '2026-12-01T12:00:01.000Z', usage: { output_tokens: 300, cache_creation_input_tokens: 50 } }),
    line({
      id: 'msg_4', requestId: 'req_4', ts: '2026-12-01T12:01:00.000Z', model: 'claude-sonnet-5-5',
      usage: { iterations: [{ type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 2 }] },
    }),
    line({
      id: 'msg_4', requestId: 'req_4', ts: '2026-12-01T12:01:02.000Z', model: 'claude-sonnet-5-5',
      usage: { output_tokens: 400, iterations: [{ type: 'advisor_message', model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 30 }] },
    }),
  ]
  const canonical = (entries: ReturnType<typeof claudeEntriesFromLines>) =>
    dedupe(entries).map(e => JSON.stringify(e)).sort()
  const whole = canonical(claudeEntriesFromLines(lines))
  assert.equal(whole.length, 6)

  // Every split point, and every pair of split points, as successive polls would see them.
  const cuts: number[][] = []
  for (let a = 1; a < lines.length; a++) {
    cuts.push([a])
    for (let b = a + 1; b < lines.length; b++) cuts.push([a, b])
  }
  for (const cut of cuts) {
    const bounds = [0, ...cut, lines.length]
    const all: ReturnType<typeof claudeEntriesFromLines> = []
    let state: ClaudeParseState | undefined
    for (let i = 0; i + 1 < bounds.length; i++) {
      const collector = new ClaudeEntryCollector(state)
      for (const l of lines.slice(bounds[i], bounds[i + 1])) collector.add(l)
      const result = collector.finish()
      all.push(...result.entries)
      state = result.state
    }
    assert.deepEqual(canonical(all), whole, `split at ${cut.join(',')}`)
  }
})
