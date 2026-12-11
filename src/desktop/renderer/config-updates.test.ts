import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULTS, type Config } from '../../config-schema'
import type { DesktopState } from '../shared/desktop-contract'
import { OptimisticConfigUpdates } from './config-updates'

function makeState(config: Config, revision = config.revision): DesktopState {
  return {
    appName: 'Tokmon',
    appVersion: '0.38.0',
    update: { status: 'idle', availableVersion: null, progressPercent: null, error: null },
    loginItem: { status: 'disabled', enabled: false, error: null },
    snapshot: null,
    config: { ...config, revision },
    configRevision: revision,
    connection: 'live',
    daemon: null,
    platform: 'darwin',
    displayWidthPt: 1440,
    systemMode: 'dark',
    layoutTheme: 'deck',
    popoverDetached: false,
    popoverAlwaysOnTop: false,
    activeAccountIds: [],
    error: null,
  }
}

test('OptimisticConfigUpdates: applyPatch merges after the first full state', () => {
  const updates = new OptimisticConfigUpdates()
  updates.accept(makeState(DEFAULTS, 3))

  const patched = updates.applyPatch({ displayWidthPt: 1728 })
  assert.equal(patched?.displayWidthPt, 1728)
  assert.equal(patched?.configRevision, 3)
})

test('OptimisticConfigUpdates: a patch that beats getState() is buffered and replayed only when newer', () => {
  const updates = new OptimisticConfigUpdates()
  // Pushed while getState() is still in flight: nothing to merge into yet.
  assert.equal(updates.applyPatch({ stateSeq: 4, displayWidthPt: 1280 }), null)
  assert.equal(updates.applyPatch({ stateSeq: 6, systemMode: 'light' }), null)
  assert.equal(updates.applyPatch({ stateSeq: 7, displayWidthPt: 1728 }), null)

  // getState() resolves at seq 6: seq 4 and 6 are already in it, seq 7 is not.
  const accepted = updates.accept({ ...makeState(DEFAULTS, 3), stateSeq: 6, systemMode: 'dark', displayWidthPt: 1440 })
  assert.equal(accepted.stateSeq, 7)
  assert.equal(accepted.displayWidthPt, 1728)
  assert.equal(accepted.systemMode, 'dark')

  // The buffer is drained: a later full state does not replay it again.
  const again = updates.accept({ ...makeState(DEFAULTS, 3), stateSeq: 8, displayWidthPt: 1024 })
  assert.equal(again.displayWidthPt, 1024)

  // Stale or duplicate pushes after that are ignored.
  assert.equal(updates.applyPatch({ stateSeq: 8, displayWidthPt: 1 }), null)
  assert.equal(updates.applyPatch({ stateSeq: 5, displayWidthPt: 1 }), null)
  assert.equal(updates.getAuthoritative()?.displayWidthPt, 1024)
  assert.equal(updates.applyPatch({ stateSeq: 9, displayWidthPt: 1600 })?.displayWidthPt, 1600)
})

test('OptimisticConfigUpdates: without sequences, buffered patches replay in order', () => {
  const updates = new OptimisticConfigUpdates()
  assert.equal(updates.applyPatch({ displayWidthPt: 1728 }), null)
  const accepted = updates.accept(makeState(DEFAULTS, 3))
  assert.equal(accepted.displayWidthPt, 1728)
})

test('OptimisticConfigUpdates: an unsequenced buffered patch is dropped once getState() carries a sequence', () => {
  const updates = new OptimisticConfigUpdates()
  updates.applyPatch({ displayWidthPt: 1728 })
  const accepted = updates.accept({ ...makeState(DEFAULTS, 3), stateSeq: 2 })
  assert.equal(accepted.displayWidthPt, 1440)
})

test('OptimisticConfigUpdates: optimistic write retries on conflict base without stepping backward', () => {
  const updates = new OptimisticConfigUpdates()
  updates.accept(makeState(DEFAULTS, 5))

  const queued = updates.enqueue(next => ({
    ...next,
    desktop: { ...next.desktop, headerStyle: 'rings' },
  }))
  assert.equal(queued.state?.config?.desktop.headerStyle, 'rings')

  const attempt1 = updates.beginFromAuthoritative(queued.id)
  assert.equal(attempt1.expectedRevision, 5)
  assert.equal(attempt1.config.desktop.headerStyle, 'rings')

  // Simulate CAS conflict where another client bumped revision to 6 and toggled privacyMode.
  const conflictConfig: Config = { ...DEFAULTS, revision: 6, privacyMode: false }
  const attempt2 = updates.beginFromAuthoritative(queued.id, { config: conflictConfig, configRevision: 6 })
  assert.equal(attempt2.expectedRevision, 6)
  assert.equal(attempt2.config.privacyMode, false)
  assert.equal(attempt2.config.desktop.headerStyle, 'rings')

  const savedConfig: Config = { ...attempt2.config, revision: 7 }
  const settled = updates.completeConfig(queued.id, savedConfig, 7)
  assert.equal(settled.configRevision, 7)
  assert.equal(settled.config?.desktop.headerStyle, 'rings')
  assert.equal(settled.config?.privacyMode, false)

  // Stale config adoption must not regress revision 7 back to 6.
  const stale = updates.enqueue(next => ({ ...next, privacyMode: true }))
  const rolledBack = updates.failConfig(stale.id, conflictConfig, 6)
  assert.equal(rolledBack?.configRevision, 7)
  assert.equal(rolledBack?.config?.desktop.headerStyle, 'rings')
})
