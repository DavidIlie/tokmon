/**
 * Main-process rasterizer for the composed macOS menu-bar strip.
 *
 * The strip used to be painted by the always-alive renderer on a <canvas>,
 * PNG-encoded twice, Base64'd, shipped over IPC and decoded again in main.
 * That kept a hidden Chromium renderer awake on every snapshot. This module
 * paints the same plan (`buildMenuBarPlan`) in plain TypeScript and returns
 * raw premultiplied BGRA bitmaps at 1× and 2×, ready for
 * `nativeImage.addRepresentation({ scaleFactor, width, height, buffer })`.
 *
 * Pixels are black with alpha only (a macOS template image), so premultiplied
 * BGRA is simply `0,0,0,alpha` per pixel.
 *
 * This file must stay free of Electron imports so it can be unit tested.
 */
import type { Config, MenuBarConfig } from '../../config-schema'
import type { WebSnapshot } from '../../web/contract'
import { PROVIDER_MARKS, markRenderPlan, providerMonogram, type ProviderMark } from '../../shared/provider-icons'
import {
  buildMenuBarPlan,
  menuBarDisplayBucket,
  menuBarValuesFromSnapshot,
  retainMenuBarValues,
  type MenuBarPlan,
  type MenuBarSegmentValue,
  type RetainedMenuBarValue,
} from '../shared/menu-bar-plan'
import { billingStaleAfterMs } from '../shared/presentation'

// ── SVG path parsing ────────────────────────────────────────────────────────

type Segment =
  | { type: 'L'; x: number; y: number }
  | { type: 'C'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }

interface Subpath {
  x: number
  y: number
  segments: Segment[]
  closed: boolean
}

const PATH_CACHE = new Map<string, Subpath[]>()

class PathScanner {
  index = 0
  constructor(private readonly text: string) {}

  private skipSeparators(): void {
    while (this.index < this.text.length && /[\s,]/.test(this.text[this.index]!)) this.index += 1
  }

  peekCommand(): string | null {
    this.skipSeparators()
    const char = this.text[this.index]
    return char !== undefined && /[MmLlHhVvCcSsQqTtAaZz]/.test(char) ? char : null
  }

  hasNumber(): boolean {
    this.skipSeparators()
    const char = this.text[this.index]
    return char !== undefined && /[-+.\d]/.test(char)
  }

  done(): boolean {
    this.skipSeparators()
    return this.index >= this.text.length
  }

  command(): string {
    const command = this.peekCommand()
    if (!command) throw new Error(`invalid SVG path command at ${this.index}`)
    this.index += 1
    return command
  }

  number(): number {
    this.skipSeparators()
    const match = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(this.text.slice(this.index, this.index + 48))
    if (!match) throw new Error(`invalid SVG path number at ${this.index}`)
    this.index += match[0].length
    return Number(match[0])
  }

  flag(): boolean {
    this.skipSeparators()
    const char = this.text[this.index]
    if (char !== '0' && char !== '1') throw new Error(`invalid SVG arc flag at ${this.index}`)
    this.index += 1
    return char === '1'
  }
}

/** Convert an SVG endpoint arc into ≤90° cubic Béziers (SVG 1.1 F.6.5). */
function arcToCubics(
  x0: number, y0: number, rxIn: number, ryIn: number, rotationDeg: number,
  largeArc: boolean, sweep: boolean, x: number, y: number,
): Segment[] {
  if (x0 === x && y0 === y) return []
  let rx = Math.abs(rxIn)
  let ry = Math.abs(ryIn)
  if (rx === 0 || ry === 0) return [{ type: 'L', x, y }]
  const phi = rotationDeg * Math.PI / 180
  const cos = Math.cos(phi)
  const sin = Math.sin(phi)
  const dx = (x0 - x) / 2
  const dy = (y0 - y) / 2
  const x1p = cos * dx + sin * dy
  const y1p = -sin * dx + cos * dy
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
  if (lambda > 1) {
    const root = Math.sqrt(lambda)
    rx *= root
    ry *= root
  }
  const numerator = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p
  const denominator = rx * rx * y1p * y1p + ry * ry * x1p * x1p
  let coefficient = denominator === 0 ? 0 : Math.sqrt(Math.max(0, numerator / denominator))
  if (largeArc === sweep) coefficient = -coefficient
  const cxp = coefficient * (rx * y1p) / ry
  const cyp = coefficient * -(ry * x1p) / rx
  const cx = cos * cxp - sin * cyp + (x0 + x) / 2
  const cy = sin * cxp + cos * cyp + (y0 + y) / 2
  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const sign = ux * vy - uy * vx < 0 ? -1 : 1
    const dot = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy))
    return sign * Math.acos(Math.max(-1, Math.min(1, dot)))
  }
  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
  let delta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry)
  if (!sweep && delta > 0) delta -= Math.PI * 2
  if (sweep && delta < 0) delta += Math.PI * 2
  const parts = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9))
  const step = delta / parts
  const kappa = 4 / 3 * Math.tan(step / 4)
  const point = (t: number) => {
    const px = rx * Math.cos(t)
    const py = ry * Math.sin(t)
    return [cos * px - sin * py + cx, sin * px + cos * py + cy] as const
  }
  const derivative = (t: number) => {
    const px = -rx * Math.sin(t)
    const py = ry * Math.cos(t)
    return [cos * px - sin * py, sin * px + cos * py] as const
  }
  const out: Segment[] = []
  for (let index = 0; index < parts; index += 1) {
    const a = theta1 + index * step
    const b = a + step
    const [ax, ay] = point(a)
    const [bx, by] = index === parts - 1 ? [x, y] : point(b)
    const [adx, ady] = derivative(a)
    const [bdx, bdy] = derivative(b)
    out.push({
      type: 'C',
      x1: ax + kappa * adx, y1: ay + kappa * ady,
      x2: bx - kappa * bdx, y2: by - kappa * bdy,
      x: bx, y: by,
    })
  }
  return out
}

