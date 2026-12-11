import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  setDetectedAccountExcluded,
  type Config,
  type WebAccount,
  type WebSnapshot,
} from '../../web/contract'
import {
  DESKTOP_WINDOW_ROUTES,
  type DashboardPath,
  type DesktopLayoutTheme,
  type DesktopState,
  type DesktopUpdateState,
  type DesktopWindowRoute,
} from '../shared/desktop-contract'
import { accountIdentity, matchesPrivacyShortcut } from './privacy'
import { MAX_PINS, readProviderPins, resolveProviderPins, togglePin } from './presentation'
import { ColdState, UpdateReady } from './desktop-chrome'
import { OptimisticConfigUpdates } from './config-updates'
import { applyDesktopTheme } from './theme'
import { releasePopoverFocus } from './popover-focus'
import type { DesktopSurfaceProps } from './theme-props'

// A window only ever shows one theme, so each loads as its own chunk. It also
// keeps this module importable under plain Node (the pin tests import it): the
// themes pull in CSS, which only the bundler understands.
const CommandDeckView = lazy(() => import('./theme-deck').then(module => ({ default: module.CommandDeckView })))
const MacGlancePopover = lazy(() => import('./theme-mac').then(module => ({ default: module.MacGlancePopover })))
const MacAppWindow = lazy(() => import('./theme-mac').then(module => ({ default: module.MacAppWindow })))
const TopBarGlancePopover = lazy(() => import('./theme-topbar').then(module => ({ default: module.TopBarGlancePopover })))
const TopBarAppWindow = lazy(() => import('./theme-topbar').then(module => ({ default: module.TopBarAppWindow })))

function Toast({ message }: { message: string }) {
  return <div className="toast" role="status">{message}</div>
}

function accountHome(account: WebAccount): string {
  return account.homeDir?.trim() || '~'
}

/** Apply optimistic account policy to a lagging snapshot while the daemon reconciles. */
export function snapshotWithAccountPolicy(snapshot: WebSnapshot, config: Config): WebSnapshot {
  const configured = (account: WebAccount) => config.accounts.find(candidate =>
    candidate.id === account.id
      || (candidate.providerId === account.providerId && (candidate.homeDir.trim() || '~') === accountHome(account)),
  )
  const included = (account: WebAccount) => {
    if (config.disabledProviders.includes(account.providerId)) return false
    // Follows its CLIProxy accounts, not detection settings or exclusions.
    if (account.usageOnly) return true
    const manual = configured(account)
    if (account.source === 'configured' || (account.source === undefined && manual)) {
      return manual?.enabled !== false
    }
    if (!config.accountDetection.enabled
      || config.accountDetection.disabledProviders.includes(account.providerId)) return false
    return !config.accountDetection.excludedAccounts.some(ref =>
      ref.providerId === account.providerId && ref.homeDir === accountHome(account),
    )
  }
  const accounts = snapshot.accounts.filter(included)
  if (accounts.length === snapshot.accounts.length) return snapshot
  const count = (values: readonly WebAccount[], providerId: string) =>
    values.filter(account => account.providerId === providerId).length
  return {
    ...snapshot,
    accounts,
    providers: snapshot.providers.map(provider =>
      count(accounts, provider.id) === count(snapshot.accounts, provider.id)
        ? provider
        : { ...provider, headroom: undefined }),
  }
}

export function pinProviderFromCard(
  pins: readonly string[],
  providerId: string,
  replaceLast = false,
): { pins: string[]; rejected: boolean; replaced: boolean } {
  if (replaceLast && !pins.includes(providerId) && pins.length >= MAX_PINS) {
    return { pins: [...pins.slice(0, MAX_PINS - 1), providerId], rejected: false, replaced: true }
  }
  const result = togglePin(pins, providerId)
  return { ...result, replaced: false }
}

/** Keep disabled or temporarily unavailable providers in their saved slots. */
export function pinProviderPreservingStoredPins(
  storedPins: readonly string[],
  effectivePins: readonly string[],
  providerId: string,
  replaceLast = false,
): { pins: string[]; rejected: boolean; replaced: boolean } {
  const uniqueStored = [...new Set(storedPins.filter(Boolean))].slice(0, MAX_PINS)
  return pinProviderFromCard(uniqueStored.length > 0 ? uniqueStored : effectivePins, providerId, replaceLast)
}

