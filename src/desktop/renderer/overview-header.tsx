import React, { memo, useState } from 'react'
import { DESKTOP_HEADER_STYLES, type DesktopHeaderStyle } from '../../web/contract'
import { formatCurrency, formatCurrencyAxis } from '../../shared/format'
import { updatedLabel } from './desktop-chrome'
import { ProviderMarkIcon } from './provider-card'
import {
  HEADER_STYLE_OPTIONS,
  heroTokens,
  percentText,
  resetLabel,
  type OverviewScope,
  type OverviewTotals,
  type ProviderOverview,
  type ProviderOverviewMetric,
} from './presentation'

export interface OverviewHeaderProps {
  headerStyle: DesktopHeaderStyle
  overview: ProviderOverview
  /** The providers the radial arcs and ring tiles draw, pinned first. */
  focus: readonly ProviderOverviewMetric[]
  scope: OverviewScope
  /** Snapshot time behind the freshness label; null before the first snapshot. */
  generatedAt: number | null
  refreshing: boolean
  now: number
  /** The provider row or arc under the pointer or keyboard focus. */
  hoveredProviderId: string | null
  expandedIds: ReadonlySet<string>
  onScopeChange(scope: OverviewScope): void
  onHeaderStyleChange(style: DesktopHeaderStyle): void
  onRefresh(): void
  /** Open a provider's row (never collapse it) and bring it into view. Radial arcs. */
  onOpenProvider(providerId: string): void
  /** Open or close a provider's row, bringing it into view when it opens. Ring tiles. */
  onToggleProvider(providerId: string): void
  onHoverProvider(providerId: string | null): void
}

type Period = 'today' | 'week' | 'month'

const SCOPE_TABS: ReadonlyArray<{ value: OverviewScope; label: string }> = [
  { value: 'overview', label: 'Overview' },
  { value: 'quotas', label: 'Quotas' },
  { value: 'spend', label: 'Spend' },
]

