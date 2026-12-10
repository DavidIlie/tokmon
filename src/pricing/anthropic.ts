import { makePriceResolver } from '../providers/_shared/pricing'
import { perMillion, type TokenRate } from './types'

export interface ClaudePrice {
  /** Base input, USD per token. */
  i: number
  /** Output, USD per token. */
  o: number
  /** 5-minute cache write. A 1-hour write is 2x `i`. */
  cc: number
  /** Cache read (hit or refresh). */
  cr: number
}

// USD per token, from https://platform.claude.com/docs/en/about-claude/pricing
// (checked 2026-12-08). `cw` is the 5-minute cache write; a 1-hour write is 2x input.
export const ANTHROPIC_PRICING: Readonly<Record<string, TokenRate>> = {
  'claude-fable-5-2': perMillion(8, 40, 0.2, 10),
  'claude-mythos-5-2': perMillion(8, 40, 0.2, 10),
  'claude-fable-5-1': perMillion(10, 50, 0.25, 12.5),
  'claude-mythos-5-1': perMillion(10, 50, 0.25, 12.5),
  'claude-fable-5': perMillion(10, 50, 1, 12.5),
  'claude-mythos-5': perMillion(10, 50, 1, 12.5),
  'claude-mythos-preview': perMillion(10, 50, 1, 12.5),
  'claude-opus-5-5': perMillion(4, 20, 0.2, 5),
  'claude-opus-5': perMillion(5, 25, 0.5, 6.25),
  'claude-opus-4-8': perMillion(5, 25, 0.5, 6.25),
  'claude-opus-4-7': perMillion(5, 25, 0.5, 6.25),
  'claude-opus-4-6': perMillion(5, 25, 0.5, 6.25),
  'claude-opus-4-5': perMillion(5, 25, 0.5, 6.25),
  'claude-opus-4-1': perMillion(15, 75, 1.5, 18.75),
  'claude-opus-4-0': perMillion(15, 75, 1.5, 18.75),
  'claude-opus-4-20250514': perMillion(15, 75, 1.5, 18.75),
  'claude-opus-4': perMillion(15, 75, 1.5, 18.75),
  'claude-3-opus': perMillion(15, 75, 1.5, 18.75),
  'claude-sonnet-5-5': perMillion(2, 10, 0.1, 2.5),
  'claude-sonnet-5': perMillion(2, 10, 0.2, 2.5),
  'claude-sonnet-4-6': perMillion(3, 15, 0.3, 3.75),
  'claude-sonnet-4-5': perMillion(3, 15, 0.3, 3.75),
  'claude-sonnet-4': perMillion(3, 15, 0.3, 3.75),
  'claude-3-7-sonnet': perMillion(3, 15, 0.3, 3.75),
  'claude-3-5-sonnet': perMillion(3, 15, 0.3, 3.75),
  'claude-3-sonnet': perMillion(3, 15, 0.3, 3.75),
  'claude-haiku-5-5': perMillion(0.1, 0.5, 0.01, 0.125),
  'claude-haiku-4-5': perMillion(1, 5, 0.1, 1.25),
  'claude-haiku-4': perMillion(1, 5, 0.1, 1.25),
  'claude-3-5-haiku': perMillion(0.8, 4, 0.08, 1),
  'claude-3-haiku': perMillion(0.25, 1.25, 0.03, 0.3),
}

export const ANTHROPIC_FAMILY_FALLBACKS: Readonly<Record<string, TokenRate>> = {
  'claude-opus': ANTHROPIC_PRICING['claude-opus-5-5'],
  'claude-sonnet': ANTHROPIC_PRICING['claude-sonnet-5-5'],
  'claude-haiku': ANTHROPIC_PRICING['claude-haiku-5-5'],
}

function toClaudePrice(rate: TokenRate): ClaudePrice {
  return { i: rate.in, o: rate.out, cc: rate.cw ?? rate.in, cr: rate.cr }
}

const resolveRate = makePriceResolver(ANTHROPIC_PRICING, { fallback: ANTHROPIC_PRICING['claude-fable-5-2'] })

