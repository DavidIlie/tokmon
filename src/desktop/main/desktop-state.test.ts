import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DEFAULTS, type Config } from '../../config-schema'
import type { WebSnapshot } from '../../web/contract'
import { DESKTOP_CHANNELS, type DesktopStatePatch } from '../shared/desktop-contract'
import { DesktopStateStore, projectSnapshotForPopover, type DesktopStateTarget } from './desktop-state'
import { readDesktopLayoutTheme, writeDesktopLayoutTheme } from './desktop-ui-prefs'

class FakeTarget implements DesktopStateTarget {
  sent: Array<{ channel: string; patch: DesktopStatePatch }> = []
  destroyed = false
  private destroyedListeners: Array<() => void> = []
  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, patch: args[0] as DesktopStatePatch })
  }
  isDestroyed(): boolean { return this.destroyed }
  once(event: 'destroyed', listener: () => void): void {
    if (event === 'destroyed') this.destroyedListeners.push(listener)
  }
  destroy(): void {
    this.destroyed = true
    const listeners = this.destroyedListeners.splice(0)
    for (const listener of listeners) listener()
  }
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function setup(visible = true) {
  const store = new DesktopStateStore('Tokmon', '1.0.0')
  const target = new FakeTarget()
  store.addTarget(target)
  store.setVisible(visible)
  return { store, target }
}

const snapshot = (generatedAt: number): WebSnapshot => ({
  generatedAt,
  providers: [],
  accounts: [],
  peak: null,
} as unknown as WebSnapshot)

const config = (revision: number): Config => ({ ...DEFAULTS, revision } as Config)

test('same-tick updates coalesce into one patch message', async () => {
  const { store, target } = setup()
  store.snapshot(snapshot(1))
  store.config(config(1), 1)
  store.update({ systemMode: 'dark' })
  store.update({ loginItem: { status: 'enabled', enabled: true, error: null } })
  assert.equal(target.sent.length, 0, 'nothing is sent synchronously')
  await tick()
  assert.equal(target.sent.length, 1)
  assert.equal(target.sent[0]!.channel, DESKTOP_CHANNELS.statePatch)
  assert.deepEqual(
    Object.keys(target.sent[0]!.patch).sort(),
    ['config', 'configRevision', 'loginItem', 'snapshot', 'stateSeq', 'systemMode'],
  )
})

test('patches carry only changed keys', async () => {
  const { store, target } = setup()
  store.snapshot(snapshot(1))
  await tick()
  target.sent.length = 0
  store.updater({ status: 'checking', availableVersion: null, progressPercent: null, error: null })
  await tick()
  assert.equal(target.sent.length, 1)
  assert.deepEqual(Object.keys(target.sent[0]!.patch).sort(), ['stateSeq', 'update'])
  assert.equal('snapshot' in target.sent[0]!.patch, false)
})

test('identical object literals for loginItem, update, daemon and activeAccountIds emit nothing', async () => {
  const { store, target } = setup()
  store.update({
    loginItem: { status: 'enabled', enabled: true, error: null },
    update: { status: 'idle', availableVersion: null, progressPercent: null, error: null },
    daemon: { version: '1', protocolVersion: 3, ownerKind: 'desktop', role: 'owner', channel: 'release' },
    activeAccountIds: ['a', 'b'],
  })
  await tick()
  target.sent.length = 0
  const before = store.get()
  store.update({
    loginItem: { status: 'enabled', enabled: true, error: null },
    update: { status: 'idle', availableVersion: null, progressPercent: null, error: null },
    daemon: { version: '1', protocolVersion: 3, ownerKind: 'desktop', role: 'owner', channel: 'release' },
    activeAccountIds: ['a', 'b'],
  })
  store.updater({ status: 'idle', availableVersion: null, progressPercent: null, error: null })
  await tick()
  assert.equal(target.sent.length, 0)
  assert.equal(store.get(), before, 'state object identity is preserved for no-op updates')

  store.update({ loginItem: { status: 'enabled', enabled: false, error: null } })
  await tick()
  assert.deepEqual(Object.keys(target.sent[0]!.patch).sort(), ['loginItem', 'stateSeq'])
})

test('hidden renderer receives nothing, then one patch when shown', async () => {
  const { store, target } = setup(false)
  for (let generatedAt = 1; generatedAt <= 20; generatedAt += 1) store.snapshot(snapshot(generatedAt))
  store.update({ activeAccountIds: ['x'] })
  store.config(config(2), 2)
  await tick()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(target.sent.length, 0, 'no IPC while hidden')

  store.setVisible(true)
  assert.equal(target.sent.length, 1, 'flushes synchronously on show, before the first frame')
  const patch = target.sent[0]!.patch
  assert.equal(patch.snapshot?.generatedAt, 20)
  assert.deepEqual(patch.activeAccountIds, ['x'])
  assert.equal(patch.configRevision, 2)
  await tick()
  assert.equal(target.sent.length, 1, 'no duplicate microtask flush')
  assert.equal(store.delivered(), store.get())
})

