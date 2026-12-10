import { modelKeyMatches } from '../providers/_shared/metric'
import { MOONSHOT_PRICING } from './moonshot'

// USD per token, from https://developers.openai.com/api/docs/pricing (checked
// 2026-12-08). `long` models bill a request whose input exceeds 272K tokens at
// 2x input, cached input and cache writes, and 1.5x output. `wr` is the 30-minute
// cache-write rate (1.25x input); models without one bill writes as input.
export interface CodexPrice {
  in: number
  cr: number
  out: number
  wr?: number
  long?: true
}

const moonshotAsCodex = Object.fromEntries(
  Object.entries(MOONSHOT_PRICING).map(([k, v]) => [
    k,
    { in: v.in, cr: v.cr, out: v.out, ...(v.cw !== undefined ? { wr: v.cw } : {}) } as CodexPrice,
  ]),
)

export const OPENAI_AND_PROXY_PRICING: Readonly<Record<string, CodexPrice>> = {
  'gpt-6.2-astra': { in: 8e-6, cr: 0.4e-6, out: 40e-6, wr: 10e-6, long: true },
  'gpt-6.2-sol': { in: 2e-6, cr: 0.1e-6, out: 10e-6, wr: 2.5e-6, long: true },
  'gpt-6-astra': { in: 10e-6, cr: 1e-6, out: 50e-6, wr: 12.5e-6, long: true },
  'gpt-6.1-sol': { in: 2e-6, cr: 0.1e-6, out: 10e-6, wr: 2.5e-6, long: true },
  'gpt-6.1-terra': { in: 1e-6, cr: 0.05e-6, out: 5e-6, wr: 1.25e-6, long: true },
  'gpt-6-luna': { in: 0.1e-6, cr: 0.01e-6, out: 0.5e-6, wr: 0.125e-6, long: true },
  'gpt-6-sol': { in: 2e-6, cr: 0.2e-6, out: 10e-6, wr: 2.5e-6, long: true },
  'gpt-6-cyber': { in: 20e-6, cr: 2e-6, out: 100e-6, wr: 25e-6, long: true },
  'gpt-6-rosalind': { in: 10e-6, cr: 1e-6, out: 50e-6, wr: 12.5e-6, long: true },
  'gpt-5.6': { in: 5e-6, cr: 0.5e-6, out: 30e-6, wr: 6.25e-6, long: true },
  'gpt-5.6-sol': { in: 5e-6, cr: 0.5e-6, out: 30e-6, wr: 6.25e-6, long: true },
  'gpt-5.6-terra': { in: 2e-6, cr: 0.2e-6, out: 12e-6, wr: 2.5e-6, long: true },
  'gpt-5.6-luna': { in: 0.2e-6, cr: 0.02e-6, out: 1.2e-6, wr: 0.25e-6, long: true },
  'gpt-5.6-cyber': { in: 12.5e-6, cr: 1.25e-6, out: 75e-6, wr: 15.625e-6 },
  'gpt-5.5-cyber': { in: 12.5e-6, cr: 1.25e-6, out: 75e-6 },
  'gpt-5.5-pro': { in: 30e-6, cr: 30e-6, out: 180e-6, long: true },
  'gpt-5.5-codex': { in: 5e-6, cr: 0.5e-6, out: 30e-6, long: true },
  'gpt-5.5': { in: 5e-6, cr: 0.5e-6, out: 30e-6, long: true },
  'gpt-5.4-mini': { in: 0.75e-6, cr: 0.075e-6, out: 4.5e-6 },
  'gpt-5.4-nano': { in: 0.2e-6, cr: 0.02e-6, out: 1.25e-6 },
  'gpt-5.4-pro': { in: 30e-6, cr: 30e-6, out: 180e-6, long: true },
  'gpt-5.4-codex': { in: 2.5e-6, cr: 0.25e-6, out: 15e-6, long: true },
  'gpt-5.4': { in: 2.5e-6, cr: 0.25e-6, out: 15e-6, long: true },
  'gpt-5.3-codex': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.3': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.2-pro': { in: 21e-6, cr: 21e-6, out: 168e-6 },
  'gpt-5.2-codex': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.2': { in: 1.75e-6, cr: 0.175e-6, out: 14e-6 },
  'gpt-5.1': { in: 1.25e-6, cr: 0.125e-6, out: 10e-6 },
  'gpt-5-codex': { in: 1.25e-6, cr: 0.125e-6, out: 10e-6 },
  'gpt-5-pro': { in: 15e-6, cr: 15e-6, out: 120e-6 },
  'gpt-5-mini': { in: 0.25e-6, cr: 0.025e-6, out: 2e-6 },
  'gpt-5-nano': { in: 0.05e-6, cr: 0.005e-6, out: 0.4e-6 },
  'gpt-5': { in: 1.25e-6, cr: 0.125e-6, out: 10e-6 },
  'gpt-4.1-mini': { in: 0.4e-6, cr: 0.1e-6, out: 1.6e-6 },
  'gpt-4.1': { in: 2e-6, cr: 0.5e-6, out: 8e-6 },
  'o3-pro': { in: 20e-6, cr: 20e-6, out: 80e-6 },
  'o3': { in: 2e-6, cr: 0.5e-6, out: 8e-6 },
  'o4-mini': { in: 1.1e-6, cr: 0.275e-6, out: 4.4e-6 },
  'gpt-oss-120b': { in: 0.15e-6, cr: 0.15e-6, out: 0.6e-6 },
  ...moonshotAsCodex,
  // https://docs.z.ai/guides/overview/pricing (checked 2026-11-09).
  'glm-5.3': { in: 1.4e-6, cr: 0.26e-6, out: 4.4e-6 },
  'glm-5.3-flash': { in: 0.15e-6, cr: 0.03e-6, out: 0.5e-6 },
  'glm-5.3-flashx': { in: 0.37e-6, cr: 0.075e-6, out: 1.25e-6 },
  // https://api-docs.deepseek.com/quick_start/pricing (checked 2026-11-09).
  'deepseek-v4.1-flash': { in: 0.3e-6, cr: 0.006e-6, out: 1.2e-6 },
}

export const GPT_56_SOL_PROMO: CodexPrice = { in: 4e-6, cr: 0.4e-6, out: 20e-6, wr: 5e-6, long: true }
export const GPT_56_SOL_PROMO_START_MS = Date.UTC(2026, 7, 21, 7)
export const GPT_56_SOL_PROMO_END_MS = Date.UTC(2026, 11, 1, 8)
export const ULTRAFAST_62_PROMO_END_MS = Date.UTC(2027, 2, 1, 8)
export const CODEX_LONG_CONTEXT_INPUT = 272_000

const FALLBACK_PRICE = OPENAI_AND_PROXY_PRICING['gpt-5.5']
const PRICE_KEYS = Object.keys(OPENAI_AND_PROXY_PRICING).sort((a, b) => b.length - a.length)

export function resolveCodexPrice(normalized: string): { key: string | null; price: CodexPrice } {
  for (const key of PRICE_KEYS) {
    if (modelKeyMatches(normalized, key)) return { key, price: OPENAI_AND_PROXY_PRICING[key] }
  }
  return { key: null, price: FALLBACK_PRICE }
}