/** Parse an SVG path (M L H V C S Q T A Z, absolute and relative) into subpaths of lines and cubics. */
export function parseSvgPath(d: string): Subpath[] {
  const cached = PATH_CACHE.get(d)
  if (cached) return cached
  const scanner = new PathScanner(d)
  const subpaths: Subpath[] = []
  let current: Subpath | null = null
  let x = 0
  let y = 0
  let startX = 0
  let startY = 0
  let lastControlX: number | null = null
  let lastControlY: number | null = null
  let lastQuadX: number | null = null
  let lastQuadY: number | null = null
  let command = ''

  const ensure = () => {
    if (!current) {
      current = { x, y, segments: [], closed: false }
      subpaths.push(current)
    }
    return current
  }
  const lineTo = (nx: number, ny: number) => {
    ensure().segments.push({ type: 'L', x: nx, y: ny })
    x = nx
    y = ny
  }
  const cubicTo = (x1: number, y1: number, x2: number, y2: number, nx: number, ny: number) => {
    ensure().segments.push({ type: 'C', x1, y1, x2, y2, x: nx, y: ny })
    lastControlX = x2
    lastControlY = y2
    x = nx
    y = ny
  }
  const quadTo = (qx: number, qy: number, nx: number, ny: number) => {
    cubicTo(x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), nx + 2 / 3 * (qx - nx), ny + 2 / 3 * (qy - ny), nx, ny)
    lastQuadX = qx
    lastQuadY = qy
  }

  while (!scanner.done()) {
    const explicit = scanner.peekCommand()
    if (explicit) command = scanner.command()
    else if (!command || command === 'Z' || command === 'z') throw new Error('SVG path data without a command')
    const relative = command === command.toLowerCase()
    const ox = relative ? x : 0
    const oy = relative ? y : 0
    const upper = command.toUpperCase()
    const wasCubic = lastControlX !== null
    const wasQuad = lastQuadX !== null
    let keepCubic = false
    let keepQuad = false
    switch (upper) {
      case 'M': {
        const nx = ox + scanner.number()
        const ny = oy + scanner.number()
        current = { x: nx, y: ny, segments: [], closed: false }
        subpaths.push(current)
        x = startX = nx
        y = startY = ny
        // Subsequent implicit pairs are line-tos.
        command = relative ? 'l' : 'L'
        break
      }
      case 'L':
        lineTo(ox + scanner.number(), oy + scanner.number())
        break
      case 'H':
        lineTo(ox + scanner.number(), y)
        break
      case 'V':
        lineTo(x, oy + scanner.number())
        break
      case 'C': {
        const x1 = ox + scanner.number(); const y1 = oy + scanner.number()
        const x2 = ox + scanner.number(); const y2 = oy + scanner.number()
        cubicTo(x1, y1, x2, y2, ox + scanner.number(), oy + scanner.number())
        keepCubic = true
        break
      }
      case 'S': {
        const x1 = wasCubic ? 2 * x - lastControlX! : x
        const y1 = wasCubic ? 2 * y - lastControlY! : y
        const x2 = ox + scanner.number(); const y2 = oy + scanner.number()
        cubicTo(x1, y1, x2, y2, ox + scanner.number(), oy + scanner.number())
        keepCubic = true
        break
      }
      case 'Q': {
        const qx = ox + scanner.number(); const qy = oy + scanner.number()
        quadTo(qx, qy, ox + scanner.number(), oy + scanner.number())
        keepQuad = true
        break
      }
      case 'T': {
        const qx = wasQuad ? 2 * x - lastQuadX! : x
        const qy = wasQuad ? 2 * y - lastQuadY! : y
        quadTo(qx, qy, ox + scanner.number(), oy + scanner.number())
        keepQuad = true
        break
      }
      case 'A': {
        const rx = scanner.number(); const ry = scanner.number(); const rotation = scanner.number()
        const large = scanner.flag(); const sweep = scanner.flag()
        const nx = ox + scanner.number(); const ny = oy + scanner.number()
        for (const segment of arcToCubics(x, y, rx, ry, rotation, large, sweep, nx, ny)) ensure().segments.push(segment)
        x = nx
        y = ny
        break
      }
      case 'Z': {
        if (current) (current as Subpath).closed = true
        x = startX
        y = startY
        current = null
        break
      }
      default:
        throw new Error(`unsupported SVG path command ${command}`)
    }
    if (!keepCubic) { lastControlX = null; lastControlY = null }
    if (!keepQuad) { lastQuadX = null; lastQuadY = null }
    // A move after Z without an explicit M starts at the closing point.
    if (upper === 'Z' && scanner.hasNumber()) throw new Error('SVG path numbers after Z')
  }
  if (PATH_CACHE.size > 256) PATH_CACHE.clear()
  PATH_CACHE.set(d, subpaths)
  return subpaths
}

