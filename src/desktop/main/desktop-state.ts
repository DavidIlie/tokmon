import type { Config } from '../../config-schema'
import type { WebSnapshot } from '../../web/contract'
import { projectSnapshotForDesktop } from '../../web/snapshot-projection'
import {
  DESKTOP_CHANNELS,
  type DesktopConnectionState,
  type DesktopState,
  type DesktopStatePatch,
  type DesktopUpdateState,
} from '../shared/desktop-contract'
import { disabledUpdateState } from './desktop-updater'
import { effectiveSystemMode } from './native-theme'

/** The IPC surface the store needs; Electron's WebContents satisfies it structurally. */
export interface DesktopStateTarget {
  send(channel: string, ...args: unknown[]): void
  isDestroyed(): boolean
  once(event: 'destroyed', listener: () => void): unknown
}

/** Object-valued keys compared by shallow value so rebuilt literals never emit IPC. */
const SHALLOW_KEYS = new Set<keyof DesktopState>(['loginItem', 'update', 'daemon'])

function shallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  return keys.every(key => Object.prototype.hasOwnProperty.call(right, key) && Object.is(left[key], right[key]))
}

function sameValue(key: keyof DesktopState, next: unknown, prev: unknown): boolean {
  if (next === prev) return true
  // activeAccountIds is rebuilt per repaint; treat same-content as unchanged.
  if (key === 'activeAccountIds') {
    return Array.isArray(next) && Array.isArray(prev)
      && next.length === prev.length
      && next.every((id, index) => id === prev[index])
  }
  if (SHALLOW_KEYS.has(key)) return shallowEqual(next, prev)
  return false
}

/**
 * Main-process owner of the popover's state.
 *
 * The renderer receives only *patches* (keys that changed since its last
 * delivery) on `DESKTOP_CHANNELS.statePatch`. Same-tick updates (for example
 * snapshot + activeAccountIds, or config + systemMode + loginItem) coalesce
 * into one message via a microtask. While the popover is hidden nothing is
 * sent at all: main paints the menu bar itself, so a closed renderer has no
 * reason to wake. Showing the popover flushes one patch before its first frame.
 */
export class DesktopStateStore {
  private readonly targets = new Set<DesktopStateTarget>()
  private seq = 0
  private sessionConfigRevision: number | null = null
  private value: DesktopState
  /** What the renderer last received. */
  private sent: DesktopState
  private visible = false
  private readonly dirtyKeys = new Set<keyof DesktopState>()
  private flushQueued = false

  constructor(appName = 'Tokmon', appVersion = '0.0.0', daemon: DesktopState['daemon'] = null, displayWidthPt = 1440) {
    this.value = {
      stateSeq: this.seq,
      appName,
      appVersion,
      update: disabledUpdateState(),
      loginItem: { status: 'development', enabled: false, error: null },
      snapshot: null,
      config: null,
      configRevision: null,
      connection: 'connecting',
      daemon,
      platform: process.platform,
      displayWidthPt,
      systemMode: effectiveSystemMode(false),
      activeAccountIds: [],
      error: null,
    }
    this.sent = this.value
  }

  get(): DesktopState { return this.value }

  /** The state the renderer is currently drawing from. */
  delivered(): DesktopState { return this.sent }

  /**
   * Full state for the renderer's initial `getState()`. The renderer now holds
   * everything, so pending dirty keys are no longer owed to it.
   */
  deliverAll(): DesktopState {
    this.sent = this.value
    this.dirtyKeys.clear()
    return this.value
  }

  isVisible(): boolean { return this.visible }

  /** Opening the popover flushes everything held back while it was closed, synchronously. */
  setVisible(visible: boolean): void {
    this.visible = visible
    if (visible) this.flush()
  }

  addTarget(contents: DesktopStateTarget): () => void {
    this.targets.add(contents)
    contents.once('destroyed', () => this.targets.delete(contents))
    return () => this.targets.delete(contents)
  }

  update(patch: DesktopStatePatch): DesktopState {
    let changed = false
    for (const key of Object.keys(patch) as (keyof DesktopState)[]) {
      if (key === 'stateSeq') continue
      if (sameValue(key, patch[key], this.value[key])) continue
      changed = true
      this.dirtyKeys.add(key)
    }
    if (!changed) return this.value
    this.value = { ...this.value, ...patch, stateSeq: ++this.seq }
    if (this.visible) this.scheduleFlush()
    return this.value
  }

  private scheduleFlush(): void {
    if (this.flushQueued) return
    this.flushQueued = true
    queueMicrotask(() => {
      this.flushQueued = false
      // Hidden between update and microtask: stay silent until shown again.
      if (this.visible) this.flush()
    })
  }

  /** Send one patch with every key that differs from what the renderer holds. */
  private flush(): void {
    if (this.dirtyKeys.size === 0) return
    const patch: DesktopStatePatch = {}
    let any = false
    for (const key of this.dirtyKeys) {
      if (key === 'stateSeq') continue
      if (sameValue(key, this.value[key], this.sent[key])) continue
      ;(patch as Record<string, unknown>)[key] = this.value[key]
      any = true
    }
    this.dirtyKeys.clear()
    this.sent = this.value
    if (!any) return
    patch.stateSeq = this.value.stateSeq
    for (const target of this.targets) {
      if (!target.isDestroyed()) target.send(DESKTOP_CHANNELS.statePatch, patch)
    }
  }

  snapshot(snapshot: WebSnapshot): void { this.update({ snapshot: projectSnapshotForPopover(snapshot), error: null }) }

  /** Reset per-session config revision monotonicity when switching daemon sessions. */
  resetConfigSession(): void {
    this.sessionConfigRevision = null
  }

  config(config: Config, revision: number): boolean {
    // A successful setConfig is observed both through the daemon subscription
    // and its RPC response, and responses may arrive out of order. Ignore
    // strictly lower revisions unconditionally and same-revision duplicates
    // when no error needs clearing.
    if (this.sessionConfigRevision !== null) {
      if (revision < this.sessionConfigRevision) return false
      if (revision === this.sessionConfigRevision && this.value.error === null) return false
    }
    this.sessionConfigRevision = revision
    this.update({ config, configRevision: revision, error: null })
    return true
  }

  updater(update: DesktopUpdateState): void { this.update({ update }) }

  connection(connection: DesktopConnectionState, error?: unknown): void {
    this.update({
      connection,
      error: error instanceof Error ? error.message : error ? String(error) : null,
    })
  }
}

/**
 * The popover reads `table` only as a has-history boolean and never renders
 * billing activity, model spend or peak status. The shared desktop projection
 * replaces history with memoized sentinel rows (`breakdown: []`), trims
 * sparklines and drops `peak`, so snapshots already projected by the daemon
 * (`snapshotSurface: 'desktop'`) pass through by reference.
 */
export function projectSnapshotForPopover(snapshot: WebSnapshot): WebSnapshot {
  return projectSnapshotForDesktop(snapshot)
}