test('hiding between update and microtask keeps the renderer silent', async () => {
  const { store, target } = setup()
  store.snapshot(snapshot(5))
  store.setVisible(false)
  await tick()
  assert.equal(target.sent.length, 0)
  store.setVisible(true)
  assert.equal(target.sent.length, 1)
})

test('a value changed and reverted while hidden produces no patch', async () => {
  const { store, target } = setup(false)
  store.update({ systemMode: 'dark' })
  store.update({ systemMode: 'light' })
  store.setVisible(true)
  assert.equal(target.sent.length, 0)
})

test('showing with nothing pending sends nothing', () => {
  const { store, target } = setup(false)
  store.setVisible(true)
  store.setVisible(false)
  store.setVisible(true)
  assert.equal(target.sent.length, 0)
})

test('deliverAll hands the renderer full state and clears owed keys', async () => {
  const { store, target } = setup(false)
  store.snapshot(snapshot(9))
  assert.equal(store.deliverAll().snapshot?.generatedAt, 9)
  store.setVisible(true)
  await tick()
  assert.equal(target.sent.length, 0)
})

test('the same config revision is not delivered twice', async () => {
  const { store, target } = setup()
  assert.equal(store.config(config(3), 3), true)
  await tick()
  assert.equal(store.config(config(3), 3), false)
  await tick()
  assert.equal(target.sent.length, 1)
})

test('stale lower config revisions are rejected until resetConfigSession()', async () => {
  const { store, target } = setup()
  assert.equal(store.config(config(5), 5), true)
  await tick()
  assert.equal(target.sent.length, 1)
  assert.equal(store.get().configRevision, 5)

  // Strictly lower revision is ignored even when an error is present.
  store.connection('error', new Error('transient'))
  await tick()
  target.sent.length = 0
  assert.equal(store.config(config(4), 4), false)
  await tick()
  assert.equal(target.sent.length, 0)
  assert.equal(store.get().configRevision, 5)

  // Same revision clears error and is accepted once.
  assert.equal(store.config(config(5), 5), true)
  await tick()
  assert.equal(target.sent.length, 1)
  assert.equal(store.get().error, null)
  assert.equal(store.config(config(5), 5), false)

  // Switching daemon sessions resets revision tracking so a lower revision is accepted.
  store.resetConfigSession()
  target.sent.length = 0
  assert.equal(store.config(config(1), 1), true)
  await tick()
  assert.equal(target.sent.length, 1)
  assert.equal(store.get().configRevision, 1)
  assert.equal(store.config(config(0), 0), false)
})

test('stateSeq increments monotonically across deliverAll() and emitted patches', async () => {
  const { store, target } = setup()
  const initial = store.deliverAll()
  assert.equal(initial.stateSeq, 0)

  store.snapshot(snapshot(1))
  await tick()
  assert.equal(target.sent.length, 1)
  const seq1 = target.sent[0]!.patch.stateSeq
  assert.equal(typeof seq1, 'number')
  assert.ok(seq1! > initial.stateSeq!)

  store.config(config(1), 1)
  await tick()
  assert.equal(target.sent.length, 2)
  const seq2 = target.sent[1]!.patch.stateSeq
  assert.ok(seq2! > seq1!)

  const full = store.deliverAll()
  assert.equal(full.stateSeq, seq2)

  // No-op update does not bump stateSeq.
  store.update({ systemMode: full.systemMode })
  assert.equal(store.get().stateSeq, seq2)
})

test('destroyed targets are skipped', async () => {
  const { store, target } = setup()
  target.destroyed = true
  store.snapshot(snapshot(1))
  await tick()
  assert.equal(target.sent.length, 0)
})

test('popover projection keeps bounded 30d/6m tables with breakdown intact and drops weekly and peak', () => {
  const row = (label: string) => ({
    label, models: ['m'], input: 1, output: 1, cacheCreate: 0, cacheRead: 0,
    cacheSavings: 0, total: 2, cost: 1, count: 1, breakdown: [{ name: 'm', input: 1, output: 1, cacheCreate: 0, cacheRead: 0, cacheSavings: 0, cost: 1, count: 1 }],
  })
  const source = {
    generatedAt: 1,
    providers: [],
    peak: { state: 'peak' },
    accounts: [{
      id: 'a', dashboard: null, billing: null,
      table: {
        daily: Array.from({ length: 35 }, (_, i) => row(`d${i + 1}`)),
        weekly: [row('w1'), row('w2')],
        monthly: Array.from({ length: 8 }, (_, i) => row(`m${i + 1}`)),
      },
    }],
  } as unknown as WebSnapshot
  const projected = projectSnapshotForPopover(source)
  assert.equal(projected.peak, null)
  const table = projected.accounts[0]!.table!
  assert.equal(table.daily.length, 30)
  assert.equal(table.daily[0]!.label, 'd6')
  assert.equal(table.daily[29]!.label, 'd35')
  assert.equal(table.daily[0]!.breakdown.length, 1)
  assert.equal(table.weekly.length, 0)
  assert.equal(table.monthly.length, 6)
  assert.equal(table.monthly[0]!.label, 'm3')
  assert.equal(table.monthly[5]!.label, 'm8')
  // Idempotent: an already-projected snapshot passes through by reference.
  assert.equal(projectSnapshotForPopover(projected), projected)
})

