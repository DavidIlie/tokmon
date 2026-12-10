import { BrowserWindow, screen, type Tray } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { availableCenteredHeight, availablePopoverHeight, centeredPopover, popoverPlacement, positionPopover, usableTrayBounds, type Rect } from './popover-position'
import { popoverPlatformBehavior } from './popover-behavior'
import { DESKTOP_CHANNELS } from '../shared/desktop-contract'

const WIDTH = 360
const MIN_HEIGHT = 220
const MAX_HEIGHT = 640
const runtimeDir = path.dirname(fileURLToPath(import.meta.url))
/** Fast first retries: macOS usually assigns status-item bounds within a frame or two. */
const PLACEMENT_RETRY_DELAYS_MS = [16, 16, 32, 32, 50, 50, 50, 50] as const

export interface PopoverWindowOptions {
  /** Runs synchronously right before the window is revealed (e.g. flush pending state). */
  onBeforeShow?: () => void
}

export interface PopoverWindowController {
  window: BrowserWindow
  toggle(anchorBounds?: Rect): void
  show(anchorBounds?: Rect): void
  hide(): void
  setHeight(height: number): void
  setBackgroundColor(color: string): void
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
  const window = new BrowserWindow({
    width: WIDTH,
    height: 300,
    minWidth: WIDTH,
    maxWidth: WIDTH,
    minHeight: MIN_HEIGHT,
    maxHeight: MAX_HEIGHT,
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
    if (url !== rendererUrl) event.preventDefault()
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
  window.on('blur', () => { if (!wayland) window.hide() })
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
  return {
    window,
    show,
    hide: () => { clearPendingShow(); activeAnchor = null; fallbackDisplayWorkArea = null; window.hide() },
    toggle: anchorBounds => window.isVisible() ? window.hide() : show(anchorBounds),
    setBackgroundColor(color) {
      // Transparent macOS windows get their rounded surface from the renderer.
      // Opaque Windows/Linux shells use the same resolved token natively so
      // resize and navigation frames never flash a hard-coded dark color.
      if (!mac) window.setBackgroundColor(color)
    },
    setHeight(height) {
      const trayBounds = activeAnchor ?? tray.getBounds()
      const hasUsableTray = usableTrayBounds(trayBounds, mac)
      const fallbackWorkArea = !hasUsableTray ? fallbackDisplayWorkArea : null
      const workArea = fallbackWorkArea ?? displayFor(trayBounds).workArea
      // Size in whatever direction the popover actually opens. Linux and the
      // unusable-tray fallback center the window in the display work area, so
      // they may use the full centered height; anchored popovers size against
      // the room available on the placement side.
      const available = linux || fallbackWorkArea !== null
        ? availableCenteredHeight(workArea)
        : availablePopoverHeight(trayBounds, workArea, popoverPlacement(trayBounds, workArea))
      const ceiling = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, available))
      const next = Math.round(Math.max(MIN_HEIGHT, Math.min(ceiling, height)))
      const current = window.getBounds()
      if (current.height === next) return
      // One atomic native resize+move: separate setSize/setPosition calls
      // flashed an intermediate frame at the old origin.
      const position = window.isVisible()
        ? hasUsableTray
          ? positionFor(trayBounds, workArea, { width: WIDTH, height: next })
          : fallbackWorkArea !== null
            ? centeredPopover(fallbackWorkArea, { width: WIDTH, height: next })
            : { x: current.x, y: current.y }
        : { x: current.x, y: current.y }
      window.setBounds({ x: position.x, y: position.y, width: WIDTH, height: next }, false)
    },
  }
}
