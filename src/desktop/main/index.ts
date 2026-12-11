import {
  app,
  Menu,
  nativeTheme,
  powerMonitor,
  screen,
  shell,
  Tray,
  type MenuItemConstructorOptions,
  type WebContents,
  type WebFrameMain,
} from 'electron'
import updaterPackage from 'electron-updater'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { withTimeout } from '../../async'
import { DEFAULT_APPEARANCE, resolveTheme } from '../../theme'
import { usageFromHeadroom } from '../../usage-semantics'
import { formatCompactTokens } from '../../shared/format'
import { createDaemonRpcClient, type DaemonRpcClient, type RpcConnState } from '../../client/daemon-rpc-client'
import { createInProcessDaemonClient } from '../../client/in-process-daemon-client'
import { RPC_MSGPACK_CAPABILITY, SNAPSHOT_PROJECTION_V2_CAPABILITY } from '../../rpc/contract'
import { acquireOrAttachDaemon, type DaemonController } from '../../web/daemon-controller'
import { createAppWindow, type AppWindowController } from './app-window'
import { DesktopStateStore } from './desktop-state'
import { readDesktopLayoutTheme, writeDesktopLayoutTheme } from './desktop-ui-prefs'
import { DesktopUpdaterController, type DesktopAutoUpdater } from './desktop-updater'
import { desktopIdentity, desktopUserDataPath, resolveDesktopChannel } from './desktop-runtime'
import { readDesktopLoginItem, setDesktopLoginItem } from './desktop-login-item'
import { registerDesktopIpc } from './ipc-bridge'
import { createPopoverWindow } from './popover-window'
import { effectiveSystemMode, electronThemeSource } from './native-theme'
import { activeAccountIds, promotionAccounts, providerTooltipLine, tightestQuota } from './presentation'
import { selectPromotedAccounts, type PromotionState } from './promotion'
import { createTrayIcon, createTrayStripImage } from './tray-icon'
import { MenuBarStripRasterizer } from './tray-strip-raster'
import { disconnectedMenuBarTitle, menuBarTitle } from './tray-presentation'
import { providerTodayTokens, resolveProviderPins, severity } from '../shared/presentation'
import {
  DESKTOP_CHANNELS,
  DESKTOP_DOWNLOAD_URL,
  type DesktopLayoutTheme,
  type DesktopUpdateState,
  type DesktopWindowRoute,
} from '../shared/desktop-contract'

/** Unified critical band (≤10%), shared by strip, gauge, tooltip and popover. */
function isCritical(remaining: number | null): boolean {
  return severity(remaining) === 'crit'
}

function updateReady(update: DesktopUpdateState): boolean {
  return update.status === 'downloaded'
}

function updateTooltipLine(appName: string, update: DesktopUpdateState): string | null {
  if (update.status === 'restarting') {
    const version = update.availableVersion ? ` ${update.availableVersion}` : ''
    return `${appName} is restarting to install${version}…`
  }
  if (!updateReady(update)) return null
  const version = update.availableVersion ? ` ${update.availableVersion}` : ''
  return `${appName}${version} is ready to install — right-click and choose “Restart to Install”.`
}

/** Honest per-provider tooltip line: one real window of one real account, in words. */
let daemon: DaemonController | null = null
let rpc: DaemonRpcClient | null = null
let closing = false
let nativeUpdateQuitAllowed = false
// Module-scope anchor: a Tray held only by a function scope is eligible for GC,
// and a collected Tray silently disappears from the menu bar — the classic
// Electron "app just vanished" failure for tray-only apps.
let trayRef: Tray | null = null
const runtimeDir = path.dirname(fileURLToPath(import.meta.url))
const { autoUpdater } = updaterPackage
const UPDATE_INSTALL_HANDOFF_TIMEOUT_MS = 2 * 60 * 1_000
// Stable macOS/Windows identity keeps the user's chosen status-item position
// across launches instead of registering a brand-new item every time.
const RELEASE_TRAY_GUID = '6515998a-4215-4ba2-b9be-c1f2fe105d2a'
const DEV_TRAY_GUID = 'a4654cd3-5462-4d13-a8d7-0c1fd71733f3'

