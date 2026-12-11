// React stays in scope: the root test runner transpiles renderer files with the classic JSX runtime.
import React from 'react'
import { aggregateDashboardData } from '../../dashboard-data'
import { formatCurrency, formatDayLabel, formatTokens } from '../../shared/format'
import {
  getTrackedAccountRows,
  projectAccountIdentity,
  PROVIDER_META,
  removedRowCopy,
  setDetectedAccountExcluded,
  type DashboardData,
  type ProviderId,
} from '../../web/contract'
import type { DesktopConnectionState, DesktopWindowRoute } from '../shared/desktop-contract'
import {
  heroTokens,
  percentText,
  planLabel,
  resetLabel,
  severity,
  severityTag,
  type Quota,
  type Severity,
} from '../shared/presentation'
import { updatedLabel } from './desktop-chrome'
import {
  buildDesktopViewModel,
  type AccountDetailModel,
  type DesktopViewModel,
  type ProviderDetailModel,
  type TimeframeKey,
} from './desktop-models'
import type { DesktopSurfaceProps } from './theme-props'
import { ProviderGlyph, UnifiedSettings } from './unified-settings'
import './theme-mac.css'

// ── Shared ───────────────────────────────────────────────────────────────────

const RANGES: ReadonlyArray<{ value: TimeframeKey; label: string; caption: string }> = [
  { value: 'today', label: 'Today', caption: 'Today' },
  { value: 'week', label: 'Week', caption: 'This week' },
  { value: 'month', label: 'Month', caption: 'This month' },
]

const DAY_MS = 86_400_000

function useViewModel(props: Pick<DesktopSurfaceProps, 'snapshot' | 'config' | 'now'>): DesktopViewModel {
  const { snapshot, config, now } = props
  return React.useMemo(() => buildDesktopViewModel(snapshot, config, now), [snapshot, config, now])
}

/** Cross-provider usage, including CLIProxy companion logs. Null while no provider has a usage feed. */
function useUsageTotals(model: DesktopViewModel): DashboardData | null {
  return React.useMemo(
    () => aggregateDashboardData(model.providers.flatMap(provider => provider.group.usageAccounts.map(account => account.dashboard))),
    [model],
  )
}

function shortcutLabel(platform: string, key: string): string {
  return platform === 'darwin' ? `⌘${key}` : `Ctrl+${key}`
}

function providerLabel(provider: ProviderDetailModel): string {
  return provider.viaCliProxy ? `CLIProxy · ${provider.group.name}` : provider.group.name
}

function Meter({ used, sev, label, size = 'md' }: { used: number | null; sev: Severity; label: string; size?: 'sm' | 'md' }) {
  const value = used === null ? 0 : Math.max(0, Math.min(100, used))
  const fillStyle = { '--mc-fill': `${value}%` } as React.CSSProperties
  return (
    <span
      className="mc-meter" data-size={size} data-sev={sev} role="meter" aria-label={label}
      aria-valuemin={0} aria-valuemax={100}
      aria-valuetext={used === null ? 'No data' : `${percentText(used)} used`}
      {...(used === null ? {} : { 'aria-valuenow': Math.round(value) })}
    ><i style={fillStyle} /></span>
  )
}

function Glyph({ providerId, name, size = 'md', active = false }: {
  providerId: string
  name: string
  size?: 'sm' | 'md' | 'lg'
  active?: boolean
}) {
  return (
    <span className="mc-glyph" data-size={size}>
      <ProviderGlyph providerId={providerId} name={name} className="mc-glyph-mark" />
      {active && <i className="mc-live-dot" aria-hidden="true" />}
    </span>
  )
}

