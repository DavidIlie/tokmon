import assert from 'node:assert/strict'
import test from 'node:test'
import { Schema } from 'effect'
import { SnapshotEventSchema } from '../rpc/contract'
import type { WebAccount, WebSnapshot } from './contract'
import {
  createSnapshotDeltaDecoder,
  createSnapshotDeltaEncoder,
  scrubUndefinedCached,
  SnapshotDeltaDesyncError,
} from './snapshot-delta'
import { hasAccountTableHistory, projectSnapshotForDesktop } from './snapshot-projection'

const encodeEvent = Schema.encodeUnknownSync(SnapshotEventSchema)
const decodeEvent = Schema.decodeUnknownSync(SnapshotEventSchema)

function account(id: string, overrides: Partial<WebAccount> = {}): WebAccount {
  return {
    id,
    providerId: 'claude',
    name: id,
    color: '#e07a5f',
    homeDir: null,
    hasUsage: true,
    hasBilling: true,
    lastActivityAt: 1_000,
    dashboard: {
      today: { cost: 1, tokens: 10, input: 5, cacheRead: 2, cacheSavings: 0.5 },
      week: { cost: 2, tokens: 20, input: 10, cacheRead: 4, cacheSavings: 1 },
      month: { cost: 3, tokens: 30, input: 15, cacheRead: 6, cacheSavings: 1.5 },
      burnRate: 0.1,
      series: [1, 2, 3],
      lastActivityAt: 1_000,
    },
    table: {
      daily: [{
        label: '2026-08-08', models: ['opus'], input: 5, output: 5, cacheCreate: 1,
        cacheRead: 2, cacheSavings: 0.5, total: 13, cost: 1, count: 2,
        breakdown: [{ name: 'opus', input: 5, output: 5, cacheCreate: 1, cacheRead: 2, cacheSavings: 0.5, cost: 1, count: 2 }],
      }],
      weekly: [],
      monthly: [],
    },
    billing: { plan: 'max', metrics: [], error: null },
    summaryState: 'ready',
    billingState: 'ready',
    tableState: 'ready',
    summaryUpdatedAt: 1_000,
    billingUpdatedAt: 1_000,
    tableUpdatedAt: 1_000,
    ...overrides,
  }
}

function snapshot(accounts: WebAccount[], generatedAt = 1_000): WebSnapshot {
  return {
    version: '0.31.2',
    generatedAt,
    tz: 'UTC',
    intervalMs: 30_000,
    billingIntervalMs: 60_000,
    providers: [{ id: 'claude', name: 'Claude', color: '#e07a5f' }],
    accounts,
    seeded: true,
    peak: null,
  }
}

/** Round-trip through the wire schema exactly as effect rpc's JSON serialization would. */
function overWire(event: unknown): ReturnType<typeof decodeEvent> {
  return decodeEvent(JSON.parse(JSON.stringify(encodeEvent(event))))
}

test('first frame is a full init and decodes to the identical snapshot', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  const source = snapshot([account('a'), account('b')])

  const event = encoder.next(source)
  assert.equal(event._tag, 'init')
  const decoded = decoder.apply(overWire(event) as never)
  assert.deepEqual(decoded, source)
})

test('an unchanged tick produces an empty delta and a faithful snapshot', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  const first = snapshot([account('a'), account('b')])
  decoder.apply(overWire(encoder.next(first)) as never)

  // Same account contents (new generatedAt only) — the engine rebuilds account
  // objects every assembleSnapshot, so content-hash equality must catch this.
  const second = snapshot([account('a'), account('b')], 2_000)
  const event = encoder.next(second)
  assert.equal(event._tag, 'delta')
  assert.equal((event as Extract<typeof event, { _tag: 'delta' }>).upserts.length, 0)

  const decoded = decoder.apply(overWire(event) as never)
  assert.deepEqual(decoded, second)
})

