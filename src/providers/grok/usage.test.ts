import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { grokPricingModel, grokTable, parseUnifiedLog, parseUpdatesLog } from './usage'

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'tokmon-grok-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Mirrors a Grok CLI `turn_completed` row from sessions/<cwd>/<id>/updates.jsonl. */
function turnCompleted(o: {
  sessionId?: string
  promptId?: string | null
  eventId?: string | null
  timestamp?: number
  agentTimestampMs?: number | null
  usage?: Record<string, unknown>
  modelUsage?: Record<string, Record<string, unknown>> | null
}): string {
  const modelUsage = o.modelUsage === undefined
    ? {
        'grok-4.6-build': {
          inputTokens: 20_272, outputTokens: 272, totalTokens: 20_544, cachedReadTokens: 11_264,
          cacheCreationTokens: 0, reasoningTokens: 180, costUsdTicks: 230_272_000, modelCalls: 4,
        },
      }
    : o.modelUsage
  return JSON.stringify({
    timestamp: o.timestamp ?? 1_786_372_566,
    method: '_x.ai/session/update',
    params: {
      sessionId: o.sessionId ?? '019fec1a-12f7-72f2-9b1f-7778a00aea3c',
      update: {
        sessionUpdate: 'turn_completed',
        ...(o.promptId === null ? {} : { prompt_id: o.promptId ?? 'prompt-1' }),
        stop_reason: 'end_turn',
        usage: {
          inputTokens: 20_272, outputTokens: 272, totalTokens: 20_544, cachedReadTokens: 11_264,
          cacheCreationTokens: 0, reasoningTokens: 180, costUsdTicks: 230_272_000, modelCalls: 4,
          ...(modelUsage === null ? {} : { modelUsage }),
          ...o.usage,
        },
      },
      _meta: {
        ...(o.eventId === null ? {} : { eventId: o.eventId ?? 'event-1' }),
        ...(o.agentTimestampMs === null ? {} : { agentTimestampMs: o.agentTimestampMs ?? 1_786_372_566_485 }),
      },
    },
  })
}

test('turn_completed rows use modelUsage, split cached input and bill the recorded ticks', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'updates.jsonl')
  await writeFile(path, [
    JSON.stringify({ timestamp: 1_786_372_500, method: '_x.ai/session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } }),
    turnCompleted({}),
  ].join('\n'))
  const [entry, ...rest] = await parseUpdatesLog(path)
  assert.equal(rest.length, 0)
  assert.equal(entry.model, 'grok-4.6-build')
  assert.equal(entry.ts, 1_786_372_566_485)
  assert.equal(entry.input, 20_272 - 11_264)
  assert.equal(entry.cacheRead, 11_264)
  assert.equal(entry.output, 272) // reasoning is already inside output
  assert.equal(entry.count, 4)
  assert.ok(Math.abs(entry.cost - 0.0230272) < 1e-12)
  assert.ok(Math.abs(entry.cacheSavings - 11_264 * (2 - 0.5) / 1e6) < 1e-12)
})

test('a top-level cost is shared across unstamped models by token weight', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'updates.jsonl')
  await writeFile(path, turnCompleted({
    usage: { costUsdTicks: 100_000_000 },
    modelUsage: {
      'grok-4.5': { inputTokens: 1000, outputTokens: 50, cachedReadTokens: 400, costUsdTicks: 50_000_000, modelCalls: 8 },
      'grok-composer-2.5-fast': { inputTokens: 600, outputTokens: 0 },
      'grok-4.7-build-fast': { inputTokens: 200, outputTokens: 100 },
    },
  }))
  const byModel = new Map((await parseUpdatesLog(path)).map(e => [e.model, e]))
  assert.equal(byModel.size, 3)
  assert.ok(Math.abs(byModel.get('grok-4.5')!.cost - 0.005) < 1e-12)
  assert.equal(byModel.get('grok-4.5')!.count, 8)
  // 0.005 left over, split 600:300 between the two unstamped models.
  assert.ok(Math.abs(byModel.get('grok-composer-2.5-fast')!.cost - 0.005 * 600 / 900) < 1e-12)
  assert.ok(Math.abs(byModel.get('grok-4.7-build-fast')!.cost - 0.005 * 300 / 900) < 1e-12)
})

test('unstamped turns are estimated at base rates, and from the summary model without modelUsage', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'updates.jsonl')
  await writeFile(path, turnCompleted({
    usage: { inputTokens: 300_000, cachedReadTokens: 100_000, cacheCreationTokens: 50_000, outputTokens: 1000, costUsdTicks: 0, modelCalls: 0 },
    modelUsage: null,
  }))
  const [entry] = await parseUpdatesLog(path, 'grok-4.7')
  assert.equal(entry.model, 'grok-4.7')
  assert.equal(entry.input, 150_000)
  assert.equal(entry.cacheCreate, 50_000)
  // 300k prompt over an unknown number of calls stays on the base tier.
  const expected = (200_000 * 2 + 100_000 * 0.5 + 1000 * 6) / 1e6
  assert.ok(Math.abs(entry.cost - expected) < 1e-12)
})