const ICONS = {
  refresh: 'M13 8a5 5 0 1 1-1.46-3.54M13 2.5V5h-2.5',
  overview: 'M2.5 2.5h4.5v4.5H2.5zM9 2.5h4.5v4.5H9zM2.5 9h4.5v4.5H2.5zM9 9h4.5v4.5H9z',
  providers: 'M8 2 14 5 8 8 2 5Zm-6 6 6 3 6-3m-12 3 6 3 6-3',
  models: 'M8 1.8 13.5 5v6L8 14.2 2.5 11V5ZM2.5 5 8 8.2 13.5 5M8 8.2v6',
  history: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM8 4.8V8l2.2 1.6',
  settings: 'M8 10.2A2.2 2.2 0 1 0 8 5.8a2.2 2.2 0 0 0 0 4.4Zm5.3-1.4.9.7-1.2 2.1-1.1-.4a4.8 4.8 0 0 1-1.3.8l-.2 1.1H7.6l-.2-1.1a4.8 4.8 0 0 1-1.3-.8l-1.1.4-1.2-2.1.9-.7a4.6 4.6 0 0 1 0-1.6l-.9-.7 1.2-2.1 1.1.4a4.8 4.8 0 0 1 1.3-.8l.2-1.1h2.4l.2 1.1c.5.2.9.5 1.3.8l1.1-.4 1.2 2.1-.9.7a4.6 4.6 0 0 1 0 1.6Z',
  eye: 'M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Zm6.5 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z',
  eyeOff: 'M2 2l12 12M6.6 6.6a2 2 0 0 0 2.8 2.8M4.3 4.6C2.6 5.8 1.5 8 1.5 8S4 12.5 8 12.5c1.3 0 2.5-.5 3.5-1.1M7 3.6c.3 0 .7-.1 1-.1 4 0 6.5 4.5 6.5 4.5s-.6 1.1-1.7 2.3',
  chevron: 'm6 3.5 4.5 4.5L6 12.5',
} as const

function Icon({ name }: { name: keyof typeof ICONS }) {
  return (
    <svg className="mc-icon" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">
      <path d={ICONS[name]} fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function IconButton({ icon, label, shortcut, onClick, busy = false, pressed }: {
  icon: keyof typeof ICONS
  label: string
  shortcut?: string
  onClick(): void
  busy?: boolean
  pressed?: boolean
}) {
  return (
    <button
      type="button" className="mc-icon-btn" aria-label={label} title={shortcut ? `${label} (${shortcut})` : label}
      data-busy={busy || undefined} aria-pressed={pressed} onClick={onClick}
    ><Icon name={icon} /></button>
  )
}

function RangeControl({ value, onChange }: { value: TimeframeKey; onChange(value: TimeframeKey): void }) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const nextIndex = (index + step + RANGES.length) % RANGES.length
    onChange(RANGES[nextIndex]!.value)
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('button')[nextIndex]?.focus()
  }
  return (
    <span className="mc-seg" role="radiogroup" aria-label="Time range">
      {RANGES.map((range, index) => {
        const active = range.value === value
        return (
          <button
            key={range.value} type="button" role="radio" aria-checked={active} data-active={active || undefined}
            tabIndex={active ? 0 : -1} onKeyDown={event => onKeyDown(event, index)}
            onClick={() => { if (!active) onChange(range.value) }}
          >{range.label}</button>
        )
      })}
    </span>
  )
}

function rangeTotals(provider: ProviderDetailModel | AccountDetailModel, range: TimeframeKey): { tokens: number; cost: number } {
  if (range === 'today') return { tokens: provider.todayTokens, cost: provider.todayCost }
  if (range === 'week') return { tokens: provider.weekTokens, cost: provider.weekCost }
  return { tokens: provider.monthTokens, cost: provider.monthCost }
}

function providerSubline(provider: ProviderDetailModel, now: number): string {
  const parts: string[] = []
  const plan = planLabel(provider.group.sharedPlan)
  if (plan) parts.push(plan)
  if (provider.accounts.length > 1) parts.push(`${provider.accounts.length} accounts`)
  const reset = resetLabel(provider.metric.resetsAt, now)
  if (reset) parts.push(reset)
  else if (provider.metric.usedPct === null) {
    parts.push(provider.metric.todayTokens ? `${heroTokens(provider.metric.todayTokens)} tok today` : 'No quota data')
  }
  return parts.join(' · ')
}

// ── Glance popover ───────────────────────────────────────────────────────────