test('a changed heavy section ships only that section', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  const first = snapshot([account('a'), account('b')])
  decoder.apply(overWire(encoder.next(first)) as never)

  const changedDashboard = {
    ...account('a').dashboard!,
    burnRate: 9.9,
  }
  const second = snapshot([account('a', { dashboard: changedDashboard }), account('b')], 2_000)
  const event = encoder.next(second)
  assert.equal(event._tag, 'delta')
  const delta = event as Extract<typeof event, { _tag: 'delta' }>
  assert.equal(delta.upserts.length, 1)
  assert.equal(delta.upserts[0]!.shell.id, 'a')
  assert.ok('dashboard' in delta.upserts[0]!)
  assert.ok(!('table' in delta.upserts[0]!))
  assert.ok(!('billing' in delta.upserts[0]!))

  const decoded = decoder.apply(overWire(event) as never)
  assert.deepEqual(decoded, second)
})

test('shell-only changes (fetch state flip) ship without heavy sections', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  const base = account('a')
  decoder.apply(overWire(encoder.next(snapshot([base]))) as never)

  const second = snapshot([{ ...base, summaryState: 'error' }], 2_000)
  const event = encoder.next(second)
  const delta = event as Extract<typeof event, { _tag: 'delta' }>
  assert.equal(delta.upserts.length, 1)
  assert.ok(!('dashboard' in delta.upserts[0]!))
  assert.ok(!('table' in delta.upserts[0]!))
  assert.ok(!('billing' in delta.upserts[0]!))
  assert.deepEqual(decoder.apply(overWire(event) as never), second)
})

test('account removal via authoritative order needs no upsert', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  decoder.apply(overWire(encoder.next(snapshot([account('a'), account('b')]))) as never)

  const second = snapshot([account('b')], 2_000)
  const event = encoder.next(second)
  const delta = event as Extract<typeof event, { _tag: 'delta' }>
  assert.equal(delta.upserts.length, 0)
  const decoded = decoder.apply(overWire(event) as never)
  assert.deepEqual(decoded, second)
  assert.equal(decoded.accounts.length, 1)
})

test('a new account arrives with all sections present', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  decoder.apply(overWire(encoder.next(snapshot([account('a')]))) as never)

  const second = snapshot([account('a'), account('c', { dashboard: null, table: null, billing: null })], 2_000)
  const event = encoder.next(second)
  const delta = event as Extract<typeof event, { _tag: 'delta' }>
  assert.equal(delta.upserts.length, 1)
  assert.ok('dashboard' in delta.upserts[0]! && 'table' in delta.upserts[0]! && 'billing' in delta.upserts[0]!)
  assert.deepEqual(decoder.apply(overWire(event) as never), second)
})

test('null transitions are sent explicitly, never confused with unchanged', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  decoder.apply(overWire(encoder.next(snapshot([account('a')]))) as never)

  const second = snapshot([account('a', { billing: null })], 2_000)
  const event = encoder.next(second)
  const delta = event as Extract<typeof event, { _tag: 'delta' }>
  assert.equal(delta.upserts.length, 1)
  assert.ok('billing' in delta.upserts[0]!)
  assert.equal(delta.upserts[0]!.billing, null)
  const decoded = decoder.apply(overWire(event) as never)
  assert.equal(decoded.accounts[0]!.billing, null)
})

test('reorder without content change ships zero upserts and applies the new order', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  decoder.apply(overWire(encoder.next(snapshot([account('a'), account('b'), account('c')]))) as never)

  const reordered = snapshot([account('c'), account('a'), account('b')], 2_000)
  const event = encoder.next(reordered)
  const delta = event as Extract<typeof event, { _tag: 'delta' }>
  assert.equal(delta.upserts.length, 0)
  const decoded = decoder.apply(overWire(event) as never)
  assert.deepEqual(decoded.accounts.map(a => a.id), ['c', 'a', 'b'])
  assert.deepEqual(decoded, reordered)
})

test('decoder throws SnapshotDeltaDesyncError on a delta before any init', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  encoder.next(snapshot([account('a')]))
  const delta = encoder.next(snapshot([account('a')], 2_000))
  assert.throws(() => decoder.apply(overWire(delta) as never), SnapshotDeltaDesyncError)
})

