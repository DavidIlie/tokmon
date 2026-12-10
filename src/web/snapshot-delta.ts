import type {
  AccountUpsertWire,
  SnapshotEventWire,
  SnapshotMetaWire,
} from '../rpc/contract'
import type { WebAccount, WebSnapshot } from './contract'
import {
  materializeAccountShell,
  materializeBilling,
  materializeDashboard,
  materializeTable,
  materializeWebSnapshot,
  type WireAccount,
  type WireSnapshot,
} from './snapshot-materialize'

/**
 * Snapshot delta protocol (introduced in wire protocol v5).
 *
 * The daemon's snapshot is dominated by three heavy per-account sections
 * (dashboard / table / billing) that only change when their refresh loop
 * refetches — yet the v4 stream re-sent all of them to every client on every
 * emission, so an 8-client hour cost ~1 GiB of redundant serialization.
 *
 * v5 sends one `init` (full snapshot) per stream, then `delta` frames:
 *   - `meta`: everything cheap, including the authoritative account id order —
 *     membership and ordering are total on every frame, so account removal
 *     needs no separate event and can never be missed.
 *   - `upserts`: only accounts whose content changed. The small shell travels
 *     whenever the account changed at all; each heavy section only when its
 *     content differs from the previous frame *on this stream*.
 *
 * Encoders are per-subscription and sit downstream of the server's sliding
 * backpressure buffer, so a delta is always relative to the previous frame the
 * client actually received; dropped intermediate snapshots cannot desync.
 * Any decoder-side inconsistency throws, which fails the stream, kills the
 * session, and reconnects into a fresh `init` — self-healing by construction.
 *
 * Change detection: reference equality first (sections are referentially
 * stable in the engine between refetches), then a 64-bit FNV-1a content hash
 * of the section JSON. Hashes are cached per section object in WeakMaps shared
 * across all subscriptions, so N clients hash a new section once, not N times.
 */

interface SectionFingerprint {
  length: number
  hashLo: number
  hashHi: number
}

const sectionFingerprints = new WeakMap<object, SectionFingerprint>()

function fingerprintOf(section: object): SectionFingerprint {
  const cached = sectionFingerprints.get(section)
  if (cached) return cached
  const json = JSON.stringify(section)
  let hashLo = 0x811c9dc5 >>> 0
  let hashHi = 0xcbf29ce4 >>> 0
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i)
    hashLo = Math.imul(hashLo ^ code, 0x01000193)
    hashHi = Math.imul(hashHi ^ code, 0x01000193)
  }
  const fingerprint: SectionFingerprint = {
    length: json.length,
    hashLo: hashLo >>> 0,
    hashHi: hashHi >>> 0,
  }
  sectionFingerprints.set(section, fingerprint)
  return fingerprint
}

function sameSection(left: object | null, right: object | null): boolean {
  if (left === right) return true
  if (left === null || right === null) return false
  const a = fingerprintOf(left)
  const b = fingerprintOf(right)
  return a.length === b.length && a.hashLo === b.hashLo && a.hashHi === b.hashHi
}

type Shell = Omit<WebAccount, 'dashboard' | 'table' | 'billing'>

interface CachedShell {
  readonly shell: Shell
  readonly json: string
}

function shellOf(account: WebAccount): Shell {
  const { dashboard: _dashboard, table: _table, billing: _billing, ...shell } = account
  return shell
}

// Shared across subscriptions like sectionFingerprints: account objects are
// rebuilt once per engine snapshot and shared to every subscriber, so N
// clients scrub and stringify each shell once per tick, not N times.
const shellCache = new WeakMap<WebAccount, CachedShell>()

function shellEntryOf(account: WebAccount): CachedShell {
  const cached = shellCache.get(account)
  if (cached) return cached
  const shell = scrubUndefinedCached(shellOf(account))
  const entry: CachedShell = { shell, json: JSON.stringify(shell) }
  shellCache.set(account, entry)
  return entry
}

const scrubCache = new WeakMap<object, unknown>()

