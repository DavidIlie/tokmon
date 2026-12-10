import React from 'react'
import {
  accountProviderOrdinals,
  adjustMenuBarSpacing,
  projectAccountIdentity,
  patchMenuBarPresentation,
  resetMenuBarPresentation,
  setMenuBarElementVisibility,
  setMenuBarValue,
  MENU_BAR_SPACING_MAX_PT,
  PROVIDER_META,
  PROVIDER_ORDER,
  DESKTOP_GRAPH_RANGES,
  getTrackedAccountRows,
  providerDetectionEnabled,
  removedRowCopy,
  setDetectedAccountExcluded,
  setProviderDetectionEnabled,
  setProviderTrackingEnabled,
  type Config,
  type DesktopHeaderStyle,
  type MenuBarDensity,
  type MenuBarElement,
  type MenuBarSpacingField,
  type WebAccount,
  type WebSnapshot,
} from '../../web/contract'
import type { DesktopState, DesktopUpdateState } from '../shared/desktop-contract'
import {
  isBuiltInThemePreset,
  isDarkOnlyThemePreset,
  resolveTheme,
  THEME_PRESET_OPTIONS,
  themePresetOption,
  type AppearanceConfig,
  type ThemePreset,
} from '../../theme'
import { MenuBarStripPreview, menuBarValues } from './tray-strip-painter'
import { menuBarWidthBudget, type MenuBarPlan } from '../shared/menu-bar-plan'
import { daemonDiagnostics, HEADER_STYLE_OPTIONS } from '../shared/presentation'

type PreviewStyle = React.CSSProperties & Record<'--preview-bg' | '--preview-accent' | '--preview-cost' | '--preview-dim', string>
type MenuBarPreviewStyle = React.CSSProperties & Record<'--menubar-native-inset', string>

const MACOS_STATUS_ITEM_INLINE_INSET_PT = 10

function themePreviewStyle(appearance: AppearanceConfig, preset: ThemePreset, systemMode: 'light' | 'dark'): PreviewStyle {
  const tokens = resolveTheme({ ...appearance, preset }, systemMode).tokens
  return {
    '--preview-bg': tokens.panel,
    '--preview-accent': tokens.accent,
    '--preview-cost': tokens.cost,
    '--preview-dim': tokens.textDim,
  }
}

function SettingsRow({ label, hint, stacked = false, children }: {
  label: string
  hint?: string
  /** Label and hint above a full-width control, for controls too wide to share a line. */
  stacked?: boolean
  children: React.ReactNode
}) {
  return (
    <div className={stacked ? 'settings-row settings-row--stacked' : 'settings-row'}>
      <span><b>{label}</b>{hint && <small>{hint}</small>}</span>
      <span className="settings-control">{children}</span>
    </div>
  )
}

function SettingsGroup({ label, children }: { label: string; children: React.ReactNode }) {
  const id = React.useId()
  return (
    <section className="settings-group" aria-labelledby={id}>
      <h3 className="settings-group-label" id={id}>{label}</h3>
      <div className="settings-group-body">{children}</div>
    </section>
  )
}

interface SegmentOption<T extends string | number> {
  value: T
  label: string
  disabled?: boolean
  title?: string
}

/** Radio-group segmented control. `data-label` lets CSS reserve the bold width so
 *  selecting an option never shifts its neighbours. */
function Segmented<T extends string | number>({ label, value, options, onChange, className }: {
  label: string
  value: T
  options: ReadonlyArray<SegmentOption<T>>
  onChange(value: T): void
  className?: string
}) {
  return (
    <span className={className ? `segmented ${className}` : 'segmented'} role="radiogroup" aria-label={label}>
      {options.map(option => {
        const active = option.value === value
        return <button
          key={String(option.value)} type="button" role="radio" aria-checked={active}
          data-active={active} data-label={option.label}
          disabled={option.disabled} aria-disabled={option.disabled || undefined} title={option.title}
          onClick={() => { if (!active) onChange(option.value) }}
        >{option.label}</button>
      })}
    </span>
  )
}

function Toggle({ value, onChange, label, disabled = false, title }: {
  value: boolean
  onChange(value: boolean): void
  label: string
  disabled?: boolean
  title?: string
}) {
  return <button
    type="button" className="toggle" data-on={value} role="switch" aria-checked={value}
    aria-label={label} disabled={disabled} title={title} onClick={() => onChange(!value)}
  ><span /></button>
}