test('decoder throws SnapshotDeltaDesyncError on a frame referencing unknown accounts', () => {
  const encoderA = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  decoder.apply(overWire(encoderA.next(snapshot([account('a')]))) as never)

  // A delta produced against different prior state (simulated lost frame).
  const encoderB = createSnapshotDeltaEncoder()
  encoderB.next(snapshot([account('a'), account('ghost')]))
  const bad = encoderB.next(snapshot([account('a'), account('ghost')], 2_000))
  assert.throws(() => decoder.apply(overWire(bad) as never), SnapshotDeltaDesyncError)
})

test('long stream of mixed mutations stays byte-faithful', () => {
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  let accounts = [account('a'), account('b'), account('c')]
  let current = snapshot(accounts)
  assert.deepEqual(decoder.apply(overWire(encoder.next(current)) as never), current)

  for (let tick = 1; tick <= 25; tick++) {
    accounts = accounts.map((existing, index) => {
      // Rotate mutations: dashboard churn, billing churn, quota flip, no-op.
      if (tick % 3 === 0 && index === 0) {
        return { ...existing, dashboard: { ...existing.dashboard!, burnRate: tick } }
      }
      if (tick % 4 === 0 && index === 1) {
        return { ...existing, billing: { plan: `plan-${tick}`, metrics: [], error: null } }
      }
      if (tick % 5 === 0 && index === 2) {
        return { ...existing, billingState: tick % 2 ? 'error' as const : 'ready' as const }
      }
      return existing
    })
    if (tick === 10) accounts = accounts.filter(a => a.id !== 'b')
    if (tick === 15) accounts = [...accounts, account('d')]
    current = snapshot(accounts, 1_000 + tick)
    const decoded = decoder.apply(overWire(encoder.next(current)) as never)
    assert.deepEqual(decoded, current, `tick ${tick} diverged`)
  }
})

test('scrubUndefinedCached is copy-on-write, caches per object, and preserves NaN/Infinity', () => {
  const clean = {
    a: 1,
    nested: { b: 'ok', arr: [1, 2, 3] },
    nanValue: Number.NaN,
    infValue: Number.POSITIVE_INFINITY,
  }
  const scrubbedClean = scrubUndefinedCached(clean)
  assert.equal(scrubbedClean, clean)
  assert.equal(scrubbedClean.nested, clean.nested)
  assert.equal(scrubbedClean.nested.arr, clean.nested.arr)
  assert.ok(Number.isNaN(scrubbedClean.nanValue))
  assert.equal(scrubbedClean.infValue, Number.POSITIVE_INFINITY)

  const unchangedChild = { keep: true, count: 42 }
  const dirty = {
    keep: unchangedChild,
    dropMe: undefined as string | undefined,
    nested: { ok: 1, omit: undefined as number | undefined },
    nanValue: Number.NaN,
  }
  const scrubbedDirty = scrubUndefinedCached(dirty)
  assert.notEqual(scrubbedDirty, dirty)
  assert.equal(scrubbedDirty.keep, unchangedChild)
  assert.equal('dropMe' in scrubbedDirty, false)
  assert.equal('omit' in scrubbedDirty.nested, false)
  assert.ok(Number.isNaN(scrubbedDirty.nanValue))
  // Repeated calls return the exact cached scrubbed instance.
  assert.equal(scrubUndefinedCached(dirty), scrubbedDirty)
})

