import type { WebSnapshotSchema } from '../rpc/contract'
import type { WebAccount, WebSnapshot } from './contract'

export type WireSnapshot = typeof WebSnapshotSchema.Type
export type WireAccount = WireSnapshot['accounts'][number]

/**
 * Wire frames arrive freshly decoded by Effect Schema (and are treated as
 * immutable by consumers), so heavy sections can be adopted directly without
 * deep-cloning every row, breakdown, metric, or headroom factor array.
 */
export function materializeHeadroom(headroom: WireAccount['headroom']): WebAccount['headroom'] {
  return headroom as WebAccount['headroom']
}

export function materializeDashboard(dashboard: WireAccount['dashboard']): WebAccount['dashboard'] {
  return dashboard as WebAccount['dashboard']
}

export function materializeTable(table: WireAccount['table']): WebAccount['table'] {
  return table as WebAccount['table']
}

export function materializeBilling(billing: WireAccount['billing']): WebAccount['billing'] {
  return billing as WebAccount['billing']
}

/** Everything on an account except the heavy dashboard/table/billing sections. */
export function materializeAccountShell(
  account: Omit<WireAccount, 'dashboard' | 'table' | 'billing'>,
): Omit<WebAccount, 'dashboard' | 'table' | 'billing'> {
  if (
    account.summaryUpdatedAt !== undefined
    && account.billingUpdatedAt !== undefined
    && account.tableUpdatedAt !== undefined
  ) {
    return account as Omit<WebAccount, 'dashboard' | 'table' | 'billing'>
  }
  return {
    ...account,
    summaryUpdatedAt: account.summaryUpdatedAt ?? null,
    billingUpdatedAt: account.billingUpdatedAt ?? null,
    tableUpdatedAt: account.tableUpdatedAt ?? null,
  } as Omit<WebAccount, 'dashboard' | 'table' | 'billing'>
}

export function materializeAccount(account: WireAccount): WebAccount {
  if (
    account.summaryUpdatedAt !== undefined
    && account.billingUpdatedAt !== undefined
    && account.tableUpdatedAt !== undefined
  ) {
    return account as unknown as WebAccount
  }
  return {
    ...account,
    summaryUpdatedAt: account.summaryUpdatedAt ?? null,
    billingUpdatedAt: account.billingUpdatedAt ?? null,
    tableUpdatedAt: account.tableUpdatedAt ?? null,
  } as unknown as WebAccount
}

export function materializeWebSnapshot(snapshot: WireSnapshot): WebSnapshot {
  let accountsChanged = false
  const accounts = snapshot.accounts.map((account) => {
    const materialized = materializeAccount(account)
    if (materialized !== (account as unknown as WebAccount)) accountsChanged = true
    return materialized
  })
  if (!accountsChanged) return snapshot as unknown as WebSnapshot
  return {
    ...snapshot,
    accounts,
  } as unknown as WebSnapshot
}
