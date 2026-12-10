import { PROVIDER_IDS, type ProviderId } from './providers/types'

export const PROVIDER_ORDER: ProviderId[] = [...PROVIDER_IDS]

export interface ProviderQuotaSourcesMeta {
  cliproxy?: true
  customPath?: string
}

export interface ProviderMeta {
  name: string
  color: string
  quotaSources?: ProviderQuotaSourcesMeta
}

export const PROVIDER_META: Record<ProviderId, ProviderMeta> = {
  claude: {
    name: 'Claude',
    color: 'green',
    quotaSources: { cliproxy: true, customPath: '/api/oauth/usage' },
  },
  codex: {
    name: 'Codex',
    color: 'cyan',
    quotaSources: { cliproxy: true, customPath: '/backend-api/wham/usage' },
  },
  cursor: { name: 'Cursor', color: 'magenta' },
  copilot: { name: 'Copilot', color: 'white' },
  pi: { name: 'Pi', color: 'blue' },
  opencode: { name: 'opencode', color: 'yellow' },
  antigravity: { name: 'Antigravity', color: 'red' },
  gemini: { name: 'Gemini', color: 'greenBright' },
  grok: { name: 'Grok', color: 'yellowBright' },
  kimi: { name: 'Kimi', color: 'cyanBright' },
}

export function providerSupportsQuotaSources(providerId: ProviderId): boolean {
  return PROVIDER_META[providerId].quotaSources !== undefined
}
