import { BrowserWindow, screen, type Tray } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { availableCenteredHeight, availablePopoverHeight, centeredPopover, popoverPlacement, positionPopover, usableTrayBounds, type Rect } from './popover-position'
import { popoverPlatformBehavior } from './popover-behavior'
import { DESKTOP_CHANNELS, type DesktopLayoutTheme } from '../shared/desktop-contract'

interface PopoverDimensions {
  width: number
  minHeight: number
  maxHeight: number
}

const THEME_DIMENSIONS: Record<DesktopLayoutTheme, PopoverDimensions> = {
  deck: { width: 680, minHeight: 420, maxHeight: 580 },
  mac: { width: 400, minHeight: 240, maxHeight: 620 },
  topbar: { width: 440, minHeight: 240, maxHeight: 620 },
}

const DETACHED_BOUNDS = {
  minWidth: 620,
  maxWidth: 1100,
  minHeight: 420,
  maxHeight: 860,
} as const

const runtimeDir = path.dirname(fileURLToPath(import.meta.url))
/** Fast first retries: macOS usually assigns status-item bounds within a frame or two. */
const PLACEMENT_RETRY_DELAYS_MS = [16, 16, 32, 32, 50, 50, 50, 50] as const

export interface PopoverWindowOptions {
  initialTheme?: DesktopLayoutTheme
  /** Runs synchronously right before the window is revealed (e.g. flush pending state). */
  onBeforeShow?: () => void
  /** Fired whenever the Command Deck detached or always-on-top state changes. */
  onDetachedChange?: (detached: boolean, alwaysOnTop: boolean) => void
}

export interface PopoverWindowController {
  window: BrowserWindow
  toggle(anchorBounds?: Rect): void
  show(anchorBounds?: Rect): void
  hide(): void
  setHeight(height: number): void
  setBackgroundColor(color: string): void
  setLayoutTheme(theme: DesktopLayoutTheme): void
  setDetached(detached: boolean, alwaysOnTop?: boolean): void
  isDetached(): boolean
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function isSameOriginAndPath(candidate: string, allowed: URL): boolean {
  try {
    const next = new URL(candidate)
    return next.protocol === allowed.protocol
      && next.origin === allowed.origin
      && next.pathname === allowed.pathname
  } catch {
    return false
  }
}

export function createPopoverWindow(
  tray: Tray,
  rendererUrl: string,
  initialBackground = '#1e1f22',
  options: PopoverWindowOptions = {},
): PopoverWindowController {
  const linux = process.platform === 'linux'
  const mac = process.platform === 'darwin'
  const wayland = linux && process.env.XDG_SESSION_TYPE === 'wayland'
  const behavior = popoverPlatformBehavior(process.platform)
  const allowedBase = new URL(rendererUrl)

  let activeTheme: DesktopLayoutTheme = options.initialTheme ?? 'deck'
  let detached = false
  let detachedAlwaysOnTop = false

  const dims = () => THEME_DIMENSIONS[activeTheme]
  const initialDims = dims()
  const initialHeight = clamp(460, initialDims.minHeight, initialDims.maxHeight)

  const window = new BrowserWindow({
    width: initialDims.width,
    height: initialHeight,
    minWidth: initialDims.width,
    maxWidth: initialDims.width,
    minHeight: initialDims.minHeight,
    maxHeight: initialDims.maxHeight,
    show: false,
    frame: false,
    transparent: mac,
    backgroundColor: mac ? '#00000000' : initialBackground,
    roundedCorners: mac,
    hasShadow: true,
    resizable: wayland,
    movable: wayland,
    skipTaskbar: true,
    alwaysOnTop: true,
    ...(behavior.type ? { type: behavior.type } : {}),
    acceptFirstMouse: behavior.acceptFirstMouse,
    hiddenInMissionControl: behavior.hiddenInMissionControl,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    webPreferences: {
      preload: path.join(runtimeDir, 'preload.cjs'),
      // Main paints the menu-bar strip itself and sends no state while the
      // popover is closed, so the hidden renderer may throttle on every platform.
      backgroundThrottling: true,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })
  window.setVisibleOnAllWorkspaces(true, behavior.visibleOnAllWorkspaces)
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (!isSameOriginAndPath(url, allowedBase)) event.preventDefault()
  })
  window.loadURL(rendererUrl).catch(error => console.error('[tokmon] renderer failed to load', error))
  let pendingShow: ReturnType<typeof setTimeout> | null = null
  let activeAnchor: Rect | null = null
  let fallbackDisplayWorkArea: Electron.Rectangle | null = null
  window.on('hide', () => {
    activeAnchor = null
    fallbackDisplayWorkArea = null
    if (!window.webContents.isDestroyed()) window.webContents.send(DESKTOP_CHANNELS.popoverHidden)
  })
  window.on('blur', () => { if (!wayland && !detached) window.hide() })
  window.on('close', event => {
    if (!(globalThis as { __tokmonQuitting?: boolean }).__tokmonQuitting) {
      event.preventDefault()
      window.hide()
    }
  })

