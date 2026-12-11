import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULTS, PROVIDER_IDS, type Config } from '../src/config.ts'
import {
  ConfigUpdateConflictFailure,
  RefreshFailure,
  TOKMON_PROTOCOL_VERSION,
  type ConfigState,
  type RefreshScope,
} from '../src/rpc/contract.ts'
import { createInProcessDaemonClient } from '../src/client/in-process-daemon-client.ts'
import type { RpcConnState } from '../src/client/daemon-rpc-client.ts'
import type { WebSnapshot } from '../src/web/contract.ts'
import type { DataEngine } from '../src/web/data-engine.ts'

function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...DEFAULTS,
    accounts: [],
    disabledProviders: [...PROVIDER_IDS],
    knownProviders: [],
    onboarded: true,
    ...overrides,
  }
}

function makeSnapshot(generatedAt = 1_000): WebSnapshot {
  return {
    version: 'in-process-test',
    generatedAt,
    tz: 'UTC',
    intervalMs: 30_000,
    billingIntervalMs: 60_000,
    providers: [{ id: 'claude', name: 'Claude', color: '#e07a5f' }],
    accounts: [{
      id: 'acc-1',
      providerId: 'claude',
      name: 'Claude',
      color: '#e07a5f',
      homeDir: null,
      hasUsage: true,
      hasBilling: true,
      quotas: [{
        key: 'session',
        label: 'Session',
        role: 'session',
        modelId: null,
        usedPct: 10,
        remainingPct: 90,
        resetsAt: null,
        bounded: true,
        primary: true,
        active: true,
        displayOrder: 0,
        valueText: '10% used',
      }],
      lastActivityAt: generatedAt,
      dashboard: {
        today: { cost: 1, tokens: 10, input: 5, cacheRead: 2, cacheSavings: 0.5 },
        week: { cost: 2, tokens: 20, input: 10, cacheRead: 4, cacheSavings: 1 },
        month: { cost: 3, tokens: 30, input: 15, cacheRead: 6, cacheSavings: 1.5 },
        burnRate: 0.1,
        series: Array.from({ length: 45 }, (_, i) => i),
        lastActivityAt: generatedAt,
      },
      table: {
        daily: [{
          label: '2026-08-08',
          models: ['opus'],
          input: 5,
          output: 5,
          cacheCreate: 1,
          cacheRead: 2,
          cacheSavings: 0.5,
          total: 13,
          cost: 1,
          count: 2,
          breakdown: [{ name: 'opus', input: 5, output: 5, cacheCreate: 1, cacheRead: 2, cacheSavings: 0.5, cost: 1, count: 2 }],
        }],
        weekly: [],
        monthly: [],
      },
      billing: {
        plan: 'max',
        metrics: [
          { label: 'Session', used: 10, limit: 100, format: { kind: 'percent' } },
          { label: 'Weekly', used: 20, limit: 100, format: { kind: 'percent' } },
        ],
        error: null,
        activity: { series: [1, 2], summary: '2 reqs' },
        modelSpend: [{ name: 'opus', usd: 5, requests: 2 }],
      },
      summaryState: 'ready',
      billingState: 'ready',
      tableState: 'ready',
      summaryUpdatedAt: generatedAt,
      billingUpdatedAt: generatedAt,
      tableUpdatedAt: generatedAt,
    }],
    seeded: false,
    peak: { state: 'peak', label: 'Peak', minutesUntilChange: 20 },
  }
}