/**
 * Copy-on-write strip of `undefined`-valued keys at every depth. Schema's
 * optionalKey accepts absence but rejects explicit undefined, and frames carry
 * provider-built objects whose optional keys aren't guaranteed absent.
 * Returns the original object/array reference when no `undefined` keys exist,
 * caches results per object in a WeakMap so heavy sections are walked once,
 * and deliberately avoids a JSON round-trip so NaN/Infinity stay untouched
 * rather than silently coercing to null in NullOr(Finite) fields.
 */
export function scrubUndefinedCached<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  const cached = scrubCache.get(value as object)
  if (cached !== undefined) return cached as T

  if (Array.isArray(value)) {
    let out: unknown[] | null = null
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      const scrubbed = scrubUndefinedCached(item)
      if (out !== null) {
        out[i] = scrubbed
      } else if (!Object.is(scrubbed, item)) {
        out = value.slice(0, i)
        out[i] = scrubbed
      }
    }
    const result = (out ?? value) as T
    scrubCache.set(value as object, result)
    return result
  }

  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  let out: Record<string, unknown> | null = null
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    const entry = record[key]
    if (entry === undefined) {
      if (out === null) {
        out = {}
        for (let j = 0; j < i; j++) {
          const prevKey = keys[j]!
          out[prevKey] = record[prevKey]
        }
      }
      continue
    }
    const scrubbed = scrubUndefinedCached(entry)
    if (out !== null) {
      out[key] = scrubbed
    } else if (!Object.is(scrubbed, entry)) {
      out = {}
      for (let j = 0; j < i; j++) {
        const prevKey = keys[j]!
        out[prevKey] = record[prevKey]
      }
      out[key] = scrubbed
    }
  }
  const result = (out ?? value) as T
  scrubCache.set(value as object, result)
  return result
}

function metaOf(snapshot: WebSnapshot): SnapshotMetaWire {
  return {
    version: snapshot.version,
    generatedAt: snapshot.generatedAt,
    tz: snapshot.tz,
    intervalMs: snapshot.intervalMs,
    ...(snapshot.billingIntervalMs === undefined ? {} : { billingIntervalMs: snapshot.billingIntervalMs }),
    ...(snapshot.installedProviders === undefined ? {} : { installedProviders: snapshot.installedProviders }),
    providers: snapshot.providers,
    ...(snapshot.suppressedAccounts === undefined ? {} : { suppressedAccounts: snapshot.suppressedAccounts }),
    seeded: snapshot.seeded,
    peak: snapshot.peak,
    accountIds: snapshot.accounts.map(account => account.id),
  } as SnapshotMetaWire
}

export interface SnapshotDeltaEncoder {
  /** Encode the next engine snapshot into the frame to send on this stream. */
  next(snapshot: WebSnapshot): SnapshotEventWire
}

interface EncodedAccountState {
  account: WebAccount
  shellJson: string
}

export function createSnapshotDeltaEncoder(): SnapshotDeltaEncoder {
  let previous: Map<string, EncodedAccountState> | null = null

  const remember = (snapshot: WebSnapshot): Map<string, EncodedAccountState> => {
    const state = new Map<string, EncodedAccountState>()
    for (const account of snapshot.accounts) {
      state.set(account.id, { account, shellJson: shellEntryOf(account).json })
    }
    return state
  }

  return {
    next(snapshot) {
      if (previous === null) {
        previous = remember(snapshot)
        return { _tag: 'init', snapshot: scrubUndefinedCached(snapshot) as unknown as WireSnapshot }
      }

      const upserts: AccountUpsertWire[] = []
      const nextState = new Map<string, EncodedAccountState>()
      for (const account of snapshot.accounts) {
        const prev = previous.get(account.id)
        const shellEntry = shellEntryOf(account)
        nextState.set(account.id, { account, shellJson: shellEntry.json })

        // `?? null`: sections are typed non-undefined but travel from provider
        // code; an undefined would be scrubbed to "unchanged" otherwise.
        const dashboard = account.dashboard ?? null
        const table = account.table ?? null
        const billing = account.billing ?? null
        const dashboardChanged = !prev || !sameSection(prev.account.dashboard ?? null, dashboard)
        const tableChanged = !prev || !sameSection(prev.account.table ?? null, table)
        const billingChanged = !prev || !sameSection(prev.account.billing ?? null, billing)
        const shellChanged = !prev || prev.shellJson !== shellEntry.json
        if (!shellChanged && !dashboardChanged && !tableChanged && !billingChanged) continue

        upserts.push({
          shell: shellEntry.shell,
          ...(dashboardChanged ? { dashboard: scrubUndefinedCached(dashboard) } : {}),
          ...(tableChanged ? { table: scrubUndefinedCached(table) } : {}),
          ...(billingChanged ? { billing: scrubUndefinedCached(billing) } : {}),
        } as AccountUpsertWire)
      }

      previous = nextState
      return { _tag: 'delta', meta: scrubUndefinedCached(metaOf(snapshot)), upserts } as SnapshotEventWire
    },
  }
}

