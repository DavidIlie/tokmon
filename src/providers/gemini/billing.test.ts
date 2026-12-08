import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { __setDiscoverClientForTest } from '../cloud-code/auth'
import { authTypeFromSettings, geminiBilling } from './billing'

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function idToken(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'none' })}.${part(claims)}.sig`
}

test('auth types from settings.json include Cloud Shell credentials', () => {
  assert.equal(authTypeFromSettings({ security: { auth: { selectedType: 'oauth-personal' } } }), 'none')
  assert.equal(authTypeFromSettings({ security: { auth: { selectedType: 'gemini-api-key' } } }), 'api-key')
  assert.equal(authTypeFromSettings({ security: { auth: { selectedType: 'vertex-ai' } } }), 'vertex')
  assert.equal(authTypeFromSettings({ security: { auth: { selectedType: 'compute-default-credentials' } } }), 'cloud-shell')
})

test('expired Workspace sign-in: refreshed in memory, credential file untouched, Flash-Lite split out', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-gemini-billing-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.gemini'), { recursive: true })
  const credsPath = join(home, '.gemini', 'oauth_creds.json')
  const creds = JSON.stringify({
    access_token: 'stale-access',
    refresh_token: 'refresh-workspace',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    token_type: 'Bearer',
    id_token: idToken({ email: 'dev@example.com', hd: 'example.com', name: 'Dev' }),
    expiry_date: Date.now() - 60_000,
  })
  await writeFile(credsPath, creds)

  __setDiscoverClientForTest(async () => ({ clientId: ['123456', 'fixture.apps.googleusercontent.com'].join('-'), clientSecret: ['GOCSPX', 'fixture'].join('-') }))
  t.after(() => __setDiscoverClientForTest(null))
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url === 'https://oauth2.googleapis.com/token') return json(200, { access_token: 'fresh', expires_in: 3599 })
    if (url.endsWith(':loadCodeAssist')) return json(200, { currentTier: { id: 'free-tier' }, cloudaicompanionProject: 'managed-1' })
    return json(200, { buckets: [
      { modelId: 'gemini-3.1-pro-preview', remainingFraction: 0.4, resetTime: '2026-12-09T07:00:00Z' },
      { modelId: 'gemini-3.8-flash', remainingFraction: 0.95, resetTime: '2026-12-09T07:00:00Z' },
      { modelId: 'gemini-3.5-flash-lite', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
    ] })
  }) as typeof fetch

  const result = await geminiBilling({ id: 'x', providerId: 'gemini', name: 'x', color: 'blue', homeDir: home })
  assert.equal(result.error, null)
  assert.equal(result.plan, 'Workspace')
  assert.deepEqual(result.metrics.map(m => [m.label, m.used, m.resetsAt]), [
    ['Pro', 60, '2026-12-09T07:00:00.000Z'],
    ['Flash', 5, '2026-12-09T07:00:00.000Z'],
    ['Flash Lite', 0, null],
  ])
  assert.equal(await readFile(credsPath, 'utf8'), creds)
})

test('API-key and missing sign-in messages', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'tokmon-gemini-nokey-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.gemini'), { recursive: true })
  await writeFile(join(home, '.gemini', 'settings.json'), JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }))
  const result = await geminiBilling({ id: 'x', providerId: 'gemini', name: 'x', color: 'blue', homeDir: home })
  assert.match(result.error ?? '', /API key auth/)
})
