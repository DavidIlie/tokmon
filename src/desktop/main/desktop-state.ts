import type { Config } from '../../config-schema'
import type { WebSnapshot } from '../../web/contract'
import { projectSnapshotForDesktop } from '../../web/snapshot-projection'
import {
  DESKTOP_CHANNELS,
  type DesktopConnectionState,
  type DesktopLayoutTheme,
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

function diffState(next: DesktopState, prev: DesktopState): DesktopStatePatch | null {
  if (next === prev) return null
  const patch: DesktopStatePatch = {}
  let any = false
  for (const key of Object.keys(next) as (keyof DesktopState)[]) {
    if (key === 'stateSeq') continue
    if (sameValue(key, next[key], prev[key])) continue
    ;(patch as Record<string, unknown>)[key] = next[key]
    any = true
  }
  if (!any) return null
  patch.stateSeq = next.stateSeq
  return patch
}

/**
 * Main-process owner of desktop surface state (popover + native app window).
 *
 * Renderers receive only *patches* (keys that changed since that target's last
 * delivery) on `DESKTOP_CHANNELS.statePatch`. Same-tick updates (for example
 * snapshot + activeAccountIds, or config + systemMode + loginItem) coalesce
 * into one message via a microtask. While a surface is hidden nothing is sent
 * to it: main paints the menu bar itself, so a closed renderer has no reason
 * to wake. Showing any window flushes one patch to it synchronously before its
 * first frame.
 */
export class DesktopStateStore {
  private readonly targets = new Set<DesktopStateTarget>()
  private readonly visibleTargets = new Set<DesktopStateTarget>()
  private readonly targetSent = new Map<DesktopStateTarget, DesktopState>()
  private seq = 0
  private sessionConfigRevision: number | null = null
  private value: DesktopState
  /** Last state known to be delivered across all targets. */
  private sent: DesktopState
  private legacyVisible = false
  private visible = false
  private flushQueued = false

  constructor(
    appName = 'Tokmon',
    appVersion = '0.0.0',
    daemon: DesktopState['daemon'] = null,
    displayWidthPt = 1440,
    initialLayoutTheme: DesktopLayoutTheme = 'deck',
  ) {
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
      layoutTheme: initialLayoutTheme,
      popoverDetached: false,
      popoverAlwaysOnTop: false,
      activeAccountIds: [],
      error: null,
    }
    this.sent = this.value
  }

  get(): DesktopState { return this.value }

  /** The state last delivered across all targets. */
  delivered(): DesktopState { return this.sent }

  /**
   * Full state for a renderer's initial `getState()`. That target (or all
   * targets when omitted) now holds everything, so pending deltas start here.
   */
  deliverAll(target?: DesktopStateTarget): DesktopState {
    if (target) {
      if (this.targets.has(target)) this.targetSent.set(target, this.value)
      this.syncDelivered()
    } else {
      this.sent = this.value
      for (const candidate of this.targets) this.targetSent.set(candidate, this.value)
    }
    return this.value
  }

  isVisible(): boolean { return this.visible }

  /** Global visibility toggle retained for single-window callers; flushes synchronously on show. */
  setVisible(visible: boolean): void {
    this.legacyVisible = visible
    this.visible = this.legacyVisible || this.visibleTargets.size > 0
    if (visible) this.flush()
  }

  /** Track visibility per window target; showing flushes owed keys synchronously to that target. */
  setTargetVisible(target: DesktopStateTarget, visible: boolean): void {
    if (visible) {
      if (target.isDestroyed()) return
      if (!this.targets.has(target)) this.addTarget(target)
      this.visibleTargets.add(target)
      this.visible = true
      this.flushTarget(target)
      this.syncDelivered()
      return
    }
    this.visibleTargets.delete(target)
    this.visible = this.legacyVisible || this.visibleTargets.size > 0
  }

  addTarget(contents: DesktopStateTarget): () => void {
    this.targets.add(contents)
    this.targetSent.set(contents, this.value)
    const remove = () => {
      this.targets.delete(contents)
      this.visibleTargets.delete(contents)
      this.targetSent.delete(contents)
      this.visible = this.legacyVisible || this.visibleTargets.size > 0
    }
    contents.once('destroyed', remove)
    return remove
  }

  update(patch: DesktopStatePatch): DesktopState {
    let changed = false
    for (const key of Object.keys(patch) as (keyof DesktopState)[]) {
      if (key === 'stateSeq') continue
      if (sameValue(key, patch[key], this.value[key])) continue
      changed = true
      break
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

  private flushTarget(
    target: DesktopStateTarget,
    patchCache?: Map<DesktopState, DesktopStatePatch | null>,
  ): void {
    if (target.isDestroyed()) return
    const prev = this.targetSent.get(target) ?? this.sent
    let patch: DesktopStatePatch | null
    if (patchCache?.has(prev)) {
      patch = patchCache.get(prev) ?? null
    } else {
      patch = diffState(this.value, prev)
      patchCache?.set(prev, patch)
    }
    this.targetSent.set(target, this.value)
    if (patch) target.send(DESKTOP_CHANNELS.statePatch, patch)
  }

  private syncDelivered(): void {
    if (this.targets.size === 0) {
      if (this.visible) this.sent = this.value
      return
    }
    for (const target of this.targets) {
      if (target.isDestroyed()) continue
      if (this.targetSent.get(target) !== this.value) return
    }
    this.sent = this.value
  }

  /** Send one patch per visible target with every key that differs from what it holds. */
  private flush(): void {
    const recipients = this.legacyVisible ? this.targets : this.visibleTargets
    const patchCache = new Map<DesktopState, DesktopStatePatch | null>()
    for (const target of recipients) {
      this.flushTarget(target, patchCache)
    }
    this.syncDelivered()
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
 * Desktop surfaces keep a bounded 30-day daily table (with breakdown intact for
 * Models & History), a 6-month monthly summary, 30-point sparklines, and strip
 * weekly rows, billing activity/modelSpend, and peak status. Snapshots already
 * projected by the daemon (`snapshotSurface: 'desktop'`) pass through by
 * reference.
 */
export function projectSnapshotForPopover(snapshot: WebSnapshot): WebSnapshot {
  return projectSnapshotForDesktop(snapshot)
}
