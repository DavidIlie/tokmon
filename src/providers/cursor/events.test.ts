import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PAGE_SIZE, boundaryOverlap, eventToEntry, fetchScope, pageBody, scopeEntries, type EventsResponse, type PageFetcher, type UsageEvent } from './events'

// Connect-JSON shape of aiserver.v1.UsageEventDisplay as GetFilteredUsageEvents returns it.
const sample: UsageEvent = {
  timestamp: '1765195200000',
  model: 'claude-4.5-sonnet-thinking',
  kind: 'USAGE_EVENT_KIND_INCLUDED_IN_PRO',
  maxMode: false,
  requestsCosts: 0,
  isTokenBasedCall: true,
  tokenUsage: { inputTokens: 1200, outputTokens: 340, cacheWriteTokens: 5000, cacheReadTokens: 21000, totalCents: 4.25 },
  owningUser: '123456',
  cursorTokenFee: 0,
  isChargeable: true,
  chargedCents: 5.1,
  conversationId: 'conv-1',
}

const ev = (i: number, extra: Partial<UsageEvent> = {}): UsageEvent => ({
  ...sample,
  timestamp: String(1765195200000 - i * 1000),
  conversationId: `c${i}`,
  ...extra,
})

test('events map cacheWriteTokens to cache creation and prefer list-price totalCents', () => {
  const e = eventToEntry(sample)!
  assert.equal(e.ts, 1765195200000)
  assert.equal(e.input, 1200)
  assert.equal(e.output, 340)
  assert.equal(e.cacheCreate, 5000)
  assert.equal(e.cacheRead, 21000)
  assert.equal(e.cost, 0.0425)
  assert.equal(e.model, 'claude-4.5-sonnet-thinking')
})

test('chargedCents stands in only when there is no token cost; not-charged kinds are skipped', () => {
  const requestPriced = eventToEntry({ timestamp: '1765195200000', model: 'gpt-5', chargedCents: '8', tokenUsage: null })!
  assert.equal(requestPriced.cost, 0.08)
  assert.equal(eventToEntry({ ...sample, kind: 'USAGE_EVENT_KIND_ERRORED_NOT_CHARGED' }), null)
  assert.equal(eventToEntry({ ...sample, timestamp: '0' }), null)
  assert.equal(eventToEntry({ timestamp: '1765195200000', model: 'x', tokenUsage: {} }), null)
  const stringy = eventToEntry({ timestamp: '1765195200000', model: 'm', tokenUsage: { inputTokens: '10', outputTokens: '2', totalCents: '1.5' } })!
  assert.equal(stringy.input, 10)
  assert.equal(stringy.cost, 0.015)
})

test('identical billed rows stay distinct and scopes do not collide', () => {
  const rows = scopeEntries([sample, sample], 'me')
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0].id, rows[1].id)
  const team = scopeEntries([sample], 't42')
  assert.notEqual(team[0].id, rows[0].id)
})

test('page requests use integer millisecond strings and add teamId+userId for team scopes', () => {
  assert.deepEqual(pageBody({}, 1, 1000.7, 2000.2), { page: 1, pageSize: PAGE_SIZE, startDate: '1000', endDate: '2001' })
  assert.deepEqual(pageBody({ teamId: 42, userId: 7 }, 2, 0, 5), { page: 2, pageSize: PAGE_SIZE, startDate: '0', endDate: '5', teamId: 42, userId: 7 })
})

function pagedFetcher(pages: EventsResponse[]): { fetch: PageFetcher; calls: number[] } {
  const calls: number[] = []
  return {
    calls,
    fetch: async (_scope, page) => {
      calls.push(page)
      return { ok: true, data: pages[page - 1] ?? { totalUsageEventsCount: pages[0]?.totalUsageEventsCount } }
    },
  }
}

test('rows repeated across a page boundary are removed only as far as the total count proves', async () => {
  const first = Array.from({ length: PAGE_SIZE }, (_, i) => ev(i))
  // A new event shifted the listing by two: page 2 starts with page 1's last two rows.
  const second = [ev(PAGE_SIZE - 2), ev(PAGE_SIZE - 1), ev(PAGE_SIZE), ev(PAGE_SIZE + 1)]
  const total = PAGE_SIZE + 2
  const { fetch } = pagedFetcher([
    { totalUsageEventsCount: total, usageEventsDisplay: first },
    { totalUsageEventsCount: total, usageEventsDisplay: second },
  ])
  const r = await fetchScope(fetch, {})
  assert.equal(r.complete, true)
  assert.equal(r.events.length, total)
  assert.equal(new Set(r.events.map(e => e.conversationId)).size, total)
})

test('a full final page is never treated as proof of completion', async () => {
  const first = Array.from({ length: PAGE_SIZE }, (_, i) => ev(i))
  const { fetch, calls } = pagedFetcher([{ totalUsageEventsCount: PAGE_SIZE, usageEventsDisplay: first }])
  const r = await fetchScope(fetch, {})
  assert.deepEqual(calls, [1, 2])
  assert.equal(r.complete, true)
  assert.equal(r.events.length, PAGE_SIZE)
})

test('a changing total count or a failed page marks the scope incomplete', async () => {
  const first = Array.from({ length: PAGE_SIZE }, (_, i) => ev(i))
  const moving = pagedFetcher([
    { totalUsageEventsCount: PAGE_SIZE + 5, usageEventsDisplay: first },
    { totalUsageEventsCount: PAGE_SIZE + 6, usageEventsDisplay: [ev(PAGE_SIZE)] },
  ])
  assert.equal((await fetchScope(moving.fetch, {})).complete, false)

  const failing: PageFetcher = async () => ({ ok: false, status: 401 })
  const r = await fetchScope(failing, {})
  assert.equal(r.complete, false)
  assert.equal(r.authFailed, true)
})

test('an empty Connect response (no fields) is a confirmed empty history', async () => {
  const r = await fetchScope(async () => ({ ok: true, data: {} }), {})
  assert.equal(r.complete, true)
  assert.equal(r.events.length, 0)
})

test('boundaryOverlap finds the longest suffix/prefix match', () => {
  assert.equal(boundaryOverlap(['a', 'b', 'c'], ['b', 'c', 'd']), 2)
  assert.equal(boundaryOverlap(['a', 'b'], ['c']), 0)
  assert.equal(boundaryOverlap([], ['a']), 0)
})
