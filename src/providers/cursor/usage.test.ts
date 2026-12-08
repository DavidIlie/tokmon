import assert from 'node:assert/strict'
import { mkdtemp, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cursorTableFull, overlayEntries, resetCursorUsageCacheForTests } from './usage'
import { fakeJwt, jsonResponse, writeAgentAuth } from './test-helpers'
import { cursorAgentAuthFile } from './auth'

const DAY = 86_400_000

test('usage history reads personal and team scopes, then refreshes incrementally', async (t) => {
  resetCursorUsageCacheForTests()
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-usage-'))
  t.after(() => { resetCursorUsageCacheForTests(); return rm(home, { recursive: true, force: true }) })
  let now = Date.parse('2026-12-08T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  await writeAgentAuth(home, fakeJwt({ sub: 'auth0|user_1', exp: Math.floor(now / 1000) + 30 * 86400 }))

  const bodies: any[] = []
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    const method = String(url).split('/').pop()
    if (method === 'GetTeams') return jsonResponse({ teams: [{ id: 42, name: 'Acme' }] })
    if (method === 'GetMe') return jsonResponse({ userId: 7 })
    assert.equal(method, 'GetFilteredUsageEvents')
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    const team = body.teamId === 42
    return jsonResponse({
      totalUsageEventsCount: 1,
      usageEventsDisplay: [{
        timestamp: String(now - DAY),
        model: team ? 'gpt-5' : 'claude-4.5-sonnet',
        kind: 'USAGE_EVENT_KIND_USAGE_BASED',
        tokenUsage: { inputTokens: 100, outputTokens: 10, cacheWriteTokens: 5, cacheReadTokens: 50, totalCents: team ? 3 : 2 },
      }],
    })
  })

  const first = await cursorTableFull('UTC', home)
  const cost = first.daily.reduce((s, r) => s + r.cost, 0)
  assert.ok(Math.abs(cost - 0.05) < 1e-9, `cost ${cost}`)
  assert.equal(first.daily.reduce((s, r) => s + r.cacheCreate, 0), 10)
  assert.deepEqual(bodies.map(b => b.teamId ?? null), [null, 42])
  assert.equal(bodies[1].userId, 7)
  assert.equal(Number(bodies[0].startDate), now - 90 * DAY)

  // Inside the TTL: served from cache.
  await cursorTableFull('UTC', home)
  assert.equal(bodies.length, 2)

  // After the TTL: only the recent tail is re-read, and older cached rows are kept.
  const prev = now
  now += 5 * 60_000
  const second = await cursorTableFull('UTC', home)
  assert.equal(bodies.length, 4)
  assert.equal(Number(bodies[2].startDate), prev - 2 * 3_600_000)
  // Cached rows before the cut are kept; rows the re-read returns from before the
  // cut are ignored, so nothing is counted twice.
  const secondCost = second.daily.reduce((s, r) => s + r.cost, 0)
  assert.ok(Math.abs(secondCost - cost) < 1e-9, `cost ${secondCost}`)
})

test('local composer rows only fill days outside the API window', () => {
  const api = [{ ts: Date.parse('2026-12-05T10:00:00Z'), model: 'm', cost: 1, input: 0, output: 0, cacheCreate: 0, cacheRead: 0, cacheSavings: 0 }]
  const local = [
    { day: '2026-12-05', entry: { ...api[0], cost: 9 } },
    { day: '2026-09-01', entry: { ...api[0], ts: Date.parse('2026-09-01T12:00:00Z'), cost: 2 } },
  ]
  const merged = overlayEntries(api, local, 'UTC')
  assert.deepEqual(merged.map(e => e.cost).sort(), [1, 2])
})

test('a fresh usage cache is served without re-reading the credential', async (t) => {
  resetCursorUsageCacheForTests()
  const home = await mkdtemp(join(tmpdir(), 'tokmon-cursor-usage-cache-'))
  t.after(() => { resetCursorUsageCacheForTests(); return rm(home, { recursive: true, force: true }) })
  let now = Date.parse('2026-12-08T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  await writeAgentAuth(home, fakeJwt({ sub: 'auth0|user_1', exp: Math.floor(now / 1000) + 30 * 86400 }))
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const method = String(url).split('/').pop()
    if (method === 'GetTeams') return jsonResponse({ teams: [] })
    return jsonResponse({
      totalUsageEventsCount: 1,
      usageEventsDisplay: [{ timestamp: String(now - DAY), model: 'gpt-5', kind: 'USAGE_EVENT_KIND_USAGE_BASED', tokenUsage: { inputTokens: 1, totalCents: 4 } }],
    })
  })
  const cost = async () => (await cursorTableFull('UTC', home)).daily.reduce((s, r) => s + r.cost, 0)
  assert.ok(Math.abs(await cost() - 0.04) < 1e-9)
  // With the credential gone, a poll inside the TTL still answers from the cache
  // (proving it never resolved the credential); after the TTL it re-resolves.
  await unlink(cursorAgentAuthFile(home))
  now += 2_000
  assert.ok(Math.abs(await cost() - 0.04) < 1e-9)
  now += 60_000
  assert.equal(await cost(), 0)
})
