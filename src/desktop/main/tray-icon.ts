import { nativeImage, type NativeImage } from 'electron'
import { rasterizeTrayIcon } from './tray-icon-raster'
import { trayIconSpec } from './tray-presentation'
import type { RasterizedMenuBarStrip } from './tray-strip-raster'

/**
 * Electron's `addRepresentation({ buffer, width, height })` first tries the
 * bytes as PNG/JPEG, then falls back to a raw Skia N32 bitmap: premultiplied
 * BGRA on every little-endian platform Electron ships (macOS, Windows, Linux).
 * Handing it raw pixels skips deflate, Base64 and libpng entirely.
 */
export function rgbaToPremultipliedBgra(rgba: Buffer): Buffer {
  const bgra = Buffer.allocUnsafe(rgba.length)
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset + 3]!
    bgra[offset] = Math.round(rgba[offset + 2]! * alpha / 255)
    bgra[offset + 1] = Math.round(rgba[offset + 1]! * alpha / 255)
    bgra[offset + 2] = Math.round(rgba[offset]! * alpha / 255)
    bgra[offset + 3] = alpha
  }
  return bgra
}

// The spec quantizes usage to 12 ticks, so the whole icon space is ~100 distinct
// bitmaps. Rasterising on every snapshot repaint is wasted work — cache by the
// quantized spec identity instead.
const iconCache = new Map<string, NativeImage>()
const ICON_CACHE_LIMIT = 128

export function createTrayIcon(usedPct: number | null, critical: boolean, updateReady = false): NativeImage {
  const spec = trayIconSpec(usedPct, critical, updateReady)
  const key = `${spec.litTicks}|${spec.critical}|${spec.available}|${spec.updateReady}`
  const cached = iconCache.get(key)
  if (cached) return cached
  // Explicit 1× and 2× representations so the status item is crisp on both
  // Retina and non-Retina displays and survives template-image tinting.
  const image = nativeImage.createEmpty()
  for (const scaleFactor of [1, 2] as const) {
    const pixels = spec.pointSize * scaleFactor
    image.addRepresentation({
      scaleFactor,
      width: pixels,
      height: pixels,
      buffer: rgbaToPremultipliedBgra(rasterizeTrayIcon(spec, pixels)),
    })
  }
  if (process.platform === 'darwin') image.setTemplateImage(true)
  if (iconCache.size >= ICON_CACHE_LIMIT) iconCache.clear()
  iconCache.set(key, image)
  return image
}

const stripCache = new Map<string, NativeImage>()
const STRIP_CACHE_LIMIT = 64

/** Template NativeImage for a main-painted menu-bar strip, memoized by paint key. */
export function createTrayStripImage(strip: RasterizedMenuBarStrip): NativeImage {
  const cached = stripCache.get(strip.paintKey)
  if (cached) {
    stripCache.delete(strip.paintKey)
    stripCache.set(strip.paintKey, cached)
    return cached
  }
  const image = nativeImage.createEmpty()
  for (const rep of strip.representations) {
    image.addRepresentation({ scaleFactor: rep.scaleFactor, width: rep.width, height: rep.height, buffer: rep.buffer })
  }
  image.setTemplateImage(true)
  if (stripCache.size >= STRIP_CACHE_LIMIT) stripCache.delete(stripCache.keys().next().value!)
  stripCache.set(strip.paintKey, image)
  return image
}
