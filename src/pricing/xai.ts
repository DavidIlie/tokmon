import { modelKeyMatches } from '../providers/_shared/metric'
import { makePriceResolver } from '../providers/_shared/pricing'
import { perMillion, selectTieredRate, type TieredTokenRate, type TokenRate } from './types'

// Checked 2026-12-08: https://docs.grok.com/developers/models (formerly docs.x.ai).
export const XAI_PRICING: Readonly<Record<string, TieredTokenRate>> = {
  'grok-4.7-fast': perMillion(4, 12, 1),
  'grok-4.7': { ...perMillion(2, 6, 0.5), long: perMillion(4, 12, 1) },
  'grok-4.6': { ...perMillion(2, 6, 0.5), long: perMillion(4, 12, 1) },
  'grok-build-latest': { ...perMillion(2, 6, 0.3), long: perMillion(4, 12, 0.6) },
  'grok-4.5': { ...perMillion(2, 6, 0.3), long: perMillion(4, 12, 0.6) },
  'grok-composer-2.5-fast': perMillion(2, 6, 0.5),
  'grok-4.3': { ...perMillion(1.25, 2.5, 0.2), long: perMillion(2.5, 5, 0.4) },
  'grok-4.20': { ...perMillion(1.25, 2.5, 0.2), long: perMillion(2.5, 5, 0.4) },
  'grok-build-0.1': { ...perMillion(1, 2, 0.2), long: perMillion(2, 4, 0.4) },
  'grok-code-fast-1': { ...perMillion(1, 2, 0.2), long: perMillion(2, 4, 0.4) },
  'grok-code-fast': { ...perMillion(1, 2, 0.2), long: perMillion(2, 4, 0.4) },
  'grok-build': perMillion(1, 2, 0.2),
}

const resolveXai = makePriceResolver(XAI_PRICING, { fallback: XAI_PRICING['grok-4.5'], matches: modelKeyMatches })
const LONG_CONTEXT_TOKENS = 200_000

/** Grok Build serves models under SKU names (`grok-4.6-build`, `grok-4.7-build-fast`). */
export function grokPricingModel(model: string): string {
  const m = model.trim().toLowerCase().replace(/^(?:xai|x-ai)\//, '')
  if (m.endsWith('-build-fast')) return `${m.slice(0, -'-build-fast'.length)}-fast`
  if (m.endsWith('-build') && m !== 'grok-build') return m.slice(0, -'-build'.length)
  return m
}

export function grokPriceFor(model: string, promptTokensPerRequest = 0): TokenRate {
  return selectTieredRate(resolveXai(grokPricingModel(model)), promptTokensPerRequest, Date.now(), LONG_CONTEXT_TOKENS, true)
}