test('projectSnapshotForDesktop bounds tables to 30d/6m, strips heavy fields, and emits zero upserts when stripped fields change', () => {
  const richMetrics = [
    { label: 'Session', used: 20, limit: 100, format: { kind: 'percent' as const } },
    { label: 'Weekly', used: 40, limit: 100, format: { kind: 'percent' as const } },
  ]
  const quotas = [
    {
      key: 'session',
      label: 'Session',
      role: 'session' as const,
      modelId: null,
      usedPct: 20,
      remainingPct: 80,
      resetsAt: null,
      bounded: true,
      primary: true,
      active: true,
      displayOrder: 0,
      valueText: '20% used',
    },
  ]
  const series = Array.from({ length: 45 }, (_, i) => i + 1)
  const makeRow = (label: string, cost: number) => ({
    label,
    models: ['opus'],
    input: 5,
    output: 5,
    cacheCreate: 1,
    cacheRead: 2,
    cacheSavings: 0.5,
    total: 13,
    cost,
    count: 2,
    breakdown: [{ name: 'opus', input: 5, output: 5, cacheCreate: 1, cacheRead: 2, cacheSavings: 0.5, cost, count: 2 }],
  })
  const makeAccount = (oldCost: number, recentCost: number, includeQuotas: boolean): WebAccount => account(
    includeQuotas ? 'with-quotas' : 'legacy',
    {
      ...(includeQuotas ? { quotas } : {}),
      dashboard: {
        ...account('x').dashboard!,
        series,
      },
      table: {
        daily: Array.from({ length: 36 }, (_, i) =>
          makeRow(`2026-07-${String(i + 1).padStart(2, '0')}`, i < 6 ? oldCost : recentCost + i),
        ),
        weekly: [makeRow('2026-W30', oldCost), makeRow('2026-W31', oldCost + 1)],
        monthly: Array.from({ length: 9 }, (_, i) =>
          makeRow(`2026-${String(i + 1).padStart(2, '0')}`, i < 3 ? oldCost : i + 1),
        ),
      },
      billing: {
        plan: 'max',
        metrics: richMetrics,
        error: null,
        activity: { series: [1, 2, 3], summary: '3 reqs' },
        modelSpend: [{ name: 'opus', usd: 12.5, requests: 4 }],
      },
    },
  )

  const snap1: WebSnapshot = {
    ...snapshot([makeAccount(1, 10, true), makeAccount(1, 10, false)], 1_000),
    peak: { state: 'peak', label: 'Peak', minutesUntilChange: 30 },
  }
  const proj1 = projectSnapshotForDesktop(snap1)
  assert.equal(projectSnapshotForDesktop(snap1), proj1)
  assert.equal(projectSnapshotForDesktop(proj1), proj1)
  assert.equal(proj1.peak, null)

  const [withQuotas, legacy] = proj1.accounts
  assert.ok(withQuotas && legacy)
  assert.equal(hasAccountTableHistory(withQuotas), true)
  assert.equal(withQuotas.table!.daily.length, 30)
  assert.equal(withQuotas.table!.daily[0]!.label, '2026-07-07')
  assert.equal(withQuotas.table!.daily[29]!.label, '2026-07-36')
  assert.equal(withQuotas.table!.daily[0]!.breakdown.length, 1)
  assert.equal(withQuotas.table!.daily[0]!.breakdown[0]!.name, 'opus')
  assert.equal(withQuotas.table!.weekly.length, 0)
  assert.equal(withQuotas.table!.monthly.length, 6)
  assert.equal(withQuotas.table!.monthly[0]!.label, '2026-04')
  assert.equal(withQuotas.table!.monthly[5]!.label, '2026-09')
  assert.equal(withQuotas.dashboard!.series.length, 30)
  assert.deepEqual(withQuotas.dashboard!.series, series.slice(-30))
  assert.equal('activity' in withQuotas.billing!, false)
  assert.equal('modelSpend' in withQuotas.billing!, false)
  assert.equal(withQuotas.billing!.metrics.length, 1)
  // Legacy account without `quotas` keeps full billing.metrics intact while stripping extras.
  assert.equal(legacy.billing!.metrics.length, 2)
  assert.equal('activity' in legacy.billing!, false)
  assert.equal('modelSpend' in legacy.billing!, false)

  // Updating only stripped rows (daily older than 30d, weekly, monthly older than 6m, peak)
  // produces an identical projected table content and ZERO delta upserts.
  const encoder = createSnapshotDeltaEncoder()
  const decoder = createSnapshotDeltaDecoder()
  const initFrame = encoder.next(proj1)
  assert.equal(initFrame._tag, 'init')
  assert.deepEqual(decoder.apply(overWire(initFrame) as never), proj1)

  const snap2: WebSnapshot = {
    ...snapshot([makeAccount(999, 10, true), makeAccount(888, 10, false)], 2_000),
    peak: { state: 'off-peak', label: 'Off-peak', minutesUntilChange: 120 },
  }
  const proj2 = projectSnapshotForDesktop(snap2)
  const deltaFrame = encoder.next(proj2)
  assert.equal(deltaFrame._tag, 'delta')
  assert.equal((deltaFrame as Extract<typeof deltaFrame, { _tag: 'delta' }>).upserts.length, 0)
  assert.deepEqual(decoder.apply(overWire(deltaFrame) as never), proj2)

  // Updating a row within the last 30 days DOES ship a table upsert with breakdown intact.
  const snap3: WebSnapshot = {
    ...snapshot([makeAccount(999, 55, true), makeAccount(888, 10, false)], 3_000),
    peak: null,
  }
  const proj3 = projectSnapshotForDesktop(snap3)
  const deltaFrame3 = encoder.next(proj3)
  assert.equal(deltaFrame3._tag, 'delta')
  const upserts3 = (deltaFrame3 as Extract<typeof deltaFrame3, { _tag: 'delta' }>).upserts
  assert.equal(upserts3.length, 1)
  assert.ok('table' in upserts3[0]!)
  const decoded3 = decoder.apply(overWire(deltaFrame3) as never)
  assert.deepEqual(decoded3, proj3)
  assert.equal(decoded3.accounts[0]!.table!.daily[0]!.cost, 55 + 6)
  assert.equal(decoded3.accounts[0]!.table!.daily[0]!.breakdown[0]!.cost, 55 + 6)
})

