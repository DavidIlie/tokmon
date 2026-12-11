import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { layerWebSocket, NodeWS } from '@effect/platform-node/NodeSocket'
import { Effect, Exit, Layer, Scope, Stream } from 'effect'
import { RpcClient, RpcSerialization, RpcServer } from 'effect/unstable/rpc'
import { DEFAULTS, PROVIDER_IDS, type Config } from '../config'
import { ConfigUpdateConflictFailure, TOKMON_WS_METHODS, TOKMON_WS_PATH, TokmonRpcGroup, type SnapshotEventWire } from '../rpc/contract'
import { createDaemonRpcClient } from '../client/daemon-rpc-client'
import { listenOrSkip } from '../test-helpers'
import type { WebAccount, WebSnapshot } from './contract'
import { toConfigState } from './config-control'
import type { DataEngine } from './data-engine'
import { createSnapshotDeltaEncoder } from './snapshot-delta'
import { isLoopbackRemoteAddress, mountWsRpc } from './ws'

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`${label} was not reached within ${timeoutMs}ms`)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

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

function sampleAccount(id: string, dailyCost: number): WebAccount {
  return {
    id,
    providerId: 'claude',
    name: id,
    color: '#e07a5f',
    homeDir: null,
    hasUsage: true,
    hasBilling: true,
    quotas: [{
      key: 'session',
      label: 'Session',
      role: 'session',
      modelId: null,
      usedPct: 25,
      remainingPct: 75,
      resetsAt: null,
      bounded: true,
      primary: true,
      active: true,
      displayOrder: 0,
      valueText: '25% used',
    }],
    lastActivityAt: 1_000,
    dashboard: {
      today: { cost: 1, tokens: 10, input: 5, cacheRead: 2, cacheSavings: 0.5 },
      week: { cost: 2, tokens: 20, input: 10, cacheRead: 4, cacheSavings: 1 },
      month: { cost: 3, tokens: 30, input: 15, cacheRead: 6, cacheSavings: 1.5 },
      burnRate: 0.1,
      series: Array.from({ length: 40 }, (_, i) => i),
      lastActivityAt: 1_000,
    },
    table: {
      daily: [
        {
          label: '2026-08-08',
          models: ['opus'],
          input: 5,
          output: 5,
          cacheCreate: 1,
          cacheRead: 2,
          cacheSavings: 0.5,
          total: 13,
          cost: dailyCost,
          count: 2,
          breakdown: [{ name: 'opus', input: 5, output: 5, cacheCreate: 1, cacheRead: 2, cacheSavings: 0.5, cost: dailyCost, count: 2 }],
        },
        {
          label: '2026-08-07',
          models: ['sonnet'],
          input: 2,
          output: 2,
          cacheCreate: 0,
          cacheRead: 0,
          cacheSavings: 0,
          total: 4,
          cost: 0.5,
          count: 1,
          breakdown: [{ name: 'sonnet', input: 2, output: 2, cacheCreate: 0, cacheRead: 0, cacheSavings: 0, cost: 0.5, count: 1 }],
        },
      ],
      weekly: [],
      monthly: [],
    },
    billing: {
      plan: 'max',
      metrics: [
        { label: 'Session', used: 25, limit: 100, format: { kind: 'percent' } },
        { label: 'Weekly', used: 50, limit: 100, format: { kind: 'percent' } },
      ],
      error: null,
      activity: { series: [1, 2, 3], summary: '3 reqs' },
      modelSpend: [{ name: 'opus', usd: 10, requests: 2 }],
    },
    summaryState: 'ready',
    billingState: 'ready',
    tableState: 'ready',
    summaryUpdatedAt: 1_000,
    billingUpdatedAt: 1_000,
    tableUpdatedAt: 1_000,
  }
}

