import type { Config } from '../../web/contract'
import type { DesktopState, DesktopStatePatch } from '../shared/desktop-contract'

export type ConfigMutation = (config: Config) => Config

interface PendingMutation {
  id: number
  mutate: ConfigMutation
  baseRevision: number | null
  submitted: Config | null
}

function sameSubmittedConfig(left: Config, right: Config): boolean {
  return JSON.stringify({ ...left, revision: 0 }) === JSON.stringify({ ...right, revision: 0 })
}

/**
 * Reconciles daemon snapshots with queued optimistic config writes.
 *
 * A daemon update only consumes a pending mutation when its next revision has
 * the exact submitted value. Unrelated config writes therefore cannot erase a
 * local optimistic state while the CAS retry is still in flight.
 */
export class OptimisticConfigUpdates {
  private authoritative: DesktopState | null = null
  private pending: PendingMutation[] = []
  private snapshotsByPrivacy = new Map<boolean, DesktopState['snapshot']>()
  private nextId = 1

  /** Main's sequence for the newest state merged here; null before the first full state. */
  private lastSeq: number | null = null
  /** Patches that arrived before the first full state, replayed once it lands. */
  private buffered: DesktopStatePatch[] = []

  /**
   * Take a full state from main. The first one also replays any patch that
   * overtook the `getState()` reply, but only patches newer than that reply.
   */
  accept(state: DesktopState): DesktopState {
    const stale = this.authoritative !== null
      && state.stateSeq !== undefined
      && this.lastSeq !== null
      && state.stateSeq < this.lastSeq
    if (stale) return this.project()
    this.commit(state)
    this.lastSeq = state.stateSeq ?? 0
    const buffered = this.buffered
    this.buffered = []
    for (const patch of buffered) {
      const newer = patch.stateSeq !== undefined
        ? patch.stateSeq > this.lastSeq
        : state.stateSeq === undefined
      if (newer) this.merge(patch)
    }
    return this.project()
  }

  /**
   * Merge a partial state push from main. Before the first full state there is
   * nothing to merge into, so the patch is held until `accept` and null comes
   * back. A patch at or below the last merged sequence is stale and also
   * returns null.
   */
  applyPatch(patch: DesktopStatePatch): DesktopState | null {
    if (!this.authoritative) {
      this.buffered.push(patch)
      return null
    }
    if (patch.stateSeq !== undefined && this.lastSeq !== null && patch.stateSeq <= this.lastSeq) return null
    this.merge(patch)
    return this.project()
  }

  private merge(patch: DesktopStatePatch): void {
    this.commit({ ...this.authoritative!, ...patch })
    if (patch.stateSeq !== undefined) this.lastSeq = patch.stateSeq
  }

  private commit(state: DesktopState): void {
    this.authoritative = state
    const snapshotPrivacy = this.snapshotPrivacy(state)
    if (snapshotPrivacy !== null) this.snapshotsByPrivacy.set(snapshotPrivacy, state.snapshot)
  }

  /** The last daemon-confirmed state, without optimistic writes applied. */
  getAuthoritative(): DesktopState | null {
    return this.authoritative
  }

  enqueue(mutate: ConfigMutation): { id: number; state: DesktopState | null } {
    const id = this.nextId++
    this.pending.push({ id, mutate, baseRevision: null, submitted: null })
    return { id, state: this.authoritative ? this.project() : null }
  }

  /**
   * Start a write from the state already held here, so saving costs no extra IPC
   * round trip. `base` is the config a rejected save reported: the retry builds on it.
   */
  beginFromAuthoritative(
    id: number,
    base?: { config: Config; configRevision: number },
  ): { config: Config; expectedRevision: number; state: DesktopState } {
    if (base) this.adoptConfig(base.config, base.configRevision)
    const state = this.authoritative
    if (!state?.config || state.configRevision === null) throw new Error('config unavailable')
    const pending = this.require(id)
    pending.baseRevision = state.configRevision
    pending.submitted = pending.mutate(structuredClone(state.config))
    return { config: pending.submitted, expectedRevision: state.configRevision, state: this.project() }
  }

  /** Settle a write with the config the daemon confirmed. */
  completeConfig(id: number, config: Config, configRevision: number): DesktopState {
    this.adoptConfig(config, configRevision)
    this.remove(id)
    return this.project()
  }

  /**
   * Drop a write that could not be saved, adopting the daemon's config when the
   * failure reported one. Null only when no state has arrived yet.
   */
  failConfig(id: number, config?: Config, configRevision?: number): DesktopState | null {
    if (config && configRevision !== undefined) this.adoptConfig(config, configRevision)
    this.remove(id)
    return this.authoritative ? this.project() : null
  }

  /** A state push can overtake a save reply; never step back to an older revision. */
  private adoptConfig(config: Config, configRevision: number): void {
    const state = this.authoritative
    if (!state) throw new Error('config unavailable')
    if (state.configRevision !== null && state.configRevision > configRevision) return
    this.authoritative = { ...state, config, configRevision }
  }

  private project(): DesktopState {
    const state = this.authoritative!
    if (!state.config) return state
    let config = state.config
    for (const pending of this.pending) {
      if (this.isAccepted(pending, state)) continue
      config = pending.mutate(structuredClone(config))
    }
    const snapshot = this.snapshotFor(config.privacyMode, state)
    return config === state.config && snapshot === state.snapshot ? state : { ...state, config, snapshot }
  }

  private snapshotFor(privacy: boolean, state: DesktopState): DesktopState['snapshot'] {
    const mode = this.snapshotPrivacy(state)
    return mode === null || mode === privacy
      ? state.snapshot
      : (this.snapshotsByPrivacy.get(privacy) ?? state.snapshot)
  }

  private snapshotPrivacy(state: DesktopState): boolean | null {
    const accounts = state.snapshot?.accounts ?? []
    if (accounts.some(account => account.identity?.redacted === true)) return true
    if (accounts.some(account => Boolean(account.email && account.identity))) return false
    return null
  }

  private isAccepted(pending: PendingMutation, state: DesktopState): boolean {
    return pending.baseRevision !== null
      && pending.submitted !== null
      && state.config !== null
      && state.configRevision === pending.baseRevision + 1
      && sameSubmittedConfig(state.config, pending.submitted)
  }

  private require(id: number): PendingMutation {
    const pending = this.pending.find(candidate => candidate.id === id)
    if (!pending) throw new Error(`unknown pending config update ${id}`)
    return pending
  }

  private remove(id: number): void {
    this.pending = this.pending.filter(candidate => candidate.id !== id)
  }
}
