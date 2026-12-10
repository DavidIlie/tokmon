import { createHash } from 'node:crypto'

/** Per-token USD rates. `cw` defaults to `in` when omitted. */
export interface TokenRate {
  in: number
  out: number
  cr: number
  cw?: number
}

export interface TieredTokenRate extends TokenRate {
  /** Higher-tier rate when prompt tokens exceed the vendor's long-context threshold. */
  long?: TokenRate
  /** Time-bounded promotional rate applied when `timestampMs < promotion.until`. */
  promotion?: { until: number; price: TokenRate }
}

function shiftPerMillion(value: number): number {
  return value === 0 ? 0 : Number(`${value}e-6`)
}

/** Shorthand for per-million-token USD rates using exact decimal exponent shift. */
export function perMillion(input: number, output: number, cacheRead: number, cacheWrite?: number): TokenRate {
  return {
    in: shiftPerMillion(input),
    out: shiftPerMillion(output),
    cr: shiftPerMillion(cacheRead),
    ...(cacheWrite === undefined ? {} : { cw: shiftPerMillion(cacheWrite) }),
  }
}

/** Resolves promotion/long-context overrides on a TieredTokenRate. */
export function selectTieredRate(
  rate: TieredTokenRate,
  promptTokens = 0,
  timestampMs = Date.now(),
  longThreshold = 200_000,
  inclusive = false,
): TokenRate {
  if (rate.promotion && timestampMs < rate.promotion.until) return rate.promotion.price
  if (rate.long && (inclusive ? promptTokens >= longThreshold : promptTokens > longThreshold)) return rate.long
  return { in: rate.in, out: rate.out, cr: rate.cr, ...(rate.cw === undefined ? {} : { cw: rate.cw }) }
}

/** Computes USD cost and cache-read savings for one token entry. */
export function computeTokenCost(
  tokens: { input: number; output: number; cacheRead: number; cacheCreate: number },
  rate: TokenRate,
): { cost: number; cacheSavings: number } {
  const cw = rate.cw ?? rate.in
  const cost = tokens.input * rate.in + tokens.cacheRead * rate.cr + tokens.cacheCreate * cw + tokens.output * rate.out
  const cacheSavings = tokens.cacheRead * Math.max(0, rate.in - rate.cr)
  return { cost, cacheSavings }
}

/** Deterministic content hash of one or more pricing tables (used for cache invalidation). */
export function hashPricingTables(...tables: readonly unknown[]): string {
  const digest = createHash('sha256')
  for (const table of tables) digest.update(JSON.stringify(table)).update('\0')
  return digest.digest('hex').slice(0, 16)
}