export class SnapshotDeltaDesyncError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SnapshotDeltaDesyncError'
  }
}

export interface SnapshotDeltaDecoder {
  /** Apply the next frame; returns the full materialized snapshot. Throws on desync. */
  apply(event: SnapshotEventWire): WebSnapshot
}

export function createSnapshotDeltaDecoder(): SnapshotDeltaDecoder {
  let accounts = new Map<string, WebAccount>()
  let sawInit = false

  return {
    apply(event) {
      if (event._tag === 'init') {
        sawInit = true
        const snapshot = materializeWebSnapshot(event.snapshot)
        accounts = new Map(snapshot.accounts.map(account => [account.id, account]))
        return snapshot
      }

      // The encoder always leads with init; a delta-first stream means this
      // decoder is paired with the wrong stream state. Fail loudly rather
      // than materialize a snapshot from nothing.
      if (!sawInit) throw new SnapshotDeltaDesyncError('delta received before init frame')

      for (const upsert of event.upserts) {
        const prev = accounts.get(upsert.shell.id)
        if (!prev && !('dashboard' in upsert && 'table' in upsert && 'billing' in upsert)) {
          // A brand-new account must carry all sections. Anything else means
          // this stream lost a frame — fail fast and let the session redial.
          throw new SnapshotDeltaDesyncError(`delta introduced account ${upsert.shell.id} without full sections`)
        }
        accounts.set(upsert.shell.id, {
          ...materializeAccountShell(upsert.shell as Omit<WireAccount, 'dashboard' | 'table' | 'billing'>),
          dashboard: 'dashboard' in upsert ? materializeDashboard(upsert.dashboard as WireAccount['dashboard']) : prev!.dashboard,
          table: 'table' in upsert ? materializeTable(upsert.table as WireAccount['table']) : prev!.table,
          billing: 'billing' in upsert ? materializeBilling(upsert.billing as WireAccount['billing']) : prev!.billing,
        })
      }

      const meta = event.meta
      const ordered: WebAccount[] = []
      const live = new Set<string>()
      for (const id of meta.accountIds) {
        // Duplicates would defeat the size-based staleness reasoning and can
        // only mean a corrupt frame — fail into a fresh init.
        if (live.has(id)) throw new SnapshotDeltaDesyncError(`duplicate account id ${id} in delta order`)
        live.add(id)
        const account = accounts.get(id)
        if (!account) throw new SnapshotDeltaDesyncError(`delta references unknown account ${id}`)
        ordered.push(account)
      }
      // Drop state for accounts no longer in the authoritative order.
      for (const id of [...accounts.keys()]) if (!live.has(id)) accounts.delete(id)

      return {
        version: meta.version,
        generatedAt: meta.generatedAt,
        tz: meta.tz,
        intervalMs: meta.intervalMs,
        ...(meta.billingIntervalMs === undefined ? {} : { billingIntervalMs: meta.billingIntervalMs }),
        ...(meta.installedProviders === undefined ? {} : { installedProviders: meta.installedProviders }),
        providers: meta.providers as WebSnapshot['providers'],
        accounts: ordered,
        ...(meta.suppressedAccounts === undefined ? {} : { suppressedAccounts: meta.suppressedAccounts }),
        seeded: meta.seeded,
        peak: meta.peak as WebSnapshot['peak'],
      } as WebSnapshot
    },
  }
}
