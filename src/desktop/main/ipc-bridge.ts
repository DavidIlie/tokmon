import { app, ipcMain, shell, type IpcMainInvokeEvent, type WebContents, type WebFrameMain } from 'electron'
import type { DaemonRpcClient } from '../../client/daemon-rpc-client'
import type { Config } from '../../config-schema'
import {
  DASHBOARD_PATHS,
  DESKTOP_CHANNELS,
  DESKTOP_DOWNLOAD_URL,
  DESKTOP_LAYOUT_THEMES,
  DESKTOP_WINDOW_ROUTES,
  isTrayStripPayload,
  type DashboardPath,
  type DesktopConfigSaveResult,
  type DesktopLayoutTheme,
  type DesktopLoginItemState,
  type DesktopRefreshScope,
  type DesktopWindowRoute,
  type TrayStripPayload,
} from '../shared/desktop-contract'
import { dashboardDeepLink } from './dashboard-deep-link'
import type { DesktopStateStore } from './desktop-state'

const REFRESH_SCOPES = new Set<DesktopRefreshScope>(['all', 'summary', 'table', 'billing', 'peak'])
const ALLOWED_PATHS = new Set<string>(DASHBOARD_PATHS)
const ALLOWED_LAYOUT_THEMES = new Set<string>(DESKTOP_LAYOUT_THEMES)
const ALLOWED_WINDOW_ROUTES = new Set<string>(DESKTOP_WINDOW_ROUTES)

export interface DesktopIpcOptions {
  isTrustedSender(sender: WebContents, frame: WebFrameMain | null): boolean
  isPopoverSender(sender: WebContents, frame: WebFrameMain | null): boolean
  state: DesktopStateStore
  getRpc(): DaemonRpcClient | null
  getDashboardUrl(): string | null
  retryConnection(): Promise<void>
  checkForUpdates(): Promise<void>
  installUpdate(): Promise<boolean>
  setPopoverHeight(height: number): void
  setLayoutTheme(theme: DesktopLayoutTheme): void
  openAppWindow(route?: DesktopWindowRoute): void
  setDetached(detached: boolean, alwaysOnTop: boolean): void
  onConfig?(config: Config): void
  /** Reconcile and report the OS login item; called lazily when Settings opens. */
  syncLoginItem(): DesktopLoginItemState
  /**
   * Legacy renderer-painted strip. Main paints the menu bar itself now; the
   * channel stays wired so an older renderer build is answered, not rejected.
   */
  onTrayStrip?(payload: TrayStripPayload): boolean
}

/** A CAS conflict from either the typed RPC failure or the legacy plain object. */
function conflictConfig(error: unknown): Config | null {
  if (!error || typeof error !== 'object' || (error as { kind?: unknown }).kind !== 'conflict') return null
  const config = (error as { state?: { config?: Config } }).state?.config
  return config && typeof config === 'object' && Number.isSafeInteger(config.revision) ? config : null
}

