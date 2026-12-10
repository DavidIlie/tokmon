import { PROVIDER_META } from '../../provider-meta'
import type { Provider } from '../types'
import { kimiBilling } from './quota'
import { detectKimi, kimiDashboard, kimiTable } from './usage'

export const kimiProvider: Provider = {
  id: 'kimi',
  ...PROVIDER_META.kimi,
  hasUsage: true,
  hasBilling: true,
  detect: (homeDir) => detectKimi(homeDir),
  fetchSummary: (account, tz) => kimiDashboard(tz, account.homeDir),
  fetchTable: (account, tz) => kimiTable(tz, account.homeDir),
  fetchBilling: (account) => kimiBilling(account),
}
