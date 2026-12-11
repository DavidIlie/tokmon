// React stays in scope: the root test runner transpiles renderer files with the classic JSX runtime.
import React from 'react'
import {
  accountProviderOrdinals,
  getTrackedAccountRows,
  isDarkOnlyThemePreset,
  patchMenuBarPresentation,
  projectAccountIdentity,
  PROVIDER_META,
  PROVIDER_ORDER,
  removedRowCopy,
  resolveTheme,
  setDetectedAccountExcluded,
  setMenuBarElementVisibility,
  setMenuBarValue,
  setProviderTrackingEnabled,
  THEME_PRESET_OPTIONS,
  type AppearanceConfig,
  type Config,
  type ProviderId,
  type ThemePreset,
  type TrackedAccountRow,
  type WebAccount,
  type WebSnapshot,
} from '../../web/contract'
import type {
  DesktopLayoutTheme,
  DesktopLoginItemState,
  DesktopUpdateState,
} from '../shared/desktop-contract'
import { daemonDiagnostics, MAX_PINS, readProviderPins, togglePin } from '../shared/presentation'
import { CURATED_THEME_PRESETS, DESKTOP_LAYOUT_OPTIONS } from './desktop-models'
import { providerMark, providerMonogram } from './provider-icons'
import type { UnifiedSettingsProps } from './theme-props'
import { MenuBarStripPreview, menuBarValues } from './tray-strip-painter'
import './unified-settings.css'

// ── Primitives ───────────────────────────────────────────────────────────────

/** Monochrome provider mark (currentColor), or a two-letter monogram when none exists. */
export function ProviderGlyph({ providerId, name, className }: { providerId: string; name?: string; className?: string }) {
  const mark = providerMark(providerId)
  if (!mark) {
    return <span className={className ? `us-glyph us-glyph--mono ${className}` : 'us-glyph us-glyph--mono'} aria-hidden="true">
      {providerMonogram(name ?? providerId).slice(0, 2)}
    </span>
  }
  return (
    <svg
      className={className ? `us-glyph ${className}` : 'us-glyph'} viewBox={mark.viewBox}
      preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false"
    >
      <path d={mark.path} fillRule={mark.fillRule ?? 'nonzero'} fill="currentColor" />
    </svg>
  )
}

function Switch({ checked, onChange, label, disabled = false, title }: {
  checked: boolean
  onChange(value: boolean): void
  label: string
  disabled?: boolean
  title?: string
}) {
  return (
    <button
      type="button" role="switch" className="us-switch" aria-checked={checked} aria-label={label}
      disabled={disabled} title={title} onClick={() => onChange(!checked)}
    ><span className="us-switch-thumb" aria-hidden="true" /></button>
  )
}

interface SegmentOption<T extends string> {
  value: T
  label: string
  disabled?: boolean
  title?: string
}

/** Recessed track, raised thumb. Weight never changes, so selection never shifts neighbours. */
function Segmented<T extends string>({ label, value, options, onChange, fill = false }: {
  label: string
  value: T
  options: ReadonlyArray<SegmentOption<T>>
  onChange(value: T): void
  fill?: boolean
}) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1
      : 0
    if (step === 0) return
    event.preventDefault()
    for (let offset = 1; offset <= options.length; offset += 1) {
      const nextIndex = (index + step * offset + options.length) % options.length
      const next = options[nextIndex]!
      if (next.disabled) continue
      onChange(next.value)
      event.currentTarget.parentElement
        ?.querySelectorAll<HTMLButtonElement>('button')[nextIndex]
        ?.focus()
      return
    }
  }
  return (
    <span className="us-seg" data-fill={fill || undefined} role="radiogroup" aria-label={label}>
      {options.map((option, index) => {
        const active = option.value === value
        return (
          <button
            key={option.value} type="button" role="radio" aria-checked={active}
            data-active={active || undefined} tabIndex={active ? 0 : -1}
            disabled={option.disabled} title={option.title}
            onKeyDown={event => onKeyDown(event, index)}
            onClick={() => { if (!active) onChange(option.value) }}
          >{option.label}</button>
        )
      })}
    </span>
  )
}

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  const id = React.useId()
  return (
    <section className="us-section" aria-labelledby={id}>
      <header className="us-section-head">
        <h2 id={id}>{title}</h2>
        {description && <p>{description}</p>}
      </header>
      {children}
    </section>
  )
}