interface Transform { scale: number; tx: number; ty: number }

/** Flatten subpaths into pixel-space polylines; each polyline is [x0,y0,x1,y1,…]. */
function flatten(subpaths: readonly Subpath[], transform: Transform): { points: number[]; closed: boolean }[] {
  const { scale, tx, ty } = transform
  const map = (value: number, offset: number) => value * scale + offset
  return subpaths.map(subpath => {
    let px = map(subpath.x, tx)
    let py = map(subpath.y, ty)
    const points = [px, py]
    for (const segment of subpath.segments) {
      if (segment.type === 'L') {
        px = map(segment.x, tx)
        py = map(segment.y, ty)
        points.push(px, py)
        continue
      }
      const x1 = map(segment.x1, tx); const y1 = map(segment.y1, ty)
      const x2 = map(segment.x2, tx); const y2 = map(segment.y2, ty)
      const x3 = map(segment.x, tx); const y3 = map(segment.y, ty)
      const length = Math.hypot(x1 - px, y1 - py) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x3 - x2, y3 - y2)
      const steps = Math.max(2, Math.min(64, Math.ceil(length / 0.6)))
      for (let step = 1; step <= steps; step += 1) {
        const t = step / steps
        const u = 1 - t
        const a = u * u * u
        const b = 3 * u * u * t
        const c = 3 * u * t * t
        const e = t * t * t
        points.push(a * px + b * x1 + c * x2 + e * x3, a * py + b * y1 + c * y2 + e * y3)
      }
      px = x3
      py = y3
    }
    return { points, closed: subpath.closed }
  })
}

// ── Coverage bitmaps ────────────────────────────────────────────────────────

/** Single-channel coverage (0…1) bitmap. */
export interface AlphaBitmap {
  width: number
  height: number
  data: Float32Array
}

const FILL_SUBSAMPLES = 4

/**
 * Scanline polygon fill: 4 sub-scanlines per pixel row (4× vertical
 * supersampling) and exact analytic horizontal coverage per span.
 */
function fillPolygons(
  polygons: readonly { points: number[] }[],
  width: number,
  height: number,
  rule: 'nonzero' | 'evenodd',
): AlphaBitmap {
  const data = new Float32Array(width * height)
  const edges: number[] = [] // x0, y0, x1, y1, direction
  for (const { points } of polygons) {
    const count = points.length / 2
    if (count < 2) continue
    for (let index = 0; index < count; index += 1) {
      const next = (index + 1) % count
      const x0 = points[index * 2]!; const y0 = points[index * 2 + 1]!
      const x1 = points[next * 2]!; const y1 = points[next * 2 + 1]!
      if (y0 === y1) continue
      edges.push(x0, y0, x1, y1, y1 > y0 ? 1 : -1)
    }
  }
  const crossings: { x: number; dir: number }[] = []
  const weight = 1 / FILL_SUBSAMPLES
  for (let row = 0; row < height; row += 1) {
    for (let sub = 0; sub < FILL_SUBSAMPLES; sub += 1) {
      const sy = row + (sub + 0.5) / FILL_SUBSAMPLES
      crossings.length = 0
      for (let edge = 0; edge < edges.length; edge += 5) {
        const y0 = edges[edge + 1]!; const y1 = edges[edge + 3]!
        if (sy < Math.min(y0, y1) || sy >= Math.max(y0, y1)) continue
        const x0 = edges[edge]!; const x1 = edges[edge + 2]!
        crossings.push({ x: x0 + (sy - y0) * (x1 - x0) / (y1 - y0), dir: edges[edge + 4]! })
      }
      if (crossings.length < 2) continue
      crossings.sort((a, b) => a.x - b.x)
      let winding = 0
      for (let index = 0; index < crossings.length - 1; index += 1) {
        winding += rule === 'evenodd' ? 1 : crossings[index]!.dir
        const inside = rule === 'evenodd' ? (winding & 1) === 1 : winding !== 0
        if (inside) addSpan(data, width, row, crossings[index]!.x, crossings[index + 1]!.x, weight)
      }
    }
  }
  for (let index = 0; index < data.length; index += 1) data[index] = Math.min(1, data[index]!)
  return { width, height, data }
}

function addSpan(data: Float32Array, width: number, row: number, left: number, right: number, weight: number): void {
  const a = Math.max(0, left)
  const b = Math.min(width, right)
  if (b <= a) return
  const first = Math.floor(a)
  const last = Math.min(width - 1, Math.ceil(b) - 1)
  const base = row * width
  for (let column = first; column <= last; column += 1) {
    const overlap = Math.min(b, column + 1) - Math.max(a, column)
    if (overlap > 0) data[base + column] += overlap * weight
  }
}

