// Theme 3 · Top Bar — a breathable 440px glance popover paired with a full-width
// native window whose navigation lives in the titlebar. No sidebar, no settings
// screens inside the popover.
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  PROVIDER_META,
  PROVIDER_ORDER,
  accountProviderOrdinals,
  dayKey,
  getTrackedAccountRows,
  projectAccountIdentity,
  removedRowCopy,
  setDetectedAccountExcluded,
  setProviderTrackingEnabled,
  type WebAccount,
} from '../../web/contract'
import { providerHex, shortModel } from '../../shared/colors'
import { formatCurrency, formatDayLabel, formatTokens } from '../../shared/format'
import type { DesktopConnectionState, DesktopWindowRoute } from '../shared/desktop-contract'
import { EmptyState, updatedLabel } from './desktop-chrome'
import {
  buildDesktopViewModel,
  type AccountDetailModel,
  type DesktopViewModel,
  type ProviderDetailModel,
  type TimeframeKey,
} from './desktop-models'
import { initialExpandedProviders, writeExpandedProviders } from './disclosure-state'
import {
  MAX_PINS,
  compactDuration,
  heroTokens,
  overviewFocusProviders,
  percentText,
  planLabel,
  severity,
  severityTag,
  togglePin,
  type Quota,
  type Severity,
} from './presentation'
import { providerMark, providerMonogram } from './provider-icons'
import type { DesktopSurfaceProps } from './theme-props'
import { UnifiedSettings } from './unified-settings'
import './theme-topbar.css'

const DAY_MS = 86_400_000

// ── Small pieces ─────────────────────────────────────────────────────────────

function providerTitle(provider: ProviderDetailModel): string {
  return provider.viaCliProxy ? `CLIProxy · ${provider.group.name}` : provider.group.name
}

function providerSubtitle(provider: ProviderDetailModel): string {
  const count = provider.accounts.length
  if (count === 0) return 'Local usage logs'
  if (count > 1) return provider.group.sharedPlan ? `${count} accounts · ${provider.group.sharedPlan}` : `${count} accounts`
  const only = provider.accounts[0]!
  const plan = planLabel(only.plan)
  return plan ? `${only.identity} · ${plan}` : only.identity
}

function resetText(resetsAt: number | null, now: number): { short: string; full: string } | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null
  const seconds = (resetsAt - now) / 1000
  const duration = seconds > 5 * 60 ? compactDuration(seconds) : null
  return duration ? { short: duration, full: `Resets in ${duration}` } : { short: 'resets soon', full: 'Resets soon' }
}

function ProviderTile({ providerId, name }: { providerId: string; name: string }) {
  const mark = providerMark(providerId)
  return (
    <span className="tb-tile" style={{ '--tb-ink': providerHex(providerId) } as React.CSSProperties} aria-hidden="true">
      {mark
        ? <svg viewBox={mark.viewBox} preserveAspectRatio="xMidYMid meet" focusable="false">
            <path d={mark.path} fillRule={mark.fillRule ?? 'nonzero'} fill="currentColor" />
          </svg>
        : <span>{providerMonogram(name).slice(0, 2)}</span>}
    </span>
  )
}

function LiveDot() {
  return <i className="tb-dot" role="img" aria-label="Active now" />
}

/** A usage bar. The fill is a full-width pill slid into place, so its rounded
 *  end survives and the change animates on the compositor. */
function Meter({ used, sev, label, valueText, decorative = false }: {
  used: number | null
  sev: Severity
  label?: string
  valueText?: string
  /** Inside a button the surrounding text already carries the value. */
  decorative?: boolean
}) {
  const clamped = used === null ? 0 : Math.max(0, Math.min(100, used))
  // A sliver of usage still shows as a nub rather than an empty track.
  const shown = clamped > 0 ? Math.max(clamped, 2) : 0
  const fill = <i style={{ transform: `translateX(${shown - 100}%)` }} />
  if (decorative) return <span className="tb-bar" data-sev={sev} aria-hidden="true">{fill}</span>
  return (
    <div
      className="tb-bar" data-sev={sev} role="meter" aria-label={label}
      aria-valuemin={0} aria-valuemax={100} aria-valuetext={valueText}
      {...(used === null ? {} : { 'aria-valuenow': Math.round(clamped) })}
    >{fill}</div>
  )
}

/** "24% · High · 2h 14m". Severity is always worded, never colour alone. */
function QuotaValue({ quota, now }: { quota: Quota; now: number }) {
  if (!quota.bounded) return <b>{quota.valueText}</b>
  const tag = severityTag(severity(quota.remaining))
  const reset = resetText(quota.resetsAt, now)
  return (
    <b title={reset?.full}>
      {percentText(quota.used)}
      {tag && <em className="tb-sev"> · {tag}</em>}
      {reset && ` · ${reset.short}`}
    </b>
  )
}

function quotaValueText(quota: Quota, now: number): string {
  const reset = resetText(quota.resetsAt, now)
  return `${quota.valueText}${reset ? `, ${reset.full.toLowerCase()}` : ''}`
}