function Row({ label, hint, children, stacked = false }: {
  label: string
  hint?: React.ReactNode
  children: React.ReactNode
  stacked?: boolean
}) {
  return (
    <div className="us-row" data-stacked={stacked || undefined}>
      <div className="us-row-copy">
        <span className="us-row-label">{label}</span>
        {hint && <span className="us-row-hint">{hint}</span>}
      </div>
      <div className="us-row-control">{children}</div>
    </div>
  )
}

// ── Desktop style schematics ────────────────────────────────────────────────

/** Tiny silhouettes of each shell, drawn from tokens so they follow the palette. */
function LayoutSchematic({ id }: { id: DesktopLayoutTheme }) {
  return (
    <svg className="us-schematic" viewBox="0 0 120 72" aria-hidden="true" focusable="false">
      <rect className="us-sch-desk" x="0" y="0" width="120" height="72" rx="6" />
      <rect className="us-sch-bar" x="0" y="0" width="120" height="7" />
      <rect className="us-sch-tray" x="94" y="2" width="16" height="3" rx="1.5" />
      {id === 'deck' && (
        <g>
          <rect className="us-sch-surface" x="30" y="10" width="84" height="56" rx="4" />
          <rect className="us-sch-chrome" x="30" y="10" width="22" height="56" rx="4" />
          <rect className="us-sch-chrome-fix" x="48" y="10" width="4" height="56" />
          <rect className="us-sch-accent" x="34" y="16" width="14" height="4" rx="2" />
          <rect className="us-sch-line" x="34" y="24" width="12" height="3" rx="1.5" />
          <rect className="us-sch-line" x="34" y="30" width="12" height="3" rx="1.5" />
          <rect className="us-sch-line" x="34" y="36" width="12" height="3" rx="1.5" />
          <rect className="us-sch-line us-sch-line--strong" x="58" y="16" width="26" height="6" rx="2" />
          <rect className="us-sch-line" x="58" y="28" width="50" height="3" rx="1.5" />
          <rect className="us-sch-line" x="58" y="35" width="42" height="3" rx="1.5" />
          <rect className="us-sch-line" x="58" y="42" width="46" height="3" rx="1.5" />
          <rect className="us-sch-accent us-sch-accent--soft" x="58" y="52" width="50" height="8" rx="2" />
        </g>
      )}
      {id === 'mac' && (
        <g>
          <rect className="us-sch-surface" x="6" y="14" width="74" height="52" rx="4" />
          <rect className="us-sch-chrome" x="6" y="14" width="20" height="52" rx="4" />
          <rect className="us-sch-chrome-fix" x="22" y="14" width="4" height="52" />
          <circle className="us-sch-light" cx="10" cy="18" r="1.2" />
          <circle className="us-sch-light" cx="14" cy="18" r="1.2" />
          <circle className="us-sch-light" cx="18" cy="18" r="1.2" />
          <rect className="us-sch-accent us-sch-accent--soft" x="9" y="24" width="14" height="4" rx="1.5" />
          <rect className="us-sch-line" x="9" y="31" width="12" height="3" rx="1.5" />
          <rect className="us-sch-line" x="9" y="37" width="12" height="3" rx="1.5" />
          <rect className="us-sch-line us-sch-line--strong" x="31" y="22" width="22" height="5" rx="2" />
          <rect className="us-sch-line" x="31" y="32" width="42" height="3" rx="1.5" />
          <rect className="us-sch-line" x="31" y="39" width="36" height="3" rx="1.5" />
          <rect className="us-sch-pop" x="78" y="9" width="36" height="38" rx="4" />
          <rect className="us-sch-line us-sch-line--strong" x="82" y="13" width="16" height="5" rx="2" />
          <rect className="us-sch-accent" x="82" y="23" width="28" height="3" rx="1.5" />
          <rect className="us-sch-line" x="82" y="29" width="24" height="3" rx="1.5" />
          <rect className="us-sch-line" x="82" y="35" width="26" height="3" rx="1.5" />
        </g>
      )}
      {id === 'topbar' && (
        <g>
          <rect className="us-sch-surface" x="6" y="14" width="74" height="52" rx="4" />
          <rect className="us-sch-chrome" x="6" y="14" width="74" height="12" rx="4" />
          <rect className="us-sch-chrome-fix" x="6" y="22" width="74" height="4" />
          <rect className="us-sch-accent us-sch-accent--soft" x="20" y="18" width="12" height="4" rx="2" />
          <rect className="us-sch-line" x="35" y="18.5" width="10" height="3" rx="1.5" />
          <rect className="us-sch-line" x="48" y="18.5" width="10" height="3" rx="1.5" />
          <rect className="us-sch-line us-sch-line--strong" x="11" y="31" width="24" height="5" rx="2" />
          <rect className="us-sch-line" x="11" y="41" width="64" height="3" rx="1.5" />
          <rect className="us-sch-line" x="11" y="48" width="54" height="3" rx="1.5" />
          <rect className="us-sch-line" x="11" y="55" width="60" height="3" rx="1.5" />
          <rect className="us-sch-pop" x="76" y="9" width="38" height="40" rx="4" />
          <rect className="us-sch-line us-sch-line--strong" x="80" y="13" width="18" height="5" rx="2" />
          <rect className="us-sch-accent" x="80" y="23" width="30" height="3" rx="1.5" />
          <rect className="us-sch-line" x="80" y="29" width="26" height="3" rx="1.5" />
          <rect className="us-sch-line" x="80" y="35" width="28" height="3" rx="1.5" />
        </g>
      )}
    </svg>
  )
}

