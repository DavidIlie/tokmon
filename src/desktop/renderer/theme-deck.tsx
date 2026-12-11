// Theme 1 — Command Deck: one 680px two-pane deck under the menu bar. A fixed rail
// navigates, the stage shows one thing at a time, and nothing needs a back button.
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DesktopWindowRoute } from '../shared/desktop-contract'
import { formatAgo, formatCurrency } from '../../shared/format'
import {
  buildDesktopViewModel,
  type AccountDetailModel,
  type DesktopViewModel,
  type ModelSpendRow,
  type ProviderDetailModel,
  type TightLimitItem,
} from './desktop-models'
import {
  MAX_PINS,
  heroTokens,
  percentText,
  planLabel,
  resetLabel,
  severity,
  staleAgeLabel,
  togglePin,
  type OverviewTotals,
  type Quota,
  type Severity,
} from './presentation'
import { matchesPrivacyShortcut } from './privacy'
import { providerMark, providerMonogram } from './provider-icons'
import type { DesktopSurfaceProps } from './theme-props'
import { UnifiedSettings } from './unified-settings'
import './theme-deck.css'

// ── View ids ─────────────────────────────────────────────────────────────────
type ViewId = 'overview' | 'menubar' | 'settings' | `p:${string}`

const providerView = (providerId: string): ViewId => `p:${providerId}`
const providerIdOf = (view: ViewId): string | null => (view.startsWith('p:') ? view.slice(2) : null)

/** The window route each deck view reports upward. Menu Bar is a settings page. */
function routeOf(view: ViewId): DesktopWindowRoute {
  if (view === 'overview') return 'overview'
  if (view === 'settings' || view === 'menubar') return 'settings'
  return 'providers'
}

const TITLES: Record<'overview' | 'menubar' | 'settings', string> = {
  overview: 'Overview',
  menubar: 'Menu Bar',
  settings: 'Settings',
}

const EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)'
/** Widgets that own the arrow keys themselves; rail navigation stays out of their way. */

function isEditable(target: Element | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return target.isContentEditable || target.matches('input, textarea, select')
}