function QuotaLine({ quota, subject, now }: { quota: Quota; subject: string; now: number }) {
  const sev = severity(quota.remaining)
  const tag = severityTag(sev)
  const reset = resetLabel(quota.resetsAt, now)
  return (
    <div className="mc-qline" data-sev={sev}>
      <span className="mc-qline-label">{quota.label}</span>
      {quota.bounded
        ? <Meter used={quota.used} sev={sev} label={`${subject} ${quota.label}`} size="sm" />
        : <span className="mc-qline-spacer" />}
      <span className="mc-qline-value">{quota.valueText}</span>
      {(reset || tag) && <span className="mc-qline-reset">{[tag, reset].filter(Boolean).join(' · ')}</span>}
    </div>
  )
}

function GlanceRow({ provider, expanded, onToggle, now }: {
  provider: ProviderDetailModel
  expanded: boolean
  onToggle(providerId: string): void
  now: number
}) {
  const { metric, group } = provider
  const label = providerLabel(provider)
  const expandable = provider.accounts.some(account => account.quotas.length > 0 || account.error)
  const regionId = React.useId()
  const body = (
    <>
      <Glyph providerId={group.providerId} name={group.name} active={metric.active} />
      <span className="mc-prow-name">
        <b>{label}</b>
        <small>{providerSubline(provider, now)}</small>
      </span>
      <span className="mc-prow-value">
        <b>{percentText(metric.usedPct)}</b>
        {metric.usedPct !== null && <Meter used={metric.usedPct} sev={metric.sev} label={`${label} usage`} size="sm" />}
      </span>
      <span className="mc-prow-chev" aria-hidden="true">{expandable && <Icon name="chevron" />}</span>
    </>
  )
  return (
    <li className="mc-prow-item" data-expanded={expanded || undefined}>
      {expandable
        ? <button
            type="button" className="mc-prow" aria-expanded={expanded} aria-controls={regionId}
            onClick={() => onToggle(group.providerId)}
          >{body}</button>
        : <div className="mc-prow">{body}</div>}
      {expandable && (
        <div className="mc-expand" id={regionId} data-open={expanded || undefined} aria-hidden={!expanded}>
          <div className="mc-expand-inner">
            {provider.accounts.map(account => (
              <div key={account.account.id} className="mc-sub">
                {provider.accounts.length > 1 && (
                  <div className="mc-sub-head">
                    {account.active && <i className="mc-live-dot mc-live-dot--inline" aria-hidden="true" />}
                    <span title={account.identity}>{account.identity}</span>
                  </div>
                )}
                {account.error && account.quotas.length === 0 && <p className="mc-sub-error">{account.error}</p>}
                {account.quotas.map(quota => (
                  <QuotaLine key={quota.key} quota={quota} subject={`${label} ${account.identity}`} now={now} />
                ))}
              </div>
            ))}
          </div>
        </div>
      )}
    </li>
  )
}

export const MacGlancePopover = React.memo(function MacGlancePopover(props: DesktopSurfaceProps) {
  const { snapshot, state, refreshing, now, onRefresh, onOpenAppWindow } = props
  const model = useViewModel(props)
  const usage = useUsageTotals(model)
  const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set())
  const toggle = React.useCallback((providerId: string) => {
    setExpanded(current => {
      const next = new Set(current)
      if (next.has(providerId)) next.delete(providerId)
      else next.add(providerId)
      return next
    })
  }, [])
  const platform = state.platform

  return (
    <div className="mc-root mc-pop" data-platform={platform}>
      <header className="mc-pop-head">
        <div className="mc-pop-eyebrow">
          <span>Today</span>
          <span className="mc-pop-fresh">
            <span aria-live="polite">{updatedLabel(snapshot.generatedAt, refreshing, now)}</span>
            <IconButton icon="refresh" label="Refresh" shortcut={shortcutLabel(platform, 'R')} busy={refreshing} onClick={onRefresh} />
          </span>
        </div>
        {usage ? (
          <>
            <p className="mc-pop-hero">
              <strong>{heroTokens(usage.today.tokens)}</strong><em>tok</em>
            </p>
            <p className="mc-pop-sub">
              <span className="mc-cost">{formatCurrency(usage.today.cost)}</span> today
              <span className="mc-pop-dim"> · {formatCurrency(usage.month.cost)} this month</span>
            </p>
          </>
        ) : (
          <>
            <p className="mc-pop-hero"><strong>—</strong></p>
            <p className="mc-pop-sub mc-pop-dim">
              {model.providers.length > 0 ? 'No local usage logs yet. Quotas are below.' : 'No local usage logs yet.'}
            </p>
          </>
        )}
      </header>

      {model.providers.length === 0 ? (
        <div className="mc-pop-empty">
          <b>No providers yet</b>
          <p>Sign in to Claude Code, Codex, Cursor or another supported tool, and Tokmon will find it.</p>
        </div>
      ) : (
        <ul className="mc-pop-rows" aria-label="Providers">
          {model.providers.map(provider => (
            <GlanceRow
              key={provider.group.providerId} provider={provider} now={now}
              expanded={expanded.has(provider.group.providerId)} onToggle={toggle}
            />
          ))}
        </ul>
      )}

      <footer className="mc-pop-foot">
        <button type="button" className="mc-btn mc-btn--primary" onClick={() => onOpenAppWindow('overview')}>Open Tokmon</button>
        <button type="button" className="mc-btn mc-btn--ghost" onClick={() => onOpenAppWindow('settings')}>
          Settings… <kbd>{shortcutLabel(platform, ',')}</kbd>
        </button>
      </footer>
    </div>
  )
})

