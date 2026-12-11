import assert from 'node:assert/strict'
import test from 'node:test'
import { DEFAULTS, type Config } from '../../config-schema'
import type { TableRow } from '../../types'
import type { WebSnapshot } from '../../web/contract'
import { buildDesktopViewModel } from './desktop-models'

function row(label: string, model: string, cost: number, tokens = 100): TableRow {
  return {
    label,
    models: [model],
    input: tokens,
    output: 0,
    cacheCreate: 0,
    cacheRead: 0,
    cacheSavings: 0,
    total: tokens,
    cost,
    count: 1,
    breakdown: [{
      name: model,
      input: tokens,
      output: 0,
      cacheCreate: 0,
      cacheRead: 0,
      cacheSavings: 0,
      cost,
      count: 1,
    }],
  }
}

test('buildDesktopViewModel uses calendar date bounds for sparse usage and monthly table for Mac This month', () => {
  // Friday 2026-07-31 UTC (31-day month; Monday of week is 2026-07-27).
  const now = Date.UTC(2026, 6, 31, 15, 0, 0)
  const snapshot = {
    version: 'test',
    generatedAt: now,
    tz: 'UTC',
    intervalMs: 30_000,
    billingIntervalMs: 60_000,
    providers: [{ id: 'claude', name: 'Claude', color: '#e07a5f' }],
    accounts: [{
      id: 'acc-1',
      providerId: 'claude',
      name: 'Claude',
      color: '#e07a5f',
      homeDir: null,
      hasUsage: true,
      hasBilling: false,
      lastActivityAt: Date.UTC(2026, 6, 28, 10, 0, 0),
      dashboard: {
        today: { cost: 0, tokens: 0, input: 0, cacheRead: 0, cacheSavings: 0 },
        week: { cost: 12, tokens: 120, input: 120, cacheRead: 0, cacheSavings: 0 },
        month: { cost: 50, tokens: 500, input: 500, cacheRead: 0, cacheSavings: 0 },
        burnRate: 0,
        series: [],
        lastActivityAt: Date.UTC(2026, 6, 28, 10, 0, 0),
      },
      table: {
        // Sparse: no row for today (2026-07-31); one row inside week (2026-07-28);
        // one row inside 30d but outside week (2026-07-10); one row older than 30d (2026-06-01).
        daily: [
          row('2026-06-01', 'ancient-model', 999, 999),
          row('2026-07-10', 'mid-month-model', 20, 200),
          row('2026-07-28', 'this-week-model', 12, 120),
        ],
        weekly: [],
        // Current month row includes day 1 (2026-07-01) that falls outside trailing 30d.
        monthly: [
          row('2026-06', 'ancient-model', 999, 999),
          row('2026-07', 'full-july-model', 50, 500),
        ],
      },
      billing: null,
      summaryState: 'ready',
      tableState: 'ready',
      billingState: 'ready',
    }],
    peak: null,
  } as unknown as WebSnapshot

  const model = buildDesktopViewModel(snapshot, DEFAULTS as Config, now)

  // No usage today -> Today must be empty (not falling back to 2026-07-28).
  assert.deepEqual(model.modelsByRange.today, [])
  assert.deepEqual(model.modelsByCalendarRange.today, [])

  // Trailing 7d (2026-07-25..2026-07-31) and Calendar Week (2026-07-27..2026-07-31).
  assert.deepEqual(model.modelsByRange.week.map(m => m.model), ['this-week-model'])
  assert.deepEqual(model.modelsByCalendarRange.week.map(m => m.model), ['this-week-model'])

  // Trailing 30d (2026-07-02..2026-07-31) excludes 2026-06-01.
  assert.deepEqual(model.modelsByRange.month.map(m => m.model), ['mid-month-model', 'this-week-model'])

  // Calendar Month (Mac App "This month") uses the 2026-07 monthly row directly.
  assert.deepEqual(model.modelsByCalendarRange.month.map(m => m.model), ['full-july-model'])
  assert.equal(model.modelsByCalendarRange.month[0]!.cost, 50)

  // History excludes rows older than 30 calendar days.
  assert.deepEqual(model.historyDays.map(d => d.label), ['2026-07-28', '2026-07-10'])
})