/** Distance-field stroke: coverage = clamp(r − d + ½), where d is the distance to the nearest segment. */
function strokePolylines(
  polylines: readonly { points: number[]; closed: boolean }[],
  width: number,
  height: number,
  radius: number,
): AlphaBitmap {
  const data = new Float32Array(width * height)
  const distance = new Float32Array(width * height).fill(Number.POSITIVE_INFINITY)
  const reach = radius + 1
  for (const { points, closed } of polylines) {
    const count = points.length / 2
    const segmentCount = closed ? count : count - 1
    for (let index = 0; index < Math.max(1, segmentCount); index += 1) {
      const next = closed ? (index + 1) % count : Math.min(index + 1, count - 1)
      const ax = points[index * 2]!; const ay = points[index * 2 + 1]!
      const bx = points[next * 2]!; const by = points[next * 2 + 1]!
      const minX = Math.max(0, Math.floor(Math.min(ax, bx) - reach))
      const maxX = Math.min(width - 1, Math.ceil(Math.max(ax, bx) + reach))
      const minY = Math.max(0, Math.floor(Math.min(ay, by) - reach))
      const maxY = Math.min(height - 1, Math.ceil(Math.max(ay, by) + reach))
      const dx = bx - ax
      const dy = by - ay
      const lengthSq = dx * dx + dy * dy
      for (let y = minY; y <= maxY; y += 1) {
        const cy = y + 0.5
        for (let x = minX; x <= maxX; x += 1) {
          const cx = x + 0.5
          const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / lengthSq))
          const d = Math.hypot(cx - (ax + t * dx), cy - (ay + t * dy))
          const offset = y * width + x
          if (d < distance[offset]!) distance[offset] = d
        }
      }
    }
  }
  for (let index = 0; index < data.length; index += 1) {
    data[index] = Math.max(0, Math.min(1, radius - distance[index]! + 0.5))
  }
  return { width, height, data }
}

// ── Provider marks ──────────────────────────────────────────────────────────

interface PlacedBitmap extends AlphaBitmap {
  /** Offset from the requested anchor (centre for marks) to the bitmap's top-left pixel. */
  anchorX: number
  anchorY: number
}

const MARK_CACHE = new Map<string, PlacedBitmap>()
const MARK_CACHE_LIMIT = 96

function viewBoxOf(mark: ProviderMark): [number, number, number, number] {
  const [minX = 0, minY = 0, width = 100, height = 100] = mark.viewBox.split(/[\s,]+/).map(Number)
  return [minX, minY, width, height]
}

/**
 * Rasterize a provider mark once per (provider, icon box, device scale).
 * The geometry mirrors `markRenderPlan` × density scale used by the renderer painter.
 */
export function rasterizeProviderMark(providerId: string, iconBoxPt: number, scale: number): PlacedBitmap | null {
  const mark = PROVIDER_MARKS[providerId]
  if (!mark) return null
  const key = `${providerId}|${iconBoxPt}|${scale}`
  const cached = MARK_CACHE.get(key)
  if (cached) return cached
  const [minX, minY, vbw, vbh] = viewBoxOf(mark)
  const render = markRenderPlan(mark, 0, 0)
  const k = render.scale * (iconBoxPt / 13) * scale
  const width = Math.ceil(vbw * k) + 2
  const height = Math.ceil(vbh * k) + 2
  const offsetX = (width - vbw * k) / 2
  const offsetY = (height - vbh * k) / 2
  const polygons = flatten(parseSvgPath(mark.path), { scale: k, tx: offsetX - minX * k, ty: offsetY - minY * k })
  const bitmap = fillPolygons(polygons, width, height, mark.fillRule ?? 'nonzero')
  const placed: PlacedBitmap = { ...bitmap, anchorX: -width / 2, anchorY: -height / 2 }
  if (MARK_CACHE.size >= MARK_CACHE_LIMIT) MARK_CACHE.clear()
  MARK_CACHE.set(key, placed)
  return placed
}

// ── Glyphs ──────────────────────────────────────────────────────────────────

/**
 * Single-stroke centerline glyphs on a 10-unit cap-height grid (y down,
 * 0 = cap line, 10 = baseline). Strokes are rendered with a distance field,
 * so joins and round caps are exact and both 1× and 2× stay sharp.
 */
interface GlyphDef { width: number; path: string }