export function registerDesktopIpc(opts: DesktopIpcOptions): () => void {
  const channels = Object.values(DESKTOP_CHANNELS)
  const assertSender = (event: IpcMainInvokeEvent) => {
    if (!opts.isTrustedSender(event.sender, event.senderFrame)) {
      throw new Error('untrusted desktop IPC sender')
    }
  }
  const assertPopoverSender = (event: IpcMainInvokeEvent) => {
    if (!opts.isPopoverSender(event.sender, event.senderFrame)) {
      throw new Error('untrusted popover IPC sender')
    }
  }
  const requireRpc = () => {
    const rpc = opts.getRpc()
    if (!rpc) throw new Error('Tokmon daemon is not connected')
    return rpc
  }

  ipcMain.handle(DESKTOP_CHANNELS.getState, event => {
    assertSender(event)
    // The requesting renderer now holds the full state; later patches start from here.
    return opts.state.deliverAll(event.sender)
  })
  ipcMain.handle(DESKTOP_CHANNELS.refresh, async (event, scope: unknown) => {
    assertSender(event)
    if (typeof scope !== 'string' || !REFRESH_SCOPES.has(scope as DesktopRefreshScope)) {
      throw new Error('invalid refresh scope')
    }
    await requireRpc().refresh(scope as DesktopRefreshScope)
  })
  ipcMain.handle(DESKTOP_CHANNELS.setConfig, async (event, config: unknown, expectedRevision: unknown) => {
    assertSender(event)
    if (!config || typeof config !== 'object' || !Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) {
      throw new Error('invalid config update')
    }
    const rpc = requireRpc()
    let next: Config
    try {
      next = (await rpc.setConfig({ config: config as Config, expectedRevision: expectedRevision as number })).config
    } catch (error) {
      const current = conflictConfig(error)
      if (!current) throw error
      const result: DesktopConfigSaveResult = { ok: false, conflict: { config: current, configRevision: current.revision } }
      if (opts.getRpc() !== rpc) return result
      if (opts.state.config(current, current.revision)) {
        opts.onConfig?.(current)
      }
      return result
    }
    const result: DesktopConfigSaveResult = { ok: true, config: next, configRevision: next.revision }
    if (opts.getRpc() !== rpc) return result
    if (opts.state.config(next, next.revision)) {
      opts.onConfig?.(next)
    }
    return result
  })
  ipcMain.handle(DESKTOP_CHANNELS.syncLoginItem, event => {
    assertSender(event)
    return opts.syncLoginItem()
  })
  ipcMain.handle(DESKTOP_CHANNELS.setLayoutTheme, (event, theme: unknown) => {
    assertSender(event)
    if (typeof theme !== 'string' || !ALLOWED_LAYOUT_THEMES.has(theme)) {
      throw new Error('invalid desktop layout theme')
    }
    opts.setLayoutTheme(theme as DesktopLayoutTheme)
  })
  ipcMain.handle(DESKTOP_CHANNELS.openAppWindow, (event, route: unknown) => {
    assertSender(event)
    if (route !== undefined && (typeof route !== 'string' || !ALLOWED_WINDOW_ROUTES.has(route))) {
      throw new Error('invalid desktop window route')
    }
    opts.openAppWindow(route as DesktopWindowRoute | undefined)
  })
  ipcMain.handle(DESKTOP_CHANNELS.setDetached, (event, detached: unknown, alwaysOnTop: unknown) => {
    assertPopoverSender(event)
    if (typeof detached !== 'boolean') {
      throw new Error('invalid detached state')
    }
    if (alwaysOnTop !== undefined && typeof alwaysOnTop !== 'boolean') {
      throw new Error('invalid always-on-top state')
    }
    opts.setDetached(detached, Boolean(alwaysOnTop))
  })
  ipcMain.handle(DESKTOP_CHANNELS.retryConnection, async event => {
    assertSender(event)
    await opts.retryConnection()
  })
  ipcMain.handle(DESKTOP_CHANNELS.openDashboard, async (event, path: unknown) => {
    assertSender(event)
    if (path !== undefined && (typeof path !== 'string' || !ALLOWED_PATHS.has(path))) {
      throw new Error('refusing to open a non-allowlisted dashboard path')
    }
    const dashboardUrl = opts.getDashboardUrl()
    if (!dashboardUrl) throw new Error('Tokmon daemon is not connected')
    const url = new URL(dashboardUrl)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      throw new Error('refusing to open a non-loopback dashboard URL')
    }
    const dashboardPath = (path as DashboardPath | undefined) ?? '/'
    // The dashboard uses hash history; the HTTP pathname must keep serving the SPA root.
    await shell.openExternal(dashboardDeepLink(url.toString(), dashboardPath))
  })
  ipcMain.handle(DESKTOP_CHANNELS.openDownloadPage, async event => {
    assertSender(event)
    await shell.openExternal(DESKTOP_DOWNLOAD_URL)
  })
  ipcMain.handle(DESKTOP_CHANNELS.checkForUpdates, async event => {
    assertSender(event)
    await opts.checkForUpdates()
  })
  ipcMain.handle(DESKTOP_CHANNELS.installUpdate, async event => {
    assertSender(event)
    return await opts.installUpdate()
  })
  ipcMain.handle(DESKTOP_CHANNELS.trayStrip, (event, payload: unknown) => {
    assertSender(event)
    if (!isTrayStripPayload(payload)) {
      throw new Error('invalid tray strip payload')
    }
    return opts.onTrayStrip?.(payload) ?? false
  })
  ipcMain.handle(DESKTOP_CHANNELS.setPopoverHeight, (event, height: unknown) => {
    assertPopoverSender(event)
    if (typeof height !== 'number' || !Number.isFinite(height)) throw new Error('invalid popover height')
    opts.setPopoverHeight(height)
  })
  ipcMain.handle(DESKTOP_CHANNELS.quit, event => {
    assertSender(event)
    setImmediate(() => app.quit())
  })

  return () => {
    for (const channel of channels) ipcMain.removeHandler(channel)
  }
}
