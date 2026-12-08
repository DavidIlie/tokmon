import { PROVIDER_META } from '../../config-schema'
import type { Provider } from '../types'
import { copilotBilling, detectCopilot } from './billing'
import { copilotDashboard, copilotTable } from './usage'

export const copilotProvider: Provider = {
  id: 'copilot',
  ...PROVIDER_META.copilot,
  hasUsage: true,
  hasBilling: true,
  detect: (homeDir) => detectCopilot(homeDir),
  fetchSummary: (account, tz) => copilotDashboard(tz, account.homeDir),
  fetchTable: (account, tz) => copilotTable(tz, account.homeDir),
  fetchBilling: (account) => copilotBilling(account),
}