const GLYPHS: Record<string, GlyphDef> = {
  '0': { width: 6, path: 'M3 0.7 A2.4 4.3 0 0 1 3 9.3 A2.4 4.3 0 0 1 3 0.7 Z' },
  '1': { width: 6, path: 'M1.3 2.5 L3.7 0.7 L3.7 9.3' },
  '2': { width: 6, path: 'M0.8 2.9 C0.9 1.4 2 0.7 3 0.7 C4.3 0.7 5.2 1.6 5.2 2.8 C5.2 4.1 4.2 5 3.2 5.9 L0.8 9.3 L5.4 9.3' },
  '3': { width: 6, path: 'M0.9 1.9 C1.4 1.1 2.2 0.7 3 0.7 C4.3 0.7 5.1 1.5 5.1 2.6 C5.1 3.8 4.2 4.7 2.6 4.7 C4.4 4.7 5.4 5.6 5.4 7 C5.4 8.4 4.3 9.3 3 9.3 C2 9.3 1.1 8.8 0.6 8' },
  '4': { width: 6, path: 'M4.2 9.3 L4.2 0.7 L0.6 6.7 L5.6 6.7' },
  '5': { width: 6, path: 'M5 0.7 L1.3 0.7 L0.9 4.6 C1.5 4 2.2 3.8 3 3.8 C4.4 3.8 5.4 4.9 5.4 6.5 C5.4 8.1 4.3 9.3 2.9 9.3 C1.9 9.3 1.1 8.8 0.6 8' },
  '6': { width: 6, path: 'M4.8 1.4 C4.3 0.9 3.7 0.7 3.1 0.7 C1.5 0.7 0.7 2.7 0.7 5.4 C0.7 8 1.6 9.3 3.1 9.3 C4.5 9.3 5.4 8.2 5.4 6.6 C5.4 5 4.5 4 3.1 4 C2 4 1.1 4.7 0.75 5.8' },
  '7': { width: 6, path: 'M0.6 0.7 L5.4 0.7 L2.2 9.3' },
  '8': { width: 6, path: 'M3 4.7 C1.7 4.7 0.9 3.9 0.9 2.7 C0.9 1.5 1.8 0.7 3 0.7 C4.2 0.7 5.1 1.5 5.1 2.7 C5.1 3.9 4.3 4.7 3 4.7 C1.6 4.7 0.6 5.6 0.6 7 C0.6 8.4 1.6 9.3 3 9.3 C4.4 9.3 5.4 8.4 5.4 7 C5.4 5.6 4.4 4.7 3 4.7 Z' },
  '9': { width: 6, path: 'M1.2 8.6 C1.7 9.1 2.3 9.3 2.9 9.3 C4.5 9.3 5.3 7.3 5.3 4.6 C5.3 2 4.4 0.7 2.9 0.7 C1.5 0.7 0.6 1.8 0.6 3.4 C0.6 5 1.5 6 2.9 6 C4 6 4.9 5.3 5.25 4.2' },
  '%': { width: 8, path: 'M1.9 0.9 A1.3 1.9 0 1 1 1.9 4.7 A1.3 1.9 0 1 1 1.9 0.9 Z M6.1 5.3 A1.3 1.9 0 1 1 6.1 9.1 A1.3 1.9 0 1 1 6.1 5.3 Z M6.4 0.7 L1.6 9.3' },
  '<': { width: 5.8, path: 'M5 2.2 L0.8 5.4 L5 8.6' },
  '.': { width: 1.8, path: 'M0.9 9.05 L0.9 9.15' },
  '–': { width: 6, path: 'M0.6 5.3 L5.4 5.3' },
  '-': { width: 4.4, path: 'M0.6 5.3 L3.8 5.3' },
  '?': { width: 6, path: 'M1 2.6 C1 1.4 1.9 0.7 3 0.7 C4.2 0.7 5 1.5 5 2.6 C5 4.3 3 4.5 3 6.5 M3 9.05 L3 9.15' },
  ' ': { width: 2.4, path: '' },
  A: { width: 6, path: 'M0.5 9.3 L3 0.7 L5.5 9.3 M1.4 6.4 L4.6 6.4' },
  B: { width: 6, path: 'M0.9 4.8 L3.4 4.8 C4.6 4.8 5.3 4.1 5.3 2.75 C5.3 1.4 4.6 0.7 3.4 0.7 L0.9 0.7 L0.9 9.3 L3.6 9.3 C4.9 9.3 5.6 8.4 5.6 7.05 C5.6 5.7 4.9 4.8 3.6 4.8' },
  C: { width: 6, path: 'M5.3 2 C4.8 1.1 4 0.7 3.1 0.7 C1.6 0.7 0.6 2.5 0.6 5 C0.6 7.5 1.6 9.3 3.1 9.3 C4 9.3 4.8 8.9 5.3 8' },
  D: { width: 6, path: 'M0.9 0.7 L0.9 9.3 L2.8 9.3 C4.5 9.3 5.4 7.6 5.4 5 C5.4 2.4 4.5 0.7 2.8 0.7 Z' },
  E: { width: 5.6, path: 'M5 0.7 L0.9 0.7 L0.9 9.3 L5 9.3 M0.9 4.9 L4.4 4.9' },
  F: { width: 5.6, path: 'M5 0.7 L0.9 0.7 L0.9 9.3 M0.9 4.9 L4.4 4.9' },
  G: { width: 6, path: 'M5.3 2 C4.8 1.1 4 0.7 3.1 0.7 C1.6 0.7 0.6 2.5 0.6 5 C0.6 7.5 1.6 9.3 3.1 9.3 C4.4 9.3 5.4 8.4 5.4 6.6 L5.4 5.4 L3.3 5.4' },
  H: { width: 6, path: 'M0.9 0.7 L0.9 9.3 M5.1 0.7 L5.1 9.3 M0.9 4.9 L5.1 4.9' },
  I: { width: 2.6, path: 'M1.3 0.7 L1.3 9.3' },
  J: { width: 5.2, path: 'M4.4 0.7 L4.4 7 C4.4 8.5 3.6 9.3 2.5 9.3 C1.5 9.3 0.8 8.7 0.6 7.6' },
  K: { width: 6, path: 'M0.9 0.7 L0.9 9.3 M5.3 0.7 L0.9 6 M2.4 4.3 L5.5 9.3' },
  L: { width: 5.4, path: 'M0.9 0.7 L0.9 9.3 L5 9.3' },
  M: { width: 7.2, path: 'M0.8 9.3 L0.8 0.7 L3.6 7.2 L6.4 0.7 L6.4 9.3' },
  N: { width: 6, path: 'M0.9 9.3 L0.9 0.7 L5.1 9.3 L5.1 0.7' },
  O: { width: 6.4, path: 'M3.2 0.7 A2.6 4.3 0 0 1 3.2 9.3 A2.6 4.3 0 0 1 3.2 0.7 Z' },
  P: { width: 6, path: 'M0.9 9.3 L0.9 0.7 L3.4 0.7 C4.7 0.7 5.4 1.6 5.4 2.95 C5.4 4.3 4.7 5.2 3.4 5.2 L0.9 5.2' },
  Q: { width: 6.4, path: 'M3.2 0.7 A2.6 4.3 0 0 1 3.2 9.3 A2.6 4.3 0 0 1 3.2 0.7 Z M3.8 7 L5.9 9.6' },
  R: { width: 6, path: 'M0.9 9.3 L0.9 0.7 L3.4 0.7 C4.7 0.7 5.4 1.6 5.4 2.95 C5.4 4.3 4.7 5.2 3.4 5.2 L0.9 5.2 M3 5.2 L5.4 9.3' },
  S: { width: 6, path: 'M5.1 1.9 C4.6 1.1 3.9 0.7 3 0.7 C1.8 0.7 0.9 1.5 0.9 2.6 C0.9 5.2 5.4 4.4 5.4 7.2 C5.4 8.5 4.4 9.3 3 9.3 C2 9.3 1.1 8.8 0.6 8' },
  T: { width: 6, path: 'M0.4 0.7 L5.6 0.7 M3 0.7 L3 9.3' },
  U: { width: 6, path: 'M0.9 0.7 L0.9 6.6 C0.9 8.3 1.8 9.3 3 9.3 C4.2 9.3 5.1 8.3 5.1 6.6 L5.1 0.7' },
  V: { width: 6, path: 'M0.5 0.7 L3 9.3 L5.5 0.7' },
  W: { width: 7.2, path: 'M0.4 0.7 L2 9.3 L3.6 2.8 L5.2 9.3 L6.8 0.7' },
  X: { width: 6, path: 'M0.7 0.7 L5.3 9.3 M5.3 0.7 L0.7 9.3' },
  Y: { width: 6, path: 'M0.5 0.7 L3 5.2 L5.5 0.7 M3 5.2 L3 9.3' },
  Z: { width: 6, path: 'M0.8 0.7 L5.2 0.7 L0.8 9.3 L5.4 9.3' },
}