function makeFakeEngine(opts: {
  initialSnapshot?: WebSnapshot | null
  emitOnSubscribe?: boolean
  onRefresh?: (scope?: RefreshScope) => Promise<void>
} = {}) {
  let current: WebSnapshot | null = opts.initialSnapshot ?? null
  const snapshotSubs = new Set<(snapshot: WebSnapshot) => void>()
  const configSubs = new Set<(config: Config) => void>()
  const refreshCalls: Array<RefreshScope | undefined> = []
  let setConfigCalls = 0

  const engine: DataEngine = {
    snapshot: () => current,
    start: () => {},
    subscribe: (onSnapshot) => {
      if (opts.emitOnSubscribe !== false && current !== null) onSnapshot(current)
      snapshotSubs.add(onSnapshot)
      return () => { snapshotSubs.delete(onSnapshot) }
    },
    subscribeConfig: (onConfig) => {
      configSubs.add(onConfig)
      return () => { configSubs.delete(onConfig) }
    },
    touch: () => {},
    refresh: async (scope) => {
      refreshCalls.push(scope)
      await opts.onRefresh?.(scope)
    },
    setConfig: () => { setConfigCalls++ },
    broadcastConfig: (config) => {
      for (const sub of configSubs) sub(config)
    },
    stop: () => {
      snapshotSubs.clear()
      configSubs.clear()
    },
  }

  return {
    engine,
    snapshotSubs,
    configSubs,
    refreshCalls,
    get setConfigCalls() { return setConfigCalls },
    emitSnapshot(next: WebSnapshot) {
      current = next
      for (const sub of snapshotSubs) sub(next)
    },
  }
}

test('in-process client emits live on microtask, supports reconnectNow no-op, and closes cleanly', async () => {
  const { engine, snapshotSubs, configSubs } = makeFakeEngine({ initialSnapshot: makeSnapshot() })
  const state = { config: testConfig() }
  const states: RpcConnState[] = []
  const client = createInProcessDaemonClient(engine, state, {
    onConn: (connState) => { states.push(connState) },
  })

  // Not yet emitted synchronously; delivered on next microtask.
  assert.deepEqual(states, [])
  await Promise.resolve()
  assert.deepEqual(states, ['live'])

  const snaps: WebSnapshot[] = []
  const cfgs: ConfigState[] = []
  client.subscribeSnapshot(snap => { snaps.push(snap) })
  client.subscribeConfig(cfg => { cfgs.push(cfg) })
  assert.equal(snapshotSubs.size, 1)
  assert.equal(configSubs.size, 1)

  client.reconnectNow()
  assert.deepEqual(states, ['live'])

  await client.close()
  assert.deepEqual(states, ['live', 'closed'])
  assert.equal(snapshotSubs.size, 0)
  assert.equal(configSubs.size, 0)

  // Idempotent close and rejected unary calls after close.
  await client.close()
  assert.deepEqual(states, ['live', 'closed'])
  await assert.rejects(client.getConfig(), /closed/)
  await assert.rejects(client.setConfig({ expectedRevision: 0, config: state.config }), /closed/)
  await assert.rejects(client.refresh('summary'), /closed/)
  await assert.rejects(client.browseFs('~'), /closed/)
})

test('closing before the initial microtask suppresses the live transition', async () => {
  const { engine } = makeFakeEngine()
  const state = { config: testConfig() }
  const states: RpcConnState[] = []
  const client = createInProcessDaemonClient(engine, state, {
    onConn: (connState) => { states.push(connState) },
  })
  await client.close()
  await Promise.resolve()
  assert.deepEqual(states, ['closed'])
})