/** Every quota window of one account. `compact` drops the bars for the popover. */
function AccountQuotas({ account, providerName, showIdentity, compact = false, now }: {
  account: AccountDetailModel
  providerName: string
  showIdentity: boolean
  compact?: boolean
  now: number
}) {
  return (
    <div className="tb-acct" data-dim={account.fresh === 'stale' || undefined}>
      {showIdentity && (
        <div className="tb-acct-head">
          <span>{account.identity}{account.active && <LiveDot />}</span>
          {account.fresh === 'stale' && <small>Stale</small>}
        </div>
      )}
      {account.error && <p className="tb-acct-note" data-tone="crit">{account.error}</p>}
      {!account.error && account.quotas.length === 0 && <p className="tb-acct-note">No quota data</p>}
      {account.quotas.map(quota => {
        const sev = quota.bounded ? severity(quota.remaining) : 'unknown'
        return (
          <div key={quota.key} className="tb-meter" data-sev={sev}>
            <div className="tb-meter-top"><span>{quota.label}</span><QuotaValue quota={quota} now={now} /></div>
            {quota.bounded && !compact && (
              <Meter
                used={quota.used} sev={sev}
                label={`${providerName} ${showIdentity ? `${account.identity} ` : ''}${quota.label}`}
                valueText={quotaValueText(quota, now)}
              />
            )}
          </div>
        )
      })}
    </div>
  )
}