/** Glyph characters the menu-bar strip can draw natively. */
export const MENU_BAR_GLYPHS = Object.keys(GLYPHS)

/** Cap height as a fraction of the font size (SF Pro ≈ 0.705). */
const CAP_HEIGHT_EM = 0.7
/** Inter-glyph tracking in grid units. */
const TRACKING_UNITS = 2.2

function glyphFor(char: string): GlyphDef {
  return GLYPHS[char] ?? GLYPHS[char.toUpperCase()] ?? GLYPHS['?']!
}

function fontPxFrom(font: string): number {
  const match = /(\d+(?:\.\d+)?)px/.exec(font)
  return match ? Number(match[1]) : 11
}

function fontWeightFrom(font: string): number {
  const match = /^\s*(\d{3})\b/.exec(font)
  return match ? Number(match[1]) : 500
}

/** Advance in whole points, so layout is pixel-exact at both 1× and 2×. */
function glyphAdvancePt(char: string, fontPx: number): number {
  const unitPt = fontPx * CAP_HEIGHT_EM / 10
  return Math.max(1, Math.round((glyphFor(char).width + TRACKING_UNITS) * unitPt))
}

/** Width in points of `text` in the strip's glyph set; used as `buildMenuBarPlan` measureText. */
export function measureMenuBarText(text: string, font: string): number {
  const fontPx = fontPxFrom(font)
  let width = 0
  for (const char of text) width += glyphAdvancePt(char, fontPx)
  return width
}

const GLYPH_CACHE = new Map<string, PlacedBitmap>()
const GLYPH_CACHE_LIMIT = 512

/**
 * One glyph, anchored at the left edge of its advance on the baseline.
 * Cap height is snapped to whole device pixels so tops and baselines are crisp.
 */
function rasterizeGlyph(char: string, fontPx: number, weight: number, scale: number): PlacedBitmap {
  const key = `${char}|${fontPx}|${weight}|${scale}`
  const cached = GLYPH_CACHE.get(key)
  if (cached) return cached
  const glyph = glyphFor(char)
  const capPx = Math.max(5, Math.round(fontPx * CAP_HEIGHT_EM * scale))
  const unitPx = capPx / 10
  const advancePx = glyphAdvancePt(char, fontPx) * scale
  const strokeUnits = weight >= 600 ? 1.5 : 1.3
  const radius = Math.max(0.5, strokeUnits * unitPx / 2)
  const pad = Math.ceil(radius) + 1
  const width = Math.ceil(advancePx) + pad * 2
  const height = capPx + pad * 2
  const inkLeft = pad + (advancePx - glyph.width * unitPx) / 2
  const polylines = glyph.path ? flatten(parseSvgPath(glyph.path), { scale: unitPx, tx: inkLeft, ty: pad }) : []
  const bitmap = polylines.length > 0
    ? strokePolylines(polylines, width, height, radius)
    : { width, height, data: new Float32Array(width * height) }
  // Anchor (advance-left, baseline) → bitmap top-left.
  const placed: PlacedBitmap = { ...bitmap, anchorX: -pad, anchorY: -(capPx + pad) }
  if (GLYPH_CACHE.size >= GLYPH_CACHE_LIMIT) GLYPH_CACHE.clear()
  GLYPH_CACHE.set(key, placed)
  return placed
}

// ── Compositing ─────────────────────────────────────────────────────────────

