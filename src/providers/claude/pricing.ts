import { makePriceResolver } from '../_shared/pricing'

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
// (checked 2026-12-08). `cc` is the 5-minute cache write; a 1-hour write is 2x input.
const PRICING: Record<string, ClaudePrice> = {
  'claude-fable-5-2': { i: 8e-6, o: 40e-6, cc: 10e-6, cr: 0.2e-6 },
  'claude-mythos-5-2': { i: 8e-6, o: 40e-6, cc: 10e-6, cr: 0.2e-6 },
  'claude-fable-5-1': { i: 10e-6, o: 50e-6, cc: 12.5e-6, cr: 0.25e-6 },
  'claude-mythos-5-1': { i: 10e-6, o: 50e-6, cc: 12.5e-6, cr: 0.25e-6 },
  'claude-fable-5': { i: 10e-6, o: 50e-6, cc: 12.5e-6, cr: 1e-6 },
  'claude-mythos-5': { i: 10e-6, o: 50e-6, cc: 12.5e-6, cr: 1e-6 },
  'claude-mythos-preview': { i: 10e-6, o: 50e-6, cc: 12.5e-6, cr: 1e-6 },
  'claude-opus-5-5': { i: 4e-6, o: 20e-6, cc: 5e-6, cr: 0.2e-6 },
  'claude-opus-5': { i: 5e-6, o: 25e-6, cc: 6.25e-6, cr: 5e-7 },
  'claude-opus-4-8': { i: 5e-6, o: 25e-6, cc: 6.25e-6, cr: 5e-7 },
  'claude-opus-4-7': { i: 5e-6, o: 25e-6, cc: 6.25e-6, cr: 5e-7 },
  'claude-opus-4-6': { i: 5e-6, o: 25e-6, cc: 6.25e-6, cr: 5e-7 },
  'claude-opus-4-5': { i: 5e-6, o: 25e-6, cc: 6.25e-6, cr: 5e-7 },
  'claude-opus-4-1': { i: 15e-6, o: 75e-6, cc: 18.75e-6, cr: 1.5e-6 },
  'claude-opus-4-0': { i: 15e-6, o: 75e-6, cc: 18.75e-6, cr: 1.5e-6 },
  'claude-opus-4-20250514': { i: 15e-6, o: 75e-6, cc: 18.75e-6, cr: 1.5e-6 },
  'claude-opus-4': { i: 15e-6, o: 75e-6, cc: 18.75e-6, cr: 1.5e-6 },
  'claude-3-opus': { i: 15e-6, o: 75e-6, cc: 18.75e-6, cr: 1.5e-6 },
  'claude-sonnet-5-5': { i: 2e-6, o: 10e-6, cc: 2.5e-6, cr: 0.1e-6 },
  // The launch price became the standard price; the September increase never happened.
  'claude-sonnet-5': { i: 2e-6, o: 10e-6, cc: 2.5e-6, cr: 2e-7 },
  'claude-sonnet-4': { i: 3e-6, o: 15e-6, cc: 3.75e-6, cr: 3e-7 },
  'claude-3-7-sonnet': { i: 3e-6, o: 15e-6, cc: 3.75e-6, cr: 3e-7 },
  'claude-3-5-sonnet': { i: 3e-6, o: 15e-6, cc: 3.75e-6, cr: 3e-7 },
  'claude-3-sonnet': { i: 3e-6, o: 15e-6, cc: 3.75e-6, cr: 3e-7 },
  'claude-haiku-5-5': { i: 0.1e-6, o: 0.5e-6, cc: 0.125e-6, cr: 0.01e-6 },
  'claude-haiku-4': { i: 1e-6, o: 5e-6, cc: 1.25e-6, cr: 1e-7 },
  'claude-3-5-haiku': { i: 0.8e-6, o: 4e-6, cc: 1e-6, cr: 0.08e-6 },
  'claude-3-haiku': { i: 0.25e-6, o: 1.25e-6, cc: 0.3e-6, cr: 0.03e-6 },
}
// Unknown models use the current flagship rate so new releases are never silently free.
const resolvePrice = makePriceResolver(PRICING, { fallback: PRICING['claude-fable-5-2'] })