// ── App window: pages ────────────────────────────────────────────────────────

function dayCaption(daysAgo: number, now: number, tz: string): string {
  if (daysAgo === 0) return 'Today'
  if (daysAgo === 1) return 'Yesterday'
  const date = new Date(now - daysAgo * DAY_MS)
  try {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: tz })
  } catch {
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  }
}

function SpendChart({ series, now, tz }: { series: readonly number[]; now: number; tz: string }) {
  const days = series.slice(-14).map(value => (Number.isFinite(value) ? Math.max(0, value) : 0))
  if (days.length === 0) return <p className="mc-empty-line">Daily spend appears once Tokmon reads local usage logs.</p>
  const max = Math.max(...days)
  const total = days.reduce((sum, value) => sum + value, 0)
  return (
    <figure className="mc-chart">
      <div className="mc-chart-bars" role="img" aria-label={`Daily spend, last ${days.length} days, ${formatCurrency(total)} total`}>
        {days.map((value, index) => {
          const daysAgo = days.length - 1 - index
          const height = max > 0 ? Math.max(value > 0 ? 3 : 1.5, (value / max) * 100) : 1.5
          return (
            <span key={index} className="mc-bar" data-today={daysAgo === 0 || undefined}>
              <i style={{ height: `${height}%` }} />
              <span className="mc-tip" aria-hidden="true">{dayCaption(daysAgo, now, tz)} · {formatCurrency(value)}</span>
            </span>
          )
        })}
      </div>
      <figcaption className="mc-axis" aria-hidden="true">
        <span>{dayCaption(days.length - 1, now, tz)}</span>
        <span>Today</span>
      </figcaption>
    </figure>
  )
}