// Identity must be selected before the single-instance lock. Electron scopes
// the lock to userData, so an installed bundle explicitly launched on the dev
// channel can coexist with the release app and its preferences.
const channel = resolveDesktopChannel(process.env.TOKMON_CHANNEL, app.isPackaged)
process.env.TOKMON_CHANNEL = channel
const identity = desktopIdentity(channel, process.env.TOKMON_DEV_INSTANCE)
app.setName(identity.appName)
if (channel === 'dev') {
  app.setPath('userData', desktopUserDataPath(app.getPath('appData'), identity))
}
const ownsInstanceLock = app.requestSingleInstanceLock()
if (!ownsInstanceLock) app.quit()

// A tray app has no window to re-open: any uncaught defect that takes down the
// main process looks like Tokmon "just shut off". Background refresh and
// updater failures are recoverable — log them, keep the status item alive.
process.on('uncaughtException', error => {
  console.error('[tokmon] uncaught exception in desktop main', error)
})
process.on('unhandledRejection', reason => {
  console.error('[tokmon] unhandled rejection in desktop main', reason)
})

async function bootstrap(): Promise<void> {
  if (process.platform === 'win32') app.setAppUserModelId(
    channel === 'dev' ? 'com.davidilie.tokmon.dev' : 'com.davidilie.tokmon',
  )
  nativeTheme.themeSource = electronThemeSource(DEFAULT_APPEARANCE)
  await app.whenReady()
  if (process.platform === 'darwin') app.setActivationPolicy('accessory')

  const workspaceRoot = path.resolve(runtimeDir, '../../..')
  const webRoot = app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(workspaceRoot, 'dist/web')
  const rendererUrl = app.isPackaged
    ? pathToFileURL(path.join(runtimeDir, 'renderer/index.html')).toString()
    : pathToFileURL(path.join(workspaceRoot, 'src/desktop/dist/renderer/index.html')).toString()

  // Establish the native shell before daemon discovery. An incompatible or
  // starting daemon must result in a recoverable tray state, never a vanished app.
  const userDataDir = app.getPath('userData')
  const initialLayoutTheme = readDesktopLayoutTheme(userDataDir)
  const initialSystemMode = effectiveSystemMode(nativeTheme.shouldUseDarkColors)
  const initialTheme = resolveTheme(DEFAULT_APPEARANCE, initialSystemMode)
  let currentBackground = initialTheme.tokens.chrome
  const state = new DesktopStateStore(
    identity.appName,
    app.getVersion(),
    null,
    screen.getPrimaryDisplay().bounds.width,
    initialLayoutTheme,
  )
  state.update({
    systemMode: initialSystemMode,
    loginItem: readDesktopLoginItem(app, process.platform, channel),
  })
  let repaintPresentation = () => {}
  let recoverInstallFailure = () => {}
  let trayUpdateReady = false
  const updater = new DesktopUpdaterController({
    enabled: app.isPackaged && channel === 'release',
    supported: process.platform !== 'linux' || Boolean(process.env.APPIMAGE),
    updater: autoUpdater as DesktopAutoUpdater,
    onState: update => {
      state.updater(update)
      if (update.status === 'error' && closing && nativeUpdateQuitAllowed) {
        queueMicrotask(() => recoverInstallFailure())
      }
      const ready = updateReady(update)
      if (ready !== trayUpdateReady) {
        trayUpdateReady = ready
        repaintPresentation()
      }
    },
    logger: console,
  })
  // A dev shell may run beside the installed release app. Separate status-item
  // identities prevent macOS from assigning both processes the same saved slot.
  const tray = new Tray(createTrayIcon(null, false), channel === 'dev' ? DEV_TRAY_GUID : RELEASE_TRAY_GUID)
  trayRef = tray
  // The presentation is recomputed for every snapshot, but its outputs rarely
  // move. Native status-item calls are skipped unless the value really changed.
  let lastToolTip: string | null = null
  const setToolTip = (value: string) => {
    if (value === lastToolTip) return
    lastToolTip = value
    tray.setToolTip(value)
  }
  let lastTitle: string | null = null
  const setTitle = (value: string) => {
    if (value === lastTitle) return
    lastTitle = value
    tray.setTitle(value)
  }
  let lastFallbackIcon: string | null = null
  /** Paint key of the main-painted macOS strip currently in the status item, or null. */
  let lastStripKey: string | null = null
  const setFallbackIcon = (usage: number | null, critical: boolean, ready: boolean) => {
    const key = `${usage}:${critical}:${ready}`
    if (key === lastFallbackIcon) return
    lastFallbackIcon = key
    lastStripKey = null
    tray.setImage(createTrayIcon(usage, critical, ready))
  }
  setToolTip(`${identity.appName} — connecting to daemon`)
  if (process.platform === 'darwin') setTitle('')
  let appWindow: AppWindowController | null = null
  const isDetachedPopoverVisible = () =>
    popover.isDetached() && !popover.window.isDestroyed() && popover.window.isVisible()
  const syncActivationPolicy = () => {
    if (process.platform !== 'darwin') return
    const regular = (appWindow?.isVisible() ?? false) || isDetachedPopoverVisible()
    app.setActivationPolicy(regular ? 'regular' : 'accessory')
  }

  const popover = createPopoverWindow(tray, rendererUrl, currentBackground, {
    initialTheme: initialLayoutTheme,
    // Flush state held back while closed so the first frame is current.
    onBeforeShow: () => state.setTargetVisible(popover.window.webContents, true),
    onDetachedChange: (detached, alwaysOnTop) => {
      state.update({ popoverDetached: detached, popoverAlwaysOnTop: alwaysOnTop })
      syncActivationPolicy()
    },
  })
  state.addTarget(popover.window.webContents)
  const trustedRenderers = new Set<WebContents>([popover.window.webContents])
  popover.window.webContents.once('destroyed', () => trustedRenderers.delete(popover.window.webContents))

  const ensureAppWindow = (): AppWindowController => {
    if (appWindow && !appWindow.window.isDestroyed()) return appWindow
    const created = createAppWindow({
      rendererUrl,
      initialBackground: currentBackground,
      onBeforeShow: () => state.setTargetVisible(created.window.webContents, true),
      onVisibilityChange: visible => {
        state.setTargetVisible(created.window.webContents, visible)
        syncActivationPolicy()
      },
      keepRegularActivation: isDetachedPopoverVisible,
    })
    appWindow = created
    const wc = created.window.webContents
    state.addTarget(wc)
    trustedRenderers.add(wc)
    wc.once('destroyed', () => {
      trustedRenderers.delete(wc)
      if (appWindow === created) appWindow = null
      syncActivationPolicy()
    })
    wc.on('render-process-gone', (_event, details) => {
      if (closing || details.reason === 'clean-exit') return
      console.error('[tokmon] app window renderer process gone', details.reason)
      wc.reload()
    })
    return created
  }

  const openAppWindow = (route?: DesktopWindowRoute) => {
    ensureAppWindow().open(route)
  }

  const navigateWebContents = (wc: WebContents, route: DesktopWindowRoute) => {
    if (wc.isDestroyed()) return
    if (wc.isLoading()) {
      wc.once('did-finish-load', () => {
        if (!wc.isDestroyed()) wc.send(DESKTOP_CHANNELS.navigateWindow, route)
      })
      return
    }
    wc.send(DESKTOP_CHANNELS.navigateWindow, route)
  }

  const setLayoutTheme = (nextTheme: DesktopLayoutTheme) => {
    writeDesktopLayoutTheme(userDataDir, nextTheme)
    const current = state.get()
    const keepDetached = nextTheme === 'deck' && current.popoverDetached
    state.update({
      layoutTheme: nextTheme,
      popoverDetached: keepDetached,
      popoverAlwaysOnTop: keepDetached ? current.popoverAlwaysOnTop : false,
    })
    popover.setLayoutTheme(nextTheme)
    if (nextTheme === 'deck' && appWindow?.isVisible()) {
      appWindow.hide()
      popover.show()
    }
    syncActivationPolicy()
  }

  const currentDisplayWidth = () => {
    const bounds = tray.getBounds()
    if (bounds.width > 0 && bounds.height > 0) {
      return screen.getDisplayNearestPoint({
        x: Math.round(bounds.x + bounds.width / 2),
        y: Math.round(bounds.y + bounds.height / 2),
      }).bounds.width
    }
    return screen.getPrimaryDisplay().bounds.width
  }
  const updateDisplayWidth = () => {
    const displayWidthPt = currentDisplayWidth()
    if (state.get().displayWidthPt !== displayWidthPt) {
      state.update({ displayWidthPt })
      repaintPresentation()
    }
  }
  const onDisplayMetricsChanged = () => updateDisplayWidth()
  const onDisplayTopologyChanged = () => updateDisplayWidth()
  screen.on('display-metrics-changed', onDisplayMetricsChanged)
  screen.on('display-added', onDisplayTopologyChanged)
  screen.on('display-removed', onDisplayTopologyChanged)

  const applyAppearance = (appearance = state.get().config?.appearance ?? DEFAULT_APPEARANCE) => {
    const source = electronThemeSource(appearance)
    if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source
    const systemMode = effectiveSystemMode(nativeTheme.shouldUseDarkColors)
    const resolved = resolveTheme(appearance, systemMode)
    currentBackground = resolved.tokens.chrome
    popover.setBackgroundColor(currentBackground)
    appWindow?.setBackgroundColor(currentBackground)
    if (state.get().systemMode !== systemMode) state.update({ systemMode })
  }
  const onNativeThemeUpdated = () => applyAppearance()
  nativeTheme.on('updated', onNativeThemeUpdated)

  let promotion: PromotionState = { primaryId: null, promotedAt: null }
  let connectAttempt: Promise<void> | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let reconnectFailures = 0
  let unsubSnapshot: (() => void) | null = null
  let unsubConfig: (() => void) | null = null
  const stripRasterizer = new MenuBarStripRasterizer()

  // Reconciling the OS login item is a native round-trip (SMAppService on
  // macOS). Do it at startup, when the requested value changes, and when
  // Settings asks — never on every tray click or config push. Transient OS
  // errors clear the cache so the next config update retries cleanly.
  let lastLoginItemRequested: boolean | null = null
  const applyLaunchAtLogin = (enabled: boolean, force = false) => {
    if (!force && lastLoginItemRequested === enabled) return
    const loginItem = setDesktopLoginItem(app, process.platform, channel, enabled)
    lastLoginItemRequested = loginItem.status === 'error' ? null : enabled
    state.update({ loginItem })
  }
  const syncLoginItem = () => {
    const requested = state.get().config?.tray.launchAtLogin
    if (requested === undefined) {
      state.update({ loginItem: readDesktopLoginItem(app, process.platform, channel) })
    } else {
      applyLaunchAtLogin(requested, true)
    }
    return state.get().loginItem
  }

  /** Paint the composed macOS strip in main. False → caller shows the fallback icon. */
  const paintMenuBarStrip = (pins: readonly string[], ready: boolean): boolean => {
    const current = state.get()
    if (process.platform !== 'darwin' || pins.length === 0 || !current.snapshot || !current.config) return false
    let strip
    try {
      strip = stripRasterizer.render({
        snapshot: current.snapshot,
        config: current.config,
        pins,
        displayWidthPt: current.displayWidthPt,
        updateReady: ready,
      })
    } catch (error) {
      console.error('[tokmon] menu-bar strip paint failed', error)
      return false
    }
    if (!strip) return false
    if (strip.paintKey !== lastStripKey) {
      tray.setImage(createTrayStripImage(strip))
      lastStripKey = strip.paintKey
      lastFallbackIcon = null
    }
    return true
  }

  // Provider-scoped pins (menu-bar order, ≤MAX_PINS), migrated from legacy account pins.
  const validPinnedProviders = (): string[] => {
    const current = state.get()
    if (!current.snapshot || !current.config) return []
    return resolveProviderPins(current.config, current.snapshot)
  }

  const clearReconnectTimer = () => {
    if (!reconnectTimer) return
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }

  const showDisconnectedPresentation = (error: unknown = null) => {
    const failed = error !== null
    const ready = updateReady(state.get().update)
    // A transient reconnect keeps the last strip rather than collapsing its width.
    const stripShown = lastStripKey !== null
    if (!stripShown) setFallbackIcon(null, failed, ready)
    const updateLine = updateTooltipLine(identity.appName, state.get().update)
    const connectionLine = failed
      ? `${identity.appName} — daemon unavailable\n${error instanceof Error ? error.message : String(error)}`
      : `${identity.appName} — connecting to daemon`
    setToolTip(updateLine ? `${updateLine}\n${connectionLine}` : connectionLine)
    if (process.platform === 'darwin') {
      setTitle(stripShown ? '' : disconnectedMenuBarTitle(failed, ready))
    }
  }

  const updatePresentation = () => {
    const current = state.get()
    const snapshot = current.snapshot
    const config = current.config
    if (!snapshot || !config) {
      showDisconnectedPresentation(current.error)
      return
    }
    const now = Date.now()
    const selected = selectPromotedAccounts(promotionAccounts(snapshot), promotion, config.tray, now)
    promotion = selected.state
    // The renderer no longer reorders by activity; it groups by provider in fixed order and
    // shows Active chips from this list. `selected` still feeds the single-icon tray fallback.
    state.update({ activeAccountIds: activeAccountIds(snapshot, config.tray.activeTimeoutMin, now) })
    const account = snapshot.accounts.find(candidate => candidate.id === selected.slots[0]) ?? null
    const fallbackProvider = validPinnedProviders()[0] ?? account?.providerId
    const providerHeadroom = snapshot.providers.find(candidate => candidate.id === fallbackProvider)?.headroom
    const quota = account ? tightestQuota(account) : null
    const remaining = providerHeadroom?.value ?? quota?.remainingPct ?? null
    const usage = usageFromHeadroom(remaining)
    const critical = isCritical(remaining)
    const ready = updateReady(current.update)
    const pinnedProviders = validPinnedProviders()
    const stripPainted = paintMenuBarStrip(pinnedProviders, ready)
    if (!stripPainted) setFallbackIcon(usage, critical, ready)

    // Tooltip: one honest line per described provider (pinned first, else the promoted
    // providers), each naming its representative account/window/severity/reset in words.
    const promotedProviders = [...selected.slots, ...selected.overflow]
      .map(id => snapshot.accounts.find(candidate => candidate.id === id)?.providerId)
      .filter((id): id is NonNullable<typeof id> => id !== undefined)
    const describedProviders = [...pinnedProviders, ...promotedProviders]
      .filter((id, index, ids) => ids.indexOf(id) === index)
      .slice(0, 5)
    const tooltipRows = describedProviders.map(providerId => {
      const accounts = snapshot.accounts.filter(candidate => candidate.providerId === providerId && !candidate.usageOnly)
      const name = snapshot.providers.find(candidate => candidate.id === providerId)?.name ?? providerId
      const headroom = snapshot.providers.find(candidate => candidate.id === providerId)?.headroom
      return providerTooltipLine(name, accounts, config.privacyMode, snapshot, config.tray.activeTimeoutMin, now, headroom)
    })
    const updateLine = updateTooltipLine(identity.appName, current.update)
    const usageTooltip = tooltipRows.length
      ? `${identity.appName}\n${tooltipRows.join('\n')}`
      : `${identity.appName} is waiting for usage data.`
    setToolTip(updateLine ? `${updateLine}\n${usageTooltip}` : usageTooltip)
    if (process.platform === 'darwin') {
      const fallbackAccounts = fallbackProvider
        ? snapshot.accounts.filter(candidate => candidate.providerId === fallbackProvider)
        : []
      const alternate = config.tray.menuBarValue === 'todayTokens'
        ? formatCompactTokens(providerTodayTokens(fallbackAccounts))
        : undefined
      setTitle(stripPainted ? '' : menuBarTitle(config.tray.showMenuBarText, usage, critical, alternate, ready))
    }
  }

  repaintPresentation = () => updatePresentation()
  updater.start()

  let installQuitTimer: ReturnType<typeof setTimeout> | null = null
  let installHandoffTimer: ReturnType<typeof setTimeout> | null = null
  const clearInstallTimers = () => {
    if (installQuitTimer) clearTimeout(installQuitTimer)
    if (installHandoffTimer) clearTimeout(installHandoffTimer)
    installQuitTimer = null
    installHandoffTimer = null
  }
  const requestUpdateInstall = async (): Promise<boolean> => {
    if (!await updater.prepareInstall()) return false
    // Give the renderer one calm paint of “Restarting…” before app.quit begins.
    installQuitTimer = setTimeout(() => {
      installQuitTimer = null
      app.quit()
    }, 120)
    installQuitTimer.unref?.()
    return true
  }

  const closeDaemonSession = async () => {
    const activeRpc = rpc
    const activeDaemon = daemon
    rpc = null
    daemon = null
    unsubSnapshot?.()
    unsubConfig?.()
    unsubSnapshot = null
    unsubConfig = null
    state.resetConfigSession()
    state.update({ daemon: null })
    await withTimeout((async () => {
      await activeRpc?.close().catch(() => {})
      await activeDaemon?.stop().catch(() => {})
    })(), 4_000).catch(error => console.warn('[tokmon] background service cleanup timed out', error))
  }

  const scheduleReconnect = (connect: (replace?: boolean) => Promise<void>) => {
    if (closing || reconnectTimer) return
    const delay = Math.min(30_000, 2_000 * 2 ** Math.min(reconnectFailures, 4))
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      void connect(true)
    }, delay)
    reconnectTimer.unref?.()
  }

  const connectDaemon = async (replace = false): Promise<void> => {
    if (closing) return
    if (connectAttempt) return connectAttempt
    if (rpc && !replace) return
    connectAttempt = (async () => {
      clearReconnectTimer()
      if (replace) await closeDaemonSession()
      state.connection(reconnectFailures === 0 ? 'connecting' : 'reconnecting')
      showDisconnectedPresentation()
      try {
        // The web runtime resolves lock isolation from TOKMON_CHANNEL. Packaged
        // dev launches therefore attach to the same dev daemon as pnpm clients.
        process.env.TOKMON_WEB_MODE = 'prod'
        const controller = await acquireOrAttachDaemon({
          ownerKind: 'desktop',
          port: 0,
          webRoot,
          version: app.getVersion(),
        })
        if (closing) {
          await controller.stop().catch(() => {})
          return
        }
        daemon = controller
        state.update({
          daemon: {
            role: controller.role,
            version: controller.lock.version,
            protocolVersion: controller.lock.protocolVersion,
            ownerKind: controller.lock.ownerKind,
            channel: controller.lock.channel,
          },
        })
        let client: DaemonRpcClient | null = null
        const onConn = (connection: RpcConnState, error?: unknown) => {
          if (connection === 'closed' || closing || client === null || client !== rpc) return
          state.connection(connection, error)
          if (connection === 'live') {
            reconnectFailures = 0
            clearReconnectTimer()
            updatePresentation()
          } else if (connection === 'error') {
            reconnectFailures += 1
            showDisconnectedPresentation(error)
            scheduleReconnect(connectDaemon)
          }
        }
        const capabilities = controller.lock.capabilities ?? []
        state.resetConfigSession()
        // Owning the engine in-process: skip loopback WebSocket framing,
        // serialization and schema decoding entirely.
        client = controller.role === 'owner' && controller.local
          ? createInProcessDaemonClient(controller.local.engine, controller.local.state, {
              onConn,
              snapshotSurface: 'desktop',
              runConfigWrite: controller.local.runConfigWrite,
            })
          : createDaemonRpcClient(controller.baseUrl, {
              transport: 'node',
              reconnectAttempts: 8,
              onConn,
              encoding: capabilities.includes(RPC_MSGPACK_CAPABILITY) ? 'msgpack' : 'json',
              // Older daemons (including v0.38 snapshot-projection-v1) strip table
              // rows to blank placeholders; request full snapshots and project locally.
              ...(capabilities.includes(SNAPSHOT_PROJECTION_V2_CAPABILITY) ? { snapshotSurface: 'desktop' as const } : {}),
            })
        rpc = client
        unsubSnapshot = client.subscribeSnapshot(snapshot => {
          if (client !== rpc) return
          state.snapshot(snapshot)
          updatePresentation()
        })
        unsubConfig = client.subscribeConfig(configState => {
          if (client !== rpc) return
          if (!state.config(configState.config, configState.config.revision)) return
          applyAppearance(configState.config.appearance)
          applyLaunchAtLogin(configState.config.tray.launchAtLogin)
          updatePresentation()
        })
        await client.getConfig()
          .then(value => {
            if (client !== rpc) return
            if (!state.config(value.config, value.config.revision)) return
            applyAppearance(value.config.appearance)
            applyLaunchAtLogin(value.config.tray.launchAtLogin)
            updatePresentation()
          })
          .catch(error => {
            if (client !== rpc) return
            state.connection('error', error)
            reconnectFailures += 1
            showDisconnectedPresentation(error)
            scheduleReconnect(connectDaemon)
          })
      } catch (error) {
        reconnectFailures += 1
        state.update({ daemon: null })
        state.connection('error', error)
        showDisconnectedPresentation(error)
        scheduleReconnect(connectDaemon)
        // Remain a menu-bar app on startup failures. The error icon, tooltip,
        // and context menu remain available without opening a detached window
        // before macOS has assigned the status item usable bounds.
        console.error('[tokmon] daemon connection failed', error)
      }
    })().finally(() => { connectAttempt = null })
    return connectAttempt
  }

  recoverInstallFailure = () => {
    if (!closing) return
    clearInstallTimers()
    nativeUpdateQuitAllowed = false
    closing = false
    ;(globalThis as { __tokmonQuitting?: boolean }).__tokmonQuitting = false
    void connectDaemon(true)
  }

  const disposeIpc = registerDesktopIpc({
    isTrustedSender: (sender: WebContents, frame: WebFrameMain | null) =>
      trustedRenderers.has(sender) && frame === sender.mainFrame,
    isPopoverSender: (sender: WebContents, frame: WebFrameMain | null) =>
      sender === popover.window.webContents && frame === sender.mainFrame,
    state,
    getRpc: () => rpc,
    getDashboardUrl: () => daemon?.baseUrl ?? null,
    retryConnection: () => connectDaemon(true),
    checkForUpdates: () => updater.checkForUpdates(),
    installUpdate: requestUpdateInstall,
    setPopoverHeight: height => popover.setHeight(height),
    setLayoutTheme,
    openAppWindow,
    setDetached: (detached, alwaysOnTop) => popover.setDetached(detached, alwaysOnTop),
    onConfig: config => {
      applyAppearance(config.appearance)
      applyLaunchAtLogin(config.tray.launchAtLogin)
      updatePresentation()
    },
    syncLoginItem,
    // Main paints the strip; acknowledge legacy renderer paints so they stop retrying.
    onTrayStrip: () => true,
  })

  popover.window.on('show', () => {
    if (!popover.window.isMinimized()) state.setTargetVisible(popover.window.webContents, true)
    syncActivationPolicy()
  })
  popover.window.on('hide', () => {
    state.setTargetVisible(popover.window.webContents, false)
    syncActivationPolicy()
  })
  popover.window.on('minimize', () => {
    state.setTargetVisible(popover.window.webContents, false)
  })
  popover.window.on('restore', () => {
    if (popover.window.isVisible()) state.setTargetVisible(popover.window.webContents, true)
  })

  tray.on('click', (_event, bounds) => popover.toggle(bounds))
  tray.on('right-click', () => {
    const current = state.get()
    const connected = rpc !== null && daemon !== null
    const template: MenuItemConstructorOptions[] = [
      {
        label: 'Open Tokmon',
        click: () => {
          if (state.get().layoutTheme === 'deck') popover.show()
          else openAppWindow('overview')
        },
      },
      {
        label: 'Settings…',
        click: () => {
          if (state.get().layoutTheme === 'deck') {
            popover.show()
            navigateWebContents(popover.window.webContents, 'settings')
          } else {
            openAppWindow('settings')
          }
        },
      },
      ...current.error ? [{ label: `Daemon unavailable: ${current.error}`, enabled: false }] : [],
      { label: connected ? 'Reconnect daemon' : 'Retry connection', click: () => void connectDaemon(true) },
      { label: 'Open Dashboard', enabled: connected, click: () => { if (daemon) void shell.openExternal(daemon.baseUrl) } },
      { type: 'separator' },
      current.update.status === 'downloaded'
        ? {
            label: `Restart to Install ${current.update.availableVersion ?? 'Update'}`,
            click: () => { void requestUpdateInstall() },
          }
        : current.update.status === 'restarting'
          ? { label: 'Restarting to Install…', enabled: false }
        : current.update.status === 'checking'
          ? { label: 'Checking for Updates…', enabled: false }
        : current.update.status === 'available'
          ? { label: `Preparing Update${current.update.availableVersion ? ` ${current.update.availableVersion}` : ''}…`, enabled: false }
        : current.update.status === 'downloading'
          ? {
              label: `Downloading Update${current.update.progressPercent === null ? '…' : ` (${Math.round(current.update.progressPercent)}%)`}`,
              enabled: false,
            }
        : current.update.status === 'disabled'
          ? { label: 'Updates Available in Installed App', enabled: false }
        : current.update.status === 'unsupported'
          ? { label: 'Updates Managed by Package Manager', enabled: false }
        : current.update.status === 'error'
          ? { label: 'Update Failed — Check Again', click: () => void updater.checkForUpdates() }
          : { label: 'Check for Updates…', click: () => void updater.checkForUpdates() },
      // The stalled-download message tells users to "choose Download Latest";
      // the popover has that button, the tray path must offer it too.
      ...current.update.status === 'error'
        ? [{ label: 'Download Latest…', click: () => { void shell.openExternal(DESKTOP_DOWNLOAD_URL) } }]
        : [],
      { type: 'separator' },
      { label: 'Quit Tokmon', click: () => app.quit() },
    ]
    tray.popUpContextMenu(Menu.buildFromTemplate(template))
  })

  // Wake-from-sleep leaves the RPC socket half-open: the daemon may also have
  // been retired/updated while suspended. Redial immediately instead of waiting
  // for the 90s stale-snapshot watchdog to notice.
  const onResume = () => {
    if (closing) return
    if (rpc) rpc.reconnectNow()
    else void connectDaemon(true)
  }
  powerMonitor.on('resume', onResume)
  if (process.platform === 'darwin') powerMonitor.on('unlock-screen', onResume)

  // A crashed/killed renderer leaves an empty popover and a stale tray strip
  // with no path back. Reload once per crash; repeated crashes surface in logs.
  popover.window.webContents.on('render-process-gone', (_event, details) => {
    if (closing || details.reason === 'clean-exit') return
    console.error('[tokmon] renderer process gone', details.reason)
    popover.window.webContents.reload()
  })

  if (process.env.TOKMON_DESKTOP_SHOW_ON_START === '1') popover.show()
  void connectDaemon()

  const screenshotPath = process.env.TOKMON_DESKTOP_SCREENSHOT_PATH
  if (screenshotPath) {
    const capture = () => {
      setTimeout(() => {
        void popover.window.webContents.executeJavaScript('document.fonts.ready.then(() => new Promise(requestAnimationFrame))')
          .then(() => popover.window.capturePage())
          .then(image => writeFile(screenshotPath, image.toPNG()))
          .catch(error => console.error('[tokmon] screenshot capture failed', error))
      }, 5_000)
    }
    if (popover.window.webContents.isLoading()) popover.window.webContents.once('did-finish-load', capture)
    else capture()
  }

  // Electron's default window-all-closed behavior quits the app on
  // Windows/Linux. The popover normally hides instead of closing, but a
  // destroyed window (crash, display teardown) must not take the tray with it.
  app.on('window-all-closed', () => {})

  app.on('second-instance', () => {
    if (state.get().layoutTheme === 'deck') popover.show()
    else openAppWindow('overview')
  })
  app.on('activate', () => {
    if (state.get().layoutTheme === 'deck') popover.show()
    else openAppWindow('overview')
  })
  app.on('before-quit', event => {
    if (nativeUpdateQuitAllowed) return
    event.preventDefault()
    if (closing) return
    closing = true
    ;(globalThis as { __tokmonQuitting?: boolean }).__tokmonQuitting = true
    clearReconnectTimer()
    if (installQuitTimer) {
      clearTimeout(installQuitTimer)
      installQuitTimer = null
    }
    void closeDaemonSession().finally(() => {
      if (updater.state.status === 'restarting') nativeUpdateQuitAllowed = true
      const outcome = updater.completeQuit(() => app.exit(0))
      if (outcome === 'install') {
        installHandoffTimer = setTimeout(() => {
          installHandoffTimer = null
          updater.failInstallHandoff('Tokmon could not hand off to the installer within 2 minutes. Choose Check for Updates to retry.')
        }, UPDATE_INSTALL_HANDOFF_TIMEOUT_MS)
        installHandoffTimer.unref?.()
        return
      }
      nativeUpdateQuitAllowed = false
      if (outcome === 'error') recoverInstallFailure()
    })
  })
  app.on('will-quit', () => {
    trayRef = null
    clearInstallTimers()
    nativeTheme.removeListener('updated', onNativeThemeUpdated)
    screen.removeListener('display-metrics-changed', onDisplayMetricsChanged)
    screen.removeListener('display-added', onDisplayTopologyChanged)
    screen.removeListener('display-removed', onDisplayTopologyChanged)
    disposeIpc()
    updater.stop()
  })
}

if (ownsInstanceLock) {
  void bootstrap().catch(error => {
    // Native-shell failures are exceptional; daemon acquisition is handled
    // inside bootstrap and never reaches this path. A shell that failed before
    // its Tray exists has no UI at all — exiting beats an invisible process
    // the user can only find in a process manager.
    console.error('[tokmon] desktop shell startup failed', error)
    app.exit(1)
  })
}
