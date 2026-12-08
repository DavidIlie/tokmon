import type { Metric } from '../types'
import type { CloudCodeBucket } from './api'

export type { CloudCodeToken } from './auth'
export {
  ACCESS_DENIED_MESSAGE,
  CONSUMER_SHUTDOWN_MESSAGE,
  fetchCloudCodeQuota,
  parseCloudCodeBuckets,
  readCloudCodePlan,
  type CloudCodeBucket,
  type CloudCodeQuotaOptions,
  type CloudCodeResult,
} from './api'

export interface CloudCodeMetricOptions {
  /**
   * Meter Flash-Lite as its own pool. Gemini CLI quota buckets bill Flash-Lite
   * separately from Flash; folding them together lets an exhausted Flash-Lite
   * bucket make Flash look exhausted too.
   */
  separateFlashLite?: boolean
}

function normalizeLabel(label: string): string {
  return label.replace(/\s*\([^)]*\)\s*$/, '').trim()
}

function poolLabel(label: string, separateFlashLite = false): string {
  const lower = normalizeLabel(label).toLowerCase()
  // Claude is matched explicitly, never as a fallback, or non-pro/flash Gemini
  // models would render as a bogus "Claude" quota row on the Gemini card.
  if (lower.includes('claude')) return 'Claude'
  if (lower.includes('gemini') && lower.includes('pro')) return 'Pro'
  if (separateFlashLite && lower.includes('gemini') && /flash[-\s_]?lite/.test(lower)) return 'Flash Lite'
  if (lower.includes('gemini') && lower.includes('flash')) return 'Flash'
  if (lower.includes('gemini')) return 'Gemini'
  return normalizeLabel(label) || 'Other'
}

function sortKey(label: string): string {
  const lower = label.toLowerCase()
  if (lower === 'pro') return `0a_${label}`
  if (lower === 'flash') return `0b_${label}`
  if (lower === 'flash lite') return `0bb_${label}`
  if (lower === 'gemini') return `0c_${label}`
  if (lower === 'claude') return `1b_${label}`
  if (lower.includes('gemini') && lower.includes('pro')) return `0a_${label}`
  if (lower.includes('gemini')) return `0b_${label}`
  if (lower.includes('claude') && lower.includes('opus')) return `1a_${label}`
  if (lower.includes('claude')) return `1b_${label}`
  return `2_${label}`
}

export function cloudCodeBucketsToMetrics(buckets: CloudCodeBucket[], options: CloudCodeMetricOptions = {}): Metric[] {
  const pooled = new Map<string, CloudCodeBucket>()
  for (const bucket of buckets) {
    // The service defines this as a fraction in [0, 1].  Clamping a corrupt
    // response would turn bad data into a convincing 0%/100% quota reading.
    if (!Number.isFinite(bucket.remainingFraction) || bucket.remainingFraction < 0 || bucket.remainingFraction > 1) continue
    const label = poolLabel(bucket.modelId, options.separateFlashLite === true)
    const existing = pooled.get(label)
    if (!existing || bucket.remainingFraction < existing.remainingFraction) {
      pooled.set(label, { ...bucket, modelId: label })
    }
  }
  return [...pooled.values()]
    .sort((a, b) => sortKey(a.modelId).localeCompare(sortKey(b.modelId)))
    .map((bucket, i) => {
      const clamped = Math.max(0, Math.min(1, bucket.remainingFraction))
      return {
        label: bucket.modelId,
        used: Math.round((1 - clamped) * 100),
        limit: 100,
        format: { kind: 'percent' },
        resetsAt: bucket.resetTime && Number.isFinite(Date.parse(bucket.resetTime)) && Date.parse(bucket.resetTime) > 0
          ? new Date(bucket.resetTime).toISOString()
          : null,
        primary: i === 0,
      }
    })
}
