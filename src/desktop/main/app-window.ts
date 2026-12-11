import { app, BrowserWindow } from 'electron'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DESKTOP_CHANNELS, type DesktopWindowRoute } from '../shared/desktop-contract'

const runtimeDir = path.dirname(fileURLToPath(import.meta.url))

export interface AppWindowOptions {
  rendererUrl: string
  initialBackground: string
  onVisibilityChange(visible: boolean): void
  /** Runs synchronously right before the window is revealed (e.g. flush pending state). */
  onBeforeShow?: () => void
  /** Return true when another regular/detached window is visible so macOS keeps regular activation policy. */
  keepRegularActivation?: () => boolean
}

export interface AppWindowController {
  window: BrowserWindow
  open(route?: DesktopWindowRoute): void
  hide(): void
  isVisible(): boolean
  setBackgroundColor(color: string): void
}

function buildWindowUrl(rendererUrl: string): string {
  const url = new URL(rendererUrl)
  url.searchParams.set('surface', 'window')
  return url.toString()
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

export function createAppWindow(opts: AppWindowOptions): AppWindowController {
  const mac = process.platform === 'darwin'
  const allowedBase = new URL(opts.rendererUrl)
  const windowUrl = buildWindowUrl(opts.rendererUrl)

  const window = new BrowserWindow({
    width: 920,
    height: 620,
    minWidth: 740,
    minHeight: 500,
    show: false,
    titleBarStyle: mac ? 'hiddenInset' : 'default',
    ...(mac ? { trafficLightPosition: { x: 16, y: 16 } } : {}),
    backgroundColor: opts.initialBackground,
    webPreferences: {
      preload: path.join(runtimeDir, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: true,
    },
  })

  if (!mac) window.removeMenu()
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event, url) => {
    if (!isSameOriginAndPath(url, allowedBase)) event.preventDefault()
  })

  let loaded = false
  let pendingRoute: DesktopWindowRoute | null = null

  const dispatchRoute = (route: DesktopWindowRoute) => {
    if (window.webContents.isDestroyed()) return
    window.webContents.send(DESKTOP_CHANNELS.navigateWindow, route)
  }

  window.webContents.on('did-start-loading', () => {
    loaded = false
  })
  window.webContents.on('did-finish-load', () => {
    loaded = true
    if (pendingRoute) {
      const route = pendingRoute
      pendingRoute = null
      dispatchRoute(route)
    }
  })

  window.on('close', event => {
    if (!(globalThis as { __tokmonQuitting?: boolean }).__tokmonQuitting) {
      event.preventDefault()
      window.hide()
    }
  })

  window.on('show', () => {
    if (mac) app.setActivationPolicy('regular')
    if (!window.isMinimized()) opts.onVisibilityChange(true)
  })

  window.on('hide', () => {
    if (mac && !opts.keepRegularActivation?.()) app.setActivationPolicy('accessory')
    opts.onVisibilityChange(false)
  })

  window.on('minimize', () => {
    opts.onVisibilityChange(false)
  })

  window.on('restore', () => {
    if (window.isVisible()) opts.onVisibilityChange(true)
  })

  window.loadURL(windowUrl).catch(error => console.error('[tokmon] app window renderer failed to load', error))

  return {
    window,
    open(route) {
      if (window.isDestroyed()) return
      opts.onBeforeShow?.()
      if (mac) app.setActivationPolicy('regular')
      if (window.isMinimized()) window.restore()
      if (!window.isVisible()) window.show()
      window.focus()
      if (route) {
        if (loaded && !window.webContents.isLoading()) {
          dispatchRoute(route)
        } else {
          pendingRoute = route
        }
      }
    },
    hide() {
      if (!window.isDestroyed()) window.hide()
    },
    isVisible() {
      return !window.isDestroyed() && window.isVisible()
    },
    setBackgroundColor(color) {
      if (!window.isDestroyed()) window.setBackgroundColor(color)
    },
  }
}
