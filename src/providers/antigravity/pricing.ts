import { makePriceResolver } from '../_shared/pricing'
import { ANTHROPIC_FAMILY_FALLBACKS, ANTHROPIC_PRICING } from '../../pricing/anthropic'
import { GEMINI_PRO_RATE, GOOGLE_PRICING } from '../../pricing/google'
import { OPENAI_AND_PROXY_PRICING } from '../../pricing/openai'
import { selectTieredRate, type TieredTokenRate, type TokenRate } from '../../pricing/types'

/** USD per token. `cw` defaults to the input rate; `long` applies above 200k prompt tokens. */
export type Rate = TokenRate

// Antigravity bills by quota, so these are API-equivalent estimates composed
// from the central Google, Anthropic, and OpenAI vendor pricing tables.
const PRICING: Record<string, TieredTokenRate> = {
  ...GOOGLE_PRICING,
  ...ANTHROPIC_PRICING,
  ...ANTHROPIC_FAMILY_FALLBACKS,
  'gpt-oss-120b': {
    in: OPENAI_AND_PROXY_PRICING['gpt-oss-120b'].in,
    out: OPENAI_AND_PROXY_PRICING['gpt-oss-120b'].out,
    cr: OPENAI_AND_PROXY_PRICING['gpt-oss-120b'].cr,
  },
}

// An unknown model is priced at a current pro rate rather than $0.
const resolve = makePriceResolver(PRICING, { fallback: GEMINI_PRO_RATE })

/**
 * Effort and routing variants share the base model's price.
 * Ported from pingdotgg/t3code antigravityUsageReader.ts (MIT).
 */
export function antigravityRateModel(model: string): string {
  const base = model.replace(/-(?:extra-low|low|medium|high|tiered|control|thinking|agent|orchestrator|trial|n|r)$/, '')
  if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)) return 'gemini-3.5-flash'
  if (model === 'gemini-3.7-flash-safety-le') return 'gemini-3.7-flash'
  if (model === 'gemini-pro-orchestrator-neon') return 'gemini-4-neon'
  if (model === 'gemini-pro-orchestrator-argon' || model === 'gemini-pro-orchestrator-g1-pro') return 'gemini-4-argon'
  if (model === 'gemini-pro-orchestrator') return 'gemini-4-carbon'
  if (base === 'gemini-3-flash') return 'gemini-3-flash-preview'
  return base
}

export function antigravityRate(model: string, promptTokens = 0, timestampMs = Date.now()): Rate {
  return selectTieredRate(resolve(antigravityRateModel(model)), promptTokens, timestampMs)
}