  const clearPendingShow = () => {
    if (pendingShow) clearTimeout(pendingShow)
    pendingShow = null
  }
  const displayFor = (trayBounds: Rect) => screen.getDisplayNearestPoint({
    x: Math.round(trayBounds.x + trayBounds.width / 2),
    y: Math.round(trayBounds.y + trayBounds.height / 2),
  })
  const positionFor = (trayBounds: Rect, workArea: Rect, size: { width: number; height: number }) => linux
    ? centeredPopover(workArea, size)
    : positionPopover(trayBounds, workArea, size)

  const applyBoundsAndConstraints = (
    constraints: { minWidth: number; maxWidth: number; minHeight: number; maxHeight: number },
    target: { x: number; y: number; width: number; height: number },
    resizableAfter: boolean,
  ) => {
    if (window.isDestroyed()) return
    // Temporarily allow resizing and widen min/max so Electron never clamps a theme
    // transition (e.g. 400px -> 680px) against the previous layout's tighter bounds.
    window.setResizable(true)
    window.setMinimumSize(1, 1)
    window.setMaximumSize(
      Math.max(constraints.maxWidth, target.width, 4096),
      Math.max(constraints.maxHeight, target.height, 4096),
    )
    window.setBounds(target, false)
    window.setMinimumSize(constraints.minWidth, constraints.minHeight)
    window.setMaximumSize(constraints.maxWidth, constraints.maxHeight)
    window.setResizable(resizableAfter)
  }

  const computeDockedRect = (requestedHeight: number): Rect => {
    const d = dims()
    const current = window.getBounds()
    const trayBounds = activeAnchor ?? tray.getBounds()
    const hasUsableTray = usableTrayBounds(trayBounds, mac)
    const fallbackWorkArea = !hasUsableTray ? fallbackDisplayWorkArea : null
    const workArea = fallbackWorkArea
      ?? (hasUsableTray ? displayFor(trayBounds).workArea : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea)
    // Size in whatever direction the popover actually opens. Linux and the
    // unusable-tray fallback center the window in the display work area, so
    // they may use the full centered height; anchored popovers size against
    // the room available on the placement side.
    const available = linux || !hasUsableTray
      ? availableCenteredHeight(workArea)
      : availablePopoverHeight(trayBounds, workArea, popoverPlacement(trayBounds, workArea))
    const ceiling = Math.max(d.minHeight, Math.min(d.maxHeight, available))
    const nextHeight = Math.round(clamp(requestedHeight, d.minHeight, ceiling))
    const position = window.isVisible()
      ? hasUsableTray
        ? positionFor(trayBounds, workArea, { width: d.width, height: nextHeight })
        : fallbackWorkArea !== null
          ? centeredPopover(fallbackWorkArea, { width: d.width, height: nextHeight })
          : centeredPopover(workArea, { width: d.width, height: nextHeight })
      : { x: current.x, y: current.y }
    return { x: position.x, y: position.y, width: d.width, height: nextHeight }
  }

  const applyDockedLayout = (requestedHeight = window.getBounds().height) => {
    if (window.isDestroyed()) return
    const d = dims()
    const target = computeDockedRect(requestedHeight)
    window.setMovable(wayland)
    window.setAlwaysOnTop(true)
    applyBoundsAndConstraints(
      { minWidth: d.width, maxWidth: d.width, minHeight: d.minHeight, maxHeight: d.maxHeight },
      target,
      wayland,
    )
  }

