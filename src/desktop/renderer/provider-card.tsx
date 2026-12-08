import React, { useCallback } from 'react'
import type { Config, WebAccount, WebSnapshot } from '../../web/contract'
import { billingStatus, usageFromHeadroom } from '../../usage-semantics'
import { formatTokens } from '../../shared/format'
import { accountIdentity } from './privacy'
import { providerMark, providerMonogram } from './provider-icons'
import { ProviderUsageStats } from './provider-usage-stats'
import {
  MAX_PINS,
  accountQuotas,
  activeSince,
  freshness,
  isActive,
  percentText,
  planLabel,
  providerRepresentative,
  providerFreshness,
  providerTodayTokens,
  providerSecondarySummary,
  resetLabel,
  severity,
  severityTag,
  staleAgeLabel,
  usageAriaValueText,
  usageNumberText,
  type ProviderGroup,
  type ProviderRepresentative,
  type Quota,
} from './presentation'

function ProviderChip({ providerId, used, remaining, resetsAt, subject, pending, now }: {
  providerId: string; used: number | null; remaining: number | null
  resetsAt: number | null; subject: string; pending: boolean; now: number
}) {
  const level = severity(remaining)
  const mark = providerMark(providerId)
  const fill = used === null ? 0 : Math.max(0, Math.min(100, used))
  return (
    <div
      className="chip" data-sev={level} data-pending={pending || undefined}
      role="meter" aria-label={subject} aria-valuetext={usageAriaValueText(subject, used, resetsAt, now)}
      aria-valuemin={0} aria-valuemax={100}
      {...(used === null ? {} : { 'aria-valuenow': Math.round(used) })}
    >
      <span className="chip-glyph" aria-hidden="true">
        {mark
          ? <svg viewBox={mark.viewBox} preserveAspectRatio="xMidYMid meet"><path d={mark.path} fill="currentColor" fillRule={mark.fillRule ?? 'nonzero'} /></svg>
          : <span className="mark--fallback">{providerMonogram(providerId).slice(0, 2)}</span>}
      </span>
      <span className="chip-num" aria-hidden="true">{pending ? '' : usageNumberText(used)}</span>
      <span className="chip-bar" aria-hidden="true"><i style={{ width: `${fill}%` }} /></span>
    </div>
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

function PinToggle({ pinned, pinPosition, pinCount, name, deny, onToggle }: {
  pinned: boolean
  pinPosition?: number | null
  pinCount: number
  name: string
  deny: boolean
  onToggle(replaceLast: boolean): void
}) {
  const label = pinned && pinPosition
    ? `Unpin ${name} from position ${pinPosition} in the menu bar`
    : pinCount >= MAX_PINS
      ? `Pin ${name} by replacing position ${MAX_PINS} in the menu bar with Option-click or Option-Enter`
      : `Pin ${name} to position ${pinCount + 1} in the menu bar`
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

interface ProviderCardProps {
  group: ProviderGroup
  snapshot: WebSnapshot
  config: Config
  pinned: boolean
  pinPosition: number | null
  pinCount?: number
  expanded: boolean
  deny: boolean
  refreshing: boolean
  now: number
  onToggle(): void
  onPin(replaceLast: boolean): void
  onArrow(direction: 'up' | 'down'): void
  onRemoveAccount(account: WebAccount): void
}

export function ProviderCard({
  group, snapshot, config, pinned, pinPosition = null, pinCount = 0, expanded, deny, refreshing, now, onToggle, onPin, onArrow, onRemoveAccount,
}: ProviderCardProps) {
  const activeTimeoutMin = config.tray.activeTimeoutMin
  const rep = providerRepresentative(group.accounts, activeTimeoutMin, now)
  const headroom = snapshot.providers.find(provider => provider.id === group.providerId)?.headroom
  const multi = group.accounts.length > 1
  const pending = providerPending(group.accounts)
  const repRemaining = headroom?.value ?? rep.quota?.remaining ?? null
  const repUsed = usageFromHeadroom(repRemaining)
  const sev = severity(repRemaining)
  const sevWord = severityTag(sev)
  const reset = headroom ? null : resetLabel(rep.quota?.resetsAt ?? null, now)
  const secondary = headroom ? null : providerSecondarySummary(rep)
  const quotaFreshness = providerFreshness(group.accounts, snapshot, now, headroom, rep.noData ? null : rep.account)
  const providerError = group.accounts.some(account => freshness(account, snapshot, now) === 'error')
  const providerStale = quotaFreshness.staleCount > 0
  const errorMessage = group.accounts.map(accountErrorText).find(Boolean) ?? 'Provider error'
  const headerId = `provider-header-${group.providerId}`
  const regionId = `provider-detail-${group.providerId}`
  const subject = headroom ? `${group.name} usage` : rep.quota ? `${group.name} ${rep.quota.label}` : group.name
  const todayTokens = providerTodayTokens(group.usageAccounts)
  const noQuotaText = todayTokens === null ? 'No quota data' : `${formatTokens(todayTokens)} tokens today`
  const valueText = headroom
    ? (repUsed === null ? (pending ? 'Loading…' : noQuotaText) : `Usage ${percentText(repUsed)}`)
    : rep.noData
    ? (pending ? 'Loading…' : noQuotaText)
    : rep.quota?.used != null ? `${percentText(rep.quota.used)} used` : 'No data'
  const identityChip = multi
    ? `${group.accounts.length} accounts`
    : ''
  const providerStatusAria = [
    providerError ? 'could not refresh quota data' : null,
    providerStale ? quotaFreshness.title : null,
  ].filter(Boolean).join(', ')
  const aria = headroom
    ? [group.name, valueText, multi ? `${group.accounts.length} accounts` : identityChip, providerStatusAria, expanded ? 'expanded' : 'collapsed'].filter(Boolean).join(', ')
    : buildProviderAria({ group, rep, multi, pending, sev, now, privacy: config.privacyMode, providerError, staleTitle: providerStale ? quotaFreshness.title : null, expanded })
  const onKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') { event.preventDefault(); onArrow('down') }
    else if (event.key === 'ArrowUp') { event.preventDefault(); onArrow('up') }
    else if (event.key === 'ArrowRight' && !expanded) { event.preventDefault(); onToggle() }
    else if (event.key === 'ArrowLeft' && expanded) { event.preventDefault(); onToggle() }
  }, [expanded, onArrow, onToggle])

  return (
    <section className="provider" data-expanded={expanded} aria-label={group.name}>
      <div className={`provider-card${providerError ? ' is-dimmed' : ''}`}>
        <div className="provider-headrow">
          <button
            type="button" className="provider-disclosure" id={headerId}
            aria-expanded={expanded} aria-controls={regionId} aria-label={aria}
            data-sev={sev} onClick={onToggle} onKeyDown={onKeyDown}
          >
            <span className="provider-lead">
              <ProviderChip
                providerId={group.providerId} used={repUsed} remaining={repRemaining}
                resetsAt={headroom ? null : rep.quota?.resetsAt ?? null}
                subject={subject} pending={pending && rep.noData} now={now}
              />
            </span>
            <span className="provider-body">
              <span className="provider-titleline">
                <span className="provider-name">{group.name}</span>
                {group.sharedPlan && <span className="plan">{group.sharedPlan}</span>}
                {identityChip && <span className="provider-count">· {identityChip}</span>}
                {(headroom ? headroom.activeAccountIds.length > 0 : rep.providerActive) && <ActiveBeacon now={now} account={group.accounts.find(a => isActive(a, activeTimeoutMin, now)) ?? null} />}
                <span className="provider-titleline__spacer" />
                {refreshing && <span className="spinner" role="status" aria-label="Refreshing" />}
                {!refreshing && providerError && <ErrorMark message={errorMessage} />}
                {!refreshing && providerStale && <span className="tag tag--stale" role="img" title={quotaFreshness.title!} aria-label={quotaFreshness.title!}>{quotaFreshness.label}</span>}
              </span>
              <span className="provider-summaryline">
                <span className="provider-value" data-sev={sev}>
                  {valueText}
                  {sevWord && <b className="sev-tag"> · {sevWord}</b>}
                </span>
                {reset && <span className="provider-reset">{reset}</span>}
              </span>
            </span>
            <Chevron expanded={expanded} />
          </button>
          <PinToggle pinned={pinned} pinPosition={pinPosition} pinCount={pinCount} name={group.name} deny={deny} onToggle={onPin} />
        </div>

        <div className="provider-detail-wrap" data-expanded={expanded}>
          <div id={regionId} role="region" aria-labelledby={headerId} className="provider-detail">
            {expanded && (
              <ProviderUsageStats
                accounts={group.usageAccounts} providerName={group.name}
                intervalMs={snapshot.intervalMs} rangeDays={config.desktop.graphRangeDays} now={now}
              />
            )}
            {expanded && secondary && <p className="provider-secondary" title="Measured provider windows.">{secondary}</p>}
            {expanded && group.accounts.map((account, index) => (
              <ExpandedAccount
                key={account.id} account={account} snapshot={snapshot} config={config}
                providerName={group.name} showPlan={group.sharedPlan === null} first={index === 0}
                showIdentity={multi}
                activeTimeoutMin={activeTimeoutMin} now={now}
                onRemove={() => onRemoveAccount(account)}
              />
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}

function ExpandedAccount({ account, snapshot, config, providerName, showPlan, showIdentity, first, activeTimeoutMin, now, onRemove }: {
  account: WebAccount; snapshot: WebSnapshot; config: Config; providerName: string
  showPlan: boolean; showIdentity: boolean; first: boolean; activeTimeoutMin: number; now: number
  onRemove(): void
}) {
  const fresh = freshness(account, snapshot, now)
  const active = isActive(account, activeTimeoutMin, now)
  const pending = accountPending(account)
  const quotas = accountQuotas(account)
  const plan = planLabel(account.plan)
  const identity = accountIdentity(account, config.privacyMode)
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
              onClick={onRemove}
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

function buildProviderAria({ group, rep, multi, pending, sev, now, privacy, providerError, staleTitle, expanded }: {
  group: ProviderGroup; rep: ProviderRepresentative; multi: boolean; pending: boolean
  sev: ReturnType<typeof severity>; now: number; privacy: boolean; providerError: boolean; staleTitle: string | null; expanded: boolean
}): string {
  const parts: string[] = [group.name]
  if (group.sharedPlan) parts.push(group.sharedPlan)
  if (multi) parts.push(`${group.accounts.length} accounts`)
  if (rep.noData) parts.push(pending ? 'loading' : 'no usage data')
  else if (rep.quota) {
    if (rep.quota.used !== null) parts.push(`${percentText(rep.quota.used)} used`)
    if (multi && rep.account) parts.push(`via ${accountIdentity(rep.account, privacy)}`)
    const word = severityTag(sev)
    if (word) parts.push(word.toLowerCase())
    const reset = resetLabel(rep.quota.resetsAt, now)
    if (reset) parts.push(reset.toLowerCase())
  }
  if (providerError) parts.push('data may be outdated, could not refresh')
  if (staleTitle) parts.push(staleTitle)
  parts.push(expanded ? 'expanded' : 'collapsed')
  return parts.join(', ')
}
