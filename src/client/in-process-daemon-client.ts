import { Schema } from 'effect'
import type { Config } from '../config'
import {
  ConfigPersistenceFailure,
  ConfigUpdateConflictFailure,
  ConfigUpdateRequestSchema,
  RefreshFailure,
  type ConfigState,
  type ConfigUpdateRequest,
  type FsListing,
  type RefreshScope,
  type SnapshotSurface,
} from '../rpc/contract'
import {
  applyConfigUpdate,
  ConfigConflictError,
  ConfigPersistenceError,
  rediscoverEngineAccounts,
  toConfigState,
} from '../web/config-control'
import type { WebSnapshot } from '../web/contract'
import type { DataEngine } from '../web/data-engine'
import { listHomeDirectory } from '../web/fs'
import { projectSnapshotForDesktop } from '../web/snapshot-projection'
import type { DaemonRpcClient, RpcConnState } from './daemon-rpc-client'

export interface InProcessDaemonClientOptions {
  readonly onConn?: (state: RpcConnState, error?: unknown) => void
  readonly onSubscriberError?: (error: unknown) => void
  readonly snapshotSurface?: SnapshotSurface
  readonly runConfigWrite?: <T>(operation: () => Promise<T>) => Promise<T>
}

function cloneConfigState(configState: ConfigState): ConfigState {
  return structuredClone(configState)
}

/**
 * Zero-serialization `DaemonRpcClient` bound directly to the in-process
 * `DataEngine` when this process is the daemon owner (eliminating loopback
 * WebSocket framing, JSON/MsgPack serialization, and Effect Schema decoding).
 */
export function createInProcessDaemonClient(
  engine: DataEngine,
  state: { config: Config },
  options: InProcessDaemonClientOptions = {},
): DaemonRpcClient {
  let closed = false
  let closePromise: Promise<void> | null = null
  const unsubscribers = new Set<() => void>()
  const inFlightConfigWrites = new Set<Promise<void>>()

  const closedError = () => new Error('daemon RPC client is closed')

  const reportSubscriberError = (error: unknown) => {
    if (options.onSubscriberError) {
      try { options.onSubscriberError(error) } catch (reportError) {
        console.error('[tokmon] in-process daemon client subscriber error reporter failed', reportError)
      }
      return
    }
    console.error('[tokmon] in-process daemon client subscriber failed', error)
  }

  const emitConn = (connState: RpcConnState, error?: unknown) => {
    try { options.onConn?.(connState, error) } catch (callbackError) {
      reportSubscriberError(callbackError)
    }
  }

  queueMicrotask(() => {
    if (!closed) emitConn('live')
  })

  return {
    getConfig(): Promise<ConfigState> {
      if (closed) return Promise.reject(closedError())
      return Promise.resolve(cloneConfigState(toConfigState(state.config)))
    },

    async setConfig(update: ConfigUpdateRequest): Promise<ConfigState> {
      if (closed) throw closedError()
      const validated = Schema.decodeUnknownSync(ConfigUpdateRequestSchema)(update) as ConfigUpdateRequest
      const runWrite = async (): Promise<ConfigState> => {
        try {
          const apply = () => applyConfigUpdate(engine, state, validated)
          const next = options.runConfigWrite ? await options.runConfigWrite(apply) : await apply()
          return cloneConfigState(next)
        } catch (error) {
          if (error instanceof ConfigConflictError) {
            throw new ConfigUpdateConflictFailure({ kind: 'conflict', state: cloneConfigState(error.state) })
          }
          if (error instanceof ConfigPersistenceError) {
            throw new ConfigPersistenceFailure({ kind: 'persistence', message: error.message })
          }
          throw error
        }
      }
      const operation = runWrite()
      const tracked = operation.then(() => undefined, () => undefined)
      inFlightConfigWrites.add(tracked)
      void tracked.finally(() => { inFlightConfigWrites.delete(tracked) })
      return operation
    },

    async refresh(scope: RefreshScope = 'all'): Promise<void> {
      if (closed) throw closedError()
      try {
        if (scope === 'all') await rediscoverEngineAccounts(engine, state)
        await engine.refresh(scope)
      } catch (error) {
        if (error instanceof AggregateError) {
          throw new RefreshFailure({ kind: 'refresh', message: error.message })
        }
        throw error
      }
    },

    browseFs(path: string): Promise<FsListing> {
      if (closed) return Promise.reject(closedError())
      return listHomeDirectory(path)
    },

    subscribeSnapshot(onSnapshot: (snapshot: WebSnapshot) => void): () => void {
      if (closed) return () => {}
      let active = true
      let delivered = false
      const deliver = (snapshot: WebSnapshot) => {
        if (closed || !active) return
        delivered = true
        const projected = options.snapshotSurface === 'desktop'
          ? projectSnapshotForDesktop(snapshot)
          : snapshot
        try { onSnapshot(projected) } catch (error) { reportSubscriberError(error) }
      }

      const engineUnsub = engine.subscribe(deliver)
      if (closed || !active) {
        active = false
        try { engineUnsub() } catch {}
        return () => {}
      }
      const unsubscribe = () => {
        if (!active) return
        active = false
        unsubscribers.delete(unsubscribe)
        try { engineUnsub() } catch {}
      }
      unsubscribers.add(unsubscribe)

      if (!delivered && active && !closed) {
        const current = engine.snapshot()
        if (current !== null) deliver(current)
      }
      return unsubscribe
    },

    subscribeConfig(onConfig: (config: ConfigState) => void): () => void {
      if (closed) return () => {}
      let active = true
      const deliver = (config: Config) => {
        if (closed || !active) return
        try { onConfig(cloneConfigState(toConfigState(config))) } catch (error) { reportSubscriberError(error) }
      }

      const engineUnsub = engine.subscribeConfig(deliver)
      if (closed || !active) {
        active = false
        try { engineUnsub() } catch {}
        return () => {}
      }
      const unsubscribe = () => {
        if (!active) return
        active = false
        unsubscribers.delete(unsubscribe)
        try { engineUnsub() } catch {}
      }
      unsubscribers.add(unsubscribe)
      return unsubscribe
    },

    reconnectNow(): void {
      // Already in-process live; no transport session to redial.
    },

    close(): Promise<void> {
      if (closePromise) return closePromise
      closed = true
      for (const unsubscribe of [...unsubscribers]) unsubscribe()
      unsubscribers.clear()
      closePromise = (async () => {
        while (inFlightConfigWrites.size > 0) {
          await Promise.all([...inFlightConfigWrites])
        }
        emitConn('closed')
      })()
      return closePromise
    },
  }
}