  const place = (): boolean => {
    const trayBounds = activeAnchor ?? tray.getBounds()
    if (!usableTrayBounds(trayBounds, mac)) return false
    fallbackDisplayWorkArea = null
    const position = positionFor(trayBounds, displayFor(trayBounds).workArea, window.getBounds())
    window.setPosition(position.x, position.y, false)
    return true
  }
  const reveal = () => {
    if (window.isDestroyed()) return
    // Pending state lands before frame 1 instead of one frame after it.
    options.onBeforeShow?.()
    window.show()
    if (behavior.focusAfterShow) window.focus()
  }
  const show = (anchorBounds?: Rect) => {
    clearPendingShow()
    if (detached) {
      if (window.isDestroyed()) return
      options.onBeforeShow?.()
      window.show()
      window.focus()
      return
    }
    activeAnchor = anchorBounds ?? null
    fallbackDisplayWorkArea = null
    let attempts = 0
    const placeAndReveal = () => {
      if (window.isDestroyed()) return
      if (place()) {
        pendingShow = null
        reveal()
        return
      }
      const delay = PLACEMENT_RETRY_DELAYS_MS[attempts]
      attempts += 1
      if (delay !== undefined) {
        pendingShow = setTimeout(placeAndReveal, delay)
        return
      }
      // A deliberately hidden/unsupported tray should not make an explicit
      // "Open Tokmon" action disappear. Centering is an honest fallback;
      // anchoring empty bounds to (0, 0) looked like a broken corner window.
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      fallbackDisplayWorkArea = display.workArea
      const position = centeredPopover(display.workArea, window.getBounds())
      window.setPosition(position.x, position.y, false)
      pendingShow = null
      reveal()
    }
    placeAndReveal()
  }

  const setDetached = (nextDetached: boolean, alwaysOnTop = false) => {
    if (window.isDestroyed()) return
    if (activeTheme !== 'deck') {
      if (!detached) return
      nextDetached = false
      alwaysOnTop = false
    }
    const nextAlwaysOnTop = nextDetached ? Boolean(alwaysOnTop) : false
    const changed = detached !== nextDetached || detachedAlwaysOnTop !== nextAlwaysOnTop
    detached = nextDetached
    detachedAlwaysOnTop = nextAlwaysOnTop

    if (detached) {
      clearPendingShow()
      const current = window.getBounds()
      const target = {
        x: current.x,
        y: current.y,
        width: Math.round(clamp(current.width, DETACHED_BOUNDS.minWidth, DETACHED_BOUNDS.maxWidth)),
        height: Math.round(clamp(current.height, DETACHED_BOUNDS.minHeight, DETACHED_BOUNDS.maxHeight)),
      }
      window.setMovable(true)
      window.setAlwaysOnTop(detachedAlwaysOnTop)
      applyBoundsAndConstraints(DETACHED_BOUNDS, target, true)
      if (window.isVisible()) window.focus()
    } else {
      applyDockedLayout()
    }

    if (changed) options.onDetachedChange?.(detached, detachedAlwaysOnTop)
  }

  const setLayoutTheme = (theme: DesktopLayoutTheme) => {
    if (window.isDestroyed()) return
    const wasDetached = detached
    activeTheme = theme
    if (theme !== 'deck' && detached) {
      detached = false
      detachedAlwaysOnTop = false
    }
    if (detached) return
    applyDockedLayout()
    if (wasDetached) options.onDetachedChange?.(false, false)
  }

  return {
    window,
    show,
    hide: () => { clearPendingShow(); activeAnchor = null; fallbackDisplayWorkArea = null; window.hide() },
    toggle: anchorBounds => window.isVisible() ? window.hide() : show(anchorBounds),
    setBackgroundColor(color) {
      // Transparent macOS windows get their rounded surface from the renderer.
      // Opaque Windows/Linux shells use the same resolved token natively so
      // resize and navigation frames never flash a hard-coded dark color.
      if (!mac && !window.isDestroyed()) window.setBackgroundColor(color)
    },
    setLayoutTheme,
    setDetached,
    isDetached: () => detached,
    setHeight(height) {
      if (detached || window.isDestroyed()) return
      const current = window.getBounds()
      const next = computeDockedRect(height)
      if (current.height === next.height && current.width === next.width) return
      // One atomic native resize+move: separate setSize/setPosition calls
      // flashed an intermediate frame at the old origin.
      window.setBounds(next, false)
    },
  }
}