function makeSnapshot(dailyCost: number, generatedAt: number): WebSnapshot {
  return {
    version: 'transport-test',
    generatedAt,
    tz: 'UTC',
    intervalMs: 30_000,
    billingIntervalMs: 60_000,
    providers: [{ id: 'claude', name: 'Claude', color: '#e07a5f' }],
    accounts: [sampleAccount('a', dailyCost)],
    seeded: false,
    peak: { state: 'peak', label: 'Peak', minutesUntilChange: 15 },
  }
}

function makeControllableEngine(initial: WebSnapshot) {
  let current: WebSnapshot | null = initial
  const snapshotSubs = new Set<(snapshot: WebSnapshot) => void>()
  const configSubs = new Set<(config: Config) => void>()
  const engine: DataEngine = {
    snapshot: () => current,
    start: () => {},
    subscribe: (onSnapshot) => {
      if (current) onSnapshot(current)
      snapshotSubs.add(onSnapshot)
      return () => { snapshotSubs.delete(onSnapshot) }
    },
    subscribeConfig: (onConfig) => {
      configSubs.add(onConfig)
      return () => { configSubs.delete(onConfig) }
    },
    touch: () => {},
    refresh: async () => {},
    setConfig: () => {},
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
    emitSnapshot(next: WebSnapshot) {
      current = next
      for (const sub of snapshotSubs) sub(next)
    },
  }
}

async function startTestServer(
  engine: DataEngine,
  config: Config = testConfig(),
  beforeUpgrade?: (req: IncomingMessage) => void,
) {
  const server: Server = createServer()
  const state = { config }
  const closeRpc = await mountWsRpc(server, { engine, state })
  if (beforeUpgrade) {
    server.prependListener('upgrade', (req) => { beforeUpgrade(req) })
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    state,
    stop: async () => {
      await closeRpc()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

test('isLoopbackRemoteAddress classifies loopback vs LAN addresses', () => {
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('127.0.0.2'), true)
  assert.equal(isLoopbackRemoteAddress('::1'), true)
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true)
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.2'), true)
  assert.equal(isLoopbackRemoteAddress('192.168.1.42'), false)
  assert.equal(isLoopbackRemoteAddress('::ffff:10.0.0.5'), false)
  assert.equal(isLoopbackRemoteAddress(undefined), false)
})

test('loopback WS upgrades strip permessage-deflate while non-loopback upgrades negotiate it', async (t) => {
  const { engine } = makeControllableEngine(makeSnapshot(1, 1_000))

  // 1. Real loopback client: server deletes sec-websocket-extensions, so no deflate negotiated.
  const loopbackListening = await listenOrSkip(t, () => startTestServer(engine))
  if (!loopbackListening) return
  const loopbackServer = loopbackListening.value
  try {
    const ext = await new Promise<string | undefined>((resolve, reject) => {
      const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${loopbackServer.port}${TOKMON_WS_PATH}`, {
        perMessageDeflate: true,
      })
      let negotiated: string | undefined
      ws.once('upgrade', (res) => {
        negotiated = res.headers['sec-websocket-extensions']
      })
      ws.once('open', () => {
        ws.close()
        resolve(negotiated)
      })
      ws.once('error', reject)
    })
    assert.equal(ext, undefined)
  } finally {
    await loopbackServer.stop()
  }

  // 2. Simulated non-127.0.0.1 loopback remoteAddress (::ffff:127.0.0.2): still strips permessage-deflate.
  const mappedLoopbackListening = await listenOrSkip(t, () => startTestServer(
    engine,
    testConfig(),
    (req) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '::ffff:127.0.0.2',
        configurable: true,
      })
    },
  ))
  if (!mappedLoopbackListening) return
  const mappedLoopbackServer = mappedLoopbackListening.value
  try {
    const ext = await new Promise<string | undefined>((resolve, reject) => {
      const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${mappedLoopbackServer.port}${TOKMON_WS_PATH}`, {
        perMessageDeflate: true,
      })
      let negotiated: string | undefined
      ws.once('upgrade', (res) => {
        negotiated = res.headers['sec-websocket-extensions']
      })
      ws.once('open', () => {
        ws.close()
        resolve(negotiated)
      })
      ws.once('error', reject)
    })
    assert.equal(ext, undefined)
  } finally {
    await mappedLoopbackServer.stop()
  }

  // 3. Simulated non-loopback remoteAddress: server preserves sec-websocket-extensions and negotiates permessage-deflate.
  const remoteListening = await listenOrSkip(t, () => startTestServer(
    engine,
    testConfig({ allowNetworkAccess: true }),
    (req) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: '192.168.1.50',
        configurable: true,
      })
    },
  ))
  if (!remoteListening) return
  const remoteServer = remoteListening.value
  try {
    const ext = await new Promise<string | undefined>((resolve, reject) => {
      const ws = new NodeWS.WebSocket(`ws://127.0.0.1:${remoteServer.port}${TOKMON_WS_PATH}`, {
        perMessageDeflate: true,
      })
      let negotiated: string | undefined
      ws.once('upgrade', (res) => {
        negotiated = res.headers['sec-websocket-extensions']
      })
      ws.once('open', () => {
        ws.close()
        resolve(negotiated)
      })
      ws.once('error', reject)
    })
    assert.ok(ext?.includes('permessage-deflate'), `expected permessage-deflate header, got ${ext}`)
  } finally {
    await remoteServer.stop()
  }
})