function OverviewPage({ model, usage, range, now, tz, onOpenProvider }: {
  model: DesktopViewModel
  usage: DashboardData | null
  range: TimeframeKey
  now: number
  tz: string
  onOpenProvider(providerId: string): void
}) {
  const summary = usage?.[range] ?? null
  const caption = RANGES.find(item => item.value === range)!.caption
  const quotaProviders = model.providers.filter(provider => provider.metric.usedPct !== null)
  const listed = quotaProviders.length > 0 ? quotaProviders : model.providers
  return (
    <div className="mc-page">
      <div className="mc-kpis">
        <div className="mc-kpi">
          <small>Tokens · {caption}</small>
          <strong>{summary ? heroTokens(summary.tokens) : '—'}{summary && <em>tok</em>}</strong>
        </div>
        <div className="mc-kpi">
          <small>Spend · {caption}</small>
          <strong className="mc-cost">{summary ? formatCurrency(summary.cost) : '—'}</strong>
        </div>
        <div className="mc-kpi">
          <small>Cache saved · {caption}</small>
          <strong>{summary ? formatCurrency(summary.cacheSavings) : '—'}</strong>
        </div>
      </div>

      <section className="mc-block" aria-labelledby="mc-spend-h">
        <div className="mc-block-head">
          <h2 id="mc-spend-h">Daily spend</h2>
          <span>Last 14 days</span>
        </div>
        <SpendChart series={usage?.series ?? []} now={now} tz={tz} />
      </section>

      <section className="mc-block" aria-labelledby="mc-quotas-h">
        <div className="mc-block-head">
          <h2 id="mc-quotas-h">Quotas</h2>
          <span>{model.activeProviderCount > 0 ? `${model.activeProviderCount} active now` : `${model.providers.length} providers`}</span>
        </div>
        {listed.length === 0
          ? <p className="mc-empty-line">No providers yet.</p>
          : (
            <ul className="mc-qlist">
              {listed.map(provider => {
                const label = providerLabel(provider)
                return (
                  <li key={provider.group.providerId}>
                    <button type="button" className="mc-qrow" onClick={() => onOpenProvider(provider.group.providerId)}>
                      <Glyph providerId={provider.group.providerId} name={provider.group.name} active={provider.metric.active} />
                      <span className="mc-qrow-name">
                        <b>{label}</b>
                        <small>{providerSubline(provider, now)}</small>
                      </span>
                      <Meter used={provider.metric.usedPct} sev={provider.metric.sev} label={`${label} usage`} />
                      <span className="mc-qrow-pct" data-sev={provider.metric.sev}>{percentText(provider.metric.usedPct)}</span>
                      <span className="mc-qrow-chev" aria-hidden="true"><Icon name="chevron" /></span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
      </section>
    </div>
  )
}

const FRESHNESS_TAG: Record<AccountDetailModel['fresh'], string | null> = {
  live: null,
  stale: 'Stale',
  error: 'Couldn’t refresh',
  nodata: 'No data yet',
}

function UsageTriplet({ source }: { source: ProviderDetailModel | AccountDetailModel }) {
  return (
    <dl className="mc-triplet">
      {RANGES.map(range => {
        const totals = rangeTotals(source, range.value)
        return (
          <div key={range.value}>
            <dt>{range.caption}</dt>
            <dd><b>{formatTokens(totals.tokens)}</b> tok · <span className="mc-cost">{formatCurrency(totals.cost)}</span></dd>
          </div>
        )
      })}
    </dl>
  )
}

function AccountCard({ account, label, removable, now, onRemove }: {
  account: AccountDetailModel
  label: string
  removable: boolean
  now: number
  onRemove(): void
}) {
  const plan = planLabel(account.plan)
  const tag = FRESHNESS_TAG[account.fresh]
  const hasUsage = account.account.hasUsage
  return (
    <article className="mc-acct" data-fresh={account.fresh}>
      <header className="mc-acct-head">
        {account.active && <i className="mc-live-dot mc-live-dot--inline" aria-hidden="true" />}
        <b title={account.identity}>{account.identity}</b>
        {plan && <span className="mc-badge">{plan}</span>}
        <span className="mc-acct-meta">
          {account.active && <span>Active</span>}
          {tag && <span data-tone={account.fresh === 'error' ? 'crit' : 'dim'}>{tag}</span>}
        </span>
        {removable && (
          <button type="button" className="mc-btn mc-btn--quiet" aria-label={`Remove ${account.identity} from Tokmon`} onClick={onRemove}>
            Remove
          </button>
        )}
      </header>
      {account.error && <p className="mc-acct-error" role="status">{account.error}</p>}
      {account.quotas.length > 0 && (
        <div className="mc-acct-quotas">
          {account.quotas.map(quota => (
            <QuotaLine key={quota.key} quota={quota} subject={`${label} ${account.identity}`} now={now} />
          ))}
        </div>
      )}
      {account.quotas.length === 0 && !account.error && (
        <p className="mc-empty-line">This account reports usage only. There’s no quota to show.</p>
      )}
      {hasUsage && <UsageTriplet source={account} />}
    </article>
  )
}

function ProvidersPage({ props, model, selectedId, onSelect }: {
  props: DesktopSurfaceProps
  model: DesktopViewModel
  selectedId: string | null
  onSelect(providerId: string): void
}) {
  const { config, rawSnapshot, now, onRemoveAccount, onPatchConfig } = props
  const provider = model.providers.find(item => item.group.providerId === selectedId) ?? model.providers[0] ?? null
  if (!provider) {
    return (
      <div className="mc-page mc-empty">
        <b>No providers yet</b>
        <p>Sign in to a supported tool and Tokmon finds it on its next refresh.</p>
      </div>
    )
  }
  const providerId = provider.group.providerId
  const label = providerLabel(provider)
  const providerName = PROVIDER_META[providerId as ProviderId]?.name ?? provider.group.name
  const removed = getTrackedAccountRows(config, [], rawSnapshot.accounts, rawSnapshot.suppressedAccounts)
    .filter(row => row.source === 'ignored' && row.providerId === providerId)
  const multi = provider.accounts.length > 1
  return (
    <div className="mc-page">
      <div className="mc-pills" role="group" aria-label="Providers">
        {model.providers.map(item => {
          const active = item.group.providerId === providerId
          return (
            <button
              key={item.group.providerId} type="button" aria-pressed={active}
              className="mc-pill" data-active={active || undefined}
              onClick={() => onSelect(item.group.providerId)}
            >
              <ProviderGlyph providerId={item.group.providerId} name={item.group.name} className="mc-pill-mark" />
              <span>{item.group.name}</span>
              {item.metric.usedPct !== null && <span className="mc-pill-pct" data-sev={item.metric.sev}>{percentText(item.metric.usedPct)}</span>}
            </button>
          )
        })}
      </div>

      <header className="mc-phead">
        <Glyph providerId={providerId} name={provider.group.name} size="lg" active={provider.metric.active} />
        <div className="mc-phead-copy">
          <h2>{label}</h2>
          <small>{providerSubline(provider, now) || `${provider.accounts.length} account${provider.accounts.length === 1 ? '' : 's'}`}</small>
        </div>
        {provider.metric.usedPct !== null && (
          <div className="mc-phead-pct" data-sev={provider.metric.sev}>
            <b>{percentText(provider.metric.usedPct)}</b>
            <small>{multi && config.tray.displayMetric === 'smartHeadroom' ? 'used, pooled' : 'used'}</small>
          </div>
        )}
      </header>

      {(provider.todayTokens > 0 || provider.monthTokens > 0) && (
        <section className="mc-block" aria-label={`${label} usage`}>
          <UsageTriplet source={provider} />
          {provider.cacheSavingsMonth > 0 && (
            <p className="mc-footnote">Cache saved {formatCurrency(provider.cacheSavingsMonth)} this month.</p>
          )}
        </section>
      )}

      <section className="mc-block" aria-label={`${label} accounts`}>
        <div className="mc-block-head">
          <h2>{multi ? `${provider.accounts.length} accounts` : 'Account'}</h2>
        </div>
        {provider.accounts.length === 0
          ? <p className="mc-empty-line">Only local usage logs for this provider. Its quota comes from CLIProxy.</p>
          : provider.accounts.map(account => (
            <AccountCard
              key={account.account.id} account={account} label={label} now={now}
              removable={multi && account.account.source === 'auto'}
              onRemove={() => onRemoveAccount(account.account)}
            />
          ))}
        {removed.length > 0 && (
          <div className="mc-removed">
            <h3>Removed from Tokmon</h3>
            <ul>
              {removed.map(row => {
                const name = projectAccountIdentity({
                  identity: undefined,
                  visible: row.name,
                  providerName,
                  ordinal: null,
                  privacyMode: config.privacyMode,
                })
                const copy = removedRowCopy(row.live)
                return (
                  <li key={row.id}>
                    <span><b>{name}</b><small>{copy.status}</small></span>
                    <button
                      type="button" className="mc-btn mc-btn--quiet" disabled={!row.excludedRef}
                      aria-label={`${copy.action} ${name}`}
                      onClick={() => {
                        const ref = row.excludedRef
                        if (!ref) return
                        onPatchConfig(next => ({
                          ...next,
                          accountDetection: setDetectedAccountExcluded(next.accountDetection, ref, false),
                        }))
                      }}
                    >{copy.action}</button>
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </section>
    </div>
  )
}

function NoUsageLogs({ platform }: { platform: string }) {
  const deviceLabel = platform === 'darwin' ? 'this Mac' : 'this device'
  return (
    <div className="mc-empty">
      <b>No local token logs yet</b>
      <p>Models and history come from the session logs your coding tools write on {deviceLabel}. Quota-only providers don’t produce them.</p>
    </div>
  )
}

function ModelsPage({ model, range, platform }: { model: DesktopViewModel; range: TimeframeKey; platform: string }) {
  const rows = model.modelsByCalendarRange[range] ?? []
  if (rows.length === 0) return <div className="mc-page"><NoUsageLogs platform={platform} /></div>
  return (
    <div className="mc-page">
      <table className="mc-table">
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col">Provider</th>
            <th scope="col" className="mc-r">Tokens</th>
            <th scope="col" className="mc-r">Share</th>
            <th scope="col" className="mc-r">Spend</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={`${row.providerId}:${row.model}`}>
              <td className="mc-model" title={row.model}>{row.model}</td>
              <td className="mc-dim">
                <span className="mc-cell-provider">
                  <ProviderGlyph providerId={row.providerId} name={row.providerName} className="mc-cell-mark" />
                  {row.providerName}
                </span>
              </td>
              <td className="mc-r">{formatTokens(row.tokens)}</td>
              <td className="mc-r">
                <span className="mc-share">
                  <span className="mc-share-bar" aria-hidden="true"><i style={{ width: `${Math.max(0, Math.min(100, row.sharePct))}%` }} /></span>
                  <span className="mc-share-pct">{percentText(row.sharePct)}</span>
                </span>
              </td>
              <td className="mc-r mc-cost">{formatCurrency(row.cost)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function weekday(label: string, tz: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(label)
  if (!match) return ''
  // Noon UTC keeps the calendar day stable in every timezone.
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12))
  try {
    return date.toLocaleDateString('en-US', { weekday: 'short', timeZone: tz })
  } catch {
    return date.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })
  }
}

function HistoryPage({ model, tz, platform }: { model: DesktopViewModel; tz: string; platform: string }) {
  const days = model.historyDays
  if (days.length === 0) return <div className="mc-page"><NoUsageLogs platform={platform} /></div>
  return (
    <div className="mc-page">
      <table className="mc-table">
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Top models</th>
            <th scope="col" className="mc-r">Tokens</th>
            <th scope="col" className="mc-r">Cache saved</th>
            <th scope="col" className="mc-r">Spend</th>
          </tr>
        </thead>
        <tbody>
          {days.map(day => (
            <tr key={day.label}>
              <td className="mc-date"><b>{formatDayLabel(day.label)}</b> <span className="mc-dim">{weekday(day.label, tz)}</span></td>
              <td className="mc-dim mc-models-cell" title={day.topModels.join(', ')}>{day.topModels.join(', ') || '—'}</td>
              <td className="mc-r">{formatTokens(day.tokens)}</td>
              <td className="mc-r">{formatCurrency(day.cacheSavings)}</td>
              <td className="mc-r mc-cost">{formatCurrency(day.cost)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

// ── App window: shell ────────────────────────────────────────────────────────

const PRIMARY_NAV: ReadonlyArray<{ route: DesktopWindowRoute; label: string; icon: keyof typeof ICONS }> = [
  { route: 'overview', label: 'Overview', icon: 'overview' },
  { route: 'providers', label: 'Providers', icon: 'providers' },
  { route: 'models', label: 'Models', icon: 'models' },
  { route: 'history', label: 'History', icon: 'history' },
]

const ROUTE_TITLES: Record<DesktopWindowRoute, string> = {
  overview: 'Overview',
  providers: 'Providers',
  models: 'Models',
  history: 'History',
  settings: 'Settings',
}

function connectionCopy(connection: DesktopConnectionState, freshness: string): string {
  if (connection === 'live') return freshness
  if (connection === 'connecting') return 'Connecting…'
  if (connection === 'reconnecting') return 'Reconnecting…'
  return 'Background service offline'
}

export const MacAppWindow = React.memo(function MacAppWindow(props: DesktopSurfaceProps) {
  const {
    state, snapshot, rawSnapshot, config, pins, refreshing, now, route,
    onRouteChange, onRefresh, onPatchConfig, onSetLayoutTheme, onOpenWebDashboard, onCheckForUpdates, onToast,
  } = props
  const model = useViewModel(props)
  const usage = useUsageTotals(model)
  const [range, setRange] = React.useState<TimeframeKey>('today')
  const [selectedProvider, setSelectedProvider] = React.useState<string | null>(null)
  const canvasRef = React.useRef<HTMLDivElement>(null)
  const platform = state.platform

  // Each page starts at its top, like switching panes in a native sidebar app.
  React.useLayoutEffect(() => {
    canvasRef.current?.scrollTo({ top: 0 })
  }, [route])

  const openProvider = React.useCallback((providerId: string) => {
    setSelectedProvider(providerId)
    onRouteChange('providers')
  }, [onRouteChange])

  const togglePrivacy = () => onPatchConfig(next => ({ ...next, privacyMode: !next.privacyMode }))
  const freshness = updatedLabel(snapshot.generatedAt, refreshing, now)
  const privacyKey = (config.privacyToggleKey || 'p').toUpperCase()
  const tz = snapshot.tz

  const navButton = (item: { route: DesktopWindowRoute; label: string; icon: keyof typeof ICONS }, shortcut?: string) => (
    <button
      key={item.route} type="button" className="mc-nav-item"
      aria-current={route === item.route ? 'page' : undefined}
      onClick={() => { if (route !== item.route) onRouteChange(item.route) }}
    >
      <Icon name={item.icon} />
      <span>{item.label}</span>
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
  )

  return (
    <div className="mc-root mc-win" data-platform={platform}>
      <aside className="mc-side">
        <div className="mc-side-top" aria-hidden="true" />
        <nav className="mc-nav" aria-label="Tokmon">
          {PRIMARY_NAV.map(item => navButton(item))}
        </nav>
        <div className="mc-side-spacer" />
        <nav className="mc-nav" aria-label="App">
          {navButton({ route: 'settings', label: 'Settings', icon: 'settings' }, shortcutLabel(platform, ','))}
        </nav>
        <p className="mc-side-status" data-state={state.connection} role="status">
          <i aria-hidden="true" />
          <span>{connectionCopy(state.connection, freshness)}</span>
        </p>
      </aside>

      <main className="mc-main">
        <header className="mc-toolbar">
          <h1>{ROUTE_TITLES[route]}</h1>
          <div className="mc-tools">
            {(route === 'overview' || route === 'models') && <RangeControl value={range} onChange={setRange} />}
            {route !== 'settings' && (
              <>
                <IconButton
                  icon={config.privacyMode ? 'eyeOff' : 'eye'}
                  label="Hide account names"
                  shortcut={privacyKey} pressed={config.privacyMode} onClick={togglePrivacy}
                />
                <IconButton icon="refresh" label="Refresh" shortcut={shortcutLabel(platform, 'R')} busy={refreshing} onClick={onRefresh} />
              </>
            )}
          </div>
        </header>
        <div className="mc-canvas" ref={canvasRef}>
          {route === 'overview' && (
            <OverviewPage model={model} usage={usage} range={range} now={now} tz={tz} onOpenProvider={openProvider} />
          )}
          {route === 'providers' && (
            <ProvidersPage props={props} model={model} selectedId={selectedProvider} onSelect={setSelectedProvider} />
          )}
          {route === 'models' && <ModelsPage model={model} range={range} platform={platform} />}
          {route === 'history' && <HistoryPage model={model} tz={tz} platform={platform} />}
          {route === 'settings' && (
            <div className="mc-page mc-page--settings">
              <UnifiedSettings
                section="all"
                config={config} snapshot={snapshot} rawSnapshot={rawSnapshot} pins={pins}
                platform={platform} displayWidthPt={state.displayWidthPt} systemMode={state.systemMode}
                layoutTheme={state.layoutTheme} update={state.update} loginItem={state.loginItem}
                appVersion={state.appVersion} daemon={state.daemon}
                onPatchConfig={onPatchConfig} onSetLayoutTheme={onSetLayoutTheme}
                onOpenWebDashboard={onOpenWebDashboard} onCheckForUpdates={onCheckForUpdates} onToast={onToast}
              />
            </div>
          )}
        </div>
      </main>
    </div>
  )
})