test('projectSnapshotForDesktop drops sparse rows older than 30d/6m in snapshot.tz and invalidates table cache on rollover', () => {
  const makeRow = (label: string, cost: number) => ({
    label,
    models: ['opus'],
    input: 5,
    output: 5,
    cacheCreate: 0,
    cacheRead: 0,
    cacheSavings: 0,
    total: 10,
    cost,
    count: 1,
    breakdown: [{ name: 'opus', input: 5, output: 5, cacheCreate: 0, cacheRead: 0, cacheSavings: 0, cost, count: 1 }],
  })
  const sharedTable = {
    daily: [
      makeRow('2026-06-01', 10),
      makeRow('2026-07-02', 20),
      makeRow('2026-07-31', 30),
    ],
    weekly: [],
    monthly: [
      makeRow('2026-01', 100),
      makeRow('2026-02', 200),
      makeRow('2026-07', 300),
    ],
  }
  const baseAccount = account('sparse', { table: sharedTable })

  // On 2026-07-31 UTC: 30-day cutoff is 2026-07-02, 6-month cutoff is 2026-02.
  const julySnap = {
    ...snapshot([baseAccount], Date.UTC(2026, 6, 31, 12, 0, 0)),
    tz: 'UTC',
  }
  const julyProjected = projectSnapshotForDesktop(julySnap)
  assert.deepEqual(julyProjected.accounts[0]!.table!.daily.map(r => r.label), ['2026-07-02', '2026-07-31'])
  assert.deepEqual(julyProjected.accounts[0]!.table!.monthly.map(r => r.label), ['2026-02', '2026-07'])

  // Next day (2026-08-01 UTC) reusing the exact same TableData object reference:
  // 30-day cutoff moves to 2026-07-03 and 6-month cutoff moves to 2026-03.
  const augSnap = {
    ...snapshot([baseAccount], Date.UTC(2026, 7, 1, 12, 0, 0)),
    tz: 'UTC',
  }
  const augProjected = projectSnapshotForDesktop(augSnap)
  assert.deepEqual(augProjected.accounts[0]!.table!.daily.map(r => r.label), ['2026-07-31'])
  assert.deepEqual(augProjected.accounts[0]!.table!.monthly.map(r => r.label), ['2026-07'])
})
