import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  setDetectedAccountExcluded,
  type Config,
  type DesktopHeaderStyle,
  type WebAccount,
  type WebSnapshot,
} from '../../web/contract'
import type { DashboardPath, DesktopLoginItemState, DesktopState, DesktopUpdateState } from '../shared/desktop-contract'
import { accountIdentity, matchesPrivacyShortcut } from './privacy'
import { initialExpandedProviders, writeExpandedProviders } from './disclosure-state'
import {
  groupByProvider,
  MAX_PINS,
  overviewFocusProviders,
  providerOverviewMetrics,
  readProviderPins,
  resolveHeaderStyle,
  resolveProviderPins,
  togglePin,
  type OverviewScope,
} from './presentation'
import { ProviderCard } from './provider-card'
import { ColdState, EmptyState, Footer, UpdateReady } from './desktop-chrome'
import { OverviewHeader } from './overview-header'
import { DesktopSettings, MenuBarSettings, ProvidersSettings, SettingsHub, ThemeSettings } from './desktop-settings'
import { OptimisticConfigUpdates } from './config-updates'
import { applyDesktopTheme } from './theme'
import { releasePopoverFocus } from './popover-focus'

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

export function measuredPopoverHeight(contentHeight: number, chromeHeights: readonly number[]): number {
  return Math.ceil(contentHeight + chromeHeights.reduce((total, height) => total + height, 0))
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

type Surface = 'usage' | 'settings' | 'theme' | 'menubar' | 'providers' | 'desktop'

/**
 * The header layout is a popover-local preference: localStorage is authoritative,
 * so switching always sticks (even against an older daemon whose config has no
 * such field) and never costs a config revision on every click.
 */
export const HEADER_STYLE_KEY = 'tokmon:desktop:header-style'

export function readStoredHeaderStyle(storage: Pick<Storage, 'getItem'>): DesktopHeaderStyle | null {
  try { return resolveHeaderStyle(storage.getItem(HEADER_STYLE_KEY)) } catch { return null }
}

function writeStoredHeaderStyle(storage: Pick<Storage, 'setItem'>, style: DesktopHeaderStyle): void {
  try { storage.setItem(HEADER_STYLE_KEY, style) } catch {}
}

const NO_SCROLL_EDGES = { up: false, down: false }
const UPDATE_DISABLED: DesktopUpdateState = { status: 'disabled', availableVersion: null, progressPercent: null, error: null }
const LOGIN_ITEM_UNKNOWN: DesktopLoginItemState = { status: 'development', enabled: false, error: null }
const SAVE_FAILED = 'Couldn’t save desktop settings. Try again.'
/** Everything whose size decides the popover height or the list's scroll edges. */
const MEASURED = '.sections, .sections-content, .settings-view, .cold, .overview-header, .update-ready, .footer'

// ── App ──────────────────────────────────────────────────────────────────────
export function App() {
  const [state, setState] = useState<DesktopState | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const [toast, setToast] = useState<string | null>(null)
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [surface, setSurface] = useState<Surface>('usage')
  const [scope, setScope] = useState<OverviewScope>('overview')
  const [localHeaderStyle, setLocalHeaderStyle] = useState<DesktopHeaderStyle | null>(
    () => readStoredHeaderStyle(window.localStorage),
  )
  const [hoveredProvider, setHoveredProvider] = useState<string | null>(null)
  const [denyProvider, setDenyProvider] = useState<string | null>(null)
  const [scrollEdges, setScrollEdges] = useState(NO_SCROLL_EDGES)
  const surfaceRef = useRef(surface)
  surfaceRef.current = surface
  /** Set when hiding the popover resets the surface, so no control grabs focus then. */
  const resetOnHide = useRef(false)
  const frame = useRef<HTMLDivElement>(null)
  const sections = useRef<HTMLDivElement>(null)
  const scrollAnchor = useRef<{ providerId: string; top: number } | null>(null)
  const revealProvider = useRef<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const denyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const lastPopoverHeight = useRef<number | null>(null)
  const seeded = useRef(false)
  const configQueue = useRef<Promise<void>>(Promise.resolve())
  const configUpdates = useRef(new OptimisticConfigUpdates())
  const wakeClock = useRef<() => void>(() => {})
  const syncMeasured = useRef<() => void>(() => {})

  // Coarse clock: reset/updated copy stays calm and reduced-motion friendly. It
  // stops while the popover is closed, and catches up the moment it reopens.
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
    const unsubscribe = window.tokmon.subscribePopoverHidden(pause)
    wake()
    return () => {
      pause()
      wakeClock.current = () => {}
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('focus', wake)
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    let live = true
    const updates = configUpdates.current
    // Main only pushes while the popover is open, so a push also means "visible".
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

  useEffect(() => window.tokmon.subscribePopoverHidden(() => {
    releasePopoverFocus(document.activeElement)
    if (surfaceRef.current !== 'usage') resetOnHide.current = true
    setSurface('usage')
    setHoveredProvider(null)
    setScrollEdges(NO_SCROLL_EDGES)
  }), [])

  const updateScrollEdges = useCallback(() => {
    const element = sections.current
    const next = element
      ? { up: element.scrollTop > 1, down: element.scrollTop + element.clientHeight < element.scrollHeight - 1 }
      : NO_SCROLL_EDGES
    setScrollEdges(current => current.up === next.up && current.down === next.down ? current : next)
  }, [])

  // One ResizeObserver sizes the native window and firms the list's scroll edges.
  // It watches the content wrapper and the chrome around it, so text ticking over
  // inside a row costs nothing unless a box actually changes size.
  useLayoutEffect(() => {
    const root = frame.current
    if (!root) return
    let animationFrame = 0
    const observed = new Set<Element>()
    const measure = () => {
      animationFrame = 0
      // The scroller's own scrollHeight is the content's natural height. Settings
      // pages hide the footer, so chrome is only what is on screen with them.
      const content = root.querySelector<HTMLElement>('.sections, .settings-view, .cold')
      const chrome = root.querySelectorAll<HTMLElement>('.overview-header, .update-ready, .footer')
      const bottomChrome = [...root.querySelectorAll<HTMLElement>('.update-ready, .footer')]
        .reduce((total, element) => total + element.offsetHeight, 0)
      root.style.setProperty('--chrome-bottom', `${bottomChrome}px`)
      const height = content
        ? measuredPopoverHeight(content.scrollHeight, [...chrome].map(element => element.offsetHeight))
        : Math.ceil(root.scrollHeight)
      if (height !== lastPopoverHeight.current) {
        lastPopoverHeight.current = height
        void window.tokmon.setPopoverHeight(height)
      }
      updateScrollEdges()
    }
    const schedule = () => { if (animationFrame === 0) animationFrame = requestAnimationFrame(measure) }
    const observer = new ResizeObserver(schedule)
    const sync = () => {
      const current = new Set(root.querySelectorAll(MEASURED))
      let changed = false
      for (const element of observed) {
        if (current.has(element)) continue
        observer.unobserve(element)
        observed.delete(element)
        changed = true
      }
      for (const element of current) {
        if (observed.has(element)) continue
        observer.observe(element)
        observed.add(element)
        changed = true
      }
      // Observing reports a new box by itself; a removed one needs the nudge.
      if (changed) schedule()
    }
    syncMeasured.current = sync
    sync()
    return () => {
      cancelAnimationFrame(animationFrame)
      observer.disconnect()
      syncMeasured.current = () => {}
    }
  }, [updateScrollEdges])

  // Surfaces and banners mount and unmount with React state, so re-reading the
  // measured set after each commit replaces a subtree MutationObserver.
  useLayoutEffect(() => { syncMeasured.current() })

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

  const groups = useMemo(() => (effectiveSnapshot ? groupByProvider(effectiveSnapshot) : []), [effectiveSnapshot])
  const pins = useMemo(
    () => (config && effectiveSnapshot ? resolveProviderPins(config, effectiveSnapshot) : []),
    [config, effectiveSnapshot],
  )
  const storedPins = useMemo(() => {
    if (!config) return pins
    const explicit = readProviderPins(config)
    return explicit.length > 0 ? [...new Set(explicit)].slice(0, MAX_PINS) : pins
  }, [config, pins])

  const activeTimeoutMin = config?.tray.activeTimeoutMin ?? 10
  const onUsage = surface === 'usage'
  const overview = useMemo(
    () => onUsage && effectiveSnapshot
      ? providerOverviewMetrics(groups, effectiveSnapshot, { tray: { activeTimeoutMin } }, now)
      : null,
    [onUsage, groups, effectiveSnapshot, activeTimeoutMin, now],
  )
  const focusProviders = useMemo(() => overview ? overviewFocusProviders(overview.providers, pins) : [], [overview, pins])
  const headroomByProvider = useMemo(
    () => new Map((effectiveSnapshot?.providers ?? []).map(provider => [provider.id as string, provider.headroom])),
    [effectiveSnapshot],
  )
  const headerStyle: DesktopHeaderStyle = localHeaderStyle ?? resolveHeaderStyle(config?.desktop?.headerStyle) ?? 'minimal'

  // Seed local storage once from the daemon config, like expandedProviders, so an
  // upgrade keeps the layout the user already picked.
  useEffect(() => {
    if (localHeaderStyle !== null || !config) return
    const seed = resolveHeaderStyle(config.desktop?.headerStyle) ?? 'minimal'
    writeStoredHeaderStyle(window.localStorage, seed)
    setLocalHeaderStyle(seed)
  }, [localHeaderStyle, config])
  // Row hover only feeds the radial header; other layouts skip the re-render.
  const tracksHover = useRef(false)
  tracksHover.current = headerStyle === 'radial'

  const flashToast = useCallback((message: string) => {
    setToast(message)
    clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2200)
  }, [])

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

  // Accordion disclosure is local UI state. The daemon field is read only as a
  // one-time compatibility seed for users upgrading from older desktop builds.
  useEffect(() => {
    if (seeded.current || !config || !snapshot || groups.length === 0) return
    seeded.current = true
    const providerIds = new Set(groups.map(group => group.providerId))
    const initial = initialExpandedProviders(
      window.localStorage,
      providerIds,
      config.desktop?.expandedProviders ?? [],
      groups.length === 1 ? groups[0]!.providerId : null,
    )
    setExpanded(new Set(initial))
    try { writeExpandedProviders(window.localStorage, initial, providerIds) } catch {}
  }, [config, snapshot, groups])

  const persistExpansion = useCallback((next: Set<string>) => {
    const known = new Set(groups.map(group => group.providerId))
    const ids = [...next].filter(id => known.has(id))
    try { writeExpandedProviders(window.localStorage, ids, known) } catch {}
  }, [groups])

  useEffect(() => () => {
    clearTimeout(toastTimer.current)
    clearTimeout(denyTimer.current)
  }, [])

  const toggleExpanded = useCallback((providerId: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(providerId)) next.delete(providerId)
      else next.add(providerId)
      persistExpansion(next)
      return next
    })
  }, [persistExpansion])

  const onToggleProvider = useCallback((providerId: string) => {
    const header = document.getElementById(`provider-header-${providerId}`)
    if (header) scrollAnchor.current = { providerId, top: header.getBoundingClientRect().top }
    toggleExpanded(providerId)
  }, [toggleExpanded])

  // From a header ring tile: the row may be off screen, so bring it into view
  // instead of holding the clicked position still.
  const onToggleFromHeader = useCallback((providerId: string) => {
    revealProvider.current = providerId
    toggleExpanded(providerId)
  }, [toggleExpanded])

  // From a radial arc: "show details" only ever opens, so a second click on an
  // already-open row reveals it again instead of collapsing it.
  const onOpenProvider = useCallback((providerId: string) => {
    revealProvider.current = providerId
    setExpanded(prev => {
      if (prev.has(providerId)) return new Set(prev)
      const next = new Set(prev).add(providerId)
      persistExpansion(next)
      return next
    })
  }, [persistExpansion])

  const onHoverProvider = useCallback((providerId: string | null) => {
    if (tracksHover.current) setHoveredProvider(providerId)
  }, [])

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current
    const element = sections.current
    if (anchor && element) {
      const header = document.getElementById(`provider-header-${anchor.providerId}`)
      if (header) element.scrollTop += header.getBoundingClientRect().top - anchor.top
    }
    scrollAnchor.current = null
    if (revealProvider.current) {
      document.getElementById(`provider-header-${revealProvider.current}`)
        ?.closest('.provider')?.scrollIntoView({ block: 'nearest' })
      revealProvider.current = null
    }
    updateScrollEdges()
  }, [expanded, updateScrollEdges])

  const onPinProvider = useCallback((providerId: string, replaceLast = false) => {
    const result = pinProviderPreservingStoredPins(storedPins, pins, providerId, replaceLast)
    if (result.replaced) {
      void updateConfig(next => ({
        ...next,
        tray: { ...next.tray, pinnedProviders: result.pins, pins: [], pinnedAccount: null },
      }))
      const name = groups.find(group => group.providerId === providerId)?.name ?? providerId
      flashToast(`${name} replaced menu bar position ${MAX_PINS}.`)
      return
    }
    if (result.rejected) {
      flashToast(`Up to ${MAX_PINS} providers. Option-click to replace position ${MAX_PINS}.`)
      setDenyProvider(providerId)
      clearTimeout(denyTimer.current)
      denyTimer.current = setTimeout(() => setDenyProvider(null), 360)
      return
    }
    void updateConfig(next => ({
      ...next,
      tray: { ...next.tray, pinnedProviders: result.pins, pins: [], pinnedAccount: null },
    }))
  }, [storedPins, pins, groups, flashToast, updateConfig])

  const removeDetectedAccount = useCallback((account: WebAccount) => {
    void updateConfig(next => ({
      ...next,
      activeAccountId: next.activeAccountId === account.id ? null : next.activeAccountId,
      accountDetection: setDetectedAccountExcluded(next.accountDetection, {
        providerId: account.providerId,
        homeDir: accountHome(account),
      }, true),
    }))
    flashToast(`${accountIdentity(account, config?.privacyMode ?? true)} removed from Tokmon. Restore it in Providers & Accounts.`)
  }, [config?.privacyMode, flashToast, updateConfig])

  const onArrow = useCallback((providerId: string, direction: 'up' | 'down') => {
    const root = frame.current
    if (!root) return
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('.provider-disclosure'))
    const index = buttons.findIndex(button => button.id === `provider-header-${providerId}`)
    if (index === -1) return
    const target = buttons[direction === 'down' ? index + 1 : index - 1]
    target?.focus()
  }, [])

  const refresh = useCallback(async () => {
    setRefreshing(true)
    try { await Promise.all([window.tokmon.refresh('summary'), window.tokmon.refresh('billing')]) }
    catch { /* surfaced via connection state */ }
    finally { setNow(Date.now()); setTimeout(() => setRefreshing(false), 600) }
  }, [])
  const onRefresh = useCallback(() => { void refresh() }, [refresh])

  const onHeaderStyleChange = useCallback((style: DesktopHeaderStyle) => {
    setLocalHeaderStyle(style)
    writeStoredHeaderStyle(window.localStorage, style)
  }, [])

  // The listener reads these through refs so it binds once, not on every config patch.
  const configRef = useRef(config)
  configRef.current = config

  // Keyboard focus follows the surface: into the page's back button when Settings
  // opens, and back to the gear when returning to Usage. The first mount is skipped
  // so opening the popover never steals focus.
  const previousSurface = useRef<Surface | null>(null)
  useLayoutEffect(() => {
    const previous = previousSurface.current
    previousSurface.current = surface
    const hidden = resetOnHide.current
    resetOnHide.current = false
    if (previous === null || previous === surface || hidden) return
    const root = frame.current
    if (!root) return
    const target = surface === 'usage'
      ? root.querySelector<HTMLElement>('.footer-settings')
      : root.querySelector<HTMLElement>('.settings-back')
    target?.focus({ preventScroll: true })
  }, [surface])

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editable = target?.matches('input, textarea, select, [contenteditable="true"]') === true
      const surface = surfaceRef.current
      const config = configRef.current
      if (event.key === 'Escape') {
        if (surface === 'theme' || surface === 'menubar' || surface === 'providers' || surface === 'desktop') setSurface('settings')
        else if (surface === 'settings') setSurface('usage')
        else window.close()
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
        // The same shortcut leaves Settings again, from the hub or any page in it.
        event.preventDefault(); setSurface(current => current === 'usage' ? 'settings' : 'usage'); return
      }
      if ((event.metaKey || event.ctrlKey) && (event.key === 'r' || event.key === 'R')) {
        event.preventDefault()
        void refresh()
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [refresh, updateConfig, flashToast])

  const openDashboard = useCallback((path?: DashboardPath) => { void window.tokmon.openDashboard(path) }, [])
  const openDashboardHome = useCallback(() => openDashboard(), [openDashboard])
  const openSettingsDashboard = useCallback(() => openDashboard('/settings'), [openDashboard])
  const openAccountsDashboard = useCallback(() => openDashboard('/settings/accounts'), [openDashboard])

  const checkForUpdates = useCallback(() => {
    void window.tokmon.checkForUpdates().catch(() => flashToast('Couldn’t check for updates. Try again.'))
  }, [flashToast])
  const installUpdate = useCallback(() => { void window.tokmon.installUpdate() }, [])
  const recheckUpdate = useCallback(() => { void window.tokmon.checkForUpdates() }, [])
  const openDownloadPage = useCallback(() => { void window.tokmon.openDownloadPage() }, [])
  const quit = useCallback(() => { void window.tokmon.quit() }, [])

  const showUsage = useCallback(() => setSurface('usage'), [])
  const showSettings = useCallback(() => setSurface('settings'), [])
  const showTheme = useCallback(() => setSurface('theme'), [])
  const showMenuBar = useCallback(() => setSurface('menubar'), [])
  const showProviders = useCallback(() => setSurface('providers'), [])
  const showDesktop = useCallback(() => setSurface('desktop'), [])

  const ready = effectiveSnapshot && config
  const hasAccounts = (effectiveSnapshot?.accounts.length ?? 0) > 0
  const displayWidthPt = state?.displayWidthPt ?? window.screen?.availWidth ?? 1440
  const updateState = state?.update ?? UPDATE_DISABLED
  const systemMode = state?.systemMode ?? 'dark'
  const showOverview = Boolean(ready && onUsage && hasAccounts && overview)
  const cardScope: OverviewScope = headerStyle === 'scoped' ? scope : 'overview'
  const highlighted = headerStyle === 'radial' ? hoveredProvider : null

  return (
    <main
      ref={frame} className={`popover connection-${state?.connection ?? 'connecting'}`}
      data-can-scroll-up={scrollEdges.up} data-can-scroll-down={scrollEdges.down}
      role="dialog" aria-label="Tokmon usage"
    >
      {showOverview && (
        <OverviewHeader
          headerStyle={headerStyle} overview={overview!} focus={focusProviders} scope={scope}
          generatedAt={effectiveSnapshot!.generatedAt} refreshing={refreshing} now={now}
          hoveredProviderId={highlighted} expandedIds={expanded}
          onScopeChange={setScope} onHeaderStyleChange={onHeaderStyleChange} onRefresh={onRefresh}
          onOpenProvider={onOpenProvider} onToggleProvider={onToggleFromHeader} onHoverProvider={onHoverProvider}
        />
      )}
      {!ready
        ? <ColdState state={state} />
        : surface === 'settings'
          ? <SettingsHub
              config={config} onBack={showUsage}
              onTheme={showTheme} onMenuBar={showMenuBar}
              onProviders={showProviders} onDesktop={showDesktop}
              onQuit={quit} onDashboard={openSettingsDashboard}
            />
        : surface === 'theme'
          ? <ThemeSettings config={config} systemMode={systemMode} onPatch={patchConfig} onBack={showSettings} onDashboard={openSettingsDashboard} />
        : surface === 'menubar'
          ? <MenuBarSettings
              config={config} snapshot={effectiveSnapshot} pins={pins} platform={state?.platform ?? ''}
              displayWidthPt={displayWidthPt}
              onPatch={patchConfig} onBack={showSettings}
              onToast={flashToast}
            />
        : surface === 'desktop'
          ? <DesktopSettings
              config={config}
              headerStyle={headerStyle}
              onHeaderStyleChange={onHeaderStyleChange}
              update={updateState}
              loginItem={state?.loginItem ?? LOGIN_ITEM_UNKNOWN}
              appVersion={state?.appVersion ?? ''}
              daemon={state?.daemon ?? null}
              onPatch={patchConfig}
              onBack={showSettings}
              onCheckUpdates={checkForUpdates}
            />
        : surface === 'providers'
          // Deliberately the raw snapshot, not effectiveSnapshot: this panel must
          // see pre-filter truth so a removed account renders as Removed instead
          // of vanishing from the list that manages it. Non-null is safe under !ready.
          ? <ProvidersSettings config={config} snapshot={snapshot!} onPatch={patchConfig} onBack={showSettings} onDashboard={openAccountsDashboard} />
        : !hasAccounts || !overview
          ? <EmptyState onDashboard={openAccountsDashboard} />
          : (
            <div
              ref={sections} className="sections" onScroll={updateScrollEdges}
              data-can-scroll-up={scrollEdges.up} data-can-scroll-down={scrollEdges.down}
            >
              <div className="sections-content">
                {groups.map((group, index) => {
                  const pinIndex = pins.indexOf(group.providerId)
                  return (
                    <ProviderCard
                      key={group.providerId} group={group} metric={overview.providers[index]!}
                      headroom={headroomByProvider.get(group.providerId)}
                      billingIntervalMs={effectiveSnapshot.billingIntervalMs} intervalMs={effectiveSnapshot.intervalMs}
                      activeTimeoutMin={activeTimeoutMin} graphRangeDays={config.desktop.graphRangeDays}
                      privacy={config.privacyMode} scope={cardScope}
                      pinned={pinIndex >= 0} pinPosition={pinIndex >= 0 ? pinIndex + 1 : null}
                      pinCount={pins.length}
                      hiddenPinCount={Math.max(0, storedPins.length - pins.length)}
                      expanded={expanded.has(group.providerId)}
                      deny={denyProvider === group.providerId} refreshing={refreshing}
                      highlighted={highlighted === group.providerId} now={now}
                      onToggle={onToggleProvider} onPin={onPinProvider} onArrow={onArrow}
                      onHover={onHoverProvider} onRemoveAccount={removeDetectedAccount}
                    />
                  )
                })}
                {pins.length === 0 && (
                  <p className="pin-hint">Pin up to {MAX_PINS} providers to the menu bar.</p>
                )}
              </div>
            </div>
          )}
      <UpdateReady
        update={updateState}
        currentVersion={state?.appVersion ?? ''}
        onInstall={installUpdate}
        onCheck={recheckUpdate}
        onDownload={openDownloadPage}
      />
      {onUsage && (
        <Footer
          generatedAt={snapshot?.generatedAt ?? null} refreshing={refreshing} now={now}
          showFreshness={!showOverview} daemon={state?.daemon ?? null}
          onRefresh={onRefresh} onSettings={showSettings} onDashboard={openDashboardHome}
        />
      )}
      {toast && <Toast message={toast} />}
    </main>
  )
}
