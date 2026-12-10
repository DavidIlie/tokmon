import { makePriceResolver } from '../providers/_shared/pricing'
import { perMillion, type TokenRate } from './types'

// Moonshot list prices, https://platform.kimi.ai/docs/pricing/chat (checked 2026-12-10),
// 5-minute cache writes. Shared by Kimi Code and Codex/proxy traffic running Kimi models.
const K3 = perMillion(3, 15, 0.3, 3)
const K2_7_CODE = perMillion(0.95, 4, 0.19)
const K2_7_CODE_HIGHSPEED = perMillion(1.9, 8, 0.38)

export const MOONSHOT_PRICING: Readonly<Record<string, TokenRate>> = {
  'kimi-k3.1-pro-highspeed': perMillion(4, 20, 0.2, 4),
  'kimi-k3.1-pro': perMillion(2, 10, 0.2, 2),
  'kimi-k3': K3,
  'kimi-k2.7-code-highspeed': K2_7_CODE_HIGHSPEED,
  'kimi-k2.7-code': K2_7_CODE,
  'kimi-k2.6': perMillion(0.95, 4, 0.16),
  'kimi-k2': perMillion(0.95, 4, 0.16),
  'kimi-for-coding-highspeed': K2_7_CODE_HIGHSPEED,
  'kimi-for-coding': K2_7_CODE,
}

const resolveKimi = makePriceResolver(MOONSHOT_PRICING, { fallback: K3 })

/** `kimi-code/k3-256k` → `kimi-k3-256k`; platform ids pass through. */
export function kimiRateModel(model: string): string {
  const id = model.trim().toLowerCase().replace(/^(?:managed:)?kimi-code\//, '')
  return /^k\d/.test(id) ? `kimi-${id}` : id
}

export function kimiRate(model: string): TokenRate {
  return resolveKimi(kimiRateModel(model))
}