/** Source-over: dst = src·α + dst·(1 − src·α). */
function blitOver(target: AlphaBitmap, source: AlphaBitmap, left: number, top: number, alpha = 1): void {
  for (let y = 0; y < source.height; y += 1) {
    const ty = top + y
    if (ty < 0 || ty >= target.height) continue
    for (let x = 0; x < source.width; x += 1) {
      const tx = left + x
      if (tx < 0 || tx >= target.width) continue
      const src = source.data[y * source.width + x]! * alpha
      if (src <= 0) continue
      const offset = ty * target.width + tx
      target.data[offset] = src + target.data[offset]! * (1 - src)
    }
  }
}

/** Box-filtered rect coverage in device pixels, composited source-over. */
function fillRect(target: AlphaBitmap, x: number, y: number, width: number, height: number, alpha: number): void {
  if (width <= 0 || height <= 0) return
  const x0 = Math.max(0, x); const x1 = Math.min(target.width, x + width)
  const y0 = Math.max(0, y); const y1 = Math.min(target.height, y + height)
  for (let py = Math.floor(y0); py < Math.ceil(y1); py += 1) {
    const cy = Math.min(y1, py + 1) - Math.max(y0, py)
    if (cy <= 0) continue
    for (let px = Math.floor(x0); px < Math.ceil(x1); px += 1) {
      const cx = Math.min(x1, px + 1) - Math.max(x0, px)
      if (cx <= 0) continue
      const src = cx * cy * alpha
      const offset = py * target.width + px
      target.data[offset] = src + target.data[offset]! * (1 - src)
    }
  }
}

function circleCoverage(px: number, py: number, cx: number, cy: number, radius: number): number {
  return Math.max(0, Math.min(1, radius - Math.hypot(px + 0.5 - cx, py + 0.5 - cy) + 0.5))
}

function paintCircle(target: AlphaBitmap, cx: number, cy: number, radius: number, mode: 'over' | 'erase', alpha = 1): void {
  const minX = Math.max(0, Math.floor(cx - radius - 1)); const maxX = Math.min(target.width - 1, Math.ceil(cx + radius + 1))
  const minY = Math.max(0, Math.floor(cy - radius - 1)); const maxY = Math.min(target.height - 1, Math.ceil(cy + radius + 1))
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const coverage = circleCoverage(x, y, cx, cy, radius) * alpha
      if (coverage <= 0) continue
      const offset = y * target.width + x
      target.data[offset] = mode === 'erase'
        ? target.data[offset]! * (1 - coverage)
        : coverage + target.data[offset]! * (1 - coverage)
    }
  }
}

function drawText(
  target: AlphaBitmap, text: string, centerXPt: number, baselinePt: number,
  fontPx: number, weight: number, scale: number, alpha: number,
): void {
  const widthPt = measureMenuBarText(text, `${weight} ${fontPx}px`)
  // Whole-pixel start + whole-point advances ⇒ every glyph lands on the pixel grid.
  let penX = Math.round((centerXPt - widthPt / 2) * scale)
  const baseline = Math.round(baselinePt * scale)
  for (const char of text) {
    const glyph = rasterizeGlyph(char, fontPx, weight, scale)
    blitOver(target, glyph, penX + glyph.anchorX, baseline + glyph.anchorY, alpha)
    penX += glyphAdvancePt(char, fontPx) * scale
  }
}

// ── Strip ───────────────────────────────────────────────────────────────────

/** Extra width (pt) appended for the update-ready badge. */
export const UPDATE_BADGE_WIDTH_PT = 7

export interface MenuBarStripInput {
  values: readonly MenuBarSegmentValue[]
  menuBar: MenuBarConfig
  displayWidthPt: number
  updateReady: boolean
  availableWidthPt?: number
}

export interface StripRepresentation {
  scaleFactor: 1 | 2
  width: number
  height: number
  /** Premultiplied BGRA, `width * height * 4` bytes. */
  buffer: Buffer
}

export interface RasterizedMenuBarStrip {
  paintKey: string
  plan: MenuBarPlan
  /** Logical width in points (plan width plus any badge). */
  width: number
  height: number
  representations: [StripRepresentation, StripRepresentation]
}

export function menuBarStripPaintKey(input: MenuBarStripInput): string {
  return JSON.stringify([
    input.values.map(value => [value.providerId, value.usage, value.label ?? null, value.active]),
    input.menuBar,
    input.availableWidthPt ?? null,
    // Plans depend on the display only through its auto-mode bucket.
    menuBarDisplayBucket(input.displayWidthPt),
    input.updateReady,
  ])
}

export function planMenuBarStrip(input: MenuBarStripInput): MenuBarPlan {
  return buildMenuBarPlan({
    values: input.values,
    config: input.menuBar,
    displayWidthPt: input.displayWidthPt,
    ...(input.availableWidthPt === undefined ? {} : { availableWidthPt: input.availableWidthPt }),
    measureText: measureMenuBarText,
  })
}