function Chevron() {
  return (
    <svg className="tb-chevron" width="7" height="12" viewBox="0 0 7 12" aria-hidden="true" focusable="false">
      <path d="m1.5 1.5 4 4.5-4 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function RefreshIcon() {
  return (
    <svg className="tb-refresh-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

interface SegmentOption<T extends string> { value: T; label: string }

/** Radio-group segmented control. `data-label` reserves the bold width in CSS, so
 *  selecting an option never nudges its neighbours. */
function Segmented<T extends string>({ label, value, options, onChange }: {
  label: string
  value: T
  options: ReadonlyArray<SegmentOption<T>>
  onChange(value: T): void
}) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1
        : 0
    if (step === 0 || options.length === 0) return
    event.preventDefault()
    const nextIndex = (index + step + options.length) % options.length
    onChange(options[nextIndex]!.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button')[nextIndex]?.focus()
  }
  return (
    <div className="tb-seg" role="radiogroup" aria-label={label}>
      {options.map((option, index) => {
        const active = option.value === value
        return (
          <button
            key={option.value} type="button" role="radio" aria-checked={active}
            tabIndex={active ? 0 : -1} data-label={option.label}
            onKeyDown={event => onKeyDown(event, index)}
            onClick={() => { if (!active) onChange(option.value) }}
          >{option.label}</button>
        )
      })}
    </div>
  )
}

function Switch({ checked, label, onChange }: { checked: boolean; label: string; onChange(value: boolean): void }) {
  return (
    <button
      type="button" className="tb-switch" role="switch" aria-checked={checked} aria-label={label}
      onClick={() => onChange(!checked)}
    ><span aria-hidden="true" /></button>
  )
}

// ── Shared numbers ───────────────────────────────────────────────────────────

interface HeadlineTotals {
  /** Null while no provider has a usage feed, so "no data yet" never reads as zero. */
  today: { tokens: number; cost: number } | null
  month: { tokens: number; cost: number } | null
}

function headlineTotals(model: DesktopViewModel): HeadlineTotals {
  const tracked = model.providers.filter(provider => provider.metric.todayTokens !== null)
  if (tracked.length === 0) return { today: null, month: null }
  const sum = (pick: (provider: ProviderDetailModel) => number) => tracked.reduce((total, provider) => total + pick(provider), 0)
  return {
    today: { tokens: sum(provider => provider.todayTokens), cost: sum(provider => provider.todayCost) },
    month: { tokens: sum(provider => provider.monthTokens), cost: sum(provider => provider.monthCost) },
  }
}

function connectionNotice(connection: DesktopConnectionState): string | null {
  if (connection === 'reconnecting') return 'Reconnecting…'
  if (connection === 'error') return 'Service unavailable'
  return null
}

// ── Glance popover ───────────────────────────────────────────────────────────

const GlanceCard = React.memo(function GlanceCard({ provider, open, now, onToggle }: {
  provider: ProviderDetailModel
  open: boolean
  now: number
  onToggle(providerId: string): void
}) {
  const { metric, group } = provider
  const title = providerTitle(provider)
  const panelId = `tb-glance-${group.providerId}`
  const hasQuota = metric.usedPct !== null
  const reset = hasQuota ? resetText(metric.resetsAt, now) : null
  const tag = severityTag(metric.sev)
  const multi = provider.accounts.length > 1
  return (
    <div className="tb-card tb-glance-card" data-open={open} data-sev={metric.sev}>
      <button
        type="button" className="tb-glance-row" aria-expanded={open} aria-controls={panelId}
        onClick={() => onToggle(group.providerId)}
      >
        <ProviderTile providerId={group.providerId} name={group.name} />
        <span className="tb-glance-info">
          <span className="tb-glance-top">
            <b>{title}{metric.active && <LiveDot />}</b>
            <span title={reset?.full}>
              {hasQuota
                ? <>{percentText(metric.usedPct)}{tag && <em className="tb-sev"> · {tag}</em>}{reset && ` · ${reset.short}`}</>
                : metric.todayTokens !== null ? `${heroTokens(metric.todayTokens)} tok` : 'No data yet'}
            </span>
          </span>
          {hasQuota && <Meter used={metric.usedPct} sev={metric.sev} decorative />}
        </span>
        <Chevron />
      </button>
      {open && (
        <div className="tb-glance-sub" id={panelId}>
          {provider.accounts.map(account => (
            <AccountQuotas
              key={account.account.id} account={account} providerName={group.name}
              showIdentity={multi} compact now={now}
            />
          ))}
          {metric.todayTokens !== null && (
            <div className="tb-glance-usage">
              <span>{heroTokens(provider.todayTokens)} tok today</span>
              <b>{formatCurrency(provider.todayCost)}</b>
            </div>
          )}
        </div>
      )}
    </div>
  )
})

export const TopBarGlancePopover = React.memo(function TopBarGlancePopover(props: DesktopSurfaceProps) {
  const { state, snapshot, config, refreshing, now, onOpenAppWindow, onRefresh, onQuit, onOpenWebDashboard } = props
  const model = useMemo(() => buildDesktopViewModel(snapshot, config, now), [snapshot, config, now])
  const totals = useMemo(() => headlineTotals(model), [model])
  // Stable across clock ticks, so disclosure is only persisted when it changes.
  const providerKey = model.providers.map(provider => provider.group.providerId).join('\n')
  const providerIds = useMemo(() => providerKey ? providerKey.split('\n') : [], [providerKey])

  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => {
    const known = new Set(providerIds)
    try {
      return new Set(initialExpandedProviders(
        window.localStorage, known, config.desktop?.expandedProviders ?? [],
        providerIds.length === 1 ? providerIds[0]! : null,
      ))
    } catch { return new Set() }
  })
  const toggle = useCallback((providerId: string) => {
    setExpanded(previous => {
      const next = new Set(previous)
      if (!next.delete(providerId)) next.add(providerId)
      return next
    })
  }, [])
  // Disclosure is local UI state: it never touches the daemon config.
  useEffect(() => {
    try { writeExpandedProviders(window.localStorage, [...expanded], new Set(providerIds)) } catch {}
  }, [expanded, providerIds])

  const openOverview = useCallback(() => onOpenAppWindow('overview'), [onOpenAppWindow])
  const openSettings = useCallback(() => onOpenAppWindow('settings'), [onOpenAppWindow])
  const openAccounts = useCallback(() => onOpenWebDashboard('/settings/accounts'), [onOpenWebDashboard])

  const notice = connectionNotice(state.connection)
  const freshness = notice ?? updatedLabel(snapshot.generatedAt, refreshing, now)
  const modifier = state.platform === 'darwin' ? '⌘' : 'Ctrl '

  return (
    <div className="tb-root tb-glance">
      <header className="tb-glance-head">
        <div className="tb-glance-total">
          <b>{totals.today ? `${heroTokens(totals.today.tokens)} tok` : 'No usage yet'}</b>
          <small>
            {totals.today && totals.month
              ? `${formatCurrency(totals.today.cost)} today · ${formatCurrency(totals.month.cost)} this month`
              : 'Usage appears here once a tracked tool runs'}
          </small>
        </div>
        <button type="button" className="tb-open" onClick={openOverview}>Open Tokmon ↗</button>
      </header>

      {model.providers.length === 0
        ? <EmptyState onDashboard={openAccounts} />
        : (
          <div className="tb-glance-list">
            {model.providers.map(provider => (
              <GlanceCard
                key={provider.group.providerId} provider={provider}
                open={expanded.has(provider.group.providerId)} now={now} onToggle={toggle}
              />
            ))}
          </div>
        )}

      <footer className="tb-glance-foot">
        <button
          type="button" className="tb-foot-link" data-tone={notice ? 'warn' : undefined}
          title={`Refresh now (${modifier}R)`} aria-label={`${freshness}. Refresh now`} onClick={onRefresh}
        >{freshness}</button>
        <div className="tb-glance-foot-links">
          <button type="button" className="tb-foot-link" onClick={openSettings}>Settings <span className="kbd">{modifier},</span></button>
          <button type="button" className="tb-foot-link" onClick={onQuit}>Quit</button>
        </div>
      </footer>
    </div>
  )
})

// ── App window · Live ────────────────────────────────────────────────────────

const PoolCard = React.memo(function PoolCard({ provider, now }: { provider: ProviderDetailModel; now: number }) {
  const { metric, group } = provider
  const multi = provider.accounts.length > 1
  const tag = severityTag(metric.sev)
  return (
    <article className="tb-card tb-pool" data-sev={metric.sev}>
      <header className="tb-pool-head">
        <div className="tb-pool-id">
          <ProviderTile providerId={group.providerId} name={group.name} />
          <div>
            <div className="tb-pool-name">{providerTitle(provider)}{metric.active && <LiveDot />}</div>
            <div className="tb-pool-sub">{providerSubtitle(provider)}</div>
          </div>
        </div>
        {metric.usedPct !== null && (
          <div className="tb-pool-pct">
            <b>{percentText(metric.usedPct)}</b>
            {tag && <em className="tb-sev">{tag}</em>}
          </div>
        )}
      </header>
      <div className="tb-meter-list">
        {provider.accounts.length === 0 && <p className="tb-acct-note">No quota account. Spend is read from local logs.</p>}
        {provider.accounts.map(account => (
          <AccountQuotas
            key={account.account.id} account={account} providerName={group.name}
            showIdentity={multi} now={now}
          />
        ))}
      </div>
      <footer className="tb-pool-foot">
        {metric.todayTokens !== null
          ? <><span>{heroTokens(provider.todayTokens)} tok today</span><b>{formatCurrency(provider.todayCost)}</b></>
          : <span>No local usage feed</span>}
      </footer>
    </article>
  )
})

function LiveView({ model, pins, connection, generatedAt, refreshing, now, onOpenDashboard }: {
  model: DesktopViewModel
  pins: readonly string[]
  connection: DesktopConnectionState
  generatedAt: number
  refreshing: boolean
  now: number
  onOpenDashboard(): void
}) {
  const totals = useMemo(() => headlineTotals(model), [model])
  // Pinned providers first, in menu-bar order, then the rest in list order.
  // Activity only adds emphasis: it never reorders the grid under the pointer.
  const { featured, rest } = useMemo(() => {
    const byId = new Map(model.providers.map(provider => [provider.group.providerId, provider]))
    const focus = overviewFocusProviders(model.providers.map(provider => provider.metric), pins, 3)
    const featured = focus.map(metric => byId.get(metric.providerId)!).filter(Boolean)
    const shown = new Set(featured.map(provider => provider.group.providerId))
    return { featured, rest: model.providers.filter(provider => !shown.has(provider.group.providerId)) }
  }, [model, pins])
  const [inspecting, setInspecting] = useState<ReadonlySet<string>>(() => new Set())
  const toggleInspect = (providerId: string) => setInspecting(previous => {
    const next = new Set(previous)
    if (!next.delete(providerId)) next.add(providerId)
    return next
  })
  const inspected = rest.filter(provider => inspecting.has(provider.group.providerId))
  const notice = connectionNotice(connection)
  const active = model.activeProviderCount

  return (
    <div className="tb-view">
      <section className="tb-hero" aria-label="Usage today">
        <div className="tb-hero-kpis">
          <div>
            <span className="tb-hero-num">{totals.today ? heroTokens(totals.today.tokens) : '—'}</span>
            <span className="tb-hero-unit">tokens today</span>
          </div>
          {totals.today && totals.month && (
            <div className="tb-hero-meta">
              <span className="tb-hero-cost">{formatCurrency(totals.today.cost)} today</span>
              <span className="tb-hero-sub">{formatCurrency(totals.month.cost)} this month · {heroTokens(totals.month.tokens)} tokens</span>
            </div>
          )}
        </div>
        <div className="tb-hero-status">
          {notice
            ? <span className="tb-pill" data-tone="warn">{notice}</span>
            : active > 0
              ? <span className="tb-pill" data-tone="live"><i aria-hidden="true" />{active} active now</span>
              : <span className="tb-pill">Idle</span>}
          <span className="tb-hero-sub">{updatedLabel(generatedAt, refreshing, now)}</span>
        </div>
      </section>

      {model.providers.length === 0
        ? <EmptyState onDashboard={onOpenDashboard} />
        : (
          <div className="tb-bento" data-count={featured.length}>
            {featured.map(provider => <PoolCard key={provider.group.providerId} provider={provider} now={now} />)}
          </div>
        )}

      {rest.length > 0 && (
        <section className="tb-also" aria-label="Also tracking">
          <span className="tb-also-label">Also tracking</span>
          <div className="tb-also-items">
            {rest.map(provider => {
              const open = inspecting.has(provider.group.providerId)
              const { metric } = provider
              return (
                <button
                  key={provider.group.providerId} type="button" className="tb-chip" aria-expanded={open}
                  onClick={() => toggleInspect(provider.group.providerId)}
                >
                  <b>{providerTitle(provider)}{metric.active && <LiveDot />}</b>
                  {metric.usedPct !== null && <span>{percentText(metric.usedPct)}</span>}
                  {metric.todayTokens !== null && <span>{heroTokens(metric.todayTokens)} tok</span>}
                </button>
              )
            })}
          </div>
        </section>
      )}
      {inspected.length > 0 && (
        <div className="tb-bento" data-count={Math.min(3, inspected.length)}>
          {inspected.map(provider => <PoolCard key={provider.group.providerId} provider={provider} now={now} />)}
        </div>
      )}
    </div>
  )
}

// ── App window · Spend ───────────────────────────────────────────────────────

const RANGES: ReadonlyArray<SegmentOption<TimeframeKey> & { days: number; caption: string }> = [
  { value: 'today', label: 'Today', days: 1, caption: 'today' },
  { value: 'week', label: '7 days', days: 7, caption: 'last 7 days' },
  { value: 'month', label: '30 days', days: 30, caption: 'last 30 days' },
]

interface LedgerRow {
  provider: ProviderDetailModel
  tokens: number
  cacheSavings: number
  cost: number
}

/**
 * Spend per provider over a trailing window. The dashboard's own week and month
 * totals are calendar-to-date, so 7 and 30 days are summed from the daily tables.
 * Providers whose history has not loaded yet are left out, never shown as zero.
 */
function ledgerRows(model: DesktopViewModel, days: number, tz: string, now: number): { rows: LedgerRow[]; pending: number } {
  const cutoff = dayKey(now - (days - 1) * DAY_MS, tz)
  let pending = 0
  const rows: LedgerRow[] = []
  for (const provider of model.providers) {
    if (provider.metric.todayTokens === null) continue
    if (days === 1) {
      const cacheSavings = provider.group.usageAccounts
        .reduce((total, account) => total + (account.dashboard?.today.cacheSavings ?? 0), 0)
      rows.push({ provider, tokens: provider.todayTokens, cacheSavings, cost: provider.todayCost })
      continue
    }
    const tables = provider.group.usageAccounts.map(account => account.table).filter(table => table !== null)
    if (tables.length === 0) { pending += 1; continue }
    const row: LedgerRow = { provider, tokens: 0, cacheSavings: 0, cost: 0 }
    for (const table of tables) {
      for (const day of table.daily) {
        if (day.label < cutoff) continue
        row.tokens += day.total
        row.cacheSavings += day.cacheSavings
        row.cost += day.cost
      }
    }
    rows.push(row)
  }
  return {
    rows: rows
      .filter(row => row.tokens > 0 || row.cost > 0)
      .sort((a, b) => b.cost - a.cost || b.tokens - a.tokens),
    pending,
  }
}

/** Daily spend, oldest first. The selected window is emphasised in place, so
 *  switching ranges never re-lays the chart out. */
function SpendChart({ series, days, tz, now }: { series: readonly number[]; days: number; tz: string; now: number }) {
  const [focus, setFocus] = useState<number | null>(null)
  const points = useMemo(() => {
    const values = series.slice(-30)
    return values.map((value, index) => ({
      value,
      label: formatDayLabel(dayKey(now - (values.length - 1 - index) * DAY_MS, tz)),
      fromEnd: values.length - 1 - index,
    }))
    // The labels only move when the day rolls over.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, tz, dayKey(now, tz)])
  const max = Math.max(0, ...points.map(point => point.value))
  if (max <= 0) return <div className="tb-chart tb-chart-empty">No spend recorded in the last 30 days.</div>
  const peak = points.reduce((best, point) => point.value > best.value ? point : best, points[0]!)
  const shown = focus !== null ? points[focus] : undefined
  const sparse = points.length > 16
  return (
    <figure className="tb-chart">
      <figcaption className="tb-chart-cap">
        <span>Daily spend · last {points.length} days</span>
        <span aria-live="off">
          {shown
            ? <><b>{formatCurrency(shown.value)}</b> · {shown.fromEnd === 0 ? 'Today' : shown.label}</>
            : <>Peak <b>{formatCurrency(peak.value)}</b> · {peak.fromEnd === 0 ? 'Today' : peak.label}</>}
        </span>
      </figcaption>
      <div
        className="tb-chart-plot" role="img"
        aria-label={`Daily spend for the last ${points.length} days. Peak ${formatCurrency(peak.value)} on ${peak.label}. Today ${formatCurrency(points[points.length - 1]!.value)}.`}
        onPointerLeave={() => setFocus(null)}
      >
        {points.map((point, index) => (
          // The whole column is the hover target, not just the bar.
          <div
            key={point.fromEnd} className="tb-chart-col" data-in-range={point.fromEnd < days}
            data-focus={focus === index || undefined} onPointerEnter={() => setFocus(index)}
          >
            <div className="tb-chart-track">
              <i style={{ height: point.value > 0 ? `max(2px, ${(point.value / max) * 100}%)` : 0 }} />
            </div>
            <span className="tb-chart-label" data-quiet={sparse && point.fromEnd % 5 !== 0 || undefined}>
              {point.label.replace(/^\D+/, '')}
            </span>
          </div>
        ))}
      </div>
    </figure>
  )
}

function SpendView({ model, range, tz, now, onRangeChange }: {
  model: DesktopViewModel
  range: TimeframeKey
  tz: string
  now: number
  onRangeChange(range: TimeframeKey): void
}) {
  const option = RANGES.find(candidate => candidate.value === range) ?? RANGES[0]!
  const today = dayKey(now, tz)
  const { rows, pending } = useMemo(
    () => ledgerRows(model, option.days, tz, now),
    // Recomputed per snapshot and per day, not on every clock tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [model, option.days, tz, today],
  )
  const total = rows.reduce(
    (sum, row) => ({ tokens: sum.tokens + row.tokens, cacheSavings: sum.cacheSavings + row.cacheSavings, cost: sum.cost + row.cost }),
    { tokens: 0, cacheSavings: 0, cost: 0 },
  )
  // The chart and the hero agree by construction: both are the same daily series.
  const cost = option.days === 1
    ? total.cost
    : model.series.slice(-option.days).reduce((sum, value) => sum + value, 0)
  const models = (model.modelsByRange[range] ?? [])
    .filter(row => typeof row.model === 'string' && row.model !== '' && Number.isFinite(row.tokens) && Number.isFinite(row.cost))
    .slice(0, 6)

  return (
    <div className="tb-view">
      <section className="tb-hero" aria-label="Spend">
        <div className="tb-hero-kpis">
          <div>
            <span className="tb-hero-num">{formatCurrency(cost)}</span>
            <span className="tb-hero-unit">
              {rows.length > 0 ? `${heroTokens(total.tokens)} tokens · ${option.caption}` : option.caption}
            </span>
          </div>
        </div>
        <Segmented label="Timeframe" value={range} options={RANGES} onChange={onRangeChange} />
      </section>

      <SpendChart series={model.series} days={option.days} tz={tz} now={now} />

      <section className="tb-ledger" aria-label={`Spend by provider, ${option.caption}`}>
        <div className="tb-ledger-row tb-ledger-head" role="presentation">
          <span>Provider</span><span>Tokens</span><span>Cache saved</span><span>Spend</span>
        </div>
        {rows.map(row => (
          <div key={row.provider.group.providerId} className="tb-ledger-row">
            <b className="tb-ledger-name">
              <ProviderTile providerId={row.provider.group.providerId} name={row.provider.group.name} />
              {providerTitle(row.provider)}
            </b>
            <span>{formatTokens(row.tokens)}</span>
            <span>{formatCurrency(row.cacheSavings)}</span>
            <b className="tb-cost">{formatCurrency(row.cost)}</b>
          </div>
        ))}
        {rows.length > 1 && (
          <div className="tb-ledger-row tb-ledger-total">
            <b>Total</b>
            <span>{formatTokens(total.tokens)}</span>
            <span>{formatCurrency(total.cacheSavings)}</span>
            <b className="tb-cost">{formatCurrency(total.cost)}</b>
          </div>
        )}
        {rows.length === 0 && (
          <p className="tb-ledger-empty">{pending > 0 ? 'Loading usage history…' : `No usage recorded ${option.caption}.`}</p>
        )}
        {rows.length > 0 && pending > 0 && (
          <p className="tb-ledger-empty">History for {pending} more provider{pending === 1 ? '' : 's'} is still loading.</p>
        )}
      </section>

      {models.length > 0 && (
        <section className="tb-ledger" aria-label={`Top models, ${option.caption}`}>
          <div className="tb-ledger-row tb-ledger-head" data-cols="models" role="presentation">
            <span>Top models</span><span>Share</span><span>Tokens</span><span>Spend</span>
          </div>
          {models.map(row => (
            <div key={`${row.providerId}:${row.model}`} className="tb-ledger-row" data-cols="models">
              <span className="tb-model">
                <b title={row.model}>{shortModel(row.model)}</b>
                <small>{row.providerName}</small>
              </span>
              <span className="tb-share">
                <span className="tb-bar" aria-hidden="true">
                  <i style={{ transform: `translateX(${Math.max(0, Math.min(100, row.sharePct)) - 100}%)` }} />
                </span>
                <span className="tb-share-pct">{percentText(row.sharePct)}</span>
              </span>
              <span>{formatTokens(row.tokens)}</span>
              <b className="tb-cost">{formatCurrency(row.cost)}</b>
            </div>
          ))}
        </section>
      )}
    </div>
  )
}

// ── App window · Accounts ────────────────────────────────────────────────────

function AccountsView({ props }: { props: DesktopSurfaceProps }) {
  const { config, rawSnapshot, pins, storedPins, onPatchConfig, onRemoveAccount, onToast, onOpenWebDashboard } = props
  // Deliberately the raw snapshot: this list must still show a removed account
  // as Removed, or the row that restores it would vanish with it.
  const rows = useMemo(
    () => getTrackedAccountRows(config, [], rawSnapshot.accounts, rawSnapshot.suppressedAccounts),
    [config, rawSnapshot.accounts, rawSnapshot.suppressedAccounts],
  )
  const ordinals = useMemo(() => accountProviderOrdinals(rawSnapshot.accounts), [rawSnapshot.accounts])
  type Row = typeof rows[number]

  const liveAccount = (row: Row): WebAccount | undefined =>
    rawSnapshot.accounts.find(account => account.id === row.id)
    ?? rawSnapshot.accounts.find(account => account.providerId === row.providerId && (account.homeDir ?? '~') === row.homeDir)
  const rowIdentity = (row: Row, live: WebAccount | undefined): string => projectAccountIdentity({
    identity: live?.identity,
    visible: live?.identity?.accessibleLabel ?? row.name,
    providerName: PROVIDER_META[row.providerId].name,
    // Removed rows resolve to no account and must not borrow a live ordinal.
    ordinal: (live && ordinals.get(live.id)) ?? null,
    privacyMode: config.privacyMode,
  })
  const rowStatus = (row: Row, live: WebAccount | undefined): string => {
    if (row.source === 'ignored') return removedRowCopy(row.live).status
    if (row.source === 'configured') return row.enabled ? 'Manual · tracking' : 'Manual · disabled'
    if (live?.billing?.error) return `Detected · ${live.billing.error}`
    if (live?.dashboard || live?.table) return 'Detected · usage found'
    if (live?.quotas?.length || live?.billing?.metrics.length) return 'Detected · quota found'
    return 'Detected · no usage or quota data'
  }

  const pin = (providerId: string, name: string) => {
    let result = togglePin(storedPins, providerId)
    if (result.rejected) {
      // A slot held by a provider that is switched off is the one to give up.
      const hidden = storedPins.filter(id => !pins.includes(id))
      if (hidden.length === 0) {
        onToast(`Up to ${MAX_PINS} providers fit in the menu bar. Unpin one first.`)
        return
      }
      const dropped = hidden[hidden.length - 1]
      result = { pins: [...storedPins.filter(id => id !== dropped), providerId], rejected: false }
    }
    const next = result.pins
    onPatchConfig(current => ({
      ...current,
      tray: { ...current.tray, pinnedProviders: next, pins: [], pinnedAccount: null },
    }))
    if (!next.includes(providerId)) onToast(`${name} removed from the menu bar.`)
  }

  const rowAction = (row: Row, live: WebAccount | undefined) => {
    const identity = rowIdentity(row, live)
    if (row.source === 'auto') {
      return (
        <button
          type="button" className="tb-btn" data-tone="danger" aria-label={`Remove ${identity} from Tokmon`}
          onClick={() => live ? onRemoveAccount(live) : onPatchConfig(next => ({
            ...next,
            activeAccountId: next.activeAccountId === row.id ? null : next.activeAccountId,
            accountDetection: setDetectedAccountExcluded(next.accountDetection, { providerId: row.providerId, homeDir: row.homeDir }, true),
          }))}
        >Remove</button>
      )
    }
    if (row.source === 'ignored') {
      const action = removedRowCopy(row.live).action
      return (
        <button
          type="button" className="tb-btn" aria-label={`${action} ${identity}`}
          onClick={() => onPatchConfig(next => ({
            ...next,
            accountDetection: setDetectedAccountExcluded(next.accountDetection, row.excludedRef!, false),
          }))}
        >{action}</button>
      )
    }
    return (
      <button
        type="button" className="tb-btn" aria-label={`${row.enabled ? 'Disable' : 'Enable'} ${identity}`}
        onClick={() => onPatchConfig(next => ({
          ...next,
          activeAccountId: !row.enabled || next.activeAccountId !== row.id ? next.activeAccountId : null,
          accounts: next.accounts.map(account => account.id === row.id ? { ...account, enabled: !row.enabled } : account),
        }))}
      >{row.enabled ? 'Disable' : 'Enable'}</button>
    )
  }

  const providers = PROVIDER_ORDER.map(providerId => ({
    providerId,
    name: PROVIDER_META[providerId].name,
    enabled: !config.disabledProviders.includes(providerId),
    installed: rawSnapshot.installedProviders?.includes(providerId) ?? false,
    rows: rows.filter(row => row.providerId === providerId),
  }))
  const present = providers.filter(provider => provider.installed || provider.rows.length > 0)
  const absent = providers.filter(provider => !provider.installed && provider.rows.length === 0)

  const providerCard = (provider: typeof providers[number]) => {
    const position = pins.indexOf(provider.providerId)
    const heldSlot = position < 0 && storedPins.includes(provider.providerId)
    const tracked = provider.rows.filter(row => row.source !== 'ignored' && row.enabled).length
    const summary = [
      tracked > 0 ? `${tracked} account${tracked === 1 ? '' : 's'} tracked` : provider.rows.length > 0 ? 'No accounts tracked' : null,
      provider.installed ? 'installed' : provider.rows.length === 0 ? 'not detected on this computer' : null,
      provider.enabled ? null : 'hidden everywhere',
    ].filter(Boolean).join(' · ')
    return (
      <article key={provider.providerId} className="tb-card tb-provider" data-off={!provider.enabled || undefined}>
        <header className="tb-provider-head">
          <div className="tb-pool-id">
            <ProviderTile providerId={provider.providerId} name={provider.name} />
            <div>
              <div className="tb-pool-name">{provider.name}</div>
              <div className="tb-pool-sub">{summary}</div>
            </div>
          </div>
          <div className="tb-provider-actions">
            {/* Only a provider with something to show can take a menu-bar slot. */}
            {provider.enabled && (tracked > 0 || position >= 0 || heldSlot) && (
              <button
                type="button" className="tb-btn tb-pin" aria-pressed={position >= 0 || heldSlot}
                data-pinned={position >= 0 || heldSlot}
                title={position >= 0 ? 'Remove from the menu bar' : 'Show in the menu bar'}
                onClick={() => pin(provider.providerId, provider.name)}
              >
                {position >= 0 ? `Menu Bar #${position + 1}` : heldSlot ? 'Menu Bar' : pins.length < MAX_PINS ? `Pin #${pins.length + 1}` : 'Pin'}
              </button>
            )}
            <Switch
              checked={provider.enabled} label={`Track ${provider.name}`}
              onChange={value => onPatchConfig(next => setProviderTrackingEnabled(next, provider.providerId, value))}
            />
          </div>
        </header>
        {provider.rows.length > 0 && (
          <ul className="tb-provider-rows">
            {provider.rows.map(row => {
              const live = liveAccount(row)
              return (
                <li key={`${row.source}:${row.id}`} data-ignored={row.source === 'ignored' || undefined}>
                  <span className="tb-row-copy">
                    <b>{rowIdentity(row, live)}</b>
                    <small>{rowStatus(row, live)}{config.privacyMode ? ' · path hidden' : ` · ${row.homeDir}`}</small>
                  </span>
                  {rowAction(row, live)}
                </li>
              )
            })}
          </ul>
        )}
      </article>
    )
  }

  return (
    <div className="tb-view tb-accounts">
      <header className="tb-section-head">
        <div>
          <h2>Accounts</h2>
          <p>Pin up to {MAX_PINS} providers to the menu bar. Removing an account never touches its login or files.</p>
        </div>
        <button type="button" className="tb-btn" onClick={() => onOpenWebDashboard('/settings/accounts')}>Add account ↗</button>
      </header>
      <div className="tb-provider-list">{present.map(providerCard)}</div>
      {absent.length > 0 && (
        <>
          <h3 className="tb-subhead">Not detected on this computer</h3>
          <div className="tb-provider-list">{absent.map(providerCard)}</div>
        </>
      )}
    </div>
  )
}

// ── App window ───────────────────────────────────────────────────────────────

const TABS: ReadonlyArray<{ route: DesktopWindowRoute; label: string }> = [
  { route: 'overview', label: 'Live' },
  { route: 'history', label: 'Spend' },
  { route: 'providers', label: 'Accounts' },
  { route: 'settings', label: 'Settings' },
]

export const TopBarAppWindow = React.memo(function TopBarAppWindow(props: DesktopSurfaceProps) {
  const { state, snapshot, rawSnapshot, config, pins, refreshing, now, route, onRouteChange, onPatchConfig, onRefresh } = props
  const model = useMemo(() => buildDesktopViewModel(snapshot, config, now), [snapshot, config, now])
  const [range, setRange] = useState<TimeframeKey>('today')
  // Model breakdowns live inside Spend here, so that route lands there too.
  const tab = route === 'models' ? 'history' : route
  const mac = state.platform === 'darwin'
  const modifier = mac ? '⌘' : 'Ctrl '
  const privacyKey = (config.privacyToggleKey || 'p').toUpperCase()

  const onTabKey = (event: React.KeyboardEvent<HTMLElement>) => {
    const index = TABS.findIndex(candidate => candidate.route === tab)
    const next = event.key === 'ArrowRight' ? (index + 1) % TABS.length
      : event.key === 'ArrowLeft' ? (index + TABS.length - 1) % TABS.length
        : event.key === 'Home' ? 0
          : event.key === 'End' ? TABS.length - 1
            : -1
    if (next < 0) return
    event.preventDefault()
    onRouteChange(TABS[next]!.route)
    ;(event.currentTarget.children[next] as HTMLElement | undefined)?.focus()
  }
  const togglePrivacy = useCallback(
    () => onPatchConfig(next => ({ ...next, privacyMode: !next.privacyMode })),
    [onPatchConfig],
  )
  const openAccountsDashboard = useCallback(() => props.onOpenWebDashboard('/settings/accounts'), [props.onOpenWebDashboard])

  return (
    <div className="tb-root tb-win" data-platform={state.platform}>
      <header className="tb-titlebar">
        <div className="tb-brand">Tokmon</div>
        <nav className="tb-nav" role="tablist" aria-label="Tokmon sections" onKeyDown={onTabKey}>
          {TABS.map(candidate => (
            <button
              key={candidate.route} type="button" role="tab" id={`tb-tab-${candidate.route}`}
              aria-selected={candidate.route === tab} aria-controls="tb-panel"
              tabIndex={candidate.route === tab ? 0 : -1} data-label={candidate.label}
              onClick={() => onRouteChange(candidate.route)}
            >{candidate.label}</button>
          ))}
        </nav>
        <div className="tb-actions">
          <button
            type="button" className="tb-icon-pill" aria-pressed={config.privacyMode} data-on={config.privacyMode}
            title={config.privacyMode ? 'Show account names' : 'Hide account names'} onClick={togglePrivacy}
          >Privacy <span className="kbd">{privacyKey}</span></button>
          <button
            type="button" className="tb-icon-pill" data-busy={refreshing || undefined}
            title={`${updatedLabel(snapshot.generatedAt, refreshing, now)}. Refresh now`} aria-label="Refresh now"
            onClick={onRefresh}
          ><RefreshIcon /><span className="kbd">{modifier}R</span></button>
        </div>
      </header>

      {/* Keyed by tab so each view opens at its own top. */}
      <main key={tab} className="tb-body" id="tb-panel" role="tabpanel" aria-labelledby={`tb-tab-${tab}`}>
        {tab === 'overview' && (
          <LiveView
            model={model} pins={pins} connection={state.connection} generatedAt={snapshot.generatedAt}
            refreshing={refreshing} now={now} onOpenDashboard={openAccountsDashboard}
          />
        )}
        {tab === 'history' && (
          <SpendView model={model} range={range} tz={snapshot.tz} now={now} onRangeChange={setRange} />
        )}
        {tab === 'providers' && <AccountsView props={props} />}
        {tab === 'settings' && (
          <div className="tb-settings">
            <UnifiedSettings
              section="all" config={config} snapshot={snapshot} rawSnapshot={rawSnapshot} pins={pins}
              platform={state.platform} displayWidthPt={state.displayWidthPt} systemMode={state.systemMode}
              layoutTheme={state.layoutTheme} update={state.update} loginItem={state.loginItem}
              appVersion={state.appVersion} daemon={state.daemon}
              onPatchConfig={onPatchConfig} onSetLayoutTheme={props.onSetLayoutTheme}
              onOpenWebDashboard={props.onOpenWebDashboard} onCheckForUpdates={props.onCheckForUpdates}
              onToast={props.onToast}
            />
          </div>
        )}
      </main>
    </div>
  )
})