/** Which native window this renderer is in, and the route it was opened on. */
function readLaunch(): { isAppWindow: boolean; route: DesktopWindowRoute } {
  const params = new URLSearchParams(window.location.search)
  const requested = params.get('route') as DesktopWindowRoute | null
  return {
    isAppWindow: params.get('surface') === 'window',
    route: requested && DESKTOP_WINDOW_ROUTES.includes(requested) ? requested : 'overview',
  }
}

const overflowsY = new WeakMap<Element, boolean>()

/**
 * Scroll regions a theme keeps inside its popover. A theme capped at the window
 * height hides its overflow in one of these, so the content box alone would
 * under-report the height the popover wants.
 */
function scrollRegions(root: HTMLElement): HTMLElement[] {
  const regions: HTMLElement[] = []
  for (const element of root.querySelectorAll<HTMLElement>('*')) {
    let scrolls = overflowsY.get(element)
    if (scrolls === undefined) {
      const overflow = element.tagName === 'TEXTAREA' || element.tagName === 'SELECT'
        ? 'visible'
        : getComputedStyle(element).overflowY
      scrolls = overflow === 'auto' || overflow === 'scroll'
      overflowsY.set(element, scrolls)
    }
    if (scrolls) regions.push(element)
  }
  return regions
}

const UPDATE_DISABLED: DesktopUpdateState = { status: 'disabled', availableVersion: null, progressPercent: null, error: null }
const SAVE_FAILED = 'Couldn’t save desktop settings. Try again.'
const noop = () => {}