function clampPct(value: number | null): number {
  return value === null || !Number.isFinite(value) ? 0 : Math.max(0, Math.min(100, value))
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

/** Today's cross-provider totals; falls back to summing providers if the model has none. */
function todayTotals(model: DesktopViewModel): OverviewTotals | null {
  if (model.totals) return model.totals
  let tokens = 0
  let cost = 0
  let any = false
  for (const provider of model.providers) {
    const { todayTokens, todayCost } = provider.metric
    if (todayTokens === null && todayCost === null) continue
    any = true
    tokens += todayTokens ?? 0
    cost += todayCost ?? 0
  }
  return any ? { tokens, cost } : null
}

function dayLabel(now: number, daysAgo: number, long = true): string {
  if (daysAgo === 0) return 'Today'
  const date = new Date(now)
  date.setDate(date.getDate() - daysAgo)
  return date.toLocaleDateString(undefined, long
    ? { weekday: 'short', day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short' })
}

// ── Glyphs ───────────────────────────────────────────────────────────────────
const stroke = { fill: 'none', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' } as const

const ICONS = {
  overview: (
    <>
      <rect x="2.4" y="2.4" width="4.8" height="4.8" rx="1.3" fill="currentColor" />
      <rect x="8.8" y="2.4" width="4.8" height="4.8" rx="1.3" fill="currentColor" opacity=".55" />
      <rect x="2.4" y="8.8" width="4.8" height="4.8" rx="1.3" fill="currentColor" opacity=".55" />
      <rect x="8.8" y="8.8" width="4.8" height="4.8" rx="1.3" fill="currentColor" />
    </>
  ),
  menubar: (
    <>
      <rect x="2" y="3.2" width="12" height="9.6" rx="2.2" {...stroke} strokeWidth="1.5" />
      <path d="M2.4 6.6h11.2" {...stroke} strokeWidth="1.5" />
    </>
  ),
  settings: (
    <>
      <path d="M2.4 5h5.2M12 5h1.6M2.4 11H4M8.4 11h5.2" {...stroke} strokeWidth="1.5" />
      <circle cx="9.8" cy="5" r="1.9" {...stroke} strokeWidth="1.5" />
      <circle cx="6.2" cy="11" r="1.9" {...stroke} strokeWidth="1.5" />
    </>
  ),
  search: (
    <>
      <circle cx="7" cy="7" r="4.2" {...stroke} strokeWidth="1.6" />
      <path d="M10.2 10.2l3.2 3.2" {...stroke} strokeWidth="1.6" />
    </>
  ),
  eye: (
    <>
      <path d="M1.7 8S4 3.9 8 3.9 14.3 8 14.3 8 12 12.1 8 12.1 1.7 8 1.7 8z" {...stroke} strokeWidth="1.5" />
      <circle cx="8" cy="8" r="1.9" fill="currentColor" />
    </>
  ),
  eyeoff: (
    <>
      <path d="M1.7 8S4 3.9 8 3.9 14.3 8 14.3 8 12 12.1 8 12.1 1.7 8 1.7 8z" {...stroke} strokeWidth="1.5" />
      <path d="M3.2 12.8l9.6-9.6" {...stroke} strokeWidth="1.6" />
    </>
  ),
  arrow: <path d="M4.6 11.4l6.6-6.6M6 4.6h5.4V10" {...stroke} strokeWidth="1.7" />,
  pin: <path d="M8 10v4M5.4 2.4h5.2l-.8 3.8 2 3.4H4.2l2-3.4z" {...stroke} strokeWidth="1.5" />,
  check: <path d="M3.4 8.5l3 3 6.2-6.8" {...stroke} strokeWidth="1.9" />,
  refresh: <path d="M13.2 8a5.2 5.2 0 1 1-1.55-3.7M13.3 2.5v2.9h-2.9" {...stroke} strokeWidth="1.5" />,
  quit: <path d="M8 2.4v5.2M4.7 4.5a4.9 4.9 0 1 0 6.6 0" {...stroke} strokeWidth="1.5" />,
} as const

function Icon({ name, className = 'dk-g' }: { name: keyof typeof ICONS; className?: string }) {
  return <svg className={className} viewBox="0 0 16 16" aria-hidden="true" focusable="false">{ICONS[name]}</svg>
}

/** The provider's monochrome mark, or a two-letter monogram when it has none. */
function Mark({ providerId, name }: { providerId: string; name: string }) {
  const mark = providerMark(providerId)
  if (!mark) return <span className="dk-g dk-mono" aria-hidden="true">{providerMonogram(name)}</span>
  return (
    <svg className="dk-g" viewBox={mark.viewBox} preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">
      <path d={mark.path} fillRule={mark.fillRule ?? 'nonzero'} fill="currentColor" />
    </svg>
  )
}

function Meter({ pct, level, className, label, valueText }: {
  pct: number | null
  level?: Severity
  className?: string
  /** Set to expose the bar as a meter; decorative bars beside a printed number omit it. */
  label?: string
  valueText?: string
}) {
  const fill = clampPct(pct)
  const a11y = label
    ? { role: 'meter', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.round(fill), 'aria-valuetext': valueText }
    : { 'aria-hidden': true }
  return (
    <span className={className ? `dk-meter ${className}` : 'dk-meter'} data-lv={level} {...a11y}>
      <i style={{ transform: `scaleX(${fill / 100})` }} />
    </span>
  )
}

// ── Rail ─────────────────────────────────────────────────────────────────────
interface RailProps {
  model: DesktopViewModel
  today: OverviewTotals | null
  view: ViewId
  modLabel: string
  /** True while the pending navigation came from the keyboard: no pill slide. */
  instant: React.MutableRefObject<boolean>
  onSelect(view: ViewId): void
  onPalette(): void
}

const Rail = React.memo(function Rail({ model, today, view, modLabel, instant, onSelect, onPalette }: RailProps) {
  const nav = useRef<HTMLElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const pill = useRef<HTMLSpanElement>(null)
  const previous = useRef<ViewId | null>(null)
  const providerKey = model.providers.map(provider => provider.group.providerId).join('\n')

  // The pill is positioned from offsets, which ignore the pressed row's scale().
  const place = useCallback((animate: boolean) => {
    const root = nav.current
    const mark = pill.current
    const list = scroller.current
    if (!root || !mark || !list) return
    const item = root.querySelector<HTMLElement>('[aria-current="page"]')
    if (!item) { mark.style.opacity = '0'; return }
    const scrolls = list.contains(item)
    const top = item.offsetTop - (scrolls ? list.scrollTop : 0)
    // A row scrolled half out of the provider list keeps only its visible slice lit.
    const clipTop = scrolls ? Math.max(0, list.offsetTop - top) : 0
    const clipBottom = scrolls ? Math.max(0, top + item.offsetHeight - (list.offsetTop + list.clientHeight)) : 0
    mark.style.transition = animate ? '' : 'none'
    mark.style.transform = `translateY(${top}px)`
    mark.style.clipPath = clipTop || clipBottom ? `inset(${clipTop}px 0 ${clipBottom}px 0 round 8px)` : ''
    mark.style.opacity = clipTop + clipBottom >= item.offsetHeight ? '0' : '1'
    if (!animate) { void mark.offsetHeight; mark.style.transition = '' }
  }, [])

  useLayoutEffect(() => {
    const root = nav.current
    const list = scroller.current
    const changed = previous.current !== null && previous.current !== view
    previous.current = view
    const item = root?.querySelector<HTMLElement>('[aria-current="page"]')
    if (item && list?.contains(item)) {
      const offset = item.offsetTop - list.offsetTop
      if (offset < list.scrollTop) list.scrollTop = offset
      else if (offset + item.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = offset + item.offsetHeight - list.clientHeight
    }
    place(changed && !instant.current)
    // Arrow keys move the selection; a focus ring already in the rail follows it.
    if (changed && instant.current && item && root?.contains(document.activeElement)) item.focus({ preventScroll: true })
  }, [view, providerKey, place, instant])

  useEffect(() => {
    const root = nav.current
    if (!root) return
    const observer = new ResizeObserver(() => place(false))
    observer.observe(root)
    return () => observer.disconnect()
  }, [place])

  const item = (id: ViewId, icon: React.ReactNode, name: string, extra?: React.ReactNode) => (
    <button
      type="button" className="dk-nav-item" data-id={id}
      aria-current={view === id ? 'page' : undefined} onClick={() => onSelect(id)}
    >
      {icon}
      <span className="dk-nav-name">{name}</span>
      {extra}
    </button>
  )

  return (
    <aside className="dk-rail" aria-label="Tokmon navigation">
      <div className="dk-rail-top">
        <span className="dk-wordmark">tokmon</span>
        <button type="button" className="dk-search" aria-label={`Search, ${modLabel}K`} onClick={onPalette}>
          <Icon name="search" className="dk-search-g" />
          <span>Search</span>
          <kbd className="dk-kbd">{modLabel}K</kbd>
        </button>
      </div>

      <div className="dk-sum">
        <span className="dk-cap">Today</span>
        <div className="dk-sum-n"><b>{today ? heroTokens(today.tokens) : '—'}</b><span>tok</span></div>
        <div className="dk-sum-c">
          {today && (today.tokens > 0 || today.cost > 0)
            ? <><b>{formatCurrency(today.cost)}</b> spent</>
            : 'No usage yet'}
        </div>
      </div>

      <nav className="dk-nav" ref={nav} aria-label="Sections">
        <span className="dk-nav-pill" ref={pill} aria-hidden="true" />
        <div className="dk-nav-scroll" ref={scroller} onScroll={() => place(false)}>
          {item('overview', <Icon name="overview" />, 'Overview')}
          {model.providers.length > 0 && <span className="dk-nav-sec dk-cap">Providers</span>}
          {model.providers.map(provider => {
            const id = providerView(provider.group.providerId)
            const { metric } = provider
            const used = percentText(metric.usedPct)
            return (
              <button
                key={id} type="button" className="dk-nav-item dk-nav-prov" data-id={id}
                aria-current={view === id ? 'page' : undefined}
                aria-label={[
                  provider.viaCliProxy ? `${provider.group.name} via CLIProxy` : provider.group.name,
                  metric.usedPct === null ? 'no quota data' : `${used} used`,
                  metric.active ? 'active now' : null,
                ].filter(Boolean).join(', ')}
                onClick={() => onSelect(id)}
              >
                <Mark providerId={provider.group.providerId} name={provider.group.name} />
                {metric.active && <i className="dk-live dk-nav-live" title="Active now" />}
                <span className="dk-nav-name">
                  {provider.group.name}
                  {provider.viaCliProxy && <em title="Quota read through CLIProxy">CLIProxy</em>}
                </span>
                <span className="dk-nav-pct">{used}</span>
                <Meter pct={metric.usedPct} level={metric.sev} className="dk-nav-meter" />
              </button>
            )
          })}
        </div>
        <span className="dk-nav-gap" />
        {item('menubar', <Icon name="menubar" />, 'Menu Bar')}
        {item('settings', <Icon name="settings" />, 'Settings', <kbd className="dk-kbd">{modLabel},</kbd>)}
      </nav>
    </aside>
  )
})

// ── Overview stage ───────────────────────────────────────────────────────────
const SpendChart = React.memo(function SpendChart({ series, now }: { series: readonly number[]; now: number }) {
  const [hot, setHot] = useState<number | null>(null)
  const days = useMemo(() => series.slice(-14).map(value => (Number.isFinite(value) && value > 0 ? value : 0)), [series])
  const total = days.reduce((sum, value) => sum + value, 0)
  const last = days.length - 1

  if (days.length === 0 || total <= 0) {
    return (
      <div className="dk-block dk-card dk-chart">
        <div className="dk-chart-h"><b>Last 14 days</b><span>No spend yet</span></div>
        <div className="dk-chart-empty">
          <span className="dk-chart-base" aria-hidden="true" />
          <p>Daily spend shows up here once a provider reports usage.</p>
        </div>
      </div>
    )
  }

  const max = Math.max(...days)
  const active = hot !== null && hot <= last ? hot : null
  const readout = active === null
    ? `${formatCurrency(total)} total`
    : `${dayLabel(now, last - active)} · ${formatCurrency(days[active]!)}`
  return (
    <div className="dk-block dk-card dk-chart">
      <div className="dk-chart-h"><b>Last {days.length} days</b><span>{readout}</span></div>
      {/* The readout follows the pointer with no animation: it is seen dozens of times a day. */}
      <div
        className="dk-bars" data-hot={active !== null || undefined} role="img"
        aria-label={`Spend over the last ${days.length} days, ${formatCurrency(total)} total, ${formatCurrency(days[last]!)} today`}
        onPointerOver={event => {
          const bar = (event.target as HTMLElement).closest<HTMLElement>('[data-i]')
          setHot(bar ? Number(bar.dataset.i) : null)
        }}
        onPointerLeave={() => setHot(null)}
      >
        {days.map((value, index) => (
          <span
            key={index} className="dk-bar" data-i={index}
            data-now={index === last || undefined} data-hot={index === active || undefined}
          >
            <i style={{ height: value > 0 ? `${Math.max(4, (value / max) * 100)}%` : undefined }} />
          </span>
        ))}
      </div>
      <div className="dk-chart-x"><span>{dayLabel(now, last, false)}</span><span>Today</span></div>
    </div>
  )
})

const OverviewStage = React.memo(function OverviewStage({ model, today, now, status, onOpen, onSettings }: {
  model: DesktopViewModel
  today: OverviewTotals | null
  now: number
  status: { text: string; warn: boolean }
  onOpen(view: ViewId): void
  onSettings(): void
}) {
  if (model.providers.length === 0) {
    return (
      <div className="dk-empty">
        <b>No accounts yet</b>
        <p>Sign in to Claude, Codex, Antigravity or another supported CLI. Tokmon picks it up on its own.</p>
        <button type="button" className="dk-btn" onClick={onSettings}>Open Settings</button>
      </div>
    )
  }
  const monthCost = model.providers.reduce((sum, provider) => sum + provider.monthCost, 0)
  // Window first: when the row truncates, the account goes before the window name does.
  const nameOf = (item: TightLimitItem) => [item.quotaLabel, item.accountLabel].filter(Boolean).join(' · ')
  return (
    <>
      <div className="dk-block dk-hero">
        <div>
          <span className="dk-cap">Spend today</span>
          <div className="dk-hero-n dk-cost">{today ? formatCurrency(today.cost) : '—'}</div>
          <span className="dk-hero-s">{monthCost > 0 ? `${formatCurrency(monthCost)} this month` : 'No spend this month'}</span>
        </div>
        <div>
          <span className="dk-cap">Tokens today</span>
          <div className="dk-hero-n">{today ? heroTokens(today.tokens) : '—'}</div>
          <span className="dk-hero-s">{plural(model.totalAccountCount, 'account')}, {plural(model.providers.length, 'provider')}</span>
        </div>
      </div>

      <SpendChart series={model.series} now={now} />

      <div className="dk-block">
        <div className="dk-cap dk-block-cap">Closest to a limit<span>least headroom first</span></div>
        {model.tightestLimits.length === 0
          ? <p className="dk-quiet">No provider has reported a limit yet.</p>
          : (
            <div className="dk-head-list">
              {model.tightestLimits.map(item => (
                <button
                  key={item.providerId} type="button" className="dk-head-row"
                  aria-label={`${item.providerName}, ${nameOf(item)}, ${percentText(item.remainingPct)} left. Open ${item.providerName}`}
                  onClick={() => onOpen(providerView(item.providerId))}
                >
                  <Mark providerId={item.providerId} name={item.providerName} />
                  <span className="dk-head-name">{item.providerName}<small>{nameOf(item)}</small></span>
                  <Meter pct={item.usedPct} level={item.sev} />
                  <span className="dk-head-left">{percentText(item.remainingPct)} left</span>
                </button>
              ))}
            </div>
          )}
      </div>

      <p className="dk-foot" data-warn={status.warn || undefined}>{status.text}</p>
    </>
  )
})

// ── Provider stage ───────────────────────────────────────────────────────────
function QuotaRow({ quota, subject, now }: { quota: Quota; subject: string; now: number }) {
  const reset = resetLabel(quota.resetsAt, now)
  if (!quota.bounded) {
    return (
      <div className="dk-win">
        <span className="dk-win-k" title={quota.label}>{quota.label}</span>
        <span className="dk-win-v">{quota.valueText}</span>
        <span className="dk-win-r">{reset?.toLowerCase()}</span>
      </div>
    )
  }
  const used = percentText(quota.used)
  return (
    <div className="dk-win">
      <span className="dk-win-k" title={quota.label}>{quota.label}</span>
      <Meter
        pct={quota.used} level={severity(quota.remaining)} label={`${subject} ${quota.label}`}
        valueText={`${quota.valueText}${reset ? `, ${reset.toLowerCase()}` : ''}`}
      />
      <b className="dk-win-p">{used}</b>
      <span className="dk-win-r">{reset?.toLowerCase()}</span>
    </div>
  )
}

function AccountCard({ entry, providerName, showPlan, removable, flash, now, onFlashEnd, onRemove }: {
  entry: AccountDetailModel
  providerName: string
  showPlan: boolean
  removable: boolean
  flash: boolean
  now: number
  onFlashEnd(): void
  onRemove(account: AccountDetailModel['account']): void
}) {
  const { account, quotas, fresh } = entry
  const plan = showPlan ? planLabel(entry.plan) : ''
  const pending = account.billingState === 'pending' && quotas.length === 0
  return (
    <section
      className="dk-card dk-acc" data-acc={account.id} data-flash={flash || undefined}
      aria-label={`${providerName} account ${entry.identity}`} onAnimationEnd={onFlashEnd}
    >
      <div className="dk-acc-h">
        <b>{entry.identity}</b>
        {plan && <span className="dk-acc-plan">{plan}</span>}
        {entry.active && <i className="dk-live" role="img" aria-label="Active now" title="Active now" />}
        <span className="dk-sp" />
        {account.dashboard && (
          <span className="dk-acc-day"><b>{formatCurrency(entry.todayCost)}</b> · {heroTokens(entry.todayTokens)} today</span>
        )}
        {removable && (
          <button
            type="button" className="dk-link"
            title={`Remove ${entry.identity} from Tokmon. Provider files and sign-in are not changed.`}
            aria-label={`Remove ${entry.identity} from Tokmon`}
            onClick={() => onRemove(account)}
          >Remove</button>
        )}
      </div>
      {fresh === 'error'
        ? <p className="dk-note" data-tone="crit" role="alert">{entry.error || 'Could not refresh. Check that this account is signed in.'}</p>
        : entry.error
          ? <p className="dk-note">{entry.error}</p>
          : fresh === 'stale' && <p className="dk-note" data-tone="warn">{staleAgeLabel(account, now)}</p>}
      <div className="dk-wins" data-dim={fresh === 'error' || undefined}>
        {quotas.length > 0
          ? quotas.map(quota => <QuotaRow key={quota.key} quota={quota} subject={`${providerName} ${entry.identity}`} now={now} />)
          : <p className="dk-quiet">{pending ? 'Loading…' : 'No live quota for this account.'}</p>}
      </div>
    </section>
  )
}

const ProviderStage = React.memo(function ProviderStage({ provider, models, computer, flash, now, onFlashEnd, onRemoveAccount }: {
  provider: ProviderDetailModel
  models: readonly ModelSpendRow[]
  computer: string
  /** Account id to ring once, after a palette jump to that account. */
  flash: string | null
  now: number
  onFlashEnd(): void
  onRemoveAccount(account: AccountDetailModel['account']): void
}) {
  const root = useRef<HTMLDivElement>(null)
  const { group, metric, accounts } = provider
  const multi = accounts.length > 1
  const activeCount = accounts.filter(account => account.active).length
  const hasUsage = metric.todayTokens !== null || provider.monthTokens > 0

  const modelRows = useMemo(() => {
    const own = models.filter(row => row.providerId === group.providerId
      && typeof row.model === 'string' && row.model.length > 0)
    const byCost = own.some(row => row.cost > 0)
    const weight = (row: ModelSpendRow) => {
      const value = byCost ? row.cost : row.tokens
      return Number.isFinite(value) && value > 0 ? value : 0
    }
    const total = own.reduce((sum, row) => sum + weight(row), 0)
    if (total <= 0) return []
    return own
      .map(row => ({ row, pct: (weight(row) / total) * 100 }))
      .filter(entry => entry.pct > 0)
      .slice(0, 5)
  }, [models, group.providerId])

  useLayoutEffect(() => {
    if (!flash) return
    for (const card of root.current?.querySelectorAll<HTMLElement>('[data-acc]') ?? []) {
      if (card.dataset.acc === flash) card.scrollIntoView({ block: 'nearest' })
    }
  }, [flash])

  const subline = [
    group.sharedPlan,
    accounts.length === 0 ? 'Local usage logs' : plural(accounts.length, 'account'),
    multi ? `${activeCount} active now` : null,
  ].filter(Boolean).join(' · ')
  const tiles: Array<[string, number, number]> = [
    ['Today', provider.todayCost, provider.todayTokens],
    ['This week', provider.weekCost, provider.weekTokens],
    ['This month', provider.monthCost, provider.monthTokens],
  ]

  return (
    <div ref={root}>
      <header className="dk-ph">
        <span className="dk-ph-ico"><Mark providerId={group.providerId} name={group.name} /></span>
        <div className="dk-ph-t">
          <h2>
            <span>{group.name}</span>
            {provider.viaCliProxy && <span className="dk-tag" title="Quota read through CLIProxy">CLIProxy</span>}
          </h2>
          <p>{subline}</p>
        </div>
        <div className="dk-ph-r">
          <b className="dk-cost">{metric.todayCost === null ? '—' : formatCurrency(metric.todayCost)}</b>
          <span>{metric.todayTokens === null ? 'No local usage' : `${heroTokens(metric.todayTokens)} tok today`}</span>
        </div>
      </header>

      <div className="dk-block">
        <div className="dk-cap dk-block-cap">{multi ? 'Accounts' : 'Limits'}</div>
        {accounts.length === 0
          ? <p className="dk-quiet">No account reports limits for this provider.</p>
          : accounts.map(entry => (
            <AccountCard
              key={entry.account.id} entry={entry} providerName={group.name}
              showPlan={group.sharedPlan === null} removable={multi && entry.account.source === 'auto'}
              flash={flash === entry.account.id} now={now}
              onFlashEnd={onFlashEnd} onRemove={onRemoveAccount}
            />
          ))}
      </div>

      {hasUsage && (
        <div className="dk-block">
          <div className="dk-cap dk-block-cap">Used on this {computer}</div>
          <div className="dk-tiles">
            {tiles.map(([label, cost, tokens]) => (
              <div key={label} className="dk-card dk-tile">
                <span>{label}</span>
                <b>{formatCurrency(cost)}</b>
                <span>{heroTokens(tokens)} tok</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {modelRows.length > 0 && (
        <div className="dk-block">
          <div className="dk-cap dk-block-cap">Models today</div>
          {modelRows.map(({ row, pct }) => (
            <div
              key={row.model} className="dk-model"
              title={`${row.model}: ${formatCurrency(row.cost)}, ${heroTokens(row.tokens)} tokens`}
            >
              <span>{row.model}</span>
              <Meter pct={pct} />
              <b>{percentText(pct)}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  )
})

// ── Command palette ──────────────────────────────────────────────────────────
interface PaletteItem {
  id: string
  label: string
  hint: string
  /** Extra search text that is not shown. */
  keys?: string
  kbd?: string
  icon: React.ReactNode
  run(): void
}

const NO_ITEMS: PaletteItem[] = []
const PALETTE_CLOSED = { open: false, query: '', index: 0 }
const PALETTE_LIST_ID = 'dk-palette-list'

/** Opens, filters and closes with no animation: it is used far too often to wait on. */
function Palette({ query, items, index, onQuery, onIndex, onRun, onClose }: {
  query: string
  items: readonly PaletteItem[]
  index: number
  onQuery(query: string): void
  onIndex(index: number): void
  onRun(index: number): void
  onClose(): void
}) {
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }) }, [])
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index, items])
  return (
    <div className="dk-pal" onPointerDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <div className="dk-pal-box" role="dialog" aria-modal="true" aria-label="Search Tokmon">
        <label className="dk-pal-in">
          <Icon name="search" />
          <input
            ref={input} type="text" role="combobox" aria-expanded="true" aria-autocomplete="list"
            aria-controls={PALETTE_LIST_ID}
            aria-activedescendant={items[index] ? `${PALETTE_LIST_ID}-${index}` : undefined}
            autoComplete="off" spellCheck={false} placeholder="Jump to a provider, account or action"
            value={query} onChange={event => onQuery(event.target.value)}
          />
          <kbd className="dk-kbd">esc</kbd>
        </label>
        <ul
          className="dk-pal-list" id={PALETTE_LIST_ID} ref={list} role="listbox" aria-label="Results"
          onMouseDown={event => event.preventDefault()}
        >
          {items.length === 0
            ? <li className="dk-pal-none" role="presentation">Nothing matches “{query.trim()}”</li>
            : items.map((item, position) => (
              <li
                key={item.id} id={`${PALETTE_LIST_ID}-${position}`} className="dk-pal-it" role="option"
                aria-selected={position === index}
                // pointermove, not pointerenter: a list scrolling under a still pointer must not steal the selection.
                onPointerMove={() => { if (position !== index) onIndex(position) }}
                onClick={() => onRun(position)}
              >
                {item.icon}
                <span>{item.label}</span>
                <small>{item.hint}</small>
                {item.kbd && <kbd className="dk-kbd">{item.kbd}</kbd>}
              </li>
            ))}
        </ul>
      </div>
    </div>
  )
}

// ── Command Deck ─────────────────────────────────────────────────────────────
export const CommandDeckView = React.memo(function CommandDeckView(props: DesktopSurfaceProps) {
  const { state, snapshot, rawSnapshot, config, pins, storedPins, refreshing, now, route } = props
  const model = useMemo(
    () => buildDesktopViewModel(props.snapshot, props.config, props.now),
    [props.snapshot, props.config, props.now],
  )
  const today = useMemo(() => todayTotals(model), [model])

  const [view, setView] = useState<ViewId>(() => (route === 'settings' ? 'settings' : 'overview'))
  const [palette, setPalette] = useState(PALETTE_CLOSED)
  const [flash, setFlash] = useState<string | null>(null)
  const deck = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLDivElement>(null)
  const navInstant = useRef(false)
  const returnFocus = useRef<HTMLElement | null>(null)
  const painted = useRef(false)

  const detached = state.popoverDetached
  const onTop = state.popoverAlwaysOnTop
  const mac = state.platform === 'darwin'
  const modLabel = mac ? '⌘' : 'Ctrl '
  const privacy = config.privacyMode
  const privacyKey = config.privacyToggleKey.toUpperCase()

  // A provider that left the snapshot (disabled, signed out) falls back to Overview.
  const selectedId = providerIdOf(view)
  const provider = selectedId ? model.providers.find(candidate => candidate.group.providerId === selectedId) ?? null : null
  const activeView: ViewId = selectedId && !provider ? 'overview' : view
  const title = provider ? provider.group.name : TITLES[activeView as keyof typeof TITLES] ?? TITLES.overview

  // Callbacks read the latest props through a ref so the key listener binds once.
  const latest = useRef(props)
  latest.current = props
  const viewRef = useRef(activeView)
  viewRef.current = activeView

  const go = useCallback((next: ViewId, instant = false, flashAccount: string | null = null) => {
    navInstant.current = instant
    setFlash(flashAccount)
    setView(next)
    const nextRoute = routeOf(next)
    if (nextRoute !== latest.current.route) latest.current.onRouteChange(nextRoute)
  }, [])
  const select = useCallback((next: ViewId) => go(next), [go])
  const openSettings = useCallback(() => go('settings'), [go])
  const clearFlash = useCallback(() => setFlash(null), [])

  // Main can ask for a route (tray menu → Settings). Ours wins when it already matches.
  const firstProvider = model.providers[0]?.group.providerId ?? null
  useEffect(() => {
    if (routeOf(viewRef.current) === route) return
    navInstant.current = true
    setFlash(null)
    setView(route === 'settings' ? 'settings' : route === 'providers' && firstProvider ? providerView(firstProvider) : 'overview')
    // Only a route change from outside should move the deck, not a provider list refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [route])

  // Sync App's route back to overview when the selected provider leaves the snapshot
  // so Escape doesn't require two presses to close the docked popover.
  useEffect(() => {
    if (selectedId && !provider) go('overview', true)
  }, [selectedId, provider, go])

  // When detached, the deck fills the resizable window height. When docked,
  // cap max-height to the clipping host so the popover can both grow and shrink.
  useLayoutEffect(() => {
    const root = deck.current
    if (!root) return
    let host = root.parentElement
    while (host && getComputedStyle(host).overflowY === 'visible') host = host.parentElement
    if (!host) return
    const frame = host
    const sync = () => {
      if (detached) {
        root.style.height = `${frame.clientHeight}px`
        root.style.maxHeight = ''
      } else {
        root.style.height = ''
        root.style.maxHeight = `${frame.clientHeight}px`
      }
    }
    const observer = new ResizeObserver(sync)
    observer.observe(frame)
    sync()
    return () => {
      observer.disconnect()
      root.style.height = ''
      root.style.maxHeight = ''
    }
  }, [detached])

  // Pointer navigation gets a short entrance; keyboard and palette jumps are instant.
  useLayoutEffect(() => {
    const element = stage.current
    if (element) element.scrollTop = 0
    if (painted.current && !navInstant.current && element?.animate) {
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      element.animate(
        reduced
          ? [{ opacity: 0 }, { opacity: 1 }]
          : [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }],
        { duration: 180, easing: EASE_OUT },
      )
    }
    painted.current = true
    navInstant.current = false
  }, [activeView])

  const togglePrivacy = useCallback(() => {
    const hide = !latest.current.config.privacyMode
    latest.current.onPatchConfig(next => ({ ...next, privacyMode: !next.privacyMode }))
    latest.current.onToast(hide ? 'Privacy on — account identities hidden.' : 'Privacy off — account identities shown.')
  }, [])
  const toggleDetach = useCallback(() => {
    const { state: current, onSetDetached } = latest.current
    onSetDetached(!current.popoverDetached, current.popoverAlwaysOnTop)
  }, [])
  const toggleOnTop = useCallback(() => {
    latest.current.onSetDetached(true, !latest.current.state.popoverAlwaysOnTop)
  }, [])
  const refresh = useCallback(() => latest.current.onRefresh(), [])
  const quit = useCallback(() => latest.current.onQuit(), [])
  const removeAccount = useCallback((account: AccountDetailModel['account']) => latest.current.onRemoveAccount(account), [])

  const togglePinned = useCallback((providerId: string) => {
    const current = latest.current
    // Saved slots held by a disabled provider still count toward the limit.
    const result = togglePin(current.storedPins.length > 0 ? current.storedPins : current.pins, providerId)
    if (result.rejected) {
      current.onToast(`The menu bar holds up to ${MAX_PINS} providers. Remove one in Menu Bar first.`)
      return
    }
    current.onPatchConfig(next => ({
      ...next,
      tray: { ...next.tray, pinnedProviders: result.pins, pins: [], pinnedAccount: null },
    }))
  }, [])

  // ── Palette ────────────────────────────────────────────────────────────────
  const openPalette = useCallback(() => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setPalette({ open: true, query: '', index: 0 })
  }, [])
  const closePalette = useCallback((restore = true) => {
    setPalette(PALETTE_CLOSED)
    if (restore) returnFocus.current?.focus({ preventScroll: true })
    returnFocus.current = null
  }, [])
  const dismissPalette = useCallback(() => closePalette(true), [closePalette])
  const setQuery = useCallback((query: string) => setPalette({ open: true, query, index: 0 }), [])
  const setIndex = useCallback((index: number) => setPalette(current => ({ ...current, index })), [])

  const items = useMemo<PaletteItem[]>(() => {
    if (!palette.open) return NO_ITEMS
    const list: PaletteItem[] = [{
      id: 'overview', label: 'Overview', hint: 'All providers at a glance',
      icon: <Icon name="overview" />, run: () => go('overview', true),
    }]
    for (const entry of model.providers) {
      const id = entry.group.providerId
      const usage = entry.metric.usedPct === null ? 'No quota data' : `${percentText(entry.metric.usedPct)} used`
      const spend = entry.metric.todayCost === null ? '' : ` · ${formatCurrency(entry.metric.todayCost)} today`
      list.push({
        id: `p:${id}`, label: entry.group.name, hint: `${usage}${spend}`,
        keys: `${entry.viaCliProxy ? 'cliproxy ' : ''}${entry.accounts.length === 1 ? entry.accounts[0]!.identity : ''}`,
        icon: <Mark providerId={id} name={entry.group.name} />, run: () => go(providerView(id), true),
      })
    }
    for (const entry of model.providers) {
      if (entry.accounts.length < 2) continue
      const id = entry.group.providerId
      for (const account of entry.accounts) {
        list.push({
          id: `a:${account.account.id}`, label: account.identity, hint: `${entry.group.name} account`,
          keys: account.plan ?? '', icon: <Mark providerId={id} name={entry.group.name} />,
          run: () => go(providerView(id), true, account.account.id),
        })
      }
    }
    list.push(
      { id: 'menubar', label: 'Menu Bar', hint: 'Choose what the menu bar shows', icon: <Icon name="menubar" />, run: () => go('menubar', true) },
      { id: 'settings', label: 'Settings', hint: 'Appearance, privacy, providers', kbd: `${modLabel},`, icon: <Icon name="settings" />, run: () => go('settings', true) },
      {
        id: 'privacy', label: privacy ? 'Show account names' : 'Hide account names', hint: 'Privacy', keys: 'toggle privacy',
        kbd: privacyKey, icon: <Icon name={privacy ? 'eye' : 'eyeoff'} />, run: togglePrivacy,
      },
      {
        id: 'detach', label: detached ? 'Dock to menu bar' : 'Detach window', hint: 'Window', keys: 'detach dock float',
        kbd: 'D', icon: <Icon name="arrow" />, run: toggleDetach,
      },
    )
    if (detached) {
      list.push({
        id: 'ontop', label: onTop ? 'Stop keeping on top' : 'Keep on top', hint: 'Window', keys: 'pin always on top',
        icon: <Icon name="pin" />, run: toggleOnTop,
      })
    }
    list.push(
      { id: 'refresh', label: 'Refresh', hint: 'Fetch usage and limits now', kbd: `${modLabel}R`, icon: <Icon name="refresh" />, run: refresh },
      { id: 'quit', label: 'Quit Tokmon', hint: 'App', keys: 'exit close', icon: <Icon name="quit" />, run: quit },
    )
    return list
  }, [palette.open, model, privacy, privacyKey, detached, onTop, modLabel, go, togglePrivacy, toggleDetach, toggleOnTop, refresh, quit])

  const matches = useMemo(() => {
    const words = palette.query.toLowerCase().split(/\s+/).filter(Boolean)
    if (words.length === 0) return items
    return items.filter(item => {
      const haystack = `${item.label} ${item.hint} ${item.keys ?? ''}`.toLowerCase()
      return words.every(word => haystack.includes(word))
    })
  }, [items, palette.query])
  const paletteIndex = Math.min(palette.index, Math.max(0, matches.length - 1))

  const matchesRef = useRef(matches)
  matchesRef.current = matches
  const runPalette = useCallback((index: number) => {
    const item = matchesRef.current[index]
    if (!item) return
    closePalette(false)
    item.run()
    stage.current?.focus({ preventScroll: true })
  }, [closePalette])

  // The shell resets the route when the docked deck hides; the palette goes with it.
  useEffect(() => window.tokmon?.subscribePopoverHidden?.(() => {
    setPalette(PALETTE_CLOSED)
    returnFocus.current = null
  }), [])

  // ── Keyboard model ─────────────────────────────────────────────────────────
  const live = useRef({ paletteOpen: false, paletteIndex: 0, order: [] as ViewId[] })
  live.current = {
    paletteOpen: palette.open,
    paletteIndex,
    order: ['overview', ...model.providers.map(entry => providerView(entry.group.providerId)), 'menubar', 'settings'],
  }

  // While the palette is open it is modal: its keys are taken in the capture phase,
  // ahead of the shell's own shortcuts, and nothing else fires underneath it.
  useEffect(() => {
    if (!palette.open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing) return
      event.stopPropagation()
      const key = event.key
      if (key === 'Escape' || ((event.metaKey || event.ctrlKey) && key.toLowerCase() === 'k')) {
        event.preventDefault()
        closePalette(true)
      } else if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault()
        const count = matchesRef.current.length
        if (count > 0) setIndex((live.current.paletteIndex + (key === 'ArrowDown' ? 1 : -1) + count) % count)
      } else if (key === 'Enter') {
        event.preventDefault()
        runPalette(live.current.paletteIndex)
      } else if (key === 'Tab') event.preventDefault()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [palette.open, closePalette, runPalette, setIndex])

  // Intercept Escape on Deck-local views and ⌘, (so Menu Bar -> Settings goes
  // to Settings instead of Overview) in capture phase before the shell listener.
  useEffect(() => {
    const onCapture = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented || live.current.paletteOpen) return
      const target = event.target instanceof Element ? event.target : null
      if (event.key === 'Escape') {
        if (isEditable(target)) return
        if (viewRef.current !== 'overview') {
          event.preventDefault()
          event.stopImmediatePropagation()
          go('overview', true)
        }
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key === ',') {
        event.preventDefault()
        event.stopImmediatePropagation()
        go(viewRef.current === 'settings' ? 'overview' : 'settings', true)
      }
    }
    window.addEventListener('keydown', onCapture, true)
    return () => window.removeEventListener('keydown', onCapture, true)
  }, [go])

  // Everything else bubbles first, so a control in the stage, or the shell's own
  // listener, can take a key by preventing its default.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || live.current.paletteOpen) return
      const target = event.target instanceof Element ? event.target : null
      const editable = isEditable(target)
      const key = event.key.toLowerCase()
      const claim = () => { event.preventDefault(); event.stopImmediatePropagation() }

      if (event.metaKey || event.ctrlKey) {
        if (event.altKey || event.shiftKey) return
        if (key === 'k') { claim(); openPalette() }
        else if (key === ',') { claim(); go(viewRef.current === 'settings' ? 'overview' : 'settings', true) }
        else if (key === 'r') { claim(); refresh() }
        return
      }
      if (event.altKey) return

      if (event.key === 'Escape') {
        if (viewRef.current !== 'overview') {
          claim()
          go('overview', true)
        }
        return
      }
      if (matchesPrivacyShortcut({
        key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey, altKey: event.altKey,
        shiftKey: event.shiftKey, repeat: event.repeat, editable,
      }, latest.current.config.privacyToggleKey)) { claim(); togglePrivacy(); return }
      if (editable) return

      if (event.key === '/') { claim(); openPalette(); return }
      if (event.shiftKey) return
      if (key === 'd' && !event.repeat) { claim(); toggleDetach(); return }
      if (
        (event.key === 'ArrowDown' || event.key === 'ArrowUp')
        && (target === document.body || target?.closest('.dk-rail') !== null)
      ) {
        claim()
        const order = live.current.order
        const index = order.indexOf(viewRef.current)
        const next = order[Math.max(0, Math.min(order.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))]
        if (next && next !== viewRef.current) go(next, true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [go, openPalette, refresh, toggleDetach, togglePrivacy])

  // ── Render ─────────────────────────────────────────────────────────────────
  const status = state.connection === 'live' || state.connection === 'connecting'
    ? { text: refreshing ? 'Updating…' : `Updated ${formatAgo(snapshot.generatedAt, now)}`, warn: false }
    : { text: state.connection === 'error' ? 'Background service unavailable' : 'Reconnecting…', warn: true }
  const pinned = provider ? pins.includes(provider.group.providerId) : false
  const pinLabel = pinned ? 'In menu bar' : 'Add to menu bar'

  return (
    <div className="dk-deck" ref={deck} data-detached={detached} data-platform={state.platform}>
      <Rail
        model={model} today={today} view={activeView} modLabel={modLabel} instant={navInstant}
        onSelect={select} onPalette={openPalette}
      />

      <section className="dk-stage" aria-label={title}>
        <header className="dk-tb">
          <h1>{title}</h1>
          {provider && (
            <button
              type="button" className="dk-tb-chip" aria-pressed={pinned} aria-label={pinLabel} title={pinLabel}
              onClick={() => togglePinned(provider.group.providerId)}
            >
              <Icon name={pinned ? 'check' : 'menubar'} className="dk-tb-chip-g" />
              <span>{pinLabel}</span>
            </button>
          )}
          <span className="dk-tb-space" />
          <button
            type="button" className="dk-tb-btn" data-busy={refreshing || undefined}
            aria-label={`Refresh. ${status.text}`} title={`Refresh (${modLabel}R) · ${status.text}`} onClick={refresh}
          >
            <Icon name="refresh" className="dk-tb-g dk-tb-spin" /><kbd className="dk-kbd">{modLabel}R</kbd>
          </button>
          <button
            type="button" className="dk-tb-btn" aria-pressed={privacy}
            aria-label="Hide account names" title={`Hide account names (${privacyKey})`} onClick={togglePrivacy}
          >
            <Icon name={privacy ? 'eyeoff' : 'eye'} className="dk-tb-g" /><kbd className="dk-kbd">{privacyKey}</kbd>
          </button>
          {detached && (
            <button
              type="button" className="dk-tb-btn" aria-pressed={onTop}
              aria-label="Pin on top" title="Keep this window above the others" onClick={toggleOnTop}
            >
              <Icon name="pin" className="dk-tb-g" />
            </button>
          )}
          <button
            type="button" className="dk-tb-btn dk-tb-detach"
            title={detached ? 'Dock under the menu bar (D)' : 'Detach as a floating window (D)'} onClick={toggleDetach}
          >
            <span>{detached ? 'Dock' : 'Detach'}</span>
            <Icon name="arrow" className="dk-tb-arrow" />
            <kbd className="dk-kbd">D</kbd>
          </button>
        </header>

        <div className="dk-view" ref={stage} tabIndex={-1}>
          {provider ? (
            <ProviderStage
              key={provider.group.providerId} provider={provider} models={model.modelsByRange.today}
              computer={mac ? 'Mac' : 'computer'} flash={flash} now={now}
              onFlashEnd={clearFlash} onRemoveAccount={removeAccount}
            />
          ) : activeView === 'menubar' || activeView === 'settings' ? (
            <>
              <UnifiedSettings
                key={activeView} section={activeView === 'menubar' ? 'menubar' : 'all'}
                config={config} snapshot={snapshot} rawSnapshot={rawSnapshot} pins={pins}
                platform={state.platform} displayWidthPt={state.displayWidthPt} systemMode={state.systemMode}
                layoutTheme={state.layoutTheme} update={state.update} loginItem={state.loginItem}
                appVersion={state.appVersion} daemon={state.daemon}
                onPatchConfig={props.onPatchConfig} onSetLayoutTheme={props.onSetLayoutTheme}
                onOpenWebDashboard={props.onOpenWebDashboard} onCheckForUpdates={props.onCheckForUpdates}
                onToast={props.onToast}
              />
              {activeView === 'settings' && (
                <p className="dk-foot">
                  <span>Everything stays on this {mac ? 'Mac' : 'computer'}.</span>
                  <button type="button" className="dk-link" onClick={quit}>Quit Tokmon</button>
                </p>
              )}
            </>
          ) : (
            <OverviewStage
              model={model} today={today} now={now} status={status}
              onOpen={select} onSettings={openSettings}
            />
          )}
        </div>
      </section>

      {palette.open && (
        <Palette
          query={palette.query} items={matches} index={paletteIndex}
          onQuery={setQuery} onIndex={setIndex} onRun={runPalette} onClose={dismissPalette}
        />
      )}
    </div>
  )
})
