import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULTS, DEFAULT_MENU_BAR_CONFIG, type Config, type MenuBarConfig } from '../../config-schema'
import type { WebSnapshot } from '../../web/contract'
import { PROVIDER_MARKS } from '../../shared/provider-icons'
import type { MenuBarSegmentValue } from '../shared/menu-bar-plan'
import {
  clearMenuBarStripCaches,
  measureMenuBarText,
  MENU_BAR_GLYPHS,
  MenuBarStripRasterizer,
  parseSvgPath,
  rasterizeMenuBarStrip,
  rasterizeProviderMark,
  UPDATE_BADGE_WIDTH_PT,
  type RasterizedMenuBarStrip,
  type StripRepresentation,
} from './tray-strip-raster'

const menuBar = (patch: Partial<MenuBarConfig> = {}): MenuBarConfig => ({
  ...DEFAULT_MENU_BAR_CONFIG,
  ...patch,
  elements: { ...DEFAULT_MENU_BAR_CONFIG.elements, ...patch.elements },
  customSpacing: { ...DEFAULT_MENU_BAR_CONFIG.customSpacing, ...patch.customSpacing },
})

const alphaSum = (rep: StripRepresentation) => {
  let sum = 0
  for (let index = 3; index < rep.buffer.length; index += 4) sum += rep.buffer[index]!
  return sum
}

const opaquePixels = (rep: StripRepresentation) => {
  let count = 0
  for (let index = 3; index < rep.buffer.length; index += 4) if (rep.buffer[index]! > 0) count += 1
  return count
}

function assertWellFormed(strip: RasterizedMenuBarStrip | null): asserts strip is RasterizedMenuBarStrip {
  assert.ok(strip, 'strip should paint')
  const [one, two] = strip.representations
  assert.equal(one.scaleFactor, 1)
  assert.equal(two.scaleFactor, 2)
  assert.equal(one.width, Math.ceil(strip.width))
  assert.equal(two.width, Math.ceil(strip.width * 2))
  assert.equal(one.height, 22)
  assert.equal(two.height, 44)
  for (const rep of [one, two]) {
    assert.equal(rep.buffer.length, rep.width * rep.height * 4, 'exact BGRA byte length')
    assert.ok(opaquePixels(rep) > 0, 'some ink')
    // Template image: premultiplied black, so colour channels are always zero.
    for (let index = 0; index < rep.buffer.length; index += 4) {
      if (rep.buffer[index] !== 0 || rep.buffer[index + 1] !== 0 || rep.buffer[index + 2] !== 0) {
        assert.fail(`non-black colour channel at byte ${index}`)
      }
    }
  }
  // Same artwork at 2× has roughly 4× the ink.
  const ratio = alphaSum(two) / alphaSum(one)
  assert.ok(ratio > 2.5 && ratio < 5.5, `2×/1× ink ratio ${ratio}`)
}

test('parses every SVG path command family', () => {
  const subpaths = parseSvgPath('M0 0 L10 0 l0 10 H0 h2 V5 v1 C1 1 2 2 3 3 c1 1 2 2 3 3 S9 9 10 10 s1 1 2 2 Q5 5 6 6 q1 1 2 2 T9 9 t1 1 A2 2 0 0 1 4 4 a2 2 0 1 0 2 2 Z m1 1 l1 1 z')
  assert.equal(subpaths.length, 2)
  assert.equal(subpaths[0]!.closed, true)
  assert.equal(subpaths[1]!.closed, true)
  assert.ok(subpaths[0]!.segments.length >= 16)
  // Compact numbers and packed arc flags parse.
  assert.equal(parseSvgPath('M.5.5l-1-1a1 1 0 011 1z')[0]!.segments.length >= 2, true)
})

test('every provider mark rasterizes with ink at 1× and 2× in every icon box', () => {
  for (const providerId of Object.keys(PROVIDER_MARKS)) {
    for (const iconBox of [13, 12, 11]) {
      for (const scale of [1, 2]) {
        const mark = rasterizeProviderMark(providerId, iconBox, scale)
        assert.ok(mark, providerId)
        let ink = 0
        for (const value of mark.data) ink += value
        const area = (iconBox * scale) ** 2
        assert.ok(ink > area * 0.08, `${providerId}@${iconBox}×${scale} ink ${ink.toFixed(1)} of ${area}`)
        assert.ok(ink < mark.width * mark.height * 0.9, `${providerId} should not be a solid block`)
      }
    }
  }
})