// Haiku 5.5 bills a whole request at the higher tier once its prompt passes 100k tokens.
const HAIKU_5_5_LONG_PROMPT = 100_000
const HAIKU_5_5_LONG_PRICE: ClaudePrice = { i: 0.5e-6, o: 2.5e-6, cc: 0.625e-6, cr: 0.05e-6 }
// Sonnet 4 and 4.5 only reached past 200k with the 1M-context beta, which billed
// the whole request at 2x input / 1.5x output. Claude 4.6 and later models bill the
// full 1M window at standard rates.
const SONNET_4_LONG_PROMPT = 200_000
const SONNET_4_LONG_PRICE: ClaudePrice = { i: 6e-6, o: 22.5e-6, cc: 7.5e-6, cr: 0.6e-6 }

// Fast mode (`/fast`) reruns the same model at a flat multiplier on every token
// class, across the full context window. Opus 4.6/4.7 launched fast mode at 6x
// ($30/$150); every later model is 2x.
const FAST_MODE_MULTIPLIER = 2
const FAST_MODE_OVERRIDES: ReadonlyArray<[string, number]> = [
  ['claude-opus-4-6', 6],
  ['claude-opus-4-7', 6],
]
// `inference_geo: "us"` costs 1.1x on every token class for Claude 4.6 and later models.
const US_GEO_MULTIPLIER = 1.1

// Claude Code and gateways can record the alias the user picked instead of the
// resolved model; those turns still billed, at the family's newest model.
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
  // Bedrock IDs carry a vendor/region prefix ('us.anthropic.claude-…'); Vertex
  // snapshots use '@' before the date ('claude-opus-4-5@20251101').
  m = m.replace(/^(?:[a-z]{2,6}\.)?anthropic\./, '').replace(/@.*$/, '')
  // Proxies and aliases drop the vendor prefix ('fable-5-2').
  if (/^(fable|mythos|opus|sonnet|haiku)-/.test(m)) m = `claude-${m}`
  // A bare family alias ('opus') prices as that family's current model.
  return FAMILY_ALIASES[m] ?? m
}

function startsWithKey(model: string, key: string): boolean {
  return model === key || model.startsWith(`${key}-`)
}

/** Claude 4.6 and later (every Fable/Mythos, Opus/Sonnet ≥ 4.6, Haiku ≥ 5). */
export function isClaude46OrLater(model: string): boolean {
  const m = normalizeClaudeModel(model)
  if (/^claude-(fable|mythos)-/.test(m)) return true
  // A one- or two-digit minor; an 8-digit date suffix is not a minor version.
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
 * Per-token price for one request. `promptTokens` counts every input class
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
  // Stripping the `[1m]` tag makes 'claude-opus-4-8[1m]' price as 'claude-opus-4-8'
  // instead of falling through to a shorter legacy key or the flagship fallback.
  const m = normalizeClaudeModel(model)
  let base: ClaudePrice
  if (startsWithKey(m, 'claude-haiku-5-5') && promptTokens > HAIKU_5_5_LONG_PROMPT) {
    base = HAIKU_5_5_LONG_PRICE
  } else if (startsWithKey(m, 'claude-sonnet-4') && !isClaude46OrLater(m) && promptTokens > SONNET_4_LONG_PROMPT) {
    base = SONNET_4_LONG_PRICE
  } else {
    base = resolvePrice(m)
  }
  const fast = speed === 'fast' ? fastMultiplier(m) : 1
  const geo = typeof inferenceGeo === 'string' && inferenceGeo.trim().toLowerCase() === 'us' && isClaude46OrLater(m)
    ? US_GEO_MULTIPLIER
    : 1
  return scale(base, fast * geo)
}

/** Claude Code's local placeholder for turns that never reached the API. */
export const CLAUDE_SYNTHETIC_MODEL = '<synthetic>'

// Placeholders for turns that never reached the API. Bare family aliases do
// bill and price through FAMILY_ALIASES.
const UNPRICEABLE = new Set([CLAUDE_SYNTHETIC_MODEL, 'synthetic'])

export function isUnbilledClaudeModel(model: string): boolean {
  return UNPRICEABLE.has(model.toLowerCase().trim())
}
