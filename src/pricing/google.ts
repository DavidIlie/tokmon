import { makePriceResolver } from '../providers/_shared/pricing'
import { perMillion, selectTieredRate, type TieredTokenRate, type TokenRate } from './types'

// Google's flash promotion ends with Dec 31, 2026 (first full-price day UTC).
const FLASH_PROMO_UNTIL = Date.parse('2027-01-01T00:00:00Z')
const ARGON_PROMO_UNTIL = Date.parse('2026-12-01T00:00:00Z')

const flashPromo = (): TieredTokenRate => ({
  ...perMillion(1.5, 7.5, 0.15),
  promotion: { until: FLASH_PROMO_UNTIL, price: perMillion(0.75, 3.75, 0.075) },
})

export const GEMINI_PRO_RATE: TieredTokenRate = {
  ...perMillion(2, 12, 0.2),
  long: perMillion(4, 18, 0.4),
}

// Standard text rates, checked 2026-12-08: https://aistudio.google.com/docs/pricing
// (formerly ai.google.dev/gemini-api/docs/pricing). Shared by Gemini CLI and Antigravity.
export const GOOGLE_PRICING: Readonly<Record<string, TieredTokenRate>> = {
  'gemini-4-carbon': perMillion(4, 20, 0.2),
  'gemini-4-neon': perMillion(3, 15, 0.15),
  'gemini-4-hydrogen': perMillion(1.5, 7.5, 0.075),
  'gemini-4-argon': {
    ...perMillion(4, 20, 0.2),
    promotion: { until: ARGON_PROMO_UNTIL, price: perMillion(2, 10, 0.1) },
  },
  'gemini-3.8-flash': flashPromo(),
  'gemini-3.7-flash': flashPromo(),
  'gemini-3.6-flash': flashPromo(),
  'gemini-3.5-flash-lite': perMillion(0.3, 2.5, 0.03),
  'gemini-3.5-flash': perMillion(1.5, 9, 0.15),
  'gemini-3.1-flash-lite': perMillion(0.25, 1.5, 0.025),
  'gemini-3.1-flash-image': perMillion(0.5, 3, 0.05),
  'gemini-3.1-pro-preview': GEMINI_PRO_RATE,
  'gemini-3.1-pro': GEMINI_PRO_RATE,
  'gemini-3-pro-preview': GEMINI_PRO_RATE,
  'gemini-3-pro': GEMINI_PRO_RATE,
  'gemini-3-flash-preview': perMillion(0.5, 3, 0.05),
  'gemini-3-flash': perMillion(0.5, 3, 0.05),
  'gemini-2.5-pro': { ...perMillion(1.25, 10, 0.125), long: perMillion(2.5, 15, 0.25) },
  'gemini-2.5-flash-lite': perMillion(0.1, 0.4, 0.01),
  'gemini-2.5-flash': perMillion(0.3, 2.5, 0.03),
  'gemini-2.0-flash': perMillion(0.1, 0.4, 0.025),
  'gemma-4': perMillion(0, 0, 0),
}

const FLASH_LITE_FALLBACK = GOOGLE_PRICING['gemini-3.5-flash-lite']
const FLASH_FALLBACK = GOOGLE_PRICING['gemini-3.8-flash']
const resolveKnownGooglePrice = makePriceResolver<TieredTokenRate | null>(GOOGLE_PRICING, { fallback: null })

function resolveGoogleModel(model: string): TieredTokenRate {
  const known = resolveKnownGooglePrice(model)
  if (known) return known
  const lower = model.toLowerCase()
  if (/flash[-_ ]?lite/.test(lower)) return FLASH_LITE_FALLBACK
  if (lower.includes('flash')) return FLASH_FALLBACK
  return GEMINI_PRO_RATE
}

export function geminiPriceFor(model: string, promptTokens = 0, timestampMs = Date.now()): TokenRate {
  return selectTieredRate(resolveGoogleModel(model), promptTokens, timestampMs)
}