function DesktopStylePicker({ value, onChange }: { value: DesktopLayoutTheme; onChange(theme: DesktopLayoutTheme): void }) {
  return (
    <div className="us-styles" role="group" aria-label="Desktop style">
      {DESKTOP_LAYOUT_OPTIONS.map(option => {
        const active = option.id === value
        return (
          <button
            key={option.id} type="button" className="us-style-card"
            aria-pressed={active} data-active={active || undefined}
            onClick={() => { if (!active) onChange(option.id) }}
          >
            <span className="us-style-preview"><LayoutSchematic id={option.id} /></span>
            <span className="us-style-copy">
              <span className="us-style-name">
                <b>{option.name}</b>
                <span className="us-style-check" aria-hidden="true">
                  <svg viewBox="0 0 12 12" width="12" height="12"><path d="m3 6.2 2 2L9 4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </span>
              </span>
              <small className="us-style-size">{option.sizeHint}</small>
              <small className="us-style-tagline">{option.tagline}</small>
            </span>
          </button>
        )
      })}
    </div>
  )
}

// ── Menu Bar builder ────────────────────────────────────────────────────────

const MENU_BAR_VALUES: ReadonlyArray<SegmentOption<Config['tray']['menuBarValue']>> = [
  { value: 'usage', label: 'Usage %' },
  { value: 'todayTokens', label: 'Tokens today' },
]

type NativeInsetStyle = React.CSSProperties & Record<'--us-native-inset', string>

function providerDisplayName(snapshot: WebSnapshot, providerId: string): string {
  return snapshot.providers.find(provider => provider.id === providerId)?.name
    ?? PROVIDER_META[providerId as ProviderId]?.name
    ?? providerId
}

