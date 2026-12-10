import type { Account, Provider } from './types'

export type AccountBillingMode = 'cliproxy' | 'custom' | 'native' | null

export interface AccountCapabilities {
  hasUsage: boolean
  hasSummary: boolean
  hasTable: boolean
  hasBilling: boolean
  billingMode: AccountBillingMode
}

/**
 * Single source of truth for what data feeds an account owns across daemon,
 * web, desktop, and degraded TUI polling.
 */
export function accountCapabilities(account: Account, provider: Provider): AccountCapabilities {
  const isCliProxy = account.quotaSource?.kind === 'cliproxy'
  const hasSummary = !isCliProxy && !!provider.fetchSummary
  const hasTable = !isCliProxy && !!provider.fetchTable
  const hasUsage = !isCliProxy && (provider.hasUsage || hasTable)
  const hasBilling = !account.usageOnly && (provider.hasBilling || !!provider.fetchBilling)
  const billingMode: AccountBillingMode = !hasBilling
    ? null
    : isCliProxy
      ? 'cliproxy'
      : account.quotaSource
        ? 'custom'
        : 'native'
  return { hasUsage, hasSummary, hasTable, hasBilling, billingMode }
}
