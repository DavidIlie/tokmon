import { PROVIDER_META } from '../../provider-meta'
import type { Provider } from '../types'
import { antigravityBilling, detectAntigravity } from './billing'
import { antigravityDashboard, antigravityTable } from './usage'

export const antigravityProvider: Provider = {
  id: 'antigravity',
  ...PROVIDER_META.antigravity,
  hasUsage: true,
  hasBilling: true,
  detect: (homeDir) => detectAntigravity(homeDir),
  fetchSummary: (account, tz) => antigravityDashboard(tz, account.homeDir),
  fetchTable: (account, tz) => antigravityTable(tz, account.homeDir),
  fetchBilling: (account) => antigravityBilling(account),
}