function MenuBarBuilder({ config, snapshot, pins, platform, displayWidthPt, onPatchConfig, onToast }: Pick<
  UnifiedSettingsProps,
  'config' | 'snapshot' | 'pins' | 'platform' | 'displayWidthPt' | 'onPatchConfig' | 'onToast'
>) {
  const menuBar = config.tray.menuBar
  const values = React.useMemo(() => menuBarValues(snapshot, config, pins), [snapshot, config, pins])
  const visibleElements = Object.values(menuBar.elements).filter(Boolean).length
  const iconsLocked = menuBar.elements.providerMark && visibleElements === 1
  const compact = menuBar.density !== 'comfortable'

  // Providers that can hold a pin: anything with a quota account, plus whatever is already pinned.
  const pinnable = PROVIDER_ORDER.filter(id =>
    pins.includes(id) || snapshot.accounts.some(account => account.providerId === id && !account.usageOnly))

  const togglePinned = (providerId: string) => {
    // Keep pins for disabled or temporarily missing providers in their saved slots.
    const stored = [...new Set(readProviderPins(config).filter(Boolean))].slice(0, MAX_PINS)
    const result = togglePin(stored.length > 0 ? stored : pins, providerId)
    if (result.rejected) {
      onToast(`Up to ${MAX_PINS} providers fit in the menu bar. Unpin one first.`)
      return
    }
    onPatchConfig(next => ({
      ...next,
      tray: { ...next.tray, pinnedProviders: result.pins, pins: [], pinnedAccount: null },
    }))
  }

  const setIcons = (visible: boolean) => {
    if (!visible && iconsLocked) {
      onToast('Keep at least one menu bar element visible.')
      return
    }
    onPatchConfig(next => setMenuBarElementVisibility(next, 'providerMark', visible))
  }

  const nativeInset: NativeInsetStyle = { '--us-native-inset': platform === 'darwin' ? '10px' : '0px' }
  return (
    <div className="us-menubar">
      <figure className="us-mb-stage" aria-label="Live menu bar preview">
        <div className="us-mb-band">
          <span className="us-mb-native" style={nativeInset}>
            {pins.length === 0
              ? <span className="us-mb-empty">Pin a provider below</span>
              : <MenuBarStripPreview
                  values={values} menuBar={menuBar} displayWidthPt={displayWidthPt}
                  className="us-mb-canvas"
                  ariaLabel={`Tokmon menu bar preview with ${pins.length} pinned provider${pins.length === 1 ? '' : 's'}`}
                />}
          </span>
          <span className="us-mb-system" aria-hidden="true"><i /><i /><i /></span>
        </div>
        <figcaption>
          {platform === 'darwin'
            ? 'Changes appear in your menu bar immediately.'
            : 'The menu bar strip is a macOS feature. These choices sync to your Macs.'}
        </figcaption>
      </figure>

      <div className="us-group">
        <Row
          label="Pinned providers"
          hint={`Up to ${MAX_PINS}, shown left to right in the order you pin them`}
          stacked
        >
          {pinnable.length === 0
            ? <p className="us-empty">No providers with accounts yet.</p>
            : (
              <div className="us-pins" role="group" aria-label="Pinned providers">
                {pinnable.map(providerId => {
                  const slot = pins.indexOf(providerId)
                  const pinned = slot !== -1
                  const name = providerDisplayName(snapshot, providerId)
                  return (
                    <button
                      key={providerId} type="button" className="us-pin" aria-pressed={pinned}
                      aria-label={pinned ? `${name}, pinned in position ${slot + 1}` : `Pin ${name}`}
                      onClick={() => togglePinned(providerId)}
                    >
                      <span className="us-pin-slot" aria-hidden="true">{pinned ? slot + 1 : ''}</span>
                      <ProviderGlyph providerId={providerId} name={name} className="us-pin-glyph" />
                      <span>{name}</span>
                    </button>
                  )
                })}
              </div>
            )}
        </Row>
        <Row label="Menu bar number">
          <Segmented
            label="Menu bar number" value={config.tray.menuBarValue} options={MENU_BAR_VALUES}
            onChange={value => onPatchConfig(next => setMenuBarValue(next, value))}
          />
        </Row>
        <Row label="Provider icons" hint={iconsLocked ? 'The only visible element, so it stays on' : undefined}>
          <Switch
            checked={menuBar.elements.providerMark} label="Show provider icons in the menu bar"
            disabled={iconsLocked} onChange={setIcons}
          />
        </Row>
        <Row label="Compact spacing" hint="Tighter gaps for crowded menu bars">
          <Switch
            checked={compact} label="Compact menu bar spacing"
            onChange={value => onPatchConfig(next => patchMenuBarPresentation(next, {
              mode: 'auto',
              density: value ? 'compact' : 'comfortable',
            }))}
          />
        </Row>
      </div>
    </div>
  )
}