function paintPlan(plan: MenuBarPlan, widthPt: number, scale: 1 | 2, updateReady: boolean): StripRepresentation {
  const width = Math.max(1, Math.ceil(widthPt * scale))
  const height = Math.max(1, Math.round(plan.height * scale))
  const target: AlphaBitmap = { width, height, data: new Float32Array(width * height) }
  const tokens = plan.tokens
  const hasProgress = plan.segments.some(segment => segment.showProgress)
  const centerY = hasProgress ? 9.75 : 11
  const baselineY = centerY + tokens.fontPx * 0.36

  for (const segment of plan.segments) {
    if (segment.showProviderMark && segment.iconX !== null) {
      const centerX = segment.iconX + tokens.iconBox / 2
      const mark = rasterizeProviderMark(segment.providerId, tokens.iconBox, scale)
      if (mark) {
        blitOver(target, mark, Math.round(centerX * scale + mark.anchorX), Math.round(centerY * scale + mark.anchorY))
      } else {
        const monogram = providerMonogram(segment.providerId).slice(0, 2)
        drawText(target, monogram, centerX, baselineY, Math.max(8, tokens.fontPx - 2), 600, scale, 1)
      }
    }

    if (segment.showValue && segment.valueCenterX !== null) {
      drawText(target, segment.label, segment.valueCenterX, baselineY, tokens.fontPx, 500, scale, segment.label === '–' ? 0.45 : 1)
    }

    if (segment.showProgress && segment.progressX !== null && segment.progressY !== null) {
      const x = segment.progressX * scale
      const y = segment.progressY * scale
      const barHeight = tokens.progressHeight * scale
      fillRect(target, x, y, tokens.progressWidth * scale, barHeight, 0.24)
      if (segment.progressFraction !== null) {
        fillRect(target, x, y, tokens.progressWidth * segment.progressFraction * scale, barHeight, 1)
      }
    }

    if (segment.active) {
      const cx = segment.iconX !== null
        ? segment.iconX + tokens.iconBox - 0.5
        : segment.x + segment.width - 0.5
      const cy = Math.max(3.5, centerY - tokens.iconBox / 2 + 0.5)
      paintCircle(target, cx * scale, cy * scale, 2.25 * scale, 'erase')
      paintCircle(target, cx * scale, cy * scale, 1.25 * scale, 'over')
    }
  }

  if (updateReady) {
    // A ring with a centre dot in its own trailing slot: never overlaps provider content.
    const cx = (plan.width + UPDATE_BADGE_WIDTH_PT / 2) * scale
    const cy = centerY * scale
    paintCircle(target, cx, cy, 2.75 * scale, 'over')
    paintCircle(target, cx, cy, 1.85 * scale, 'erase')
    paintCircle(target, cx, cy, 1 * scale, 'over')
  }

  const buffer = Buffer.alloc(width * height * 4)
  for (let index = 0; index < target.data.length; index += 1) {
    const alpha = Math.round(Math.max(0, Math.min(1, target.data[index]!)) * 255)
    // Premultiplied black: B = G = R = 0.
    buffer[index * 4 + 3] = alpha
  }
  return { scaleFactor: scale, width, height, buffer }
}

const STRIP_CACHE = new Map<string, RasterizedMenuBarStrip | null>()
const STRIP_CACHE_LIMIT = 64

/** Paint (or reuse) the strip. Null when the plan has no segments to show. */
export function rasterizeMenuBarStrip(input: MenuBarStripInput): RasterizedMenuBarStrip | null {
  const paintKey = menuBarStripPaintKey(input)
  if (STRIP_CACHE.has(paintKey)) {
    const cached = STRIP_CACHE.get(paintKey)!
    // LRU touch.
    STRIP_CACHE.delete(paintKey)
    STRIP_CACHE.set(paintKey, cached)
    return cached
  }
  const plan = planMenuBarStrip(input)
  let strip: RasterizedMenuBarStrip | null = null
  if (plan.segments.length > 0) {
    const width = plan.width + (input.updateReady ? UPDATE_BADGE_WIDTH_PT : 0)
    strip = {
      paintKey,
      plan,
      width,
      height: plan.height,
      representations: [paintPlan(plan, width, 1, input.updateReady), paintPlan(plan, width, 2, input.updateReady)],
    }
  }
  if (STRIP_CACHE.size >= STRIP_CACHE_LIMIT) STRIP_CACHE.delete(STRIP_CACHE.keys().next().value!)
  STRIP_CACHE.set(paintKey, strip)
  return strip
}

/** Test hook: drop every memoized bitmap. */
export function clearMenuBarStripCaches(): void {
  STRIP_CACHE.clear()
  MARK_CACHE.clear()
  GLYPH_CACHE.clear()
}

export interface MenuBarStripRenderRequest {
  snapshot: WebSnapshot
  config: Config
  pins: readonly string[]
  displayWidthPt: number
  updateReady: boolean
}

/**
 * Stateful wrapper owned by main: keeps last-known provider values through a
 * transient empty refresh (same retention as the old renderer painter).
 */
export class MenuBarStripRasterizer {
  private memory = new Map<string, RetainedMenuBarValue>()

  render(request: MenuBarStripRenderRequest): RasterizedMenuBarStrip | null {
    if (request.pins.length === 0) return null
    const raw = menuBarValuesFromSnapshot(request.snapshot, request.config, request.pins)
    const retained = retainMenuBarValues(
      this.memory,
      raw,
      request.snapshot.generatedAt,
      billingStaleAfterMs(request.snapshot),
      request.config.tray.menuBarValue,
    )
    this.memory = retained.memory
    return rasterizeMenuBarStrip({
      values: retained.values,
      menuBar: request.config.tray.menuBar,
      displayWidthPt: request.displayWidthPt,
      updateReady: request.updateReady,
    })
  }

  reset(): void {
    this.memory = new Map()
  }
}
