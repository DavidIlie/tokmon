// React stays in scope: the root test runner transpiles this file with the classic JSX runtime.
import React from 'react'
import type { DesktopState, DesktopUpdateState } from '../shared/desktop-contract'
import { formatAgo } from '../../shared/format'

/** "Updated 2m ago" / "Updating…": the one freshness label, shared by header and footer. */
export function updatedLabel(generatedAt: number | null, refreshing: boolean, now: number): string {
  if (refreshing) return 'Updating…'
  if (generatedAt === null) return 'Waiting…'
  return `Updated ${formatAgo(generatedAt, now)}`
}

function SettingsIcon() {
  return <svg viewBox="0 0 16 16" width={16} height={16} aria-hidden="true"><path d="M6.8 1.5h2.4l.35 1.45c.35.12.68.26.98.45l1.28-.77 1.7 1.7-.77 1.28c.19.3.33.63.45.98L14.5 7v2l-1.31.4c-.12.35-.26.68-.45.98l.77 1.28-1.7 1.7-1.28-.77c-.3.19-.63.33-.98.45L9.2 14.5H6.8l-.35-1.46a5 5 0 0 1-.98-.45l-1.28.77-1.7-1.7.77-1.28a5 5 0 0 1-.45-.98L1.5 9V7l1.31-.4c.12-.35.26-.68.45-.98l-.77-1.28 1.7-1.7 1.28.77c.3-.19.63-.33.98-.45L6.8 1.5Z" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinejoin="round"/><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" strokeWidth="1.15"/></svg>
}

interface FooterProps {
  /** Null before the first snapshot. */
  generatedAt: number | null
  refreshing: boolean
  now: number
  /** False while the overview header is on screen: it already carries the freshness label. */
  showFreshness?: boolean
  daemon: DesktopState['daemon']
  onRefresh(): void
  onSettings(): void
  onDashboard(): void
}

export const Footer = React.memo(function Footer({
  generatedAt, refreshing, now, showFreshness = true, daemon, onRefresh, onSettings, onDashboard,
}: FooterProps) {
  const freshness = updatedLabel(generatedAt, refreshing, now)
  const attached = daemon?.role === 'attached'
  return (
    <footer className="footer">
      <div className="footer-status">
        {showFreshness && (
          <button
            type="button" className="footer-refresh" title="Refresh now (⌘R)"
            aria-label={`${freshness}. Refresh now`} onClick={onRefresh}
          >
            {freshness}
          </button>
        )}
        {attached && (
          <span className="footer-app" title={`Using a background service started by ${daemon.ownerKind === 'cli' ? 'the Tokmon CLI' : 'another Tokmon app'} (${daemon.version})`}>
            {daemon.ownerKind === 'cli' ? 'CLI service' : 'Shared service'}
          </span>
        )}
      </div>
      <span className="footer-actions">
        <button type="button" className="footer-settings" title="Settings (⌘,)" aria-label="Settings" onClick={onSettings}><SettingsIcon /></button>
        <button type="button" className="footer-dashboard" onClick={onDashboard}>Open Dashboard</button>
      </span>
    </footer>
  )
})

const noop = () => {}

export const UpdateReady = React.memo(function UpdateReady({ update, currentVersion, onInstall, onCheck = noop, onDownload = noop }: {
  update: DesktopUpdateState; currentVersion: string; onInstall(): void; onCheck?(): void; onDownload?(): void
}) {
  if (update.status === 'error') {
    return (
      <aside className="update-ready" data-state="error" role="alert">
        <span className="update-copy">
          <strong>Update couldn’t finish</strong>
          <small>{update.error ?? 'Check for updates again to retry.'}</small>
        </span>
        <span className="update-actions">
          <button type="button" onClick={onCheck}>Check Again</button>
          <button type="button" className="update-download" onClick={onDownload}>Download Latest</button>
        </span>
      </aside>
    )
  }
  if (!['available', 'downloading', 'downloaded', 'restarting'].includes(update.status) || !update.availableVersion) return null
  const progress = update.progressPercent === null ? null : Math.round(update.progressPercent)
  const content = update.status === 'available'
    ? { title: `Preparing Tokmon ${update.availableVersion}…`, detail: 'Starting download' }
    : update.status === 'downloading'
      ? { title: `Downloading Tokmon ${update.availableVersion}…`, detail: progress === null ? 'Downloading…' : `${progress}%` }
      : update.status === 'restarting'
        ? { title: `Restarting to install Tokmon ${update.availableVersion}…`, detail: 'Closing the background service safely' }
        : { title: `Tokmon ${update.availableVersion} is ready`, detail: `Current version ${currentVersion}` }
  return (
    <aside className="update-ready" data-state={update.status} role="status" aria-live="polite" aria-label={`${content.title} ${content.detail}`}>
      <span className="update-copy">
        <strong>{content.title}</strong>
        <small>{content.detail}</small>
      </span>
      {update.status === 'downloaded' && <button type="button" onClick={onInstall}>Restart to Install</button>}
      {(update.status === 'available' || update.status === 'downloading') && (
        <span className="update-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress ?? undefined}>
          <span style={{ width: `${progress ?? 4}%` }} />
        </span>
      )}
    </aside>
  )
})

export function ColdState({ state }: { state: DesktopState | null }) {
  const failed = state?.connection === 'error'
  const reconnecting = state?.connection === 'reconnecting'
  return (
    <section className="cold" aria-live="polite">
      <strong>{failed ? 'Background service unavailable' : reconnecting ? 'Reconnecting…' : 'Connecting to Tokmon…'}</strong>
      {failed && <span>{state?.error ?? 'Tokmon could not start its background service.'}</span>}
      {(failed || reconnecting) && (
        <button type="button" className="cold-retry" onClick={() => void window.tokmon.retryConnection()}>Retry</button>
      )}
    </section>
  )
}

export function EmptyState({ onDashboard }: { onDashboard(): void }) {
  return (
    <section className="cold">
      <strong>No accounts yet</strong>
      <span>Sign in to Claude, Codex, Antigravity, or another supported CLI, then refresh.</span>
      <button type="button" className="cold-retry" onClick={onDashboard}>Open Dashboard</button>
    </section>
  )
}