// ── App ──────────────────────────────────────────────────────────────────────
export function App() {
  const [{ isAppWindow, route: launchRoute }] = useState(readLaunch)
  const [state, setState] = useState<DesktopState | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [toast, setToast] = useState<string | null>(null)
  const [route, setRoute] = useState<DesktopWindowRoute>(launchRoute)
  const frame = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastPopoverHeight = useRef<number | null>(null)
  const configQueue = useRef<Promise<void>>(Promise.resolve())
  const configUpdates = useRef(new OptimisticConfigUpdates())
  const wakeClock = useRef<() => void>(noop)
  const remeasure = useRef<() => void>(noop)

  // Coarse clock: reset/updated copy stays calm and reduced-motion friendly. It
  // stops while the surface is hidden, and catches up the moment it shows again.
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined
    const tick = () => setNow(Date.now())
    const pause = () => { clearInterval(interval); interval = undefined }
    const resume = () => {
      tick()
      interval ??= setInterval(tick, 20_000)
    }
    const wake = () => { if (!document.hidden) resume() }
    const onVisibility = () => { if (document.hidden) pause(); else resume() }
    wakeClock.current = wake
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('focus', wake)
    // Only the popover is hidden natively; the app window reports visibility itself.
    const unsubscribe = isAppWindow ? noop : window.tokmon.subscribePopoverHidden(pause)
    wake()
    return () => {
      pause()
      wakeClock.current = noop
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', wake)
      unsubscribe()
    }
  }, [isAppWindow])

  useEffect(() => {
    let live = true
    const updates = configUpdates.current
    // Main only pushes while the surface is open, so a push also means "visible".
    const show = (next: DesktopState | null) => {
      if (!live || !next) return
      setState(next)
      wakeClock.current()
    }
    // A patch that lands before the first full state is held and replayed once the
    // getState() reply below arrives, if main sequenced it after that reply.
    const unsubscribe = window.tokmon.subscribePatch
      ? window.tokmon.subscribePatch(patch => show(updates.applyPatch(patch)))
      : window.tokmon.subscribe(next => show(updates.accept(next)))
    void window.tokmon.getState().then(next => show(updates.accept(next)))
    return () => { live = false; unsubscribe() }
  }, [])

  // Tray and popover actions ("Open Tokmon", "Settings…") land the app window on a route.
  useEffect(() => window.tokmon.subscribeNavigate?.(nextRoute => {
    setRoute(nextRoute)
    wakeClock.current()
  }), [])

  // A hidden popover reopens on its first view, with no control holding focus.
  useEffect(() => {
    if (isAppWindow) return
    return window.tokmon.subscribePopoverHidden(() => {
      releasePopoverFocus(document.activeElement)
      setRoute('overview')
    })
  }, [isAppWindow])

  // The docked popover is as tall as its content, so one ResizeObserver sizes the
  // native window. The app window and a detached deck fill their own frame and
  // never ask for a height.
  const measuresPopover = !isAppWindow && !state?.popoverDetached
  useLayoutEffect(() => {
    const shell = frame.current
    const node = content.current
    if (!measuresPopover || !shell || !node) return
    const viewport = node.parentElement ?? shell
    let animationFrame = 0
    const observed = new Set<Element>([node])
    const measure = () => {
      animationFrame = 0
      // Natural height: the content box, plus what its scroll regions hide, plus
      // shell chrome outside the scroll viewport (the update banner). Regions can
      // sit side by side, so the largest overflow counts, never the sum: growing
      // by it cannot overshoot, and stacked regions settle on the next pass.
      let hidden = 0
      const current = new Set<Element>([node])
      for (const region of scrollRegions(node)) {
        hidden = Math.max(hidden, region.scrollHeight - region.clientHeight)
        for (const child of region.children) current.add(child)
      }
      for (const element of observed) {
        if (current.has(element)) continue
        observer.unobserve(element)
        observed.delete(element)
      }
      for (const element of current) {
        if (observed.has(element)) continue
        observer.observe(element)
        observed.add(element)
      }
      const chrome = shell.offsetHeight - viewport.offsetHeight
      const height = Math.ceil(node.getBoundingClientRect().height + hidden + chrome)
      if (height !== lastPopoverHeight.current) {
        lastPopoverHeight.current = height
        void window.tokmon.setPopoverHeight(height)
      }
    }
    const schedule = () => { if (animationFrame === 0) animationFrame = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(schedule)
    observer.observe(node)
    // A theme can add rows inside its own scroll region without resizing anything
    // observed; that only follows input, so input asks for one more measure.
    shell.addEventListener('click', schedule)
    shell.addEventListener('keyup', schedule)
    remeasure.current = schedule
    schedule()
    return () => {
      cancelAnimationFrame(animationFrame)
      observer.disconnect()
      shell.removeEventListener('click', schedule)
      shell.removeEventListener('keyup', schedule)
      remeasure.current = noop
      lastPopoverHeight.current = null
    }
  }, [measuresPopover])

  // Themes and the update banner mount and unmount with React state, so asking
  // again after each commit replaces a subtree MutationObserver.
  useLayoutEffect(() => { remeasure.current() })

  const snapshot = state?.snapshot ?? null
  const config = state?.config ?? null
  const effectiveSnapshot = useMemo(
    () => snapshot && config ? snapshotWithAccountPolicy(snapshot, config) : snapshot,
    [snapshot, config],
  )

  // Apply the shared palette before layout effects measure the popover. Theme
  // changes are an immediate root-level token swap, not a subtree observation
  // or animated repaint, so Auto follows the OS without disclosure lag.
  useLayoutEffect(() => {
    if (!config) return
    applyDesktopTheme(document.documentElement, config.appearance, state?.systemMode ?? 'dark')
  }, [config?.appearance, state?.systemMode])

  const pins = useMemo(
    () => (config && effectiveSnapshot ? resolveProviderPins(config, effectiveSnapshot) : []),
    [config, effectiveSnapshot],
  )
  const storedPins = useMemo(() => {
    if (!config) return pins
    const explicit = readProviderPins(config)
    return explicit.length > 0 ? [...new Set(explicit)].slice(0, MAX_PINS) : pins
  }, [config, pins])

  const flashToast = useCallback((message: string) => {
    setToast(message)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2200)
  }, [])
  useEffect(() => () => clearTimeout(toastTimer.current), [])

  const updateConfig = useCallback((mutate: (config: Config) => Config) => {
    const updates = configUpdates.current
    const enqueued = updates.enqueue(mutate)
    if (enqueued.state) setState(enqueued.state)
    const operation = configQueue.current.then(async () => {
      // The held state is the base for every save. Only a write issued before the
      // first state has arrived needs to fetch one.
      if (!updates.getAuthoritative()?.config) updates.accept(await window.tokmon.getState())
      let attempt = updates.beginFromAuthoritative(enqueued.id)
      setState(attempt.state)
      let result = await window.tokmon.setConfig(attempt.config, attempt.expectedRevision)
      if (!result.ok) {
        // Something else saved first. Replay this change once on the config it reported.
        attempt = updates.beginFromAuthoritative(enqueued.id, result.conflict)
        setState(attempt.state)
        result = await window.tokmon.setConfig(attempt.config, attempt.expectedRevision)
      }
      if (result.ok) {
        setState(updates.completeConfig(enqueued.id, result.config, result.configRevision))
        return
      }
      const reconciled = updates.failConfig(enqueued.id, result.conflict.config, result.conflict.configRevision)
      if (reconciled) setState(reconciled)
      flashToast(SAVE_FAILED)
    }).catch(() => {
      // Roll back an optimistic paint to the last daemon-confirmed state.
      const reconciled = updates.failConfig(enqueued.id)
      if (reconciled) setState(reconciled)
      flashToast(SAVE_FAILED)
    })
    configQueue.current = operation
    return enqueued.state?.config ?? null
  }, [flashToast])

  const patchConfig = useCallback((mutate: (config: Config) => Config) => { void updateConfig(mutate) }, [updateConfig])

  const removeDetectedAccount = useCallback((account: WebAccount) => {
    void updateConfig(next => ({
      ...next,
      activeAccountId: next.activeAccountId === account.id ? null : next.activeAccountId,
      accountDetection: setDetectedAccountExcluded(next.accountDetection, {
        providerId: account.providerId,
        homeDir: accountHome(account),
      }, true),
    }))
    flashToast(`${accountIdentity(account, config?.privacyMode ?? true)} removed from Tokmon. Restore it from the accounts list.`)
  }, [config?.privacyMode, flashToast, updateConfig])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try { await Promise.all([window.tokmon.refresh('summary'), window.tokmon.refresh('billing')]) }
    catch { /* surfaced via connection state */ }
    finally { setNow(Date.now()); setTimeout(() => setRefreshing(false), 600) }
  }, [])
  const onRefresh = useCallback(() => { void refresh() }, [refresh])

  const setLayoutTheme = useCallback((theme: DesktopLayoutTheme) => {
    void window.tokmon.setLayoutTheme(theme).catch(() => flashToast('Couldn’t switch the desktop style. Try again.'))
  }, [flashToast])
  const openAppWindow = useCallback((nextRoute?: DesktopWindowRoute) => {
    // Already in the window: main only needs to focus it, the route changes here.
    if (isAppWindow && nextRoute) setRoute(nextRoute)
    void window.tokmon.openAppWindow(nextRoute).catch(() => flashToast('Couldn’t open the Tokmon window. Try again.'))
  }, [isAppWindow, flashToast])
  const setDetached = useCallback((detached: boolean, alwaysOnTop?: boolean) => {
    void window.tokmon.setDetached(detached, alwaysOnTop).catch(() => flashToast('Couldn’t move the Tokmon window. Try again.'))
  }, [flashToast])
  const openDashboard = useCallback((path?: DashboardPath) => { void window.tokmon.openDashboard(path) }, [])
  const checkForUpdates = useCallback(() => {
    void window.tokmon.checkForUpdates().catch(() => flashToast('Couldn’t check for updates. Try again.'))
  }, [flashToast])
  const installUpdate = useCallback(() => { void window.tokmon.installUpdate() }, [])
  const recheckUpdate = useCallback(() => { void window.tokmon.checkForUpdates() }, [])
  const openDownloadPage = useCallback(() => { void window.tokmon.openDownloadPage() }, [])
  const quit = useCallback(() => { void window.tokmon.quit() }, [])

  const layoutTheme: DesktopLayoutTheme = state?.layoutTheme ?? 'deck'
  const detached = !isAppWindow && (state?.popoverDetached ?? false)
  // Settings live inside the Command Deck and the app window; the Mac and Top Bar
  // glance popovers have no settings of their own and hand off to the window.
  const ownsSettings = isAppWindow || layoutTheme === 'deck'

  // The key listener reads these through a ref so it binds once, not on every patch.
  const live = useRef({ config, route, ownsSettings, detached })
  live.current = { config, route, ownsSettings, detached }

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editable = target?.matches('input, textarea, select, [contenteditable="true"]') === true
      const { config, route, ownsSettings, detached } = live.current
      if (event.key === 'Escape') {
        // A control that handled Escape itself (a menu, a field) keeps it.
        if (event.defaultPrevented || isAppWindow) return
        if (ownsSettings && route !== 'overview') setRoute('overview')
        else if (!detached) window.close()
        return
      }
      if (config && matchesPrivacyShortcut({
        key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey,
        shiftKey: event.shiftKey, repeat: event.repeat, editable,
      }, config.privacyToggleKey)) {
        event.preventDefault()
        const optimistic = updateConfig(next => ({ ...next, privacyMode: !next.privacyMode }))
        const nextPrivacy = optimistic?.privacyMode ?? !config.privacyMode
        flashToast(nextPrivacy ? 'Privacy on — account identities hidden.' : 'Privacy off — account identities shown.')
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault()
        // The same shortcut leaves Settings again wherever Settings is a view here.
        if (ownsSettings) setRoute(current => current === 'settings' ? 'overview' : 'settings')
        else openAppWindow('settings')
        return
      }
      if ((event.metaKey || event.ctrlKey) && (event.key === 'r' || event.key === 'R')) {
        event.preventDefault()
        void refresh()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [isAppWindow, refresh, updateConfig, flashToast, openAppWindow])

  const updateState = state?.update ?? UPDATE_DISABLED

  let surface: React.ReactNode
  if (!state || !snapshot || !effectiveSnapshot || !config) {
    surface = <ColdState state={state} />
  } else {
    const props: DesktopSurfaceProps = {
      state,
      snapshot: effectiveSnapshot,
      // Deliberately also the pre-filter truth: account management must see a
      // removed account as Removed instead of losing the row that restores it.
      rawSnapshot: snapshot,
      config,
      pins,
      storedPins,
      refreshing,
      now,
      route,
      onRouteChange: setRoute,
      onPatchConfig: patchConfig,
      onRefresh,
      onSetLayoutTheme: setLayoutTheme,
      onOpenAppWindow: openAppWindow,
      onSetDetached: setDetached,
      onOpenWebDashboard: openDashboard,
      onCheckForUpdates: checkForUpdates,
      onInstallUpdate: installUpdate,
      onOpenDownloadPage: openDownloadPage,
      onQuit: quit,
      onToast: flashToast,
      onRemoveAccount: removeDetectedAccount,
    }
    const Theme = isAppWindow
      ? (layoutTheme === 'topbar' ? TopBarAppWindow : MacAppWindow)
      : layoutTheme === 'mac' ? MacGlancePopover
        : layoutTheme === 'topbar' ? TopBarGlancePopover
          : CommandDeckView
    // The cold state is already on screen while connecting, so it also covers the
    // moment the theme's chunk takes to load.
    surface = <Suspense fallback={<ColdState state={state} />}><Theme {...props} /></Suspense>
  }

  return (
    <div
      ref={frame} className="desktop-shell"
      data-surface={isAppWindow ? 'window' : 'popover'} data-layout={layoutTheme}
      data-detached={detached || undefined} data-connection={state?.connection ?? 'connecting'}
      role={isAppWindow ? undefined : 'dialog'} aria-label={isAppWindow ? undefined : 'Tokmon usage'}
    >
      <div className="desktop-shell-scroll">
        <div ref={content} className="desktop-shell-content">{surface}</div>
      </div>
      <UpdateReady
        update={updateState}
        currentVersion={state?.appVersion ?? ''}
        onInstall={installUpdate}
        onCheck={recheckUpdate}
        onDownload={openDownloadPage}
      />
      {toast && <Toast message={toast} />}
    </div>
  )
}
