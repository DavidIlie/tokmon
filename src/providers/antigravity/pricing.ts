import { makePriceResolver } from '../_shared/pricing'

/** USD per token. `cw` defaults to the input rate; `long` applies above 200k prompt tokens. */
export interface Rate { in: number; out: number; cr: number; cw?: number }
interface ModelRate extends Rate { long?: Rate; promotion?: { until: number; price: Rate } }

const M = 1e-6
const r = (input: number, output: number, cacheRead: number, cacheWrite?: number): Rate =>
  ({ in: input * M, out: output * M, cr: cacheRead * M, ...(cacheWrite === undefined ? {} : { cw: cacheWrite * M }) })
// Google's flash promotion ends with Dec 31, 2026 (first full-price day UTC).
const FLASH_PROMO_UNTIL = Date.parse('2027-01-01T00:00:00Z')
const flashPromo = (): ModelRate => ({ ...r(1.5, 7.5, 0.15), promotion: { until: FLASH_PROMO_UNTIL, price: r(0.75, 3.75, 0.075) } })
const geminiPro = (): ModelRate => ({ ...r(2, 12, 0.2), long: r(4, 18, 0.4) })

// Gemini: https://aistudio.google.com/docs/pricing (checked 2026-12-08); 3.5/3.7
// Flash, which that page no longer lists, from the models.dev `gemini/` catalog
// as vendored by ryoppippi/ccusage. Claude: Anthropic list prices, 5-minute
// cache writes. Antigravity bills by quota, so these are API-equivalent estimates.
const PRICING: Record<string, ModelRate> = {
  'gemini-4-carbon': r(4, 20, 0.2),
  'gemini-4-argon': r(4, 20, 0.2),
  'gemini-4-neon': r(3, 15, 0.15),
  'gemini-4-hydrogen': r(1.5, 7.5, 0.075),
  'gemini-3.8-flash': flashPromo(),
  'gemini-3.7-flash': flashPromo(),
  'gemini-3.6-flash': flashPromo(),
  'gemini-3.5-flash-lite': r(0.3, 2.5, 0.03),
  'gemini-3.5-flash': r(1.5, 9, 0.15),
  'gemini-3.1-flash-lite': r(0.25, 1.5, 0.025),
  'gemini-3.1-flash-image': r(0.5, 3, 0.05),
  'gemini-3.1-pro': geminiPro(),
  'gemini-3-pro': geminiPro(),
  'gemini-3-flash-preview': r(0.5, 3, 0.05),
  'gemini-3-flash': r(0.5, 3, 0.05),
  'gemini-2.5-pro': { ...r(1.25, 10, 0.125), long: r(2.5, 15, 0.25) },
  'gemini-2.5-flash-lite': r(0.1, 0.4, 0.01),
  'gemini-2.5-flash': r(0.3, 2.5, 0.03),
  'claude-opus-5-5': r(4, 20, 0.2, 5),
  'claude-opus-5': r(5, 25, 0.5, 6.25),
  'claude-opus-4-8': r(5, 25, 0.5, 6.25),
  'claude-opus-4-7': r(5, 25, 0.5, 6.25),
  'claude-opus-4-6': r(5, 25, 0.5, 6.25),
  'claude-opus-4-5': r(5, 25, 0.5, 6.25),
  'claude-opus-4-1': r(15, 75, 1.5, 18.75),
  'claude-opus-4': r(15, 75, 1.5, 18.75),
  'claude-sonnet-5-5': r(2, 10, 0.1, 2.5),
  'claude-sonnet-5': r(2, 10, 0.2, 2.5),
  'claude-sonnet-4-6': r(3, 15, 0.3, 3.75),
  'claude-sonnet-4-5': r(3, 15, 0.3, 3.75),
  'claude-sonnet-4': r(3, 15, 0.3, 3.75),
  'claude-haiku-5-5': r(0.1, 0.5, 0.01, 0.125),
  'claude-haiku-4-5': r(1, 5, 0.1, 1.25),
  'gpt-oss-120b': r(0.15, 0.6, 0.15),
  // Family fallbacks for releases newer than this table.
  'claude-opus': r(4, 20, 0.2, 5),
  'claude-sonnet': r(2, 10, 0.1, 2.5),
  'claude-haiku': r(0.1, 0.5, 0.01, 0.125),
}

// An unknown model is priced at a current pro rate rather than $0.
const resolve = makePriceResolver(PRICING, { fallback: geminiPro() })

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
  const rate = resolve(antigravityRateModel(model))
  if (rate.promotion && timestampMs < rate.promotion.until) return rate.promotion.price
  if (rate.long && promptTokens > 200_000) return rate.long
  return { in: rate.in, out: rate.out, cr: rate.cr, ...(rate.cw === undefined ? {} : { cw: rate.cw }) }
}