test('evenodd marks punch holes where nonzero would not', () => {
  // OpenCode is a square with a square cut-out under evenodd.
  const mark = rasterizeProviderMark('opencode', 13, 2)!
  const center = mark.data[Math.floor(mark.height / 2) * mark.width + Math.floor(mark.width / 2)]!
  assert.ok(center < 0.05, `centre should be hollow, got ${center}`)
})

test('provider marks are memoized per provider and size', () => {
  assert.equal(rasterizeProviderMark('claude', 13, 2), rasterizeProviderMark('claude', 13, 2))
  assert.notEqual(rasterizeProviderMark('claude', 13, 2), rasterizeProviderMark('claude', 13, 1))
  assert.equal(rasterizeProviderMark('not-a-provider', 13, 2), null)
})

test('glyph advances are whole points and cover every menu-bar label character', () => {
  for (const char of '0123456789%<.KMBT–ABCDEFGHIJKLMNOPQRSTUVWXYZ') assert.ok(MENU_BAR_GLYPHS.includes(char), char)
  for (const label of ['24%', '<1%', '100%', '12M', '1.2K', '3B', '7T', '–']) {
    const width = measureMenuBarText(label, '500 11px -apple-system')
    assert.ok(Number.isInteger(width) && width > 0, `${label} → ${width}`)
  }
  assert.ok(measureMenuBarText('100%', '500 11px x') > measureMenuBarText('1%', '500 11px x'))
  assert.ok(measureMenuBarText('24%', '500 10px x') <= measureMenuBarText('24%', '500 11px x'))
})

test('paints every provider in usage and todayTokens modes across all densities', () => {
  clearMenuBarStripCaches()
  const ids = [...Object.keys(PROVIDER_MARKS), 'gemini']
  for (const density of ['comfortable', 'compact', 'tight'] as const) {
    for (const mode of ['usage', 'todayTokens'] as const) {
      for (const providerId of ids) {
        const values: MenuBarSegmentValue[] = [{
          providerId,
          usage: 24,
          active: false,
          ...(mode === 'todayTokens' ? { label: '12M' } : {}),
        }]
        const strip = rasterizeMenuBarStrip({
          values,
          menuBar: menuBar({ mode: 'custom', density, elements: { providerMark: true, value: true, progress: true } }),
          displayWidthPt: 1728,
          updateReady: false,
        })
        assertWellFormed(strip)
        assert.equal(strip.plan.density, density)
      }
    }
  }
})

test('active dot and update badge add ink; badge widens the strip', () => {
  clearMenuBarStripCaches()
  const base = { menuBar: menuBar(), displayWidthPt: 1728 }
  const idle = rasterizeMenuBarStrip({ ...base, values: [{ providerId: 'claude', usage: 50, active: false }], updateReady: false })
  const active = rasterizeMenuBarStrip({ ...base, values: [{ providerId: 'claude', usage: 50, active: true }], updateReady: false })
  const ready = rasterizeMenuBarStrip({ ...base, values: [{ providerId: 'claude', usage: 50, active: false }], updateReady: true })
  assertWellFormed(idle)
  assertWellFormed(active)
  assertWellFormed(ready)
  assert.notDeepEqual(active.representations[1].buffer, idle.representations[1].buffer)
  assert.equal(ready.width, idle.width + UPDATE_BADGE_WIDTH_PT)
  // The badge's trailing slot has ink; the idle strip has none there.
  const two = ready.representations[1]
  let badgeInk = 0
  for (let y = 0; y < two.height; y += 1) {
    for (let x = Math.ceil(idle.width * 2); x < two.width; x += 1) badgeInk += two.buffer[(y * two.width + x) * 4 + 3]!
  }
  assert.ok(badgeInk > 0)
})

