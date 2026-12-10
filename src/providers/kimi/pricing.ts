import { makePriceResolver } from '../_shared/pricing'

/** USD per token. `cw` defaults to the input rate. */
export interface Rate { in: number; out: number; cr: number; cw?: number }

const M = 1e-6
const r = (input: number, output: number, cacheRead: number, cacheWrite?: number): Rate =>
  ({ in: input * M, out: output * M, cr: cacheRead * M, ...(cacheWrite === undefined ? {} : { cw: cacheWrite * M }) })

// Moonshot list prices, https://platform.kimi.ai/docs/pricing/chat (checked 2026-12-10),
// 5-minute cache writes. Kimi Code bills by subscription quota and publishes no
// per-token price for its own ids, so these are API-equivalent estimates:
// `k3`/`k3-256k` run K3, `kimi-for-coding` (K2.8 Preview, unlisted) is priced as
// K2.7 Code, and `kimi-for-coding-highspeed` runs K2.7 Code HighSpeed
// (https://www.kimi.com/en/help/kimi-code/models).
const K3 = r(3, 15, 0.3, 3)
const K2_7_CODE = r(0.95, 4, 0.19)
const K2_7_CODE_HIGHSPEED = r(1.9, 8, 0.38)

const PRICING: Record<string, Rate> = {
  'kimi-k3.1-pro-highspeed': r(4, 20, 0.2, 4),
  'kimi-k3.1-pro': r(2, 10, 0.2, 2),
  'kimi-k3': K3,
  'kimi-k2.7-code-highspeed': K2_7_CODE_HIGHSPEED,
  'kimi-k2.7-code': K2_7_CODE,
  'kimi-k2.6': r(0.95, 4, 0.16),
  'kimi-k2': r(0.95, 4, 0.16),
  'kimi-for-coding-highspeed': K2_7_CODE_HIGHSPEED,
  'kimi-for-coding': K2_7_CODE,
}

// An unknown model is priced at K3 rather than $0.
const resolve = makePriceResolver(PRICING, { fallback: K3 })

/** `kimi-code/k3-256k` → `kimi-k3-256k`; platform ids pass through. */
export function kimiRateModel(model: string): string {
  const id = model.trim().toLowerCase().replace(/^(?:managed:)?kimi-code\//, '')
  return /^k\d/.test(id) ? `kimi-${id}` : id
}

export function kimiRate(model: string): Rate {
  return resolve(kimiRateModel(model))
}
