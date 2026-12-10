import React, { memo, useCallback, useMemo } from 'react'
import type { DesktopGraphRange, WebAccount } from '../../web/contract'
import { billingStatus, type HeadroomView } from '../../usage-semantics'
import { formatCurrency } from '../../shared/format'
import { accountIdentity } from './privacy'
import { providerMark, providerMonogram } from './provider-icons'
import { ProviderUsageStats } from './provider-usage-stats'
import {
  MAX_PINS,
  accountQuotas,
  activeSince,
  compactDuration,
  freshness,
  heroTokens,
  isActive,
  percentText,
  planLabel,
  providerRepresentative,
  providerFreshness,
  providerSecondarySummary,
  resetLabel,
  severity,
  severityTag,
  staleAgeLabel,
  type BillingCadence,
  type OverviewScope,
  type ProviderGroup,
  type ProviderOverviewMetric,
  type Quota,
} from './presentation'

/** The provider's mark at whatever size its parent gives it; a monogram when it has none. */
export function ProviderMarkIcon({ providerId, style }: { providerId: string; style?: React.CSSProperties }) {
  const mark = providerMark(providerId)
  if (!mark) return <span className="mark--fallback" style={style} aria-hidden="true">{providerMonogram(providerId).slice(0, 2)}</span>
  return (
    <svg viewBox={mark.viewBox} preserveAspectRatio="xMidYMid meet" style={style} aria-hidden="true" focusable="false">
      <path d={mark.path} fillRule={mark.fillRule ?? 'nonzero'} style={{ fill: 'currentColor' }} />
    </svg>
  )
}

function MeterRow({ quota, subject, dimmed, now }: { quota: Quota; subject: string; dimmed: boolean; now: number }) {
  const level = severity(quota.remaining)
  const tag = severityTag(level)
  const reset = resetLabel(quota.resetsAt, now)
  const width = quota.used === null ? 0 : Math.max(0, Math.min(100, quota.used))
  return (
    <div className={`row${dimmed ? ' is-dimmed' : ''}`} data-sev={level}>
      <div className="row-top">
        <span className="row-label">{quota.label}</span>
        <span className="row-value">
          {quota.valueText}
          {tag && <b className="sev-tag"> · {tag}</b>}
          {reset && <span className="row-reset"> · {reset}</span>}
        </span>
      </div>
      {quota.bounded && (
        <div
          className="meter" role="meter" aria-label={subject}
          aria-valuemin={0} aria-valuemax={100}
          aria-valuetext={`${quota.valueText}${reset ? ` · ${reset}` : ''}`}
          {...(quota.used === null ? {} : { 'aria-valuenow': Math.round(width) })}
        >
          <span className="meter-fill" style={{ width: `${width}%` }} />
        </div>
      )}
    </div>
  )
}

function PinToggle({ pinned, pinPosition, pinCount, hiddenPinCount, name, deny, onToggle }: {
  pinned: boolean
  pinPosition?: number | null
  /** Pins visible in the menu bar right now. */
  pinCount: number
  /** Saved pin slots held by providers that are disabled or unavailable. */
  hiddenPinCount: number
  name: string
  deny: boolean
  onToggle(replaceLast: boolean): void
}) {
  const held = hiddenPinCount === 1
    ? ' One saved slot is held by a disabled provider.'
    : hiddenPinCount > 1 ? ` ${hiddenPinCount} saved slots are held by disabled providers.` : ''
  const label = pinned && pinPosition
    ? `Unpin ${name} from position ${pinPosition} in the menu bar`
    : pinCount + hiddenPinCount >= MAX_PINS
      ? `Pin ${name} by replacing position ${MAX_PINS} in the menu bar with Option-click or Option-Enter.${held}`
      : `Pin ${name} to position ${pinCount + 1} in the menu bar${held ? `.${held}` : ''}`
  return (
    <button
      type="button" className="pin" data-pinned={pinned} data-deny={deny} aria-pressed={pinned}
      title={label}
      aria-label={label}
      onClick={event => { event.stopPropagation(); onToggle(event.altKey) }}
      onKeyDown={event => {
        if (event.altKey && event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          onToggle(true)
        }
      }}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true" width={16} height={16} focusable="false">
        <path
          d="M5.25 1.75h5.5M6.25 1.75v3.5L4.5 7v1.25h7V7L9.75 5.25v-3.5M8 8.25v5.5"
          fill="none" stroke="currentColor" strokeWidth={1.35}
          strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
        />
      </svg>
      <span className="pin-position" aria-hidden="true">{pinPosition ?? ''}</span>
    </button>
  )
}