// ── Appearance ──────────────────────────────────────────────────────────────

const MODES: ReadonlyArray<SegmentOption<AppearanceConfig['mode']>> = [
  { value: 'auto', label: 'Auto' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

type SwatchStyle = React.CSSProperties & Record<'--sw-bg' | '--sw-card' | '--sw-accent' | '--sw-cost' | '--sw-dim', string>

function swatchStyle(appearance: AppearanceConfig, preset: ThemePreset, systemMode: 'light' | 'dark'): SwatchStyle {
  const tokens = resolveTheme({ ...appearance, preset }, systemMode).tokens
  return {
    '--sw-bg': tokens.chrome,
    '--sw-card': tokens.card,
    '--sw-accent': tokens.accent,
    '--sw-cost': tokens.cost,
    '--sw-dim': tokens.textDim,
  }
}

/** Selecting a dark-only palette also pins the mode to Dark so the two never disagree. */
function applyPreset(config: Config, preset: ThemePreset): Config {
  return {
    ...config,
    appearance: {
      ...config.appearance,
      preset,
      ...(isDarkOnlyThemePreset(preset) ? { mode: 'dark' as const } : {}),
    },
  }
}

function presetOption(preset: ThemePreset) {
  return THEME_PRESET_OPTIONS.find(option => option.id === preset) ?? null
}

function AppearanceControls({ config, systemMode, platform, onPatchConfig }: Pick<UnifiedSettingsProps, 'config' | 'systemMode' | 'platform' | 'onPatchConfig'>) {
  const appearance = config.appearance
  const darkOnly = isDarkOnlyThemePreset(appearance.preset)
  const shownMode = darkOnly ? 'dark' : appearance.mode
  const presets: ThemePreset[] = CURATED_THEME_PRESETS.includes(appearance.preset)
    ? [...CURATED_THEME_PRESETS]
    : [...CURATED_THEME_PRESETS, appearance.preset]
  const osLabel = platform === 'darwin' ? 'macOS' : 'system'
  const modeHint = darkOnly
    ? `${presetOption(appearance.preset)?.name ?? 'This palette'} is dark only`
    : appearance.mode === 'auto' ? `Following ${osLabel} · ${systemMode === 'light' ? 'Light' : 'Dark'} now` : undefined

  const moveFocus = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = presets.length - 1
    const nextIndex = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (index === last ? 0 : index + 1)
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (index === 0 ? last : index - 1)
      : null
    if (nextIndex === null) return
    event.preventDefault()
    const preset = presets[nextIndex]!
    onPatchConfig(next => applyPreset(next, preset))
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button')[nextIndex]?.focus()
  }

  return (
    <div className="us-group">
      <Row label="Mode" hint={modeHint}>
        <Segmented
          label="Appearance mode" value={shownMode}
          options={MODES.map(option => {
            const unavailable = darkOnly && option.value !== 'dark'
            return { ...option, disabled: unavailable, title: unavailable ? 'This palette is dark only' : undefined }
          })}
          onChange={mode => onPatchConfig(next => ({ ...next, appearance: { ...next.appearance, mode } }))}
        />
      </Row>
      <Row label="Color palette" stacked>
        <div className="us-palettes" role="radiogroup" aria-label="Color palette">
          {presets.map((preset, index) => {
            const option = presetOption(preset)
            const active = appearance.preset === preset
            const curated = CURATED_THEME_PRESETS.includes(preset)
            return (
              <button
                key={preset} type="button" role="radio" className="us-palette"
                aria-checked={active} data-active={active || undefined} tabIndex={active ? 0 : -1}
                onKeyDown={event => moveFocus(event, index)}
                onClick={() => { if (!active) onPatchConfig(next => applyPreset(next, preset)) }}
              >
                <span className="us-swatch" style={swatchStyle(appearance, preset, systemMode)} aria-hidden="true">
                  <i className="us-swatch-card" />
                  <i className="us-swatch-accent" />
                  <i className="us-swatch-cost" />
                  <i className="us-swatch-dim" />
                </span>
                <span className="us-palette-copy">
                  <b>{option?.name ?? preset}</b>
                  <small>{curated ? option?.hint ?? '' : 'Current palette'}</small>
                </span>
              </button>
            )
          })}
        </div>
      </Row>
    </div>
  )
}

// ── Providers & accounts ────────────────────────────────────────────────────

function ProvidersAndAccounts({ config, rawSnapshot, platform, onPatchConfig }: Pick<UnifiedSettingsProps, 'config' | 'rawSnapshot' | 'platform' | 'onPatchConfig'>) {
  const deviceLabel = platform === 'darwin' ? 'this Mac' : 'this device'
  const rows = getTrackedAccountRows(config, [], rawSnapshot.accounts, rawSnapshot.suppressedAccounts)
  const liveById = new Map(rawSnapshot.accounts.map(account => [account.id, account]))
  const liveBySource = new Map(rawSnapshot.accounts.map(account => [
    `${account.providerId}:${account.homeDir?.trim() || '~'}`,
    account,
  ]))
  const ordinals = accountProviderOrdinals(rawSnapshot.accounts)
  const liveFor = (row: TrackedAccountRow): WebAccount | undefined =>
    liveById.get(row.id) ?? liveBySource.get(`${row.providerId}:${row.homeDir}`)
  const identity = (row: TrackedAccountRow): string => {
    const live = liveFor(row)
    return projectAccountIdentity({
      identity: live?.identity,
      visible: live?.identity?.accessibleLabel ?? row.name,
      providerName: PROVIDER_META[row.providerId].name,
      // Removed rows resolve to no account and must not borrow a live ordinal.
      ordinal: (live && ordinals.get(live.id)) ?? null,
      privacyMode: config.privacyMode,
    })
  }
  const status = (row: TrackedAccountRow): string => {
    const live = liveFor(row)
    if (row.source === 'ignored') return removedRowCopy(row.live).status
    if (row.source === 'configured') return row.enabled ? 'Added manually' : 'Added manually · off'
    if (live?.billing?.error) return live.billing.error
    if (live?.dashboard || live?.table) return `Found on ${deviceLabel}`
    return 'Found · no usage yet'
  }

  return (
    <>
      <div className="us-group">
        <Row label="Providers" hint="Turning one off hides it everywhere. Accounts and pins are kept." stacked>
          <div className="us-providers">
            {PROVIDER_ORDER.map(providerId => {
              const enabled = !config.disabledProviders.includes(providerId)
              const name = PROVIDER_META[providerId].name
              const installed = rawSnapshot.installedProviders?.includes(providerId) ?? false
              return (
                <div key={providerId} className="us-provider" data-off={!enabled || undefined}>
                  <ProviderGlyph providerId={providerId} name={name} className="us-provider-glyph" />
                  <span className="us-provider-copy">
                    <b>{name}</b>
                    <small>{installed ? 'Installed' : 'Not detected'}</small>
                  </span>
                  <Switch
                    checked={enabled} label={`Track ${name}`}
                    onChange={value => onPatchConfig(next => setProviderTrackingEnabled(next, providerId, value))}
                  />
                </div>
              )
            })}
          </div>
        </Row>
      </div>

      <div className="us-group">
        <Row label={`Accounts on ${deviceLabel}`} hint="Removing one leaves its files and login untouched." stacked>
          {rows.length === 0
            ? <p className="us-empty">No accounts found yet. Sign in to a provider’s CLI and Tokmon picks it up.</p>
            : (
              <ul className="us-accounts">
                {rows.map(row => {
                  const name = identity(row)
                  const removed = row.source === 'ignored'
                  const off = row.source === 'configured' && !row.enabled
                  return (
                    <li key={`${row.source}:${row.id}`} data-muted={removed || off || undefined}>
                      <ProviderGlyph providerId={row.providerId} name={PROVIDER_META[row.providerId].name} className="us-account-glyph" />
                      <span className="us-account-copy">
                        <b title={name}>{name}</b>
                        <small>
                          {PROVIDER_META[row.providerId].name} · {status(row)}
                          {!config.privacyMode && row.homeDir && row.homeDir !== '~' ? <span className="us-path"> · {row.homeDir}</span> : null}
                        </small>
                      </span>
                      {row.source === 'auto' ? (
                        <button
                          type="button" className="us-btn us-btn--quiet" aria-label={`Remove ${name} from Tokmon`}
                          onClick={() => onPatchConfig(next => ({
                            ...next,
                            activeAccountId: next.activeAccountId === row.id ? null : next.activeAccountId,
                            accountDetection: setDetectedAccountExcluded(next.accountDetection, {
                              providerId: row.providerId,
                              homeDir: row.homeDir,
                            }, true),
                          }))}
                        >Remove</button>
                      ) : removed ? (
                        <button
                          type="button" className="us-btn" aria-label={`${removedRowCopy(row.live).action} ${name}`}
                          disabled={!row.excludedRef}
                          onClick={() => {
                            const ref = row.excludedRef
                            if (!ref) return
                            onPatchConfig(next => ({
                              ...next,
                              accountDetection: setDetectedAccountExcluded(next.accountDetection, ref, false),
                            }))
                          }}
                        >{removedRowCopy(row.live).action}</button>
                      ) : (
                        <button
                          type="button" className="us-btn us-btn--quiet"
                          aria-label={`${row.enabled ? 'Disable' : 'Enable'} ${name}`}
                          onClick={() => onPatchConfig(next => ({
                            ...next,
                            activeAccountId: !row.enabled || next.activeAccountId !== row.id ? next.activeAccountId : null,
                            accounts: next.accounts.map(account =>
                              account.id === row.id ? { ...account, enabled: !row.enabled } : account),
                          }))}
                        >{row.enabled ? 'Disable' : 'Enable'}</button>
                      )}
                    </li>
                  )
                })}
              </ul>
            )}
        </Row>
      </div>
    </>
  )
}

// ── About ───────────────────────────────────────────────────────────────────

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
  if (update.status === 'error') return 'The last check didn’t finish'
  return 'Up to date · checks hourly'
}

