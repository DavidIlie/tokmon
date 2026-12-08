import type { Metric } from '../types'
import { numberValue } from '../_shared/metric'
import { msToIso } from '../_shared/time'

// Parses the Grok CLI billing payload. The same shape arrives from the ACP `_x.ai/billing`
// method and from GET cli-chat-proxy.grok.com/v1/billing?format=credits:
//   { config: { creditUsagePercent, currentPeriod: { type, start, end }, billingPeriodStart,
//     billingPeriodEnd, onDemandCap: { val }, onDemandUsed: { val }, prepaidBalance: { val },
//     productUsage: [{ product, usagePercent }], subscriptionTier }, subscriptionTier }
// Older CLIs answered `_x.ai/billing` with a top-level legacy shape:
//   { billingCycle: { billingPeriodStart, billingPeriodEnd }, monthlyLimit: { val },
//     onDemandCap: { val }, usage: { includedUsed, onDemandUsed, totalUsed } }
// Monetary amounts are proto `Cent` objects: `{ val: <cents> }`, where proto3 JSON omits a
// zero `val` (an empty object means zero).

export interface GrokCreditsSnapshot {
  usedPercent: number | null
  /** False when the percent was inferred from an active period that omitted the zero scalar. */
  percentPublished: boolean
  resetsAtMs: number | null
  windowKind: 'weekly' | 'monthly' | 'other'
  products: { product: string; usedPercent: number }[]
  onDemand: { usedUsd: number; capUsd: number | null } | null
  prepaidUsd: number | null
  subscriptionTier: string | null
}

const DAY_MS = 86_400_000

function isoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value.trim())
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

function cents(value: unknown): number | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const obj = value as Record<string, unknown>
  if (!('val' in obj)) return Object.keys(obj).length === 0 ? 0 : null
  const n = numberValue(obj.val)
  return n !== undefined && n >= 0 ? n : null
}

function percentValue(value: unknown): number | null {
  const n = numberValue(value)
  return n !== undefined && n >= 0 ? n : null
}

export function grokPlanName(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const trimmed = raw.trim()
  const compact = trimmed.replace(/^SUBSCRIPTION_TIER_/i, '').toLowerCase().replace(/[^a-z]/g, '')
  if (compact === 'supergrokheavy' || compact === 'heavy') return 'SuperGrok Heavy'
  if (compact === 'supergrok') return 'SuperGrok'
  return trimmed
}

function windowKindFor(type: unknown, startMs: number | null, endMs: number | null): GrokCreditsSnapshot['windowKind'] {
  const raw = typeof type === 'string' ? type.replace(/^USAGE_PERIOD_TYPE_/, '').toUpperCase() : ''
  if (raw === 'WEEKLY') return 'weekly'
  if (raw === 'MONTHLY') return 'monthly'
  if (startMs !== null && endMs !== null && endMs > startMs) {
    // Classify by the full period, never by the time remaining until reset.
    const days = (endMs - startMs) / DAY_MS
    if (Math.abs(days - 7) < 0.5) return 'weekly'
    if (days >= 27.5 && days <= 31.5) return 'monthly'
  }
  return 'other'
}

function parseLegacy(data: Record<string, unknown>): GrokCreditsSnapshot | null {
  const limit = cents(data.monthlyLimit)
  const usage = (data.usage && typeof data.usage === 'object' ? data.usage : {}) as Record<string, unknown>
  const used = cents(usage.totalUsed)
  if (limit === null || limit <= 0 || used === null) return null
  const cycle = (data.billingCycle && typeof data.billingCycle === 'object' ? data.billingCycle : {}) as Record<string, unknown>
  const start = isoMs(cycle.billingPeriodStart)
  const end = isoMs(cycle.billingPeriodEnd)
  const cap = cents(data.onDemandCap)
  const onDemandUsed = cents(usage.onDemandUsed)
  return {
    usedPercent: Math.min(100, Math.max(0, used / limit * 100)),
    percentPublished: true,
    resetsAtMs: end,
    windowKind: windowKindFor(undefined, start, end),
    products: [],
    onDemand: cap !== null && cap > 0 ? { usedUsd: (onDemandUsed ?? 0) / 100, capUsd: cap / 100 } : null,
    prepaidUsd: null,
    subscriptionTier: grokPlanName(data.subscription_tier ?? data.subscriptionTier),
  }
}