test('?encoding=msgpack supports full getConfig, setConfig, and snapshot init/delta round-trips alongside legacy JSON clients', async (t) => {
  const prevXdg = process.env.XDG_CONFIG_HOME
  const tmpDir = await mkdtemp(join(tmpdir(), 'tokmon-ws-transport-'))
  process.env.XDG_CONFIG_HOME = tmpDir

  const { engine, emitSnapshot } = makeControllableEngine(makeSnapshot(1, 1_000))
  const listening = await listenOrSkip(t, () => startTestServer(engine))
  if (!listening) {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    await rm(tmpDir, { recursive: true, force: true })
    return
  }
  const server = listening.value

  const msgpackClient = createDaemonRpcClient(server.url, {
    transport: 'node',
    encoding: 'msgpack',
    reconnectAttempts: 0,
    requestTimeoutMs: 2_000,
  })
  const jsonClient = createDaemonRpcClient(server.url, {
    transport: 'node',
    encoding: 'json',
    reconnectAttempts: 0,
    requestTimeoutMs: 2_000,
  })

  const msgpackSnapshots: WebSnapshot[] = []
  const jsonSnapshots: WebSnapshot[] = []
  const unsubMsgPack = msgpackClient.subscribeSnapshot((snap) => { msgpackSnapshots.push(snap) })
  const unsubJson = jsonClient.subscribeSnapshot((snap) => { jsonSnapshots.push(snap) })

  try {
    // Verify init snapshot on both encodings.
    await waitFor(
      () => msgpackSnapshots.length >= 1 && jsonSnapshots.length >= 1,
      'initial snapshots on both msgpack and json clients',
    )
    assert.equal(msgpackSnapshots[0]!.accounts[0]!.table!.daily.length, 2)
    assert.deepEqual(msgpackSnapshots[0], jsonSnapshots[0])

    // Verify delta snapshot on both encodings.
    const nextSnap = makeSnapshot(42, 2_000)
    emitSnapshot(nextSnap)
    await waitFor(
      () => msgpackSnapshots.length >= 2 && jsonSnapshots.length >= 2,
      'delta snapshots on both msgpack and json clients',
    )
    assert.equal(msgpackSnapshots[1]!.accounts[0]!.table!.daily[0]!.cost, 42)
    assert.deepEqual(msgpackSnapshots[1], nextSnap)
    assert.deepEqual(jsonSnapshots[1], nextSnap)

    // Verify getConfig + setConfig + conflict round-trip over msgpack.
    const initialCfg = await msgpackClient.getConfig()
    assert.equal(initialCfg.config.revision, DEFAULTS.revision)

    const updated = await msgpackClient.setConfig({
      expectedRevision: initialCfg.config.revision,
      config: { ...initialCfg.config, privacyMode: true },
    })
    assert.equal(updated.config.revision, initialCfg.config.revision + 1)
    assert.equal(updated.config.privacyMode, true)

    // Stale revision returns typed conflict failure over msgpack.
    await assert.rejects(
      msgpackClient.setConfig({
        expectedRevision: initialCfg.config.revision,
        config: { ...initialCfg.config, privacyMode: false },
      }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigUpdateConflictFailure)
        assert.equal(error.state.config.revision, updated.config.revision)
        return true
      },
    )

    // Legacy JSON client still reads the updated revision cleanly.
    const jsonCfg = await jsonClient.getConfig()
    assert.equal(jsonCfg.config.revision, updated.config.revision)
    assert.equal(jsonCfg.config.privacyMode, true)
  } finally {
    unsubMsgPack()
    unsubJson()
    await msgpackClient.close()
    await jsonClient.close()
    await server.stop()
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = prevXdg
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test('surface: desktop projects snapshots upstream with bounded 30d/6m tables and emits zero upserts on stripped-field changes', async (t) => {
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
  const makeRichSnapshot = (oldCost: number, generatedAt: number): WebSnapshot => {
    const base = makeSnapshot(1, generatedAt)
    return {
      ...base,
      accounts: [{
        ...base.accounts[0]!,
        table: {
          daily: Array.from({ length: 35 }, (_, i) =>
            makeRow(`2026-07-${String(i + 1).padStart(2, '0')}`, i < 5 ? oldCost : i + 1),
          ),
          weekly: [makeRow('2026-W30', oldCost), makeRow('2026-W31', oldCost + 1)],
          monthly: Array.from({ length: 8 }, (_, i) =>
            makeRow(`2026-${String(i + 1).padStart(2, '0')}`, i < 2 ? oldCost : i + 1),
          ),
        },
      }],
    }
  }

  const { engine, emitSnapshot } = makeControllableEngine(makeRichSnapshot(1, 1_000))
  const listening = await listenOrSkip(t, () => startTestServer(engine))
  if (!listening) return
  const server = listening.value

  const desktopClient = createDaemonRpcClient(server.url, {
    transport: 'node',
    encoding: 'msgpack',
    snapshotSurface: 'desktop',
    reconnectAttempts: 0,
    requestTimeoutMs: 2_000,
  })
  const fullClient = createDaemonRpcClient(server.url, {
    transport: 'node',
    encoding: 'json',
    snapshotSurface: 'full',
    reconnectAttempts: 0,
    requestTimeoutMs: 2_000,
  })

  // Also observe raw SnapshotEventWire frames directly via Effect RpcClient to assert 0 upserts when only stripped rows change.
  const rawEvents: SnapshotEventWire[] = []
  const rawStreamPromise = Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(TokmonRpcGroup)
        yield* client[TOKMON_WS_METHODS.snapshot]({ surface: 'desktop' }).pipe(
          Stream.take(2),
          Stream.runForEach((event) => Effect.sync(() => { rawEvents.push(event) })),
        )
      }).pipe(
        Effect.provide(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(Layer.mergeAll(
              layerWebSocket(`ws://127.0.0.1:${server.port}${TOKMON_WS_PATH}`),
              RpcSerialization.layerJson,
            )),
          ),
        ),
      ),
    ),
  )

  const desktopSnaps: WebSnapshot[] = []
  const fullSnaps: WebSnapshot[] = []
  const unsubDesktop = desktopClient.subscribeSnapshot((snap) => { desktopSnaps.push(snap) })
  const unsubFull = fullClient.subscribeSnapshot((snap) => { fullSnaps.push(snap) })

  try {
    await waitFor(
      () => desktopSnaps.length >= 1 && fullSnaps.length >= 1 && rawEvents.length >= 1,
      'initial desktop and full snapshots',
    )

    const desk0 = desktopSnaps[0]!
    const full0 = fullSnaps[0]!
    assert.equal(desk0.peak, null)
    assert.notEqual(full0.peak, null)
    assert.equal(desk0.accounts[0]!.table!.daily.length, 30)
    assert.equal(desk0.accounts[0]!.table!.daily[0]!.label, '2026-07-06')
    assert.equal(desk0.accounts[0]!.table!.daily[0]!.breakdown.length, 1)
    assert.equal(desk0.accounts[0]!.table!.weekly.length, 0)
    assert.equal(desk0.accounts[0]!.table!.monthly.length, 6)
    assert.equal(desk0.accounts[0]!.table!.monthly[0]!.label, '2026-03')
    assert.equal(full0.accounts[0]!.table!.daily.length, 35)
    assert.equal(full0.accounts[0]!.table!.weekly.length, 2)
    assert.equal(full0.accounts[0]!.table!.monthly.length, 8)
    assert.equal(desk0.accounts[0]!.dashboard!.series.length, 30)
    assert.equal(full0.accounts[0]!.dashboard!.series.length, 40)
    assert.equal(desk0.accounts[0]!.billing!.metrics.length, 1)
    assert.equal('activity' in desk0.accounts[0]!.billing!, false)
    assert.equal('modelSpend' in desk0.accounts[0]!.billing!, false)
    assert.equal(rawEvents[0]!._tag, 'init')

    // Update only stripped fields (daily rows older than 30d, weekly rows, monthly rows older than 6m).
    emitSnapshot(makeRichSnapshot(999, 2_000))

    await Promise.all([
      rawStreamPromise,
      waitFor(
        () => desktopSnaps.length >= 2 && fullSnaps.length >= 2,
        'post-table-refresh delta snapshots',
      ),
    ])

    // Full client sees the new old-row cost; desktop client keeps the bounded 30d/6m table with 0 upserts on the wire.
    assert.equal(fullSnaps[1]!.accounts[0]!.table!.daily[0]!.cost, 999)
    assert.equal(desktopSnaps[1]!.accounts[0]!.table!.daily.length, 30)
    assert.equal(desktopSnaps[1]!.accounts[0]!.table!.daily[0]!.cost, 6)

    const deltaEvent = rawEvents[1]!
    assert.equal(deltaEvent._tag, 'delta')
    assert.equal(deltaEvent.upserts.length, 0)
  } finally {
    unsubDesktop()
    unsubFull()
    await desktopClient.close()
    await fullClient.close()
    await server.stop()
  }
})