test('layoutTheme, popoverDetached, and popoverAlwaysOnTop initialize and patch cleanly', async () => {
  const defaultStore = new DesktopStateStore('Tokmon', '1.0.0')
  assert.equal(defaultStore.get().layoutTheme, 'deck')
  assert.equal(defaultStore.get().popoverDetached, false)
  assert.equal(defaultStore.get().popoverAlwaysOnTop, false)

  const macStore = new DesktopStateStore('Tokmon', '1.0.0', null, 1440, 'mac')
  const target = new FakeTarget()
  macStore.addTarget(target)
  macStore.setTargetVisible(target, true)
  assert.equal(macStore.get().layoutTheme, 'mac')

  macStore.update({ layoutTheme: 'deck', popoverDetached: true, popoverAlwaysOnTop: true })
  await tick()
  assert.equal(target.sent.length, 1)
  assert.deepEqual(
    Object.keys(target.sent[0]!.patch).sort(),
    ['layoutTheme', 'popoverAlwaysOnTop', 'popoverDetached', 'stateSeq'],
  )
  assert.equal(target.sent[0]!.patch.layoutTheme, 'deck')
  assert.equal(target.sent[0]!.patch.popoverDetached, true)
  assert.equal(target.sent[0]!.patch.popoverAlwaysOnTop, true)
})

test('multi-target visibility flushes independently and tracks active visible targets', async () => {
  const store = new DesktopStateStore('Tokmon', '1.0.0')
  const popover = new FakeTarget()
  const appWindow = new FakeTarget()
  store.addTarget(popover)
  store.addTarget(appWindow)

  assert.equal(store.isVisible(), false)
  store.setTargetVisible(popover, true)
  assert.equal(store.isVisible(), true)

  // Only the visible popover receives patches; hidden appWindow stays silent.
  store.snapshot(snapshot(1))
  store.update({ layoutTheme: 'topbar' })
  await tick()
  assert.equal(popover.sent.length, 1)
  assert.equal(appWindow.sent.length, 0)

  // Showing appWindow synchronously flushes all owed keys to it without duplicating to popover.
  store.setTargetVisible(appWindow, true)
  assert.equal(appWindow.sent.length, 1)
  assert.equal(appWindow.sent[0]!.patch.snapshot?.generatedAt, 1)
  assert.equal(appWindow.sent[0]!.patch.layoutTheme, 'topbar')
  assert.equal(popover.sent.length, 1)

  // Hiding popover keeps store visible because appWindow is still open.
  store.setTargetVisible(popover, false)
  assert.equal(store.isVisible(), true)
  store.update({ popoverDetached: true })
  await tick()
  assert.equal(popover.sent.length, 1)
  assert.equal(appWindow.sent.length, 2)
  assert.equal(appWindow.sent[1]!.patch.popoverDetached, true)

  // deliverAll(appWindow) syncs only appWindow; popover still receives its missed patch when shown.
  store.update({ systemMode: 'dark' })
  store.deliverAll(appWindow)
  await tick()
  assert.equal(appWindow.sent.length, 2)
  store.setTargetVisible(popover, true)
  assert.equal(popover.sent.length, 2)
  assert.equal(popover.sent[1]!.patch.popoverDetached, true)
  assert.equal(popover.sent[1]!.patch.systemMode, 'dark')

  // Destroying visible targets clears them from visibleTargets and updates isVisible().
  popover.destroy()
  assert.equal(store.isVisible(), true)
  appWindow.destroy()
  assert.equal(store.isVisible(), false)
})

test('desktop-ui-prefs persists layout theme atomically and falls back to deck on invalid files', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tokmon-ui-prefs-'))
  try {
    assert.equal(readDesktopLayoutTheme(dir), 'deck')

    writeDesktopLayoutTheme(dir, 'mac')
    assert.equal(readDesktopLayoutTheme(dir), 'mac')

    writeDesktopLayoutTheme(dir, 'topbar')
    assert.equal(readDesktopLayoutTheme(dir), 'topbar')

    writeFileSync(path.join(dir, 'desktop-ui.json'), JSON.stringify({ layoutTheme: 'invalid' }), 'utf8')
    assert.equal(readDesktopLayoutTheme(dir), 'deck')

    writeFileSync(path.join(dir, 'desktop-ui.json'), '{not-json', 'utf8')
    assert.equal(readDesktopLayoutTheme(dir), 'deck')

    // Failing to write (e.g. target path is a file instead of a directory) rethrows.
    const blockerFile = path.join(dir, 'not-a-dir')
    writeFileSync(blockerFile, 'x', 'utf8')
    assert.throws(() => writeDesktopLayoutTheme(blockerFile, 'mac'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
