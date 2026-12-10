import { PROVIDER_META } from '../../provider-meta'
import type { Provider } from '../types'
import { opencodeGoBilling } from './go-quota'
import { detectOpencode, opencodeDashboard, opencodeTable } from './usage'

export const opencodeProvider: Provider = {
  id: 'opencode',
  ...PROVIDER_META.opencode,
  hasUsage: true,
  hasBilling: true,
  detect: (homeDir) => detectOpencode(homeDir),
  fetchSummary: (account, tz) => opencodeDashboard(tz, account.homeDir),
  fetchTable: (account, tz) => opencodeTable(tz, account.homeDir),
  fetchBilling: (account) => opencodeGoBilling(account),
}