test('encoding: msgpack transparently falls back to JSON on 415 rejection within the same attempt', async (t) => {
  const { engine } = makeControllableEngine(makeSnapshot(1, 1_000))
  const seenUrls: string[] = []
  const listening = await listenOrSkip(t, async () => {
    const server: Server = createServer()
    const state = { config: testConfig() }
    const closeRpc = await mountWsRpc(server, { engine, state })
    server.prependListener('upgrade', (req, socket) => {
      seenUrls.push(req.url ?? '')
      if ((req.url ?? '').includes('encoding=msgpack')) {
        socket.write('HTTP/1.1 415 Unsupported Media Type\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
      }
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    return {
      url: `http://127.0.0.1:${address.port}`,
      stop: async () => {
        await closeRpc()
        await new Promise<void>(resolve => server.close(() => resolve()))
      },
    }
  })
  if (!listening) return
  const server = listening.value

  const client = createDaemonRpcClient(server.url, {
    transport: 'node',
    encoding: 'msgpack',
    reconnectAttempts: 0,
    requestTimeoutMs: 2_000,
  })
  const snaps: WebSnapshot[] = []
  const unsub = client.subscribeSnapshot((s) => { snaps.push(s) })
  try {
    const cfg = await client.getConfig()
    assert.equal(cfg.config.revision, DEFAULTS.revision)
    await waitFor(() => snaps.length >= 1, 'initial snapshot after 415 JSON fallback')
    assert.equal(snaps[0]!.accounts[0]!.table!.daily[0]!.cost, 1)
    assert.ok(seenUrls.some(u => u.includes('encoding=msgpack')), 'should try msgpack first')
    assert.ok(seenUrls.some(u => !u.includes('encoding=msgpack')), 'should fall back to json URL')
  } finally {
    unsub()
    await client.close()
    await server.stop()
  }
})

test('encoding: msgpack transparently falls back to JSON on legacy JSON-only servers', async (t) => {
  const initialSnap = makeSnapshot(7, 1_000)
  const cfgState = toConfigState(testConfig())
  const seenUrls: string[] = []

  const listening = await listenOrSkip(t, async () => {
    const server: Server = createServer()
    const scope = await Effect.runPromise(Scope.make())
    const wss = new NodeWS.WebSocketServer({ noServer: true })
    const handlersLayer = TokmonRpcGroup.toLayer(
      TokmonRpcGroup.of({
        [TOKMON_WS_METHODS.getConfig]: () => Effect.succeed(cfgState),
        [TOKMON_WS_METHODS.setConfig]: () => Effect.succeed(cfgState),
        [TOKMON_WS_METHODS.refresh]: () => Effect.void,
        [TOKMON_WS_METHODS.browseFs]: ({ path }) => Effect.succeed({ path, parent: null, entries: [] }),
        [TOKMON_WS_METHODS.snapshot]: () => {
          const encoder = createSnapshotDeltaEncoder()
          return Stream.succeed(encoder.next(initialSnap))
        },
        [TOKMON_WS_METHODS.config]: () => Stream.succeed(cfgState),
      }),
    )
    const httpEffect = await Effect.runPromise(
      RpcServer.toHttpEffectWebsocket(TokmonRpcGroup).pipe(
        Effect.provide(handlersLayer.pipe(Layer.provideMerge(RpcSerialization.layerJson))),
        Scope.provide(scope),
      ),
    )
    const jsonOnlyUpgrade = await Effect.runPromise(
      NodeHttpServer.makeUpgradeHandler(Effect.succeed(wss), httpEffect, { scope }).pipe(
        Scope.provide(scope),
      ),
    )
    server.on('upgrade', (req, socket, head) => {
      seenUrls.push(req.url ?? '')
      // Legacy daemon ignores `?encoding=msgpack` and speaks JSON on every upgrade.
      jsonOnlyUpgrade(req, socket, head)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    return {
      url: `http://127.0.0.1:${address.port}`,
      stop: async () => {
        for (const ws of wss.clients) { try { ws.terminate() } catch {} }
        await new Promise<void>(resolve => wss.close(() => resolve()))
        await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => {})
        await new Promise<void>(resolve => server.close(() => resolve()))
      },
    }
  })
  if (!listening) return
  const server = listening.value

  const client = createDaemonRpcClient(server.url, {
    transport: 'node',
    encoding: 'msgpack',
    reconnectAttempts: 0,
    requestTimeoutMs: 2_000,
  })
  const snaps: WebSnapshot[] = []
  const unsub = client.subscribeSnapshot((s) => { snaps.push(s) })
  try {
    const cfg = await client.getConfig()
    assert.equal(cfg.config.revision, DEFAULTS.revision)
    await waitFor(() => snaps.length >= 1, 'initial snapshot after JSON-only fallback')
    assert.equal(snaps[0]!.accounts[0]!.table!.daily[0]!.cost, 7)
    assert.ok(seenUrls.some(u => u.includes('encoding=msgpack')), 'should probe msgpack first')
    assert.ok(seenUrls.some(u => !u.includes('encoding=msgpack')), 'should fall back to json URL')
  } finally {
    unsub()
    await client.close()
    await server.stop()
  }
})