function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <span className="chevron" data-expanded={expanded} aria-hidden="true">
      <svg viewBox="0 0 16 16" width={14} height={14}>
        <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}

function ActiveChip({ account, now }: { account: WebAccount; now: number }) {
  return <span className="active-chip" title={activeSince(account, now)}><i aria-hidden="true" />Active</span>
}

function ActiveBeacon({ now, account }: { now: number; account: WebAccount | null }) {
  return <span className="beacon" role="img" aria-label="Active now" title={account ? activeSince(account, now) : 'Active now'} />
}

function StaleTag({ account, now }: { account: WebAccount; now: number }) {
  const title = staleAgeLabel(account, now)
  return <span className="tag tag--stale" role="img" title={title} aria-label={title}>Stale</span>
}

function ErrorMark({ message }: { message: string }) {
  return <span className="warn-mark" role="img" aria-label={`Error: ${message}`} title={message}>⚠</span>
}

function accountPending(account: WebAccount): boolean {
  if (billingStatus(account.billing, account.billingState) === 'waiting') return true
  return account.billingState === 'pending' && (!account.billing || account.billing.metrics.length === 0)
}

function providerPending(accounts: readonly WebAccount[]): boolean {
  return accounts.length > 0 && accounts.every(accountPending)
}

function accountErrorText(account: WebAccount): string | null {
  if (billingStatus(account.billing, account.billingState) !== 'error') return null
  return account.billing?.error || 'Could not refresh — check that this account is signed in.'
}

function accountHasUsageHistory(account: WebAccount): boolean {
  const dashboard = account.dashboard
  if (dashboard && (dashboard.today.tokens > 0 || dashboard.week.tokens > 0 || dashboard.month.tokens > 0)) return true
  const table = account.table
  return !!table && (table.daily.length > 0 || table.weekly.length > 0 || table.monthly.length > 0)
}

interface CollapsedMetric {
  value: string
  unit: string | null
  /** The quiet second line; null leaves the value on its own. */
  sub: string | null
  /** True when the value is the quota percentage, so severity colours it. */
  quota: boolean
  /** Where the High / Very high word goes when the row mentions quota. */
  sevPlacement: 'before' | 'after' | null
}

/**
 * "3h 25m left" beside a quota; null when the window has no known reset. `terse`
 * drops "left" for rows that also carry the High / Very high word, which keeps
 * the metric narrow enough to leave the provider name whole.
 */
function resetShort(resetsAt: number | null, now: number, terse: boolean): string | null {
  if (resetsAt === null || !Number.isFinite(resetsAt)) return null
  const seconds = (resetsAt - now) / 1000
  const duration = seconds > 5 * 60 ? compactDuration(seconds) : null
  if (!duration) return 'resets soon'
  return terse ? duration : `${duration} left`
}

/** The one number a collapsed row leads with, keyed by the header's scope. */
function collapsedMetric(metric: ProviderOverviewMetric, scope: OverviewScope, pending: boolean, now: number): CollapsedMetric {
  const used = metric.usedPct === null ? null : percentText(metric.usedPct)
  const flagged = severityTag(metric.sev) !== null
  const quota = (): CollapsedMetric => {
    const reset = resetShort(metric.resetsAt, now, flagged)
    // A flagged row with no reset shows the word alone rather than "High · used".
    return { value: used!, unit: null, sub: reset ?? (flagged ? null : 'used'), quota: true, sevPlacement: 'before' }
  }
  const none = (sub: string): CollapsedMetric => ({
    value: '—', unit: null, sub: pending ? 'Loading…' : sub, quota: false, sevPlacement: null,
  })
  if (scope === 'spend') {
    return metric.todayCost === null
      ? none('No spend data')
      : { value: formatCurrency(metric.todayCost), unit: null, sub: 'today', quota: false, sevPlacement: null }
  }
  if (scope === 'quotas') return used === null ? none('No quota') : quota()
  if (metric.todayTokens !== null) {
    return {
      value: heroTokens(metric.todayTokens), unit: 'tok',
      sub: used === null ? 'today' : flagged ? used : `${used} used`,
      quota: false, sevPlacement: used === null ? null : 'after',
    }
  }
  return used === null ? none('No data') : quota()
}