function BackChevron() {
  return (
    <svg className="settings-back-chevron" width="8" height="13" viewBox="0 0 8 13" aria-hidden="true" focusable="false">
      <path d="M6.5 1.5 1.5 6.5l5 5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function ForwardChevron() {
  return (
    <svg width="7" height="12" viewBox="0 0 7 12" aria-hidden="true" focusable="false">
      <path d="m1.5 1.5 4 4.5-4 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SettingsHeader({ title, backLabel, onBack }: { title: string; backLabel: string; onBack(): void }) {
  return (
    <header className="settings-header">
      <button type="button" className="settings-back" aria-label={`Back to ${backLabel}`} onClick={onBack}>
        <BackChevron /><span>{backLabel}</span>
      </button>
      <strong>{title}</strong>
    </header>
  )
}

const noop = () => {}

export const SettingsHub = React.memo(function SettingsHub({ config, onBack, onTheme, onMenuBar, onProviders, onDesktop, onQuit, onDashboard = noop }: {
  config: Config
  onBack(): void
  onTheme(): void
  onMenuBar(): void
  onProviders(): void
  onDesktop(): void
  onQuit(): void
  onDashboard?(): void
}) {
  const preset = themePresetOption(config.appearance.preset).name
  const mode = isDarkOnlyThemePreset(config.appearance.preset)
    ? 'Dark'
    : config.appearance.mode === 'auto' ? 'Auto' : config.appearance.mode === 'light' ? 'Light' : 'Dark'
  const removed = config.accountDetection.excludedAccounts.length
  const providersSummary = [
    config.accountDetection.enabled ? 'Automatic discovery on' : 'Manual accounts only',
    ...(removed > 0 ? [`${removed} removed`] : []),
  ].join(' · ')
  return (
    <section className="settings-view" aria-label="Settings">
      <SettingsHeader title="Settings" backLabel="Usage" onBack={onBack} />
      <nav className="settings-hub" aria-label="Settings sections">
        <button type="button" className="settings-destination" onClick={onTheme}>
          <span className="theme-orbit" style={themePreviewStyle(config.appearance, config.appearance.preset, 'dark')} aria-hidden="true"><i /><i /><i /></span>
          <span><b>Theme</b><small>{preset} · {mode}</small></span>
          <span className="destination-chevron" aria-hidden="true"><ForwardChevron /></span>
        </button>
        <button type="button" className="settings-destination" onClick={onMenuBar}>
          <span className="menubar-glyph" aria-hidden="true"><i /><i /></span>
          <span><b>Menu Bar</b><small>Content, spacing, and compact screens</small></span>
          <span className="destination-chevron" aria-hidden="true"><ForwardChevron /></span>
        </button>
        <button type="button" className="settings-destination" onClick={onProviders}>
          <span className="detection-glyph" aria-hidden="true"><i /><i /></span>
          <span><b>Providers &amp; Accounts</b><small>{providersSummary}</small></span>
          <span className="destination-chevron" aria-hidden="true"><ForwardChevron /></span>
        </button>
        <button type="button" className="settings-destination" onClick={onDesktop}>
          <span className="desktop-glyph" aria-hidden="true"><i /></span>
          <span><b>Desktop App</b><small>Header, privacy, startup, and updates</small></span>
          <span className="destination-chevron" aria-hidden="true"><ForwardChevron /></span>
        </button>
      </nav>
      {/* The popover footer is hidden inside Settings, so the hub carries the two app
          commands. Quit is not a preference: menu-bar apps keep it one click away. */}
      <div className="settings-footer-actions">
        <button type="button" className="settings-footer-dashboard" onClick={onDashboard}>Open Dashboard settings ↗</button>
        <button type="button" className="settings-quit" onClick={onQuit}>Quit Tokmon</button>
      </div>
    </section>
  )
})

const MODES: ReadonlyArray<{ value: AppearanceConfig['mode']; label: string }> = [
  { value: 'auto', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

/**
 * Select a theme preset. Deliberately seeds no `custom` block: repairAppearance
 * materializes one with base 'tokmon', which is what this sheet's preview resolves
 * through and what the dashboard editor writes. Seeding a base from the outgoing
 * preset made the Custom tile paint one palette and then commit another.
 */
export function applyThemePreset(config: Config, preset: ThemePreset): Config {
  return {
    ...config,
    appearance: {
      ...config.appearance,
      preset,
      ...(isDarkOnlyThemePreset(preset) ? { mode: 'dark' as const } : {}),
    },
  }
}

export const ThemeSettings = React.memo(function ThemeSettings({ config, systemMode, onPatch, onBack, onDashboard }: {
  config: Config
  systemMode: 'light' | 'dark'
  onPatch(mutate: (config: Config) => Config): void
  onBack(): void
  onDashboard(): void
}) {
  const appearance = config.appearance
  const darkOnly = isDarkOnlyThemePreset(appearance.preset)
  const shownMode = darkOnly ? 'dark' : appearance.mode
  const selectPreset = (preset: ThemePreset) => onPatch(next => applyThemePreset(next, preset))
  const movePresetFocus = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = THEME_PRESET_OPTIONS.length - 1
    const nextIndex = event.key === 'Home' ? 0
      : event.key === 'End' ? last
      : event.key === 'ArrowLeft' ? Math.max(0, index - 1)
      : event.key === 'ArrowRight' ? Math.min(last, index + 1)
      : event.key === 'ArrowUp' ? Math.max(0, index - 2)
      : event.key === 'ArrowDown' ? Math.min(last, index + 2)
      : null
    if (nextIndex === null || nextIndex === index) return
    event.preventDefault()
    const next = THEME_PRESET_OPTIONS[nextIndex]!
    selectPreset(next.id)
    event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-preset="${next.id}"]`)
      ?.focus()
  }
  return (
    <section className="settings-view" aria-label="Theme settings">
      <SettingsHeader title="Theme" backLabel="Settings" onBack={onBack} />
      <div className="settings-list theme-settings-list">
        <div className="theme-section">
          <div className="theme-section-copy"><b>Appearance</b><small>Auto is using {systemMode === 'light' ? 'Light' : 'Dark'}</small></div>
          <Segmented
            className="theme-mode" label="Appearance mode" value={shownMode}
            options={MODES.map(option => {
              const unavailable = darkOnly && option.value !== 'dark'
              return { ...option, disabled: unavailable, title: unavailable ? 'Phosphor is dark only' : undefined }
            })}
            onChange={mode => onPatch(next => ({ ...next, appearance: { ...next.appearance, mode } }))}
          />
        </div>
        <div className="theme-presets" role="radiogroup" aria-label="Theme preset">
          {THEME_PRESET_OPTIONS.map((option, index) => (
            <button
              key={option.id} type="button" role="radio"
              aria-checked={appearance.preset === option.id}
              data-active={appearance.preset === option.id}
              data-preset={option.id}
              tabIndex={appearance.preset === option.id ? 0 : -1}
              onKeyDown={event => movePresetFocus(event, index)}
              onClick={() => selectPreset(option.id)}
            >
              <span className="theme-preview" style={themePreviewStyle(appearance, option.id, systemMode)} aria-hidden="true"><i /><i /><i /></span>
              <span><b>{option.name}</b><small>{option.hint}</small></span>
              <i className="theme-selected" aria-hidden="true" />
            </button>
          ))}
        </div>
        {darkOnly && <p className="theme-note">Phosphor stays dark so its contrast and terminal character remain intact.</p>}
      </div>
      <button type="button" className="manage-settings" onClick={onDashboard}>
        {isBuiltInThemePreset(appearance.preset) ? `Customize ${themePresetOption(appearance.preset).name} in Dashboard…` : 'Edit custom colors in Dashboard…'}
      </button>
    </section>
  )
})

const MENU_BAR_DENSITIES: ReadonlyArray<{ value: MenuBarDensity; label: string }> = [
  { value: 'comfortable', label: 'Comfortable' },
  { value: 'compact', label: 'Compact' },
  { value: 'tight', label: 'Tight' },
]

function MenuBarStepper({ label, field, value, onAdjust }: {
  label: string
  field: MenuBarSpacingField
  value: number
  onAdjust(field: MenuBarSpacingField, direction: -1 | 1): void
}) {
  return (
    <div className="menubar-stepper">
      <span>{label}</span>
      <span className="stepper-control">
        <button type="button" aria-label={`Decrease ${label}`} disabled={value <= 0} onClick={() => onAdjust(field, -1)}>−</button>
        <output aria-label={`${label} value`}>{value.toFixed(1)} pt</output>
        <button type="button" aria-label={`Increase ${label}`} disabled={value >= MENU_BAR_SPACING_MAX_PT[field]} onClick={() => onAdjust(field, 1)}>+</button>
      </span>
    </div>
  )
}

const MENU_BAR_LAYOUTS: ReadonlyArray<SegmentOption<'auto' | 'custom'>> = [
  { value: 'auto', label: 'Auto' },
  { value: 'custom', label: 'Custom' },
]

const MENU_BAR_VALUES: ReadonlyArray<SegmentOption<Config['tray']['menuBarValue']>> = [
  { value: 'usage', label: 'Usage %' },
  { value: 'todayTokens', label: 'Tokens today' },
]

export const MenuBarSettings = React.memo(function MenuBarSettings({ config, snapshot, pins, platform, displayWidthPt, onPatch, onBack, onToast }: {
  config: Config
  snapshot: WebSnapshot
  pins: string[]
  platform: string
  displayWidthPt: number
  onPatch(mutate: (config: Config) => Config): void
  onBack(): void
  onToast(message: string): void
}) {
  const [previewPlan, setPreviewPlan] = React.useState<MenuBarPlan | null>(null)
  const menuBar = config.tray.menuBar
  const values = menuBarValues(snapshot, config, pins)
  const enabledElements = Object.values(menuBar.elements).filter(Boolean).length
  const setElement = (key: MenuBarElement, value: boolean) => {
    if (!value && menuBar.elements[key] && enabledElements === 1) {
      onToast('Keep at least one menu bar element visible.')
      return
    }
    onPatch(next => setMenuBarElementVisibility(next, key, value))
  }
  const adjustSpacing = (field: MenuBarSpacingField, direction: -1 | 1) => onPatch(next => (
    adjustMenuBarSpacing(next, field, direction)
  ))
  const reset = () => onPatch(resetMenuBarPresentation)
  const platformNote = platform === 'darwin'
    ? 'Changes appear in the macOS menu bar immediately.'
    : 'The composed strip is a macOS feature. These preferences are saved for your Macs.'
  const adaptiveNote = menuBar.mode === 'auto' && previewPlan?.collapsed
    ? 'Auto simplified this strip to fit the current display.'
    : menuBar.mode === 'custom' && previewPlan && previewPlan.width > menuBarWidthBudget(displayWidthPt)
      ? 'This custom strip is wider than Tokmon’s compact-display budget.'
      : null
  const nativeInsetPt = platform === 'darwin' ? MACOS_STATUS_ITEM_INLINE_INSET_PT : 0
  const nativePreviewStyle: MenuBarPreviewStyle = { '--menubar-native-inset': `${nativeInsetPt}px` }
  return (
    <section className="settings-view menubar-settings" aria-label="Menu bar settings">
      <SettingsHeader title="Menu Bar" backLabel="Settings" onBack={onBack} />
      <div className="menubar-preview-stage" aria-label="Live menu bar preview">
        <div className="menubar-preview-band">
          <span className="menubar-preview-native" data-native={platform === 'darwin' || undefined} style={nativePreviewStyle}>
            <span className="menubar-preview-bracket" data-empty={pins.length === 0 || undefined}>
              {pins.length === 0
                ? <span className="menubar-preview-empty"><i aria-hidden="true" />Pin a provider from Usage</span>
                : <MenuBarStripPreview
                    values={values} menuBar={menuBar} displayWidthPt={displayWidthPt}
                    className="menubar-live-preview"
                    ariaLabel={`Tokmon menu bar preview with ${pins.length} pinned provider${pins.length === 1 ? '' : 's'}`}
                    onPlan={setPreviewPlan}
                  />}
            </span>
          </span>
          <span className="menubar-preview-system" aria-hidden="true"><i /><i /><i /></span>
        </div>
      </div>
      <p className="menubar-preview-caption">Live macOS menu bar preview</p>
      <div className="settings-list menubar-controls">
        <p className="settings-platform-note">{platformNote}</p>
        {adaptiveNote && <p className="menubar-adaptive-note" role="status">{adaptiveNote}</p>}
        <SettingsRow label="Layout" hint={menuBar.mode === 'auto' ? 'Can simplify on compact displays' : 'Renders your chosen elements'}>
          <Segmented
            label="Menu bar layout mode" value={menuBar.mode} options={MENU_BAR_LAYOUTS}
            onChange={mode => onPatch(next => patchMenuBarPresentation(next, { mode }))}
          />
        </SettingsRow>
        <div className="menubar-element-group" aria-label="Menu bar elements">
          {([
            ['providerMark', 'Provider mark'],
            ['value', 'Value'],
            ['progress', 'Progress'],
          ] as const).map(([key, label]) => {
            const lastVisible = menuBar.elements[key] && enabledElements === 1
            return <SettingsRow key={key} label={label} hint={key === 'progress' ? 'A quiet usage line below each provider' : undefined}>
              <Toggle
                value={menuBar.elements[key]} label={`Show ${label.toLowerCase()}`}
                disabled={lastVisible}
                title={lastVisible ? 'Keep at least one menu bar element visible' : undefined}
                onChange={value => setElement(key, value)}
              />
            </SettingsRow>
          })}
        </div>
        <SettingsRow label="Menu bar number">
          <Segmented
            label="Menu bar number" value={config.tray.menuBarValue} options={MENU_BAR_VALUES}
            onChange={value => onPatch(next => setMenuBarValue(next, value))}
          />
        </SettingsRow>
        <SettingsRow label="Density" hint={menuBar.mode === 'custom' ? 'Icon and text size' : 'Baseline spacing between elements'}>
          <Segmented
            className="menubar-density" label="Menu bar density" value={menuBar.density} options={MENU_BAR_DENSITIES}
            onChange={density => onPatch(next => patchMenuBarPresentation(next, { density }))}
          />
        </SettingsRow>
        {menuBar.mode === 'custom' && (
          <div className="menubar-spacing" aria-label="Custom menu bar spacing">
            <MenuBarStepper label="Edge" field="edgePaddingPt" value={menuBar.customSpacing.edgePaddingPt} onAdjust={adjustSpacing} />
            <MenuBarStepper label="Mark to value" field="markValueGapPt" value={menuBar.customSpacing.markValueGapPt} onAdjust={adjustSpacing} />
            <MenuBarStepper label="Between providers" field="providerGapPt" value={menuBar.customSpacing.providerGapPt} onAdjust={adjustSpacing} />
          </div>
        )}
        <div className="menubar-reset-row">
          <span>Keeps your pins and their order.</span>
          <button type="button" onClick={reset}>Reset Menu Bar</button>
        </div>
      </div>
    </section>
  )
})

const HEADER_STYLES: ReadonlyArray<SegmentOption<DesktopHeaderStyle>> = Object.values(HEADER_STYLE_OPTIONS)
  .map(({ value, label }) => ({ value, label }))

type DisplayMetric = Config['tray']['displayMetric']
const MULTI_ACCOUNT_OPTIONS: ReadonlyArray<SegmentOption<DisplayMetric>> = [
  { value: 'smartHeadroom', label: 'Combined' },
  { value: 'tightestRemaining', label: 'Peak' },
]

const GRAPH_RANGE_OPTIONS = DESKTOP_GRAPH_RANGES.map(value => ({ value, label: `${value}d` }))
const ACTIVE_DOT_OPTIONS: ReadonlyArray<SegmentOption<number>> = [5, 10, 20, 30].map(value => ({ value, label: `${value}m` }))

function updateStatusCopy(update: DesktopUpdateState): string {
  if (update.status === 'disabled') return 'Updates are off in development builds'
  if (update.status === 'unsupported') return 'Updates come from your package manager'
  if (update.status === 'checking') return 'Checking for updates…'
  if (update.status === 'available' || update.status === 'downloading') {
    const progress = update.progressPercent === null ? '' : ` · ${Math.round(update.progressPercent)}%`
    return `Downloading${update.availableVersion ? ` ${update.availableVersion}` : ''}${progress}`
  }
  if (update.status === 'downloaded') return `${update.availableVersion ?? 'An update'} is ready to install`
  if (update.status === 'restarting') return `Restarting to install ${update.availableVersion ?? 'the update'}…`
  if (update.status === 'error') return 'Last update failed'
  return 'Checks hourly'
}

function launchAtLoginHint(loginItem: DesktopState['loginItem'], requested: boolean): string {
  if (loginItem.status === 'development') return 'Available in the installed app'
  if (loginItem.status === 'unsupported') return 'Available on macOS and Windows'
  if (loginItem.status === 'requires-approval') return 'Allow Tokmon in System Settings → General → Login Items'
  if (loginItem.status === 'not-found') return 'Move Tokmon to Applications, reopen it, then turn this on'
  if (loginItem.status === 'error') return loginItem.error ?? 'Couldn’t update the login item'
  if (requested && !loginItem.enabled) return 'Turned off in System Settings → General → Login Items'
  return 'Opens in the menu bar when you log in'
}

export const DesktopSettings = React.memo(function DesktopSettings({
  config, headerStyle, update, loginItem, appVersion, daemon, onHeaderStyleChange, onPatch, onBack, onCheckUpdates,
}: {
  config: Config
  /** The popover's local-first header layout, shared with the overview header. */
  headerStyle: DesktopHeaderStyle
  onHeaderStyleChange(style: DesktopHeaderStyle): void
  update: DesktopUpdateState
  loginItem: DesktopState['loginItem']
  appVersion: string
  daemon: DesktopState['daemon']
  onPatch(mutate: (config: Config) => Config): void
  onBack(): void
  onCheckUpdates(): void
}) {
  // Refresh the OS login-item status only when this page opens, rather than on every
  // tray click, so the hint below reflects System Settings changes made meanwhile.
  React.useEffect(() => {
    void window.tokmon.syncLoginItem?.().catch(() => {})
  }, [])
  const loginItemUnavailable = loginItem.status === 'development' || loginItem.status === 'unsupported'
  const updateBusy = update.status === 'checking' || update.status === 'available' || update.status === 'downloading' || update.status === 'restarting'
  const updateDisabled = update.status === 'disabled' || update.status === 'unsupported' || updateBusy || update.status === 'downloaded'
  const updateLabel = update.status === 'restarting'
    ? 'Restarting…'
    : update.status === 'downloaded'
    ? 'Update Ready'
    : update.status === 'unsupported'
      ? 'Use Package Manager'
    : update.status === 'checking'
      ? 'Checking…'
      : update.status === 'available' || update.status === 'downloading'
        ? `Downloading${update.progressPercent === null ? '…' : ` ${Math.round(update.progressPercent)}%`}`
        : update.status === 'error' ? 'Try Again' : 'Check for Updates'
  const attached = daemon?.role === 'attached'
  const loginHint = launchAtLoginHint(loginItem, config.tray.launchAtLogin)
  return (
    <section className="settings-view" aria-label="Desktop settings">
      <SettingsHeader title="Desktop App" backLabel="Settings" onBack={onBack} />
      <div className="settings-list settings-list--grouped">
        <SettingsGroup label="Display">
          <SettingsRow label="Header style" hint={HEADER_STYLE_OPTIONS[headerStyle].hint} stacked>
            <Segmented
              className="segmented--fill" label="Header style" value={headerStyle} options={HEADER_STYLES}
              onChange={onHeaderStyleChange}
            />
          </SettingsRow>
          <SettingsRow label="Hide account names" hint="Shows initials instead of emails">
            <span className="settings-inline">
              <kbd className="settings-kbd" title="Privacy shortcut">{config.privacyToggleKey.toUpperCase()}</kbd>
              <Toggle value={config.privacyMode} label="Hide account names" onChange={value => onPatch(next => ({ ...next, privacyMode: value }))} />
            </span>
          </SettingsRow>
          <SettingsRow
            label="Multi-account number"
            hint={config.tray.displayMetric === 'smartHeadroom' ? 'Pools headroom across accounts' : 'Shows the most-used account'}
          >
            <Segmented
              label="Multi-account number" value={config.tray.displayMetric} options={MULTI_ACCOUNT_OPTIONS}
              onChange={displayMetric => onPatch(next => ({ ...next, tray: { ...next.tray, displayMetric } }))}
            />
          </SettingsRow>
          <SettingsRow label="Graph range">
            <Segmented
              label="Graph range" value={config.desktop.graphRangeDays} options={GRAPH_RANGE_OPTIONS}
              onChange={graphRangeDays => onPatch(next => ({ ...next, desktop: { ...next.desktop, graphRangeDays } }))}
            />
          </SettingsRow>
          <SettingsRow label="Active dot" hint="Marks an account active after its last request" stacked>
            <Segmented
              className="segmented--fill" label="Active dot" value={config.tray.activeTimeoutMin} options={ACTIVE_DOT_OPTIONS}
              onChange={activeTimeoutMin => onPatch(next => ({ ...next, tray: { ...next.tray, activeTimeoutMin } }))}
            />
          </SettingsRow>
        </SettingsGroup>
        <SettingsGroup label="Startup">
          <SettingsRow label="Launch at login" hint={loginHint}>
            <Toggle
              value={config.tray.launchAtLogin}
              label="Launch at login"
              disabled={loginItemUnavailable}
              onChange={value => onPatch(next => ({ ...next, tray: { ...next.tray, launchAtLogin: value } }))}
            />
          </SettingsRow>
        </SettingsGroup>
        <SettingsGroup label="About">
          <div className="settings-about" aria-label="Application version and updates">
            <span className="desktop-app-version">
              <b>Tokmon {appVersion}</b>
              <small
                data-state={update.status}
                title={update.status === 'error' && update.error ? update.error : undefined}
              >{updateStatusCopy(update)}</small>
            </span>
            <button
              type="button" className="check-updates" disabled={updateDisabled}
              onClick={onCheckUpdates}
            >{updateLabel}</button>
          </div>
          {daemon && (
            <details className="settings-diagnostics" open={attached || undefined}>
              <summary>{attached
                ? daemon.ownerKind === 'cli' ? 'Using the Tokmon CLI’s background service' : 'Using another Tokmon app’s background service'
                : 'Diagnostics'}</summary>
              <dl>
                {daemonDiagnostics(daemon).map(({ label, value }) => (
                  <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
            </details>
          )}
        </SettingsGroup>
      </div>
    </section>
  )
})

export const ProvidersSettings = React.memo(function ProvidersSettings({ config, snapshot, onPatch, onBack, onDashboard }: {
  config: Config
  snapshot: WebSnapshot
  onPatch(mutate: (config: Config) => Config): void
  onBack(): void
  onDashboard(): void
}) {
  const rows = getTrackedAccountRows(config, [], snapshot.accounts, snapshot.suppressedAccounts)
  const liveBySource = new Map(snapshot.accounts.map(account => [
    `${account.providerId}:${account.homeDir ?? '~'}`,
    account,
  ]))
  const ordinals = accountProviderOrdinals(snapshot.accounts)
  const rowIdentity = (row: typeof rows[number]): string => {
    const live = snapshot.accounts.find(account => account.id === row.id)
      ?? liveBySource.get(`${row.providerId}:${row.homeDir}`)
    return projectAccountIdentity({
      identity: live?.identity,
      visible: live?.identity?.accessibleLabel ?? row.name,
      providerName: PROVIDER_META[row.providerId].name,
      // Removed rows resolve to no account and must not borrow a live ordinal.
      ordinal: (live && ordinals.get(live.id)) ?? null,
      privacyMode: config.privacyMode,
    })
  }
  const rowStatus = (row: typeof rows[number], live: WebAccount | undefined): string => {
    if (row.source === 'ignored') return removedRowCopy(row.live).status
    if (row.source === 'configured') return row.enabled ? 'Manual · tracking' : 'Manual · disabled'
    if (live?.billing?.error) return `Detected · ${live.billing.error}`
    if (live?.dashboard || live?.table) return 'Detected · usage found'
    return 'Detected · no usage or quota data'
  }
  return (
    <section className="settings-view" aria-label="Providers and accounts settings">
      <SettingsHeader title="Providers & Accounts" backLabel="Settings" onBack={onBack} />
      <div className="settings-list">
        <div className="settings-subsection">
          <span><b>Track these providers</b><small>Hide a provider everywhere. Accounts and pins are kept.</small></span>
          <div className="provider-switches">
            {PROVIDER_ORDER.map(providerId => {
              const enabled = !config.disabledProviders.includes(providerId)
              const name = PROVIDER_META[providerId].name
              const installed = snapshot.installedProviders?.includes(providerId) ?? false
              return <div key={providerId}>
                <span>{name}{installed ? ' · installed' : ''}</span>
                <Toggle
                  value={enabled} label={`Track ${name}`}
                  onChange={value => onPatch(next => setProviderTrackingEnabled(next, providerId, value))}
                />
              </div>
            })}
          </div>
        </div>
        <div className="settings-subsection-heading">
          <b>Accounts on this computer</b>
          <small>Remove one detected account without changing its provider files, login, or the other accounts.</small>
        </div>
        <div className="detection-accounts" aria-label="Accounts on this computer">
          {rows.length === 0 && <p className="settings-empty">No accounts found. Leave automatic discovery on or add one manually.</p>}
          {rows.map(row => {
            const live = snapshot.accounts.find(account => account.id === row.id)
              ?? liveBySource.get(`${row.providerId}:${row.homeDir}`)
            const ignored = row.source === 'ignored'
            return (
              <div key={`${row.source}:${row.id}`} data-ignored={ignored || undefined}>
                <span>
                  <b>{rowIdentity(row)}</b>
                  <small>{rowStatus(row, live)}{config.privacyMode ? ' · Path hidden' : ` · ${row.homeDir}`}</small>
                </span>
                {row.source === 'auto' ? (
                  <button type="button" aria-label={`Remove ${rowIdentity(row)} from Tokmon`} onClick={() => onPatch(next => ({
                    ...next,
                    activeAccountId: next.activeAccountId === row.id ? null : next.activeAccountId,
                    accountDetection: setDetectedAccountExcluded(next.accountDetection, {
                      providerId: row.providerId,
                      homeDir: row.homeDir,
                    }, true),
                  }))}>Remove</button>
                ) : ignored ? (
                  <button type="button" aria-label={`${removedRowCopy(row.live).action} ${rowIdentity(row)}`} onClick={() => onPatch(next => ({
                    ...next,
                    accountDetection: setDetectedAccountExcluded(next.accountDetection, row.excludedRef!, false),
                  }))}>{removedRowCopy(row.live).action}</button>
                ) : (
                  <button type="button" onClick={() => onPatch(next => ({
                    ...next,
                    activeAccountId: !row.enabled || next.activeAccountId !== row.id ? next.activeAccountId : null,
                    accounts: next.accounts.map(account =>
                      account.id === row.id ? { ...account, enabled: !row.enabled } : account),
                  }))}>{row.enabled ? 'Disable' : 'Enable'}</button>
                )}
              </div>
            )
          })}
        </div>
        <div className="settings-subsection-heading">
          <b>Automatic discovery</b>
          <small>To stop tracking one account, use Remove above.</small>
        </div>
        <SettingsRow label="Discover accounts" hint="Turning this off hides every detected account; manual accounts remain">
          <Toggle
            value={config.accountDetection.enabled}
            label="Discover accounts"
            onChange={enabled => onPatch(next => ({ ...next, accountDetection: { ...next.accountDetection, enabled } }))}
          />
        </SettingsRow>
        <SettingsRow label="Provider detectors" hint="Choose where Tokmon searches automatically">
          <span className="provider-chips" role="group" aria-label="Provider detectors">
            {PROVIDER_ORDER.map(providerId => {
              const enabled = providerDetectionEnabled(config.accountDetection, providerId)
              return <button
                key={providerId} type="button" aria-pressed={enabled} data-active={enabled}
                disabled={!config.accountDetection.enabled}
                onClick={() => onPatch(next => ({
                  ...next,
                  accountDetection: setProviderDetectionEnabled(next.accountDetection, providerId, !enabled),
                }))}
              >{PROVIDER_META[providerId].name}</button>
            })}
          </span>
        </SettingsRow>
      </div>
      <button type="button" className="manage-settings" onClick={onDashboard}>Add or edit accounts in Dashboard ↗</button>
    </section>
  )
})