test('a per-call prompt at 200k or more bills the whole request at the long-context rate', async (t) => {
  const dir = await tempDir(t)
  const path = join(dir, 'updates.jsonl')
  await writeFile(path, turnCompleted({
    usage: { costUsdTicks: 0 },
    modelUsage: { 'grok-4.7-build': { inputTokens: 400_000, cachedReadTokens: 0, outputTokens: 0, modelCalls: 2 } },
  }))
  const [entry] = await parseUpdatesLog(path)
  assert.ok(Math.abs(entry.cost - 400_000 * 4 / 1e6) < 1e-12)
})

test('forked sessions that copy a parent turn count it once', async (t) => {
  const home = await tempDir(t)
  process.env.XDG_CACHE_HOME = join(home, 'cache')
  const sessions = join(home, '.grok', 'sessions', '%2Ftmp%2Fproj')
  const now = Date.now()
  const shared = turnCompleted({ eventId: 'evt-a', agentTimestampMs: now - 60_000 })
  for (const [sid, lines] of [
    ['019fec1a-0000-7000-8000-00000000000a', [shared]],
    ['019fec1a-0000-7000-8000-00000000000b', [shared, turnCompleted({ eventId: 'evt-b', promptId: 'prompt-2', agentTimestampMs: now - 30_000 })]],
  ] as const) {
    await mkdir(join(sessions, sid), { recursive: true })
    await writeFile(join(sessions, sid, 'updates.jsonl'), lines.join('\n'))
  }
  // Subagent metadata and nested files are not session logs.
  await mkdir(join(sessions, 'x', 'subagents', 'child'), { recursive: true })
  await writeFile(join(sessions, 'x', 'subagents', 'child', 'updates.jsonl'), turnCompleted({ eventId: 'evt-c' }))

  const table = await grokTable('UTC', home)
  const total = table.monthly.reduce((sum, row) => sum + row.input + row.output + row.cacheRead, 0)
  assert.equal(total, 2 * (20_272 + 272))
})

test('model SKU names price as their base model', () => {
  assert.equal(grokPricingModel('grok-4.6-build'), 'grok-4.6')
  assert.equal(grokPricingModel('grok-4.7-build-fast'), 'grok-4.7-fast')
  assert.equal(grokPricingModel('xai/grok-4.5'), 'grok-4.5')
  assert.equal(grokPricingModel('grok-build'), 'grok-build')
})

for (const [model, inputRate, cacheRate, outputRate] of [
  ['grok-4.7', 2, 0.5, 6],
  ['grok-4.6', 2, 0.5, 6],
  ['grok-4.5', 2, 0.3, 6],
  ['grok-build-latest', 2, 0.3, 6],
  ['grok-4.3', 1.25, 0.2, 2.5],
  ['grok-4.20', 1.25, 0.2, 2.5],
  ['grok-code-fast-1', 1, 0.2, 2],
] as const) {
  test(`${model} legacy unified rows switch to long-context rates at 200k prompt tokens`, async (t) => {
    const dir = await tempDir(t)
    const path = join(dir, 'unified.jsonl')
    await writeFile(path, [199_999, 200_000].map((prompt, i) => JSON.stringify({
      sid: 'session', ts: `2026-07-09T10:00:0${i}Z`, msg: 'shell.turn.inference_done',
      ctx: { prompt_tokens: prompt, cached_prompt_tokens: 100_000, completion_tokens: 1000, loop_index: i },
    })).join('\n'))
    const entries = await parseUnifiedLog(path, new Map([['session', model]]))
    assert.equal(entries.length, 2)
    for (const [i, multiplier] of [[0, 1], [1, 2]]) {
      const expected = ((99_999 + i) * inputRate + 100_000 * cacheRate + 1000 * outputRate) * multiplier / 1e6
      assert.ok(Math.abs(entries[i].cost - expected) < 1e-12)
    }
  })
}

test('the legacy unified log stops where session logs start recording turns', async (t) => {
  const home = await tempDir(t)
  process.env.XDG_CACHE_HOME = join(home, 'cache')
  const grok = join(home, '.grok')
  const now = Date.now()
  await mkdir(join(grok, 'logs'), { recursive: true })
  await writeFile(join(grok, 'logs', 'unified.jsonl'), [now - 120_000, now - 10_000].map((ts, i) => JSON.stringify({
    sid: 's', ts: new Date(ts).toISOString(), msg: 'shell.turn.inference_done',
    ctx: { prompt_tokens: 1000, cached_prompt_tokens: 0, completion_tokens: 10, loop_index: i },
  })).join('\n'))
  const session = join(grok, 'sessions', 'proj', 's')
  await mkdir(session, { recursive: true })
  await writeFile(join(session, 'updates.jsonl'), turnCompleted({ sessionId: 's', agentTimestampMs: now - 60_000 }))

  const table = await grokTable('UTC', home)
  const input = table.monthly.reduce((sum, row) => sum + row.input, 0)
  assert.equal(input, 1000 + (20_272 - 11_264))
})