function updateButtonLabel(update: DesktopUpdateState): string {
  if (update.status === 'restarting') return 'Restarting…'
  if (update.status === 'downloaded') return 'Update Ready'
  if (update.status === 'checking') return 'Checking…'
  if (update.status === 'available' || update.status === 'downloading') return 'Downloading…'
  if (update.status === 'error') return 'Try Again'
  return 'Check for Updates'
}

function launchAtLoginHint(loginItem: DesktopLoginItemState, requested: boolean): string {
  if (loginItem.status === 'development') return 'Available in the installed app'
  if (loginItem.status === 'unsupported') return 'Available on macOS and Windows'
  if (loginItem.status === 'requires-approval') return 'Allow Tokmon in System Settings → General → Login Items'
  if (loginItem.status === 'not-found') return 'Move Tokmon to Applications, reopen it, then turn this on'
  if (loginItem.status === 'error') return 'macOS didn’t accept the change. Try again in a moment.'
  if (requested && !loginItem.enabled) return 'Turned off in System Settings → General → Login Items'
  return 'Opens in the menu bar when you log in'
}

function AboutSection({ update, appVersion, daemon, onCheckForUpdates, onOpenWebDashboard }: Pick<
  UnifiedSettingsProps,
  'update' | 'appVersion' | 'daemon' | 'onCheckForUpdates' | 'onOpenWebDashboard'
>) {
  const busy = update.status === 'checking' || update.status === 'available'
    || update.status === 'downloading' || update.status === 'restarting'
  const disabled = busy || update.status === 'disabled' || update.status === 'unsupported' || update.status === 'downloaded'
  const attached = daemon?.role === 'attached'
  return (
    <div className="us-group">
      <div className="us-row us-about">
        <div className="us-row-copy">
          <span className="us-row-label">Tokmon {appVersion}</span>
          <span
            className="us-row-hint" data-state={update.status} role="status"
            title={update.status === 'error' && update.error ? update.error : undefined}
          >{updateStatusCopy(update)}</span>
        </div>
        <div className="us-row-control">
          <button type="button" className="us-btn" disabled={disabled} onClick={onCheckForUpdates}>
            {updateButtonLabel(update)}
          </button>
        </div>
      </div>
      <details className="us-diagnostics" open={attached || undefined}>
        <summary>
          <svg viewBox="0 0 8 12" width="7" height="10" aria-hidden="true" focusable="false"><path d="m1.5 1.5 4 4.5-4 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
          {attached
            ? daemon?.ownerKind === 'cli' ? 'Using the Tokmon CLI’s background service' : 'Using another Tokmon app’s background service'
            : 'Diagnostics'}
        </summary>
        <dl>
          {daemonDiagnostics(daemon).map(({ label, value }) => (
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      </details>
      <div className="us-row us-row--link">
        <button type="button" className="us-link" onClick={() => onOpenWebDashboard('/')}>
          Open Web Dashboard <span aria-hidden="true">↗</span>
        </button>
        <span className="us-row-hint">The same data in your browser, or on another device on your network</span>
      </div>
    </div>
  )
}

// ── Root ────────────────────────────────────────────────────────────────────

export const UnifiedSettings = React.memo(function UnifiedSettings(props: UnifiedSettingsProps) {
  const {
    config, snapshot, rawSnapshot, pins, platform, displayWidthPt, systemMode, layoutTheme,
    update, loginItem, appVersion, daemon, onPatchConfig, onSetLayoutTheme, onOpenWebDashboard,
    onCheckForUpdates, onToast, section = 'all',
  } = props

  // Ask the OS for the real login-item state when the full page opens, so the hint
  // reflects System Settings changes made since; the Menu Bar card doesn't need it.
  React.useEffect(() => {
    if (section === 'menubar') return
    void window.tokmon?.syncLoginItem?.().catch(() => {})
  }, [section])

  const builder = (
    <MenuBarBuilder
      config={config} snapshot={snapshot} pins={pins} platform={platform}
      displayWidthPt={displayWidthPt} onPatchConfig={onPatchConfig} onToast={onToast}
    />
  )

  if (section === 'menubar') {
    return (
      <div className="us-root" data-section="menubar">
        <Section title="Menu Bar" description="What Tokmon shows next to the clock.">{builder}</Section>
      </div>
    )
  }

  const loginUnavailable = loginItem.status === 'development' || loginItem.status === 'unsupported'
  const privacyKey = (config.privacyToggleKey || 'p').toUpperCase()
  return (
    <div className="us-root" data-section="all">
      <Section title="Desktop Style" description="How Tokmon opens from the menu bar. Switches instantly.">
        <DesktopStylePicker value={layoutTheme} onChange={onSetLayoutTheme} />
      </Section>

      <Section title="General">
        <div className="us-group">
          <Row label="Hide account names" hint="Shows initials instead of emails">
            <span className="us-inline">
              <kbd className="us-kbd" title={`Press ${privacyKey} anywhere in Tokmon`}>{privacyKey}</kbd>
              <Switch
                checked={config.privacyMode} label="Hide account names"
                onChange={value => onPatchConfig(next => ({ ...next, privacyMode: value }))}
              />
            </span>
          </Row>
          <Row label="Launch at login" hint={launchAtLoginHint(loginItem, config.tray.launchAtLogin)}>
            <Switch
              checked={config.tray.launchAtLogin} label="Launch at login" disabled={loginUnavailable}
              onChange={value => onPatchConfig(next => ({ ...next, tray: { ...next.tray, launchAtLogin: value } }))}
            />
          </Row>
        </div>
      </Section>

      <Section title="Menu Bar">{builder}</Section>

      <Section title="Appearance">
        <AppearanceControls config={config} systemMode={systemMode} platform={platform} onPatchConfig={onPatchConfig} />
      </Section>

      <Section title="Providers & Accounts">
        <ProvidersAndAccounts config={config} rawSnapshot={rawSnapshot} platform={platform} onPatchConfig={onPatchConfig} />
      </Section>

      <Section title="About & Updates">
        <AboutSection
          update={update} appVersion={appVersion} daemon={daemon}
          onCheckForUpdates={onCheckForUpdates} onOpenWebDashboard={onOpenWebDashboard}
        />
      </Section>
    </div>
  )
})