export function parseGrokCredits(data: unknown): GrokCreditsSnapshot | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const root = data as Record<string, unknown>
  const config = root.config && typeof root.config === 'object' ? root.config as Record<string, unknown> : null
  if (!config) return parseLegacy(root)

  const period = (config.currentPeriod && typeof config.currentPeriod === 'object'
    ? config.currentPeriod
    : {}) as Record<string, unknown>
  const periodEnd = isoMs(period.end)
  // Pair the start with the selected end; never mix two different billing periods.
  const resetsAtMs = periodEnd ?? isoMs(config.billingPeriodEnd)
  const startMs = periodEnd !== null ? isoMs(period.start) : isoMs(config.billingPeriodStart)
  const windowKind = windowKindFor(period.type, startMs, resetsAtMs)

  const cap = cents(config.onDemandCap)
  const onDemandUsed = cents(config.onDemandUsed)
  const reported = percentValue(config.creditUsagePercent)
  let usedPercent = reported
  let percentPublished = reported !== null
  if (usedPercent === null && cap !== null && cap > 0 && onDemandUsed !== null) {
    usedPercent = onDemandUsed / cap * 100
    percentPublished = true
  }
  if (usedPercent === null && (windowKind === 'weekly' || windowKind === 'monthly')
    && startMs !== null && resetsAtMs !== null && startMs < resetsAtMs && startMs <= Date.now()) {
    // Proto3 JSON drops a zero percentage but keeps the active period.
    usedPercent = 0
    percentPublished = false
  }

  const prepaid = cents(config.prepaidBalance)
  if (usedPercent === null && resetsAtMs === null && prepaid === null) return null

  // Per-product shares must compose this payload's credit percent; otherwise drop them all.
  let products: GrokCreditsSnapshot['products'] = []
  if (reported !== null && Array.isArray(config.productUsage)) {
    const parsed = config.productUsage.flatMap((raw) => {
      if (!raw || typeof raw !== 'object') return []
      const product = typeof (raw as any).product === 'string' ? (raw as any).product.trim() : ''
      const pct = percentValue((raw as any).usagePercent)
      return product && pct !== null ? [{ product, usedPercent: pct }] : []
    })
    const sum = parsed.reduce((total, p) => total + p.usedPercent, 0)
    if (parsed.length > 0 && parsed.length === config.productUsage.length && Math.abs(sum - reported) <= 1) {
      products = parsed
    }
  }

  return {
    usedPercent: usedPercent === null ? null : Math.min(100, Math.max(0, usedPercent)),
    percentPublished,
    resetsAtMs,
    windowKind,
    products,
    onDemand: cap !== null && cap > 0
      ? { usedUsd: (onDemandUsed ?? 0) / 100, capUsd: cap / 100 }
      : onDemandUsed !== null && onDemandUsed > 0 ? { usedUsd: onDemandUsed / 100, capUsd: null } : null,
    prepaidUsd: prepaid === null ? null : prepaid / 100,
    subscriptionTier: grokPlanName(config.subscriptionTier ?? root.subscriptionTier ?? root.subscription_tier),
  }
}

const PRODUCT_LABELS: Record<string, string> = {
  GrokBuild: 'Grok Build',
  GrokChat: 'Grok Chat',
  GrokImagine: 'Grok Imagine',
  GrokAppBuilder: 'Grok App Builder',
}

export function grokCreditMetrics(snapshot: GrokCreditsSnapshot): Metric[] {
  const metrics: Metric[] = []
  const resetsAt = snapshot.resetsAtMs !== null ? msToIso(snapshot.resetsAtMs) : null
  if (snapshot.usedPercent !== null) {
    const label = snapshot.windowKind === 'weekly' ? 'Weekly' : snapshot.windowKind === 'monthly' ? 'Monthly' : 'Credits'
    metrics.push({
      key: 'credits',
      role: snapshot.windowKind === 'weekly' ? 'weekly' : 'other',
      label,
      used: snapshot.usedPercent,
      limit: 100,
      format: { kind: 'percent' },
      resetsAt,
      primary: true,
    })
  }
  for (const { product, usedPercent } of [...snapshot.products].sort((a, b) => b.usedPercent - a.usedPercent)) {
    if (!(usedPercent > 0)) continue
    metrics.push({
      key: `product:${product}`,
      role: 'other',
      label: PRODUCT_LABELS[product] ?? product,
      used: Math.min(100, usedPercent),
      limit: 100,
      format: { kind: 'percent' },
      resetsAt,
    })
  }
  if (snapshot.onDemand) {
    metrics.push({
      key: 'on-demand',
      role: snapshot.onDemand.capUsd === null ? 'unbounded' : 'other',
      label: 'On-demand',
      used: snapshot.onDemand.usedUsd,
      limit: snapshot.onDemand.capUsd,
      format: { kind: 'dollars' },
      resetsAt,
      ...(metrics.length === 0 ? { primary: true } : {}),
    })
  }
  if (snapshot.prepaidUsd !== null) {
    metrics.push({
      key: 'prepaid',
      role: 'unbounded',
      label: 'Credits left',
      used: snapshot.prepaidUsd,
      limit: null,
      format: { kind: 'dollars' },
      ...(metrics.length === 0 ? { primary: true } : {}),
    })
  }
  return metrics
}