test('unknown values paint a dimmed en dash and progress track only', () => {
  const strip = rasterizeMenuBarStrip({
    values: [{ providerId: 'codex', usage: null, active: false }],
    menuBar: menuBar({ elements: { providerMark: false, value: true, progress: true } }),
    displayWidthPt: 1728,
    updateReady: false,
  })
  assertWellFormed(strip)
  const two = strip.representations[1]
  let max = 0
  for (let index = 3; index < two.buffer.length; index += 4) max = Math.max(max, two.buffer[index]!)
  assert.ok(max <= Math.round(0.45 * 255) + 1, `dimmed ink only, got ${max}`)
})

test('three pinned providers stay within the auto budget', () => {
  const strip = rasterizeMenuBarStrip({
    values: ['claude', 'codex', 'cursor'].map(providerId => ({ providerId, usage: 100, active: true })),
    menuBar: menuBar(),
    displayWidthPt: 1024,
    updateReady: false,
  })
  assertWellFormed(strip)
  assert.ok(strip.plan.width <= (strip.plan.budget ?? Infinity))
})

test('empty values paint nothing', () => {
  assert.equal(rasterizeMenuBarStrip({ values: [], menuBar: menuBar(), displayWidthPt: 1728, updateReady: false }), null)
})

test('unchanged inputs reuse the memoized strip and warm renders are fast', () => {
  clearMenuBarStripCaches()
  const input = {
    values: [
      { providerId: 'claude', usage: 24, active: true },
      { providerId: 'codex', usage: 0.4, active: false },
      { providerId: 'kimi', usage: 99, active: false },
    ],
    menuBar: menuBar({ elements: { providerMark: true, value: true, progress: true } }),
    displayWidthPt: 1728,
    updateReady: true,
  }
  const first = rasterizeMenuBarStrip(input)
  // Structurally equal but freshly allocated input hits the cache.
  const second = rasterizeMenuBarStrip(JSON.parse(JSON.stringify(input)))
  assert.equal(first, second)
  const started = performance.now()
  for (let index = 0; index < 100; index += 1) rasterizeMenuBarStrip(input)
  const perRender = (performance.now() - started) / 100
  assert.ok(perRender < 5, `warm render ${perRender.toFixed(3)}ms`)
  // A display width inside the same bucket does not repaint.
  assert.equal(rasterizeMenuBarStrip({ ...input, displayWidthPt: 1920 }), first)
})

test('cold paints of new values reuse memoized marks and glyphs', () => {
  rasterizeMenuBarStrip({
    values: [{ providerId: 'claude', usage: 1, active: false }],
    menuBar: menuBar(),
    displayWidthPt: 1728,
    updateReady: false,
  })
  const started = performance.now()
  for (let usage = 2; usage < 22; usage += 1) {
    rasterizeMenuBarStrip({
      values: [{ providerId: 'claude', usage, active: false }],
      menuBar: menuBar(),
      displayWidthPt: 1728,
      updateReady: false,
    })
  }
  const perRender = (performance.now() - started) / 20
  assert.ok(perRender < 15, `cold value change ${perRender.toFixed(3)}ms`)
})

function snapshotFor(generatedAt: number, remaining: number | null): WebSnapshot {
  return {
    generatedAt,
    billingIntervalMs: 60_000,
    providers: [{
      id: 'claude',
      name: 'Claude',
      headroom: remaining === null ? null : { value: remaining, activeAccountIds: [] },
    }],
    accounts: [],
  } as unknown as WebSnapshot
}

test('stateful rasterizer retains last-known values through a transient empty refresh', () => {
  clearMenuBarStripCaches()
  const config = { ...DEFAULTS, revision: 1 } as Config
  const rasterizer = new MenuBarStripRasterizer()
  const request = { config, pins: ['claude'], displayWidthPt: 1728, updateReady: false }
  const known = rasterizer.render({ ...request, snapshot: snapshotFor(1_000, 60) })
  assert.ok(known)
  assert.equal(known.plan.segments[0]!.label, '40%')
  const transient = rasterizer.render({ ...request, snapshot: snapshotFor(2_000, null) })
  assert.equal(transient, known, 'same pixels while the value is retained')
  assert.equal(rasterizer.render({ ...request, pins: [], snapshot: snapshotFor(3_000, 60) }), null)
})
