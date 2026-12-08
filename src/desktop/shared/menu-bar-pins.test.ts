import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_MENU_BAR_CONFIG, MAX_PINNED_PROVIDERS, normalizeStringIdList, type MenuBarConfig } from '../../config-schema'
import { buildMenuBarPlan, type MenuBarSegmentValue } from './menu-bar-plan'
import { MAX_PINS, togglePin } from './presentation'
import { pinProviderFromCard } from '../renderer/app'

const measureText = (text: string) => text.length * 6
const values = (ids: string[]): MenuBarSegmentValue[] =>
  ids.map((providerId, index) => ({ providerId, usage: 10 + index * 20, active: false }))

test('three providers can be pinned; a fourth is rejected', () => {
  assert.equal(MAX_PINNED_PROVIDERS, 3)
  assert.equal(MAX_PINS, 3)
  let pins: string[] = []
  for (const id of ['claude', 'codex', 'antigravity']) {
    const result = togglePin(pins, id)
    assert.equal(result.rejected, false)
    pins = result.pins
  }
  assert.deepEqual(pins, ['claude', 'codex', 'antigravity'])
  const fourth = togglePin(pins, 'cursor')
  assert.equal(fourth.rejected, true)
  assert.deepEqual(fourth.pins, pins)
})

test('persisted pins keep three providers', () => {
  assert.deepEqual(normalizeStringIdList(['claude', 'codex', 'antigravity', 'cursor'], MAX_PINNED_PROVIDERS), ['claude', 'codex', 'antigravity'])
})

test('Option-click replaces the last position and keeps the others in order', () => {
  const result = pinProviderFromCard(['claude', 'codex', 'antigravity'], 'cursor', true)
  assert.deepEqual(result, { pins: ['claude', 'codex', 'cursor'], rejected: false, replaced: true })
  const roomLeft = pinProviderFromCard(['claude', 'codex'], 'cursor', true)
  assert.deepEqual(roomLeft.pins, ['claude', 'codex', 'cursor'])
  assert.equal(roomLeft.replaced, false)
})

test('the menu bar draws all three pinned providers on a wide display', () => {
  const plan = buildMenuBarPlan({
    values: values(['claude', 'codex', 'antigravity', 'cursor']),
    config: DEFAULT_MENU_BAR_CONFIG,
    displayWidthPt: 1728,
    measureText,
  })
  assert.deepEqual(plan.segments.map(segment => segment.providerId), ['claude', 'codex', 'antigravity'])
  assert.ok(plan.segments.every(segment => segment.showProviderMark && segment.showValue))
  assert.equal(plan.collapsed, false)
  for (let index = 1; index < plan.segments.length; index++) {
    assert.ok(plan.segments[index]!.x >= plan.segments[index - 1]!.x + plan.segments[index - 1]!.width)
  }
})

test('auto layout sheds later pins first when the budget is tight', () => {
  const config: MenuBarConfig = { ...DEFAULT_MENU_BAR_CONFIG, elements: { providerMark: true, value: true, progress: true } }
  const input = { values: values(['claude', 'codex', 'antigravity']), config, displayWidthPt: 1728, measureText }
  const full = buildMenuBarPlan(input)

  // Just short of the full width: the third pin's progress line goes first.
  const slightly = buildMenuBarPlan({ ...input, availableWidthPt: full.width - 0.5 })
  assert.ok(slightly.width <= full.width - 0.5)
  assert.equal(slightly.segments.length, 3)
  assert.equal(slightly.segments[0]!.showValue, true)

  // Marks only for all three still fit before any provider is dropped.
  const marksOnly = buildMenuBarPlan({ ...input, availableWidthPt: 50 })
  assert.equal(marksOnly.segments.length, 3)
  assert.ok(marksOnly.segments.every(segment => segment.showProviderMark && !segment.showValue && !segment.showProgress))

  // Narrower still: later pins disappear before the first one.
  const narrow = buildMenuBarPlan({ ...input, availableWidthPt: 30 })
  assert.deepEqual(narrow.segments.map(segment => segment.providerId), ['claude', 'codex'])
  const tiniest = buildMenuBarPlan({ ...input, availableWidthPt: 5 })
  assert.deepEqual(tiniest.segments.map(segment => segment.providerId), ['claude'])
})
