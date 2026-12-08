import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { OPENCODE_GO_USAGE_URL, keysFromAuthJson, opencodeGoBilling, opencodeGoKeys, parseGoUsage } from './go-quota'

// Shape of GET https://opencode.ai/zen/go/v1/usage as decoded by opencode's
// packages/core/src/usage-limits.ts (GoUsage).
const GO_RESPONSE = {
  usage: {
    rolling: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-08T17:00:00.000Z' },
    weekly: { status: 'ok', percent: 62.5, resetsAt: '2026-12-14T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 0, resetsAt: '2027-01-01T00:00:00.000Z' },
  },
}

const account = (homeDir: string) => ({ id: 'x', providerId: 'opencode' as const, name: 'x', color: 'blue', homeDir })

async function home(t: { after: (fn: () => Promise<void>) => void }): Promise<{ home: string; dir: string }> {
  const root = await mkdtemp(join(tmpdir(), 'tokmon-opencode-go-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, '.local/share/opencode')
  await mkdir(dir, { recursive: true })
  return { home: root, dir }
}

test('parses the three Go windows into percent metrics', () => {
  const metrics = parseGoUsage(GO_RESPONSE)!
  assert.deepEqual(metrics.map(m => [m.label, m.used, m.limit, m.resetsAt, m.role, m.primary]), [
    ['5-hour', 100, 100, '2026-12-08T17:00:00.000Z', 'session', true],
    ['Weekly', 62.5, 100, '2026-12-14T00:00:00.000Z', 'weekly', undefined],
    ['Monthly', 0, 100, '2027-01-01T00:00:00.000Z', 'other', undefined],
  ])
  // Older payloads carried seconds-until-reset instead of an instant.
  const now = Date.UTC(2026, 11, 8)
  const legacy = parseGoUsage({ rollingUsage: { usagePercent: 12, resetInSec: 60 } }, now)!
  assert.equal(legacy[0].resetsAt, new Date(now + 60_000).toISOString())
  assert.equal(parseGoUsage({ error: 'nope' }), null)
})

test('only API keys are used, preferring the Go integration', async (t) => {
  assert.deepEqual(keysFromAuthJson(JSON.stringify({
    opencode: { type: 'api', key: 'zen-key' },
    'opencode-go': { type: 'api', key: 'go-key' },
    anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: 0 },
  })), ['go-key', 'zen-key'])
  assert.deepEqual(keysFromAuthJson('{ not json'), [])

  const { home: h, dir } = await home(t)
  const db = new DatabaseSync(join(dir, 'opencode.db'))
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT, active INTEGER, time_created INTEGER)')
  const insert = db.prepare('INSERT INTO credential VALUES (?, ?, ?, ?, ?, ?)')
  insert.run('1', 'opencode', 'console', JSON.stringify({ type: 'key', key: 'db-zen', metadata: { server: 'https://opencode.ai/console/' } }), 1, 1)
  insert.run('2', 'opencode', 'self-hosted', JSON.stringify({ type: 'key', key: 'elsewhere', metadata: { server: 'https://console.example.com' } }), 1, 2)
  insert.run('3', 'opencode-go', 'oauth', JSON.stringify({ type: 'oauth', access: 'never-used', refresh: 'r' }), 1, 3)
  insert.run('4', 'opencode-go', 'inactive', JSON.stringify({ type: 'key', key: 'inactive' }), 0, 4)
  insert.run('5', 'opencode-go', 'go', JSON.stringify({ type: 'key', key: 'db-go' }), null, 5)
  db.close()
  await writeFile(join(dir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'db-go' } }))
  assert.deepEqual(await opencodeGoKeys(h), ['db-go', 'db-zen'])
})

test('billing tries the next key after 403 and makes no request without a key', async (t) => {
  const { home: h, dir } = await home(t)
  const calls: string[] = []
  const fake = (async (url: string, init: RequestInit) => {
    calls.push(`${url} ${(init.headers as Record<string, string>).Authorization}`)
    return (init.headers as Record<string, string>).Authorization === 'Bearer zen-key'
      ? new Response('{}', { status: 403 })
      : new Response(JSON.stringify(GO_RESPONSE), { status: 200 })
  }) as unknown as typeof fetch

  assert.deepEqual(await opencodeGoBilling(account(h), fake), { plan: null, metrics: [], error: null })
  assert.equal(calls.length, 0)

  await writeFile(join(dir, 'auth.json'), JSON.stringify({ opencode: { type: 'api', key: 'zen-key' } }))
  assert.deepEqual(await opencodeGoBilling(account(h), fake), { plan: null, metrics: [], error: null })

  await writeFile(join(dir, 'auth.json'), JSON.stringify({ opencode: { type: 'api', key: 'zen-key' }, 'opencode-go': { type: 'api', key: 'go-key' } }))
  calls.length = 0
  const billing = await opencodeGoBilling(account(h), fake)
  assert.equal(billing.plan, 'Go')
  assert.equal(billing.error, null)
  assert.equal(billing.metrics.length, 3)
  assert.deepEqual(calls, [`${OPENCODE_GO_USAGE_URL} Bearer go-key`])

  const failing = (async () => new Response('busy', { status: 503 })) as unknown as typeof fetch
  assert.equal((await opencodeGoBilling(account(h), failing)).error, 'OpenCode Go HTTP 503')
})
