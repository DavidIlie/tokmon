import type { Account, BillingResult } from '../types'
import { readAgyQuota, type AgyQuotaOptions } from './cli'
import { fetchIdeQuota, ideSqliteError, readIdeOAuthToken } from './ide'
import { antigravityAcpTokenPaths, antigravityCliDir, antigravityConversationDirs, antigravityStateDb, exists } from './paths'

export { antigravityStateDb } from './paths'

/**
 * Account data Tokmon can read in this home: the IDE's state database, the
 * agy CLI's home, or saved conversations.
 */
export async function detectAntigravity(homeDir?: string): Promise<boolean> {
  if (await exists(await antigravityStateDb(homeDir))) return true
  if (await exists(antigravityCliDir(homeDir))) return true
  if ((await antigravityAcpTokenPaths(homeDir)).length > 0) return true
  return (await antigravityConversationDirs(homeDir)).length > 0
}

async function ideBilling(account: Account): Promise<BillingResult | null> {
  const db = await antigravityStateDb(account.homeDir)
  if (!(await exists(db))) return null
  const { token, status } = await readIdeOAuthToken(db)
  if (!token) return { plan: null, metrics: [], error: ideSqliteError(status) }
  const quota = await fetchIdeQuota(token)
  return quota.ok
    ? { plan: quota.plan, metrics: quota.metrics, error: null }
    : { plan: quota.plan, metrics: [], error: quota.error }
}

/**
 * 1. The official `agy usage --json` (agy 1.5.22+), run as the user's own CLI.
 * 2. For IDE-only installs, or when agy is too old / signed out, the IDE's own
 *    token against the read-only quota endpoints the IDE uses.
 */
export async function antigravityBilling(account: Account, options: AgyQuotaOptions = {}): Promise<BillingResult> {
  try {
    const cli = await readAgyQuota(account.homeDir, options)
    if (cli.kind === 'ok') return { plan: null, metrics: cli.metrics, error: null }
    const ide = await ideBilling(account).catch((): BillingResult => ({ plan: null, metrics: [], error: 'Antigravity billing unavailable' }))
    if (ide && ide.metrics.length > 0) return ide
    // Prefer the CLI's message: it names the action (sign in, update) for the tool the user runs.
    if (cli.kind === 'error') return { plan: ide?.plan ?? null, metrics: [], error: cli.error }
    return ide ?? { plan: null, metrics: [], error: 'Install the agy CLI or open Antigravity' }
  } catch {
    return { plan: null, metrics: [], error: 'Antigravity billing unavailable' }
  }
}