const PERIOD_TABS: ReadonlyArray<{ value: Period; label: string }> = [
  { value: 'today', label: 'Today' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
]

const SPARK_DAYS = 14

function sevStroke(sev: ProviderOverviewMetric['sev']): string {
  if (sev === 'crit') return 'var(--crit)'
  if (sev === 'warn') return 'var(--warn)'
  return sev === 'unknown' ? 'var(--text-3)' : 'var(--accent)'
}

function fraction(usedPct: number | null): number {
  return usedPct === null ? 0 : Math.max(0, Math.min(100, usedPct)) / 100
}

const cost = (totals: OverviewTotals | null) => totals ? formatCurrency(totals.cost) : '—'
/** One token unit across every layout. */
const TOKEN_UNIT = 'tok'
const perMonth = (totals: OverviewTotals | null) => totals ? `${formatCurrencyAxis(totals.cost)}/mo` : null

function Freshness({ generatedAt, refreshing, now, onRefresh }: {
  generatedAt: number | null; refreshing: boolean; now: number; onRefresh(): void
}) {
  const label = updatedLabel(generatedAt, refreshing, now)
  return (
    <button
      type="button" className="overview-freshness" title="Refresh now (⌘R)"
      aria-label={`${label}. Refresh now`} onClick={onRefresh}
    >
      {label}
    </button>
  )
}

/** Four dots, one per layout; the lit dot is the layout on screen. Each click steps to the next. */
function StyleSwitch({ headerStyle, onChange }: { headerStyle: DesktopHeaderStyle; onChange(style: DesktopHeaderStyle): void }) {
  const index = Math.max(0, DESKTOP_HEADER_STYLES.indexOf(headerStyle))
  const next = DESKTOP_HEADER_STYLES[(index + 1) % DESKTOP_HEADER_STYLES.length]!
  return (
    <button
      type="button" className="overview-style-switch" title="Switch header style"
      aria-label={`Switch header style. Showing ${HEADER_STYLE_OPTIONS[headerStyle].label}, next is ${HEADER_STYLE_OPTIONS[next].label}`}
      onClick={() => onChange(next)}
    >
      <svg viewBox="0 0 12 12" width={12} height={12} aria-hidden="true" focusable="false">
        {DESKTOP_HEADER_STYLES.map((style, dot) => (
          <circle
            key={style} cx={dot % 2 === 0 ? 3 : 9} cy={dot < 2 ? 3 : 9} r={1.75}
            fill="currentColor" opacity={dot === index ? 1 : 0.38}
          />
        ))}
      </svg>
    </button>
  )
}

function StatusChip({ status }: { status: string | null }) {
  if (!status) return null
  return <span className="tag tag--stale" role="status" title={status}>{status.startsWith('Partial') ? 'Partial' : 'Stale'}</span>
}

/** Radio group with arrow-key movement; every option stays reachable by Tab like the settings controls. */
function Tabs<T extends string>({ className, label, value, options, onChange }: {
  className: string
  label: string
  value: T
  options: ReadonlyArray<{ value: T; label: string }>
  onChange(value: T): void
}) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const index = options.findIndex(option => option.value === value)
    const target = options[(index + step + options.length) % options.length]!
    onChange(target.value)
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-value="${target.value}"]`)?.focus()
  }
  return (
    <div className={className} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map(option => {
        const active = option.value === value
        return (
          <button
            key={option.value} type="button" role="radio" aria-checked={active}
            data-active={active} data-value={option.value} data-label={option.label}
            onClick={() => { if (!active) onChange(option.value) }}
          >{option.label}</button>
        )
      })}
    </div>
  )
}

function BigNumber({ value, unit, as: Tag = 'div' }: { value: string; unit?: string | null; as?: 'div' | 'span' }) {
  return <Tag className="overview-big-num">{value}{unit && <span className="overview-big-unit">{unit}</span>}</Tag>
}

/** Token total with its unit, or a bare dash when there is no token feed. */
function TokenNumber({ totals, as }: { totals: OverviewTotals | null; as?: 'div' | 'span' }) {
  return totals
    ? <BigNumber value={heroTokens(totals.tokens)} unit={TOKEN_UNIT} as={as} />
    : <BigNumber value="—" as={as} />
}

/** Trailing daily spend as quiet bars; today is the lit one. */
function Spark({ series }: { series: readonly number[] }) {
  if (series.length === 0) return null
  const recent = series.slice(-SPARK_DAYS).map(value => Number.isFinite(value) ? Math.max(0, value) : 0)
  const days = [...Array.from({ length: SPARK_DAYS - recent.length }, () => 0), ...recent]
  const max = Math.max(...days)
  const label = `Daily spend, last ${SPARK_DAYS} days`
  return (
    <div className="overview-spark" role="img" aria-label={label} title={label}>
      {days.map((value, index) => (
        <i
          key={index} data-now={index === days.length - 1 || undefined}
          style={{ height: max > 0 ? `${Math.round(value / max * 100)}%` : 0 }}
        />
      ))}
    </div>
  )
}

function MinimalBody({ overview }: { overview: ProviderOverview }) {
  const { today, month, peak } = overview
  return (
    <div className="overview-hero">
      <div style={{ minWidth: 0 }}>
        {today
          ? <TokenNumber totals={today} />
          // Quota-only setups have no token feed; lead with the number they do have.
          : peak
            ? <BigNumber value={percentText(peak.usedPct)} unit={peak.usedPct === null ? null : 'used'} />
            : <BigNumber value="—" />}
        <p className="overview-subline">
          {today
            ? <><b>{cost(today)}</b> today · <b>{cost(month)}</b> this month</>
            : peak ? peak.name : 'Usage appears here once a provider reports it'}
        </p>
      </div>
      <Spark series={overview.series} />
    </div>
  )
}

function ScopedBody({ overview, scope, now, onScopeChange }: {
  overview: ProviderOverview; scope: OverviewScope; now: number; onScopeChange(scope: OverviewScope): void
}) {
  const { today, week, month, peak } = overview
  const monthly = perMonth(month)
  const head: { value: string; unit: string | null; meta: string } = scope === 'quotas'
    ? {
      value: percentText(peak?.usedPct ?? null),
      unit: peak?.usedPct != null ? 'peak used' : null,
      meta: peak ? [peak.name, resetLabel(peak.resetsAt, now)].filter(Boolean).join(' · ') : 'No quota data',
    }
    : scope === 'spend'
      ? {
        value: cost(today),
        unit: today ? 'today' : null,
        meta: today ? [`${formatCurrencyAxis(week!.cost)} this week`, monthly].filter(Boolean).join(' · ') : 'No spend data',
      }
      : {
        value: today ? heroTokens(today.tokens) : '—',
        unit: today ? TOKEN_UNIT : null,
        meta: today ? [cost(today), monthly].filter(Boolean).join(' · ') : 'No usage data',
      }
  return (
    <>
      <div className="overview-scoped-head">
        <BigNumber value={head.value} unit={head.unit} />
        <span>{head.meta}</span>
      </div>
      <Tabs<OverviewScope>
        className="overview-scope-tabs" label="Provider list shows" value={scope}
        options={SCOPE_TABS} onChange={onScopeChange}
      />
    </>
  )
}

const RADIAL_SIZE = 96
const RADIAL_STROKE = 6
const RADIAL_RADII = [43, 34, 25] as const

function RadialBody({ overview, focus, hoveredProviderId, onOpenProvider, onHoverProvider }: {
  overview: ProviderOverview
  focus: readonly ProviderOverviewMetric[]
  hoveredProviderId: string | null
  onOpenProvider(providerId: string): void
  onHoverProvider(providerId: string | null): void
}) {
  const [period, setPeriod] = useState<Period>('today')
  const totals = overview[period]
  const hovered = hoveredProviderId
    ? overview.providers.find(provider => provider.providerId === hoveredProviderId) ?? null
    : null
  const center = hovered ?? overview.peak
  const hoveredArc = focus.some(provider => provider.providerId === hoveredProviderId)
  const middle = RADIAL_SIZE / 2
  return (
    <div className="overview-radial-row">
      <div className="overview-radial-svg">
        <svg viewBox={`0 0 ${RADIAL_SIZE} ${RADIAL_SIZE}`} role="group" aria-label="Quota used by provider">
          {focus.map((provider, index) => {
            const radius = RADIAL_RADII[index]!
            const circumference = 2 * Math.PI * radius
            const filled = fraction(provider.usedPct)
            const label = `${provider.name}, ${provider.usedPct === null ? 'no quota data' : `${percentText(provider.usedPct)} used`}`
            return (
              <g key={provider.providerId}>
                <circle className="track" cx={middle} cy={middle} r={radius} strokeWidth={RADIAL_STROKE} />
                {/* A zero-length arc still paints its round cap as a dot at 12 o'clock. */}
                {filled > 0 && (
                  <circle
                    className="arc" cx={middle} cy={middle} r={radius} strokeWidth={RADIAL_STROKE}
                    transform={`rotate(-90 ${middle} ${middle})`}
                    strokeDasharray={circumference} strokeDashoffset={circumference * (1 - filled)}
                    style={{ stroke: sevStroke(provider.sev), opacity: hoveredArc && provider.providerId !== hoveredProviderId ? 0.3 : 1 }}
                  />
                )}
                {/* The whole ring is the target, not just the drawn part: a 3% arc is too small to hit. */}
                <circle
                  cx={middle} cy={middle} r={radius} strokeWidth={RADIAL_STROKE + 3}
                  role="button" tabIndex={0} aria-label={`${label}. Show details`}
                  style={{ stroke: 'transparent', pointerEvents: 'stroke', cursor: 'pointer' }}
                  onPointerEnter={() => onHoverProvider(provider.providerId)}
                  onPointerLeave={() => onHoverProvider(null)}
                  onFocus={() => onHoverProvider(provider.providerId)}
                  onBlur={() => onHoverProvider(null)}
                  onClick={() => onOpenProvider(provider.providerId)}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    onOpenProvider(provider.providerId)
                  }}
                >
                  <title>{label}</title>
                </circle>
              </g>
            )
          })}
        </svg>
      </div>
      <span className="overview-radial-center" aria-hidden="true">
        {percentText(center?.usedPct ?? null)}
        <small>{hovered ? hovered.name : 'peak'}</small>
      </span>
      <div className="overview-radial-meta">
        <Tabs<Period>
          className="overview-period-tabs" label="Usage period" value={period}
          options={PERIOD_TABS} onChange={setPeriod}
        />
        <TokenNumber totals={totals} />
        <p className="overview-subline">
          {totals ? <><b>{cost(totals)}</b> · all providers</> : 'No usage data'}
        </p>
      </div>
    </div>
  )
}

const RING_SIZE = 52
const RING_RADIUS = 22
const RING_STROKE = 4
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function RingTile({ provider, expanded, now, onToggleProvider }: {
  provider: ProviderOverviewMetric; expanded: boolean; now: number; onToggleProvider(providerId: string): void
}) {
  const middle = RING_SIZE / 2
  const filled = fraction(provider.usedPct)
  const reading = provider.usedPct === null ? 'no quota data' : `${percentText(provider.usedPct)} used`
  const detail = resetLabel(provider.resetsAt, now)
    ?? (provider.todayTokens ? `${heroTokens(provider.todayTokens)} ${TOKEN_UNIT} today` : null)
  const source = provider.viaCliProxy ? ' via CLIProxy' : ''
  return (
    <button
      type="button" className="overview-ring-btn" aria-pressed={expanded}
      aria-label={[`${provider.name}${source}`, reading, detail].filter(Boolean).join(', ')}
      title={`${provider.name}${source}`}
      onClick={() => onToggleProvider(provider.providerId)}
    >
      <svg viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true" focusable="false">
        <circle className="track" cx={middle} cy={middle} r={RING_RADIUS} strokeWidth={RING_STROKE} />
        {filled > 0 && (
          <circle
            className="arc" cx={middle} cy={middle} r={RING_RADIUS} strokeWidth={RING_STROKE}
            transform={`rotate(-90 ${middle} ${middle})`}
            strokeDasharray={RING_CIRCUMFERENCE} strokeDashoffset={RING_CIRCUMFERENCE * (1 - filled)}
            style={{ stroke: sevStroke(provider.sev) }}
          />
        )}
        <text
          x={middle} y={middle} textAnchor="middle" dominantBaseline="central"
          fontSize={12} fontWeight={600} fill="currentColor"
        >{percentText(provider.usedPct)}</text>
        {provider.viaCliProxy && (
          // Badge on the ring's shoulder: this provider's traffic runs through CLIProxy.
          <circle cx={44} cy={8} r={3} style={{ fill: 'var(--text-2)', stroke: 'var(--window)' }} strokeWidth={1.5} />
        )}
      </svg>
      <span>
        <ProviderMarkIcon
          providerId={provider.providerId}
          style={{ display: 'inline-block', width: 11, height: 11, marginRight: 4, verticalAlign: -1 }}
        />
        {provider.name}
      </span>
      <small>{detail ?? ' '}</small>
    </button>
  )
}

/**
 * The one summary across every provider, in the layout the user picked. The
 * layouts share the freshness trigger and the style switch, so trying another
 * one never moves those two controls.
 */
export const OverviewHeader = memo(function OverviewHeader({
  headerStyle, overview, focus, scope, generatedAt, refreshing, now, hoveredProviderId, expandedIds,
  onScopeChange, onHeaderStyleChange, onRefresh, onOpenProvider, onToggleProvider, onHoverProvider,
}: OverviewHeaderProps) {
  // The stale/partial chip qualifies the freshness label, so the two sit together on the right.
  const controls = (
    <>
      <span className="overview-status">
        <StatusChip status={overview.status} />
        <Freshness generatedAt={generatedAt} refreshing={refreshing} now={now} onRefresh={onRefresh} />
      </span>
      <StyleSwitch headerStyle={headerStyle} onChange={onHeaderStyleChange} />
    </>
  )
  // Quota-only setups have no token feed, so Calm leads with the peak quota instead.
  const minimalEyebrow = !overview.today && overview.peak ? 'Peak quota' : 'Today'
  return (
    <section className="overview-header" data-style={headerStyle} aria-label="Usage across all providers">
      {headerStyle === 'rings' ? (
        <>
          <div className="overview-rings-top">
            <span className="overview-eyebrow">Today</span>
            <TokenNumber totals={overview.today} as="span" />
            {overview.today && <span className="overview-subline"><b>{cost(overview.today)}</b></span>}
            {controls}
          </div>
          <div className="overview-rings-grid" style={{ '--n': Math.max(1, focus.length) } as React.CSSProperties}>
            {focus.map(provider => (
              <RingTile
                key={provider.providerId} provider={provider} now={now}
                expanded={expandedIds.has(provider.providerId)} onToggleProvider={onToggleProvider}
              />
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="overview-top">
            <span className="overview-eyebrow">
              {headerStyle === 'minimal' ? minimalEyebrow : headerStyle === 'scoped' ? 'All providers' : 'Quotas'}
            </span>
            {controls}
          </div>
          {headerStyle === 'scoped'
            ? <ScopedBody overview={overview} scope={scope} now={now} onScopeChange={onScopeChange} />
            : headerStyle === 'radial'
              ? <RadialBody
                  overview={overview} focus={focus} hoveredProviderId={hoveredProviderId}
                  onOpenProvider={onOpenProvider} onHoverProvider={onHoverProvider}
                />
              : <MinimalBody overview={overview} />}
        </>
      )}
    </section>
  )
})