// Haiku 5.5 bills a whole request at the higher tier once its prompt passes 100k tokens.
const HAIKU_5_5_LONG_PROMPT = 100_000
const HAIKU_5_5_LONG_PRICE: ClaudePrice = { i: 0.5e-6, o: 2.5e-6, cc: 0.625e-6, cr: 0.05e-6 }
// Sonnet 4 and 4.5 only reached past 200k with the 1M-context beta, which billed
// the whole request at 2x input / 1.5x output. Claude 4.6 and later models bill the
// full 1M window at standard rates.
const SONNET_4_LONG_PROMPT = 200_000
const SONNET_4_LONG_PRICE: ClaudePrice = { i: 6e-6, o: 22.5e-6, cc: 7.5e-6, cr: 0.6e-6 }

const FAST_MODE_MULTIPLIER = 2
const FAST_MODE_OVERRIDES: ReadonlyArray<[string, number]> = [
  ['claude-opus-4-6', 6],
  ['claude-opus-4-7', 6],
]
const US_GEO_MULTIPLIER = 1.1

const FAMILY_ALIASES: Record<string, string> = {
  fable: 'claude-fable-5-2',
  mythos: 'claude-mythos-5-2',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
}

/** Lower-cases, strips a `[1m]`-style context tag and restores a dropped vendor prefix. */
export function normalizeClaudeModel(model: string): string {
  let m = model.toLowerCase().trim().replace(/\[[^\]]*\]$/, '')
  m = m.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '').replace(/@.*$/, '')
  if (/^(fable|mythos|opus|sonnet|haiku)-/.test(m)) m = `claude-${m}`
  return FAMILY_ALIASES[m] ?? m
}

function startsWithKey(model: string, key: string): boolean {
  return model === key || model.startsWith(`${key}-`)
}

/** Claude 4.6 and later (every Fable/Mythos, Opus/Sonnet ≥ 4.6, Haiku ≥ 5). */
export function isClaude46OrLater(model: string): boolean {
  const m = normalizeClaudeModel(model)
  if (/^claude-(fable|mythos)-/.test(m)) return true
  const match = m.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-|$)/)
  if (!match) return false
  const major = Number(match[2])
  const minor = match[3] === undefined ? 0 : Number(match[3])
  return major > 4 || (major === 4 && minor >= 6)
}

function fastMultiplier(model: string): number {
  for (const [key, multiplier] of FAST_MODE_OVERRIDES) {
    if (startsWithKey(model, key)) return multiplier
  }
  return FAST_MODE_MULTIPLIER
}

function scale(price: ClaudePrice, factor: number): ClaudePrice {
  if (factor === 1) return price
  return { i: price.i * factor, o: price.o * factor, cc: price.cc * factor, cr: price.cr * factor }
}

/**
 * Per-token price for one Claude request. `promptTokens` counts every input class
 * (uncached + cache writes + cache reads) and selects long-prompt tiers;
 * `speed` and `inferenceGeo` come straight from the transcript's usage block.
 */
export function claudePriceFor(
  model: string,
  _timestamp = Date.now(),
  speed?: string,
  promptTokens = 0,
  inferenceGeo?: string,
): ClaudePrice {
  const m = normalizeClaudeModel(model)
  let base: ClaudePrice
  if (startsWithKey(m, 'claude-haiku-5-5') && promptTokens > HAIKU_5_5_LONG_PROMPT) {
    base = HAIKU_5_5_LONG_PRICE
  } else if (startsWithKey(m, 'claude-sonnet-4') && !isClaude46OrLater(m) && promptTokens > SONNET_4_LONG_PROMPT) {
    base = SONNET_4_LONG_PRICE
  } else {
    base = toClaudePrice(resolveRate(m))
  }
  const fast = speed === 'fast' ? fastMultiplier(m) : 1
  const geo = typeof inferenceGeo === 'string' && inferenceGeo.trim().toLowerCase() === 'us' && isClaude46OrLater(m)
    ? US_GEO_MULTIPLIER
    : 1
  return scale(base, fast * geo)
}

/** Claude Code's local placeholder for turns that never reached the API. */
export const CLAUDE_SYNTHETIC_MODEL = '<synthetic>'

const UNPRICEABLE = new Set([CLAUDE_SYNTHETIC_MODEL, 'synthetic'])

export function isUnbilledClaudeModel(model: string): boolean {
  return UNPRICEABLE.has(model.toLowerCase().trim())
}
