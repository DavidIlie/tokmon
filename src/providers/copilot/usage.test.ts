import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { copilotDashboard, copilotSessionStateDir, normalizeCopilotModel, parseCopilotSessionEvents } from './usage'

// Fixtures follow ccusage's Copilot adapter fixtures (session-state/*.jsonl)
// and the Copilot CLI event schema (session.usage_record / session.shutdown).
const receipts = [
  { type: 'session.start', id: 'start-r', timestamp: '2026-02-05T08:59:00.000Z', parentId: null, data: { sessionId: 'session-receipts' } },
  { type: 'session.usage_record', id: 'record-r-1', timestamp: '2026-02-05T09:00:00.000Z', data: { usage: { model: 'claude-sonnet-4.6', interactionType: 'conversation-agent', inputTokens: 1200, outputTokens: 80, cacheReadTokens: 1000, cacheWriteTokens: 100, reasoningTokens: 20, accounting: { sourceSessionId: 'session-receipts', sequence: 1, usageId: 'call-r-1' }, copilotUsage: { totalNanoAiu: 4_000_000_000 } } } },
  { type: 'session.usage_checkpoint', id: 'checkpoint-r-1', timestamp: '2026-02-05T09:00:01.000Z', data: { totalNanoAiu: 4_000_000_000, usageAccountingWatermarks: { 'session-receipts': 1 } } },
  { type: 'session.usage_record', id: 'record-r-3', timestamp: '2026-02-06T10:00:00.000Z', agentId: 'agent-1', data: { usage: { model: 'claude-sonnet-4.6-1m', inputTokens: 500, outputTokens: 60, cacheReadTokens: 400, cacheWriteTokens: 50, accounting: { sourceSessionId: 'session-receipts', sequence: 3 } } } },
  // Totals every call above; counting it would double the receipts.
  { type: 'session.shutdown', id: 'shutdown-r', timestamp: '2026-02-06T11:00:00.000Z', data: { modelMetrics: { 'claude-sonnet-4.6': { usage: { inputTokens: 1700, outputTokens: 140, cacheReadTokens: 1400, cacheWriteTokens: 150 }, requests: { count: 2, cost: 2 } } } } },
]

test('receipts: one entry per call, cache split out of input, credits → dollars, later shutdowns ignored', () => {
  const entries = parseCopilotSessionEvents(receipts, 'session-receipts')
  assert.deepEqual(entries.map(e => [e.id, e.model, e.input, e.output, e.cacheRead, e.cacheCreate, e.count, e.cost]), [
    ['copilot:receipt:session-receipts:1', 'claude-sonnet-4.6', 100, 80, 1000, 100, 1, 0.04],
    ['copilot:receipt:session-receipts:3', 'claude-sonnet-4.6', 50, 60, 400, 50, 1, 0],
  ])
})

test('resumed session shutdowns are cumulative: each reports only its increment', () => {
  const events = [
    { type: 'session.start', timestamp: '2026-01-02T01:20:00.000Z', data: { prompt: 'private' } },
    { type: 'session.shutdown', id: 'shutdown-a-old', timestamp: '2026-01-02T01:20:00.000Z', data: { modelMetrics: { 'claude-opus-4.6-1m': { usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 20, reasoningTokens: 5 }, requests: { count: 1, cost: 999 }, totalNanoAiu: 1_000_000_000 } } } },
    { type: 'session.shutdown', id: 'shutdown-a-latest', timestamp: '2026-01-03T01:20:00.000Z', data: { modelMetrics: { 'claude-opus-4.6-1m': { usage: { inputTokens: 200, outputTokens: 80, cacheReadTokens: 20, cacheWriteTokens: 30, reasoningTokens: 10 }, requests: { count: 3 }, totalNanoAiu: 3_500_000_000 } } } },
  ]
  const entries = parseCopilotSessionEvents(events, 'session-a')
  assert.deepEqual(entries.map(e => [e.ts, e.model, e.input, e.output, e.cacheRead, e.cacheCreate, e.count, e.cost]), [
    [Date.parse('2026-01-02T01:20:00.000Z'), 'claude-opus-4.6', 70, 50, 10, 20, 1, 0.01],
    [Date.parse('2026-01-03T01:20:00.000Z'), 'claude-opus-4.6', 80, 30, 10, 10, 2, 0.025],
  ])
})

test('model ids drop the 1M context suffixes', () => {
  assert.equal(normalizeCopilotModel(' claude-opus-4.7-1m-internal '), 'claude-opus-4.7')
  assert.equal(normalizeCopilotModel('gpt-5.2'), 'gpt-5.2')
})

test('dashboard reads $COPILOT_HOME-style session-state and counts a receipt copied into another session once', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-copilot-usage-'))
  const previousCache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(home, 'cache')
  t.after(async () => {
    if (previousCache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previousCache
    await rm(home, { recursive: true, force: true })
  })
  const now = new Date()
  const ts = new Date(now.getTime() - 60_000).toISOString()
  const record = (session: string) => ({ type: 'session.usage_record', id: `rec-${session}`, timestamp: ts, data: { usage: { model: 'gpt-5.4', inputTokens: 300, outputTokens: 40, cacheReadTokens: 200, cacheWriteTokens: 0, accounting: { sourceSessionId: 'parent', sequence: 7 }, copilotUsage: { totalNanoAiu: 2_000_000_000 } } } })
  for (const session of ['parent', 'child']) {
    const dir = join(copilotSessionStateDir(home), session)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'events.jsonl'), `not json\n${JSON.stringify(record(session))}\n`)
  }
  const data = await copilotDashboard('UTC', home)
  assert.equal(Number(data.today.cost.toFixed(4)), 0.02)
  assert.equal(data.today.tokens, 100 + 40 + 200)
})
