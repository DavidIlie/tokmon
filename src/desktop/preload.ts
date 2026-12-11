import { contextBridge, ipcRenderer } from 'electron'
import {
  DESKTOP_CHANNELS,
  type DashboardPath,
  type DesktopApi,
  type DesktopConfigSaveResult,
  type DesktopLayoutTheme,
  type DesktopLoginItemState,
  type DesktopRefreshScope,
  type DesktopState,
  type DesktopStatePatch,
  type DesktopWindowRoute,
  type TrayStripPayload,
} from './shared/desktop-contract'
import type { Config } from '../web/contract'

const navigateListeners = new Set<(route: DesktopWindowRoute) => void>()
let pendingNavigateRoute: DesktopWindowRoute | null = null

ipcRenderer.on(DESKTOP_CHANNELS.navigateWindow, (_event: Electron.IpcRendererEvent, route: DesktopWindowRoute) => {
  if (navigateListeners.size === 0) {
    pendingNavigateRoute = route
    return
  }
  for (const listener of navigateListeners) listener(route)
})

const api: DesktopApi = {
  getState: () => ipcRenderer.invoke(DESKTOP_CHANNELS.getState) as Promise<DesktopState>,
  subscribe(listener) {
    const handler = (_event: Electron.IpcRendererEvent, state: DesktopState) => listener(state)
    ipcRenderer.on(DESKTOP_CHANNELS.state, handler)
    return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.state, handler)
  },
  subscribePatch(listener) {
    const handler = (_event: Electron.IpcRendererEvent, patch: DesktopStatePatch) => listener(patch)
    ipcRenderer.on(DESKTOP_CHANNELS.statePatch, handler)
    return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.statePatch, handler)
  },
  subscribePopoverHidden(listener) {
    const handler = () => listener()
    ipcRenderer.on(DESKTOP_CHANNELS.popoverHidden, handler)
    return () => ipcRenderer.removeListener(DESKTOP_CHANNELS.popoverHidden, handler)
  },
  subscribeNavigate(listener) {
    navigateListeners.add(listener)
    if (pendingNavigateRoute !== null) {
      const queued = pendingNavigateRoute
      pendingNavigateRoute = null
      listener(queued)
    }
    return () => { navigateListeners.delete(listener) }
  },
  refresh: (scope: DesktopRefreshScope = 'all') => ipcRenderer.invoke(DESKTOP_CHANNELS.refresh, scope) as Promise<void>,
  setConfig: (config: Config, expectedRevision: number) =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.setConfig, config, expectedRevision) as Promise<DesktopConfigSaveResult>,
  syncLoginItem: () => ipcRenderer.invoke(DESKTOP_CHANNELS.syncLoginItem) as Promise<DesktopLoginItemState>,
  setLayoutTheme: (theme: DesktopLayoutTheme) => ipcRenderer.invoke(DESKTOP_CHANNELS.setLayoutTheme, theme) as Promise<void>,
  openAppWindow: (route?: DesktopWindowRoute) => ipcRenderer.invoke(DESKTOP_CHANNELS.openAppWindow, route) as Promise<void>,
  setDetached: (detached: boolean, alwaysOnTop?: boolean) =>
    ipcRenderer.invoke(DESKTOP_CHANNELS.setDetached, detached, alwaysOnTop) as Promise<void>,
  retryConnection: () => ipcRenderer.invoke(DESKTOP_CHANNELS.retryConnection) as Promise<void>,
  openDashboard: (path?: DashboardPath) => ipcRenderer.invoke(DESKTOP_CHANNELS.openDashboard, path) as Promise<void>,
  openDownloadPage: () => ipcRenderer.invoke(DESKTOP_CHANNELS.openDownloadPage) as Promise<void>,
  checkForUpdates: () => ipcRenderer.invoke(DESKTOP_CHANNELS.checkForUpdates) as Promise<void>,
  installUpdate: () => ipcRenderer.invoke(DESKTOP_CHANNELS.installUpdate) as Promise<boolean>,
  setPopoverHeight: (height: number) => ipcRenderer.invoke(DESKTOP_CHANNELS.setPopoverHeight, height) as Promise<void>,
  sendTrayStrip: (payload: TrayStripPayload) => ipcRenderer.invoke(DESKTOP_CHANNELS.trayStrip, payload) as Promise<boolean>,
  quit: () => ipcRenderer.invoke(DESKTOP_CHANNELS.quit) as Promise<void>,
}

contextBridge.exposeInMainWorld('tokmon', api)
