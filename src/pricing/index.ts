import { ANTHROPIC_FAMILY_FALLBACKS, ANTHROPIC_PRICING } from './anthropic'
import { GOOGLE_PRICING } from './google'
import { MOONSHOT_PRICING } from './moonshot'
import { GPT_56_SOL_PROMO, OPENAI_AND_PROXY_PRICING } from './openai'
import { hashPricingTables } from './types'
import { XAI_PRICING } from './xai'

export * from './types'
export * from './anthropic'
export * from './google'
export * from './moonshot'
export * from './openai'
export * from './xai'

/**
 * Explicit content fingerprint of every vendor pricing table. Used by
 * `usage-core.ts` so bundled Electron/CLI upgrades always invalidate cached
 * costs even when `process.argv[1]` is absent or oversized.
 */
export const PRICING_FINGERPRINT = `pricing-${hashPricingTables(
  ANTHROPIC_PRICING,
  ANTHROPIC_FAMILY_FALLBACKS,
  GOOGLE_PRICING,
  MOONSHOT_PRICING,
  OPENAI_AND_PROXY_PRICING,
  GPT_56_SOL_PROMO,
  XAI_PRICING,
)}`