test('getConfig, setConfig, conflict semantics, and subscribeConfig match RPC parity', async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME
  const tmpDir = await mkdtemp(join(tmpdir(), 'tokmon-in-process-client-'))
  process.env.XDG_CONFIG_HOME = tmpDir

  const { engine } = makeFakeEngine()
  const state = { config: testConfig() }
  const client = createInProcessDaemonClient(engine, state)
  const receivedConfigs: ConfigState[] = []
  const unsub = client.subscribeConfig((cfg) => { receivedConfigs.push(cfg) })

  try {
    const initial = await client.getConfig()
    assert.equal(initial.protocol.version, TOKMON_PROTOCOL_VERSION)
    assert.equal(initial.config.revision, DEFAULTS.revision)

    const updated = await client.setConfig({
      expectedRevision: initial.config.revision,
      config: { ...initial.config, privacyMode: true },
    })
    assert.equal(updated.config.revision, initial.config.revision + 1)
    assert.equal(updated.config.privacyMode, true)
    assert.equal(state.config.revision, updated.config.revision)
    assert.equal(receivedConfigs.length, 1)
    assert.equal(receivedConfigs[0]!.config.revision, updated.config.revision)

    await assert.rejects(
      client.setConfig({
        expectedRevision: initial.config.revision,
        config: { ...initial.config, privacyMode: false },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigUpdateConflictFailure)
        assert.equal(error.kind, 'conflict')
        assert.equal(error.state.config.revision, updated.config.revision)
        return true
      },
    )
  } finally {
    unsub()
    await client.close()
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('subscribeSnapshot delivers current snapshot once and projects when snapshotSurface is desktop', async () => {
  const snap1 = makeSnapshot(1_000)

  // Case 1: real-engine behavior where engine.subscribe emits synchronously.
  const syncFake = makeFakeEngine({ initialSnapshot: snap1, emitOnSubscribe: true })
  const desktopClient = createInProcessDaemonClient(syncFake.engine, { config: testConfig() }, {
    snapshotSurface: 'desktop',
  })
  const desktopReceived: WebSnapshot[] = []
  const unsubDesktop = desktopClient.subscribeSnapshot((s) => { desktopReceived.push(s) })
  assert.equal(desktopReceived.length, 1)
  assert.equal(desktopReceived[0]!.peak, null)
  assert.equal(desktopReceived[0]!.accounts[0]!.dashboard!.series.length, 30)
  assert.equal(desktopReceived[0]!.accounts[0]!.table!.daily.length, 1)
  assert.equal(desktopReceived[0]!.accounts[0]!.table!.daily[0]!.breakdown.length, 1)
  assert.equal(desktopReceived[0]!.accounts[0]!.table!.weekly.length, 0)
  assert.equal(desktopReceived[0]!.accounts[0]!.billing!.metrics.length, 1)
  assert.equal('activity' in desktopReceived[0]!.accounts[0]!.billing!, false)

  syncFake.emitSnapshot(makeSnapshot(2_000))
  assert.equal(desktopReceived.length, 2)
  assert.equal(desktopReceived[1]!.generatedAt, 2_000)
  assert.equal(desktopReceived[1]!.accounts[0]!.table!.weekly.length, 0)

  unsubDesktop()
  syncFake.emitSnapshot(makeSnapshot(3_000))
  assert.equal(desktopReceived.length, 2)
  await desktopClient.close()

  // Case 2: engine double where subscribe does not emit synchronously, yet engine.snapshot() is non-null.
  const lazyFake = makeFakeEngine({ initialSnapshot: snap1, emitOnSubscribe: false })
  const fullClient = createInProcessDaemonClient(lazyFake.engine, { config: testConfig() })
  const fullReceived: WebSnapshot[] = []
  const unsubFull = fullClient.subscribeSnapshot((s) => { fullReceived.push(s) })
  assert.equal(fullReceived.length, 1)
  assert.equal(fullReceived[0], snap1)
  unsubFull()
  await fullClient.close()
})

test('refresh and browseFs match daemon RPC behavior', async () => {
  const { engine, refreshCalls } = makeFakeEngine({
    onRefresh: async (scope) => {
      if (scope === 'billing') {
        throw new AggregateError([new Error('boom')], 'billing refresh failed for 1 account')
      }
    },
  })
  const client = createInProcessDaemonClient(engine, { config: testConfig() })
  try {
    await client.refresh('summary')
    assert.deepEqual(refreshCalls, ['summary'])

    await client.refresh('all')
    assert.deepEqual(refreshCalls, ['summary', 'all'])

    await assert.rejects(
      client.refresh('billing'),
      (error: unknown) => {
        assert.ok(error instanceof RefreshFailure)
        assert.equal(error.kind, 'refresh')
        assert.match(error.message, /billing refresh failed/)
        return true
      },
    )

    const listing = await client.browseFs('~')
    assert.equal(typeof listing.path, 'string')
    assert.ok(Array.isArray(listing.entries))
  } finally {
    await client.close()
  }
})

test('setConfig rejects schema-invalid payloads before persisting', async () => {
  const { engine } = makeFakeEngine()
  const state = { config: testConfig() }
  const client = createInProcessDaemonClient(engine, state)
  try {
    await assert.rejects(
      client.setConfig({
        expectedRevision: -1,
        config: state.config,
      }),
    )
    await assert.rejects(
      client.setConfig({
        expectedRevision: state.config.revision,
        config: { ...state.config, interval: 0 },
      }),
    )
    assert.equal(state.config.revision, DEFAULTS.revision)
  } finally {
    await client.close()
  }
})

test('getConfig, setConfig, and subscribeConfig clone ConfigState to isolate shared daemon state', async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME
  const tmpDir = await mkdtemp(join(tmpdir(), 'tokmon-in-process-clone-'))
  process.env.XDG_CONFIG_HOME = tmpDir

  const { engine } = makeFakeEngine()
  const state = { config: testConfig({ privacyMode: false, allowedHosts: ['example.local'] }) }
  const client = createInProcessDaemonClient(engine, state)
  const pushed: ConfigState[] = []
  const unsub = client.subscribeConfig((cfg) => { pushed.push(cfg) })

  try {
    const initial = await client.getConfig()
    assert.notEqual(initial.config, state.config)
    initial.config.privacyMode = true
    initial.config.allowedHosts.push('mutated.local')
    assert.equal(state.config.privacyMode, false)
    assert.deepEqual(state.config.allowedHosts, ['example.local'])

    const updated = await client.setConfig({
      expectedRevision: state.config.revision,
      config: { ...state.config, privacyMode: true },
    })
    assert.notEqual(updated.config, state.config)
    updated.config.privacyMode = false
    updated.config.allowedHosts.push('mutated-after-set.local')
    assert.equal(state.config.privacyMode, true)
    assert.deepEqual(state.config.allowedHosts, ['example.local'])

    assert.equal(pushed.length, 1)
    assert.notEqual(pushed[0]!.config, state.config)
    pushed[0]!.config.privacyMode = false
    assert.equal(state.config.privacyMode, true)
  } finally {
    unsub()
    await client.close()
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('synchronous close() inside initial subscribeSnapshot callback does not leak an engine listener', async () => {
  const { engine, snapshotSubs } = makeFakeEngine({ initialSnapshot: makeSnapshot(1_000), emitOnSubscribe: true })
  const state = { config: testConfig() }
  const client = createInProcessDaemonClient(engine, state)
  let closePromise: Promise<void> | null = null
  let delivered = 0

  client.subscribeSnapshot(() => {
    delivered += 1
    closePromise = client.close()
  })

  assert.equal(delivered, 1)
  assert.equal(snapshotSubs.size, 0, 'engine snapshot listener must be immediately released')
  await closePromise
})

test('close() rejects new setConfig writes immediately and drains in-flight writes before resolving', async () => {
  const prevXdg = process.env.XDG_CONFIG_HOME
  const tmpDir = await mkdtemp(join(tmpdir(), 'tokmon-in-process-drain-'))
  process.env.XDG_CONFIG_HOME = tmpDir

  const { engine } = makeFakeEngine()
  const state = { config: testConfig() }

  let enteredWrite!: () => void
  const writeStarted = new Promise<void>(resolve => { enteredWrite = resolve })
  let releaseWrite!: () => void
  const writeGate = new Promise<void>(resolve => { releaseWrite = resolve })

  const client = createInProcessDaemonClient(engine, state, {
    runConfigWrite: async (op) => {
      enteredWrite()
      await writeGate
      return op()
    },
  })

  try {
    const inFlight = client.setConfig({
      expectedRevision: state.config.revision,
      config: { ...state.config, privacyMode: true },
    })
    await writeStarted

    let closeResolved = false
    const closing = client.close().then(() => { closeResolved = true })

    // New writes are rejected immediately once close() begins.
    await assert.rejects(
      client.setConfig({
        expectedRevision: state.config.revision,
        config: { ...state.config, privacyMode: false },
      }),
      /closed/,
    )

    // close() stays pending until the in-flight write finishes.
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(closeResolved, false)

    releaseWrite()
    const saved = await inFlight
    assert.equal(saved.config.privacyMode, true)
    assert.equal(saved.config.revision, DEFAULTS.revision + 1)

    await closing
    assert.equal(closeResolved, true)
  } finally {
    releaseWrite()
    await client.close()
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    await rm(tmpDir, { recursive: true, force: true })
  }
})