export interface ProviderCardProps {
  group: ProviderGroup
  /** This provider's headline numbers, shared with the overview header. */
  metric: ProviderOverviewMetric
  headroom: HeadroomView | undefined
  billingIntervalMs: number | undefined
  intervalMs: number
  activeTimeoutMin: number
  graphRangeDays: DesktopGraphRange
  privacy: boolean
  scope: OverviewScope
  pinned: boolean
  pinPosition: number | null
  /** Pins visible in the menu bar right now. */
  pinCount?: number
  /** Saved pin slots held by disabled or unavailable providers; they still count toward the limit. */
  hiddenPinCount?: number
  expanded: boolean
  deny: boolean
  refreshing: boolean
  /** Lit while the header's matching arc is hovered or focused. */
  highlighted?: boolean
  now: number
  onToggle(providerId: string): void
  onPin(providerId: string, replaceLast: boolean): void
  onArrow(providerId: string, direction: 'up' | 'down'): void
  onHover(providerId: string | null): void
  onRemoveAccount(account: WebAccount): void
}

export const ProviderCard = memo(function ProviderCard({
  group, metric, headroom, billingIntervalMs, intervalMs, activeTimeoutMin, graphRangeDays, privacy, scope,
  pinned, pinPosition = null, pinCount = 0, hiddenPinCount = 0, expanded, deny, refreshing, highlighted = false, now,
  onToggle, onPin, onArrow, onHover, onRemoveAccount,
}: ProviderCardProps) {
  const providerId = group.providerId
  const cadence = useMemo<BillingCadence>(() => ({ billingIntervalMs }), [billingIntervalMs])
  // Daemon headroom already names the headline, so a collapsed card skips ranking
  // every account's quotas. Only the open card's busiest/lightest line needs it.
  const rep = !headroom || expanded ? providerRepresentative(group.accounts, activeTimeoutMin, now) : null
  const multi = group.accounts.length > 1
  const pending = providerPending(group.accounts)
  const sev = metric.sev
  const sevWord = severityTag(sev)
  const secondary = expanded && rep ? providerSecondarySummary(rep) : null
  const quotaFreshness = providerFreshness(group.accounts, cadence, now, headroom, rep && !rep.noData ? rep.account : null)
  const providerError = group.accounts.some(account => freshness(account, cadence, now) === 'error')
  const providerStale = quotaFreshness.staleCount > 0
  const errorMessage = group.accounts.map(accountErrorText).find(Boolean) ?? 'Provider error'
  const headerId = `provider-header-${providerId}`
  const regionId = `provider-detail-${providerId}`
  const shown = collapsedMetric(metric, scope, pending, now)
  // The word that must accompany severity colour, sized to the line it sits in.
  const flag = sevWord && shown.sevPlacement
    ? <b className="sev-tag" style={{ fontSize: 'inherit' }}>{sevWord}</b>
    : null
  const fill = metric.usedPct === null ? 0 : Math.max(0, Math.min(100, metric.usedPct))
  const activeAccount = metric.active
    ? group.accounts.find(account => isActive(account, activeTimeoutMin, now)) ?? null
    : null
  const aria = buildProviderAria({
    group, metric, multi, pending, now, providerError,
    staleTitle: providerStale ? quotaFreshness.title : null, expanded,
  })

  const toggle = useCallback(() => onToggle(providerId), [onToggle, providerId])
  const pin = useCallback((replaceLast: boolean) => onPin(providerId, replaceLast), [onPin, providerId])
  const enter = useCallback(() => onHover(providerId), [onHover, providerId])
  const leave = useCallback(() => onHover(null), [onHover])
  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); onArrow(providerId, 'down') }
    else if (event.key === 'ArrowUp') { event.preventDefault(); onArrow(providerId, 'up') }
    else if (event.key === 'ArrowRight' && !expanded) { event.preventDefault(); onToggle(providerId) }
    else if (event.key === 'ArrowLeft' && expanded) { event.preventDefault(); onToggle(providerId) }
  }, [expanded, onArrow, onToggle, providerId])

  return (
    <section className="provider" data-expanded={expanded} data-highlighted={highlighted || undefined} aria-label={group.name}>
      <div className={`provider-card${providerError ? ' is-dimmed' : ''}`}>
        <div className="provider-headrow">
          <button
            type="button" className="provider-disclosure" id={headerId}
            aria-expanded={expanded} aria-controls={regionId} aria-label={aria}
            onClick={toggle} onKeyDown={onKeyDown}
            onPointerEnter={enter} onPointerLeave={leave} onFocus={enter} onBlur={leave}
          >
            <span className="provider-glyph" aria-hidden="true"><ProviderMarkIcon providerId={providerId} /></span>
            <span className="provider-info">
              <span className="provider-titleline">
                <span className="provider-name">{group.name}</span>
                {/* One qualifier beside the name, so the name itself never has to truncate.
                    The account count and plan are both one click away in the open card. */}
                {metric.viaCliProxy
                  ? <span className="provider-source-badge" title="Quota read through CLIProxy">CLIProxy</span>
                  : multi
                    ? <span className="provider-count">{group.accounts.length} accounts</span>
                    : group.sharedPlan && <span className="plan">{group.sharedPlan}</span>}
                {metric.active && <ActiveBeacon now={now} account={activeAccount} />}
                {refreshing && <span className="spinner" role="status" aria-label="Refreshing" />}
                {!refreshing && providerError && <ErrorMark message={errorMessage} />}
                {!refreshing && providerStale && <span className="tag tag--stale" role="img" title={quotaFreshness.title!} aria-label={quotaFreshness.title!}>Stale</span>}
              </span>
              <span className="provider-bar" data-sev={sev} aria-hidden="true"><i style={{ width: `${fill}%` }} /></span>
            </span>
            <span className="provider-metric" data-sev={shown.quota ? sev : undefined}>
              <span className="provider-metric-val">{shown.value}{shown.unit && <small>{shown.unit}</small>}</span>
              {(shown.sub || flag) && (
                <span className="provider-metric-sub" data-sev={sev}>
                  {flag && shown.sevPlacement === 'before' && <>{flag}{shown.sub && ' · '}</>}
                  {shown.sub}
                  {flag && shown.sevPlacement === 'after' && <> · {flag}</>}
                </span>
              )}
            </span>
            <Chevron expanded={expanded} />
          </button>
          <PinToggle pinned={pinned} pinPosition={pinPosition} pinCount={pinCount} hiddenPinCount={hiddenPinCount} name={group.name} deny={deny} onToggle={pin} />
        </div>

        <div className="provider-detail-wrap" data-expanded={expanded}>
          <div id={regionId} role="region" aria-labelledby={headerId} className="provider-detail">
            {expanded && (
              <ProviderUsageStats
                accounts={group.usageAccounts} providerName={group.name}
                intervalMs={intervalMs} rangeDays={graphRangeDays} now={now}
              />
            )}
            {secondary && <p className="provider-secondary" title="Most- and least-used account">{secondary}</p>}
            {expanded && group.accounts.map((account, index) => (
              <ExpandedAccount
                key={account.id} account={account} cadence={cadence} privacy={privacy}
                providerName={group.name} showPlan={group.sharedPlan === null} first={index === 0}
                showIdentity={multi}
                activeTimeoutMin={activeTimeoutMin} now={now}
                onRemove={onRemoveAccount}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  )
})

function ExpandedAccount({ account, cadence, privacy, providerName, showPlan, showIdentity, first, activeTimeoutMin, now, onRemove }: {
  account: WebAccount; cadence: BillingCadence; privacy: boolean; providerName: string
  showPlan: boolean; showIdentity: boolean; first: boolean; activeTimeoutMin: number; now: number
  onRemove(account: WebAccount): void
}) {
  const fresh = freshness(account, cadence, now)
  const active = isActive(account, activeTimeoutMin, now)
  const pending = accountPending(account)
  const quotas = accountQuotas(account)
  const plan = planLabel(account.plan)
  const identity = accountIdentity(account, privacy)
  const errorText = accountErrorText(account)
  const waiting = billingStatus(account.billing, account.billingState) === 'waiting'
  const removable = showIdentity && account.source === 'auto'
  const showMetadata = showIdentity || (showPlan && !!plan) || fresh === 'error' || fresh === 'stale' || active || removable
  const hasHistory = accountHasUsageHistory(account)
  return (
    <div className="account-block">
      {!first && <div className="divider" />}
      {showMetadata && (
        <div className="account-line">
          {showIdentity && <span className="account-identity">{identity}</span>}
          {showPlan && plan && <span className="plan">{plan}</span>}
          {fresh === 'error' && <ErrorMark message={errorText ?? 'Provider error'} />}
          {fresh === 'stale' && <StaleTag account={account} now={now} />}
          {active && <ActiveChip account={account} now={now} />}
          {removable && (
            <button
              type="button" className="account-remove"
              title={`Remove ${identity} from Tokmon. Provider files and sign-in are not changed.`}
              aria-label={`Remove ${identity} from Tokmon`}
              onClick={() => onRemove(account)}
            >Remove</button>
          )}
        </div>
      )}
      {errorText && <p className="account-error">{errorText}</p>}
      {waiting && <p>{account.billing?.error}</p>}
      <div className={`rows${fresh === 'error' ? ' is-dimmed' : ''}`}>
        {quotas.length > 0
          ? quotas.map(quota => (
            <MeterRow key={quota.key} quota={quota} subject={[providerName, showIdentity ? identity : null, quota.label].filter(Boolean).join(' ')} dimmed={fresh === 'error'} now={now} />
          ))
          : (
            <div className="row row--nodata">
              <span className="row-label">{pending ? 'Loading…' : hasHistory ? 'Usage history only' : 'No usage or quota data'}</span>
              <span className="row-value">{pending ? '' : hasHistory ? 'No live quota' : '—'}</span>
            </div>
          )}
      </div>
    </div>
  )
}

/** Everything the collapsed row shows or implies, whatever scope the list is keyed to. */
function buildProviderAria({ group, metric, multi, pending, now, providerError, staleTitle, expanded }: {
  group: ProviderGroup; metric: ProviderOverviewMetric; multi: boolean; pending: boolean
  now: number; providerError: boolean; staleTitle: string | null; expanded: boolean
}): string {
  const parts: string[] = [metric.viaCliProxy ? `${group.name} via CLIProxy` : group.name]
  if (group.sharedPlan) parts.push(group.sharedPlan)
  if (multi) parts.push(`${group.accounts.length} accounts`)
  if (metric.usedPct === null) parts.push(pending ? 'loading' : 'no quota data')
  else {
    parts.push(`${percentText(metric.usedPct)} used`)
    const word = severityTag(severity(metric.remainingPct))
    if (word) parts.push(word.toLowerCase())
    const reset = resetLabel(metric.resetsAt, now)
    if (reset) parts.push(reset.toLowerCase())
  }
  if (metric.todayTokens !== null) parts.push(`${heroTokens(metric.todayTokens)} tokens today`)
  if (metric.todayCost !== null) parts.push(`${formatCurrency(metric.todayCost)} today`)
  if (metric.active) parts.push('active now')
  if (providerError) parts.push('data may be outdated, could not refresh')
  if (staleTitle) parts.push(staleTitle)
  parts.push(expanded ? 'expanded' : 'collapsed')
  return parts.join(', ')
}
