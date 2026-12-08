import assert from 'node:assert/strict'
import { test } from 'node:test'
import { __setDiscoverClientForTest, parseGoogleOAuthClient } from './auth'
import { geminiBases } from './api'
import {
  ACCESS_DENIED_MESSAGE,
  CONSUMER_SHUTDOWN_MESSAGE,
  cloudCodeBucketsToMetrics,
  fetchCloudCodeQuota,
  parseCloudCodeBuckets,
  readCloudCodePlan,
} from './index'

// Fixture values are assembled at runtime so secret scanners don't read them as credentials.
const FAKE_ID = ['123456789', 'fixture.apps.googleusercontent.com'].join('-')
const FAKE_SECRET = ['GOCSPX', 'fixture'].join('-')
const OTHER_SECRET = ['GOCSPX', 'other'].join('-')

type Call = { url: string; body: any; headers: Record<string, string> }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function mockFetch(t: any, handler: (call: Call) => Response): Call[] {
  const calls: Call[] = []
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  globalThis.fetch = (async (input: any, init: any) => {
    const raw = init?.body
    const body = typeof raw === 'string' ? JSON.parse(raw) : raw instanceof URLSearchParams ? Object.fromEntries(raw) : raw
    const call = { url: String(input), body, headers: { ...(init?.headers ?? {}) } }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
  return calls
}

// Shapes follow gemini-cli code_assist/types.ts (LoadCodeAssistResponse,
// RetrieveUserQuotaResponse) and CodexBar's GeminiStatusProbe fixtures.
const LOAD_STANDARD = {
  currentTier: { id: 'standard-tier', name: 'Gemini Code Assist Standard' },
  cloudaicompanionProject: 'proj-123',
}
const QUOTA = {
  buckets: [
    { modelId: 'gemini-3.1-pro-preview', tokenType: 'REQUESTS', remainingFraction: 0.75, resetTime: '2026-12-09T00:00:00Z' },
    { modelId: 'gemini-3.1-pro-preview', tokenType: 'INPUT_TOKENS', remainingFraction: 0.5, resetTime: '2026-12-09T00:00:00Z' },
    { modelId: 'gemini-3.8-flash', remainingFraction: 0.9, resetTime: '2026-12-09T00:00:00Z' },
    { modelId: 'gemini-3.5-flash-lite', remainingFraction: 0, resetTime: '2026-12-09T00:00:00Z' },
    { modelId: 'gemini-2.5-flash', remainingFraction: 1, resetTime: '1970-01-01T00:00:00Z' },
  ],
}

test('plan prefers paidTier name, then current tier name, then tier id with Workspace hd', () => {
  assert.equal(readCloudCodePlan({ paidTier: { name: 'Gemini Code Assist in Google One AI Pro' }, currentTier: { id: 'free-tier', name: 'Free' } }), 'Google One AI Pro')
  assert.equal(readCloudCodePlan({ currentTier: { id: 'standard-tier', name: 'Gemini Code Assist Standard' } }), 'Standard')
  assert.equal(readCloudCodePlan({ currentTier: { id: 'standard-tier' } }), 'Paid')
  assert.equal(readCloudCodePlan({ currentTier: { id: 'free-tier' } }, 'example.com'), 'Workspace')
  assert.equal(readCloudCodePlan({ currentTier: { id: 'free-tier' } }), 'Free')
  assert.equal(readCloudCodePlan({ currentTier: { id: 'legacy-tier' } }), 'Legacy')
  assert.equal(readCloudCodePlan({}), null)
})

test('epoch reset times mean no scheduled reset and Flash-Lite can be its own pool', () => {
  const buckets = parseCloudCodeBuckets(QUOTA)
  assert.equal(buckets.find(b => b.modelId === 'gemini-2.5-flash')?.resetTime, undefined)
  const split = cloudCodeBucketsToMetrics(buckets, { separateFlashLite: true })
  assert.deepEqual(split.map(m => [m.label, m.used]), [['Pro', 50], ['Flash', 10], ['Flash Lite', 100]])
  assert.equal(split[0].primary, true)
  assert.equal(split[0].resetsAt, '2026-12-09T00:00:00.000Z')
  // Without the split, Flash-Lite folds into Flash and the tightest bucket wins.
  assert.deepEqual(cloudCodeBucketsToMetrics(buckets).map(m => [m.label, m.used]), [['Pro', 50], ['Flash', 100]])
})

test('requests mirror Gemini CLI on the production host', async (t) => {
  const previous = process.env.GOOGLE_CLOUD_PROJECT
  t.after(() => { if (previous === undefined) delete process.env.GOOGLE_CLOUD_PROJECT; else process.env.GOOGLE_CLOUD_PROJECT = previous })
  delete process.env.GOOGLE_CLOUD_PROJECT
  const calls = mockFetch(t, (call) => call.url.endsWith(':loadCodeAssist') ? json(200, LOAD_STANDARD) : json(200, QUOTA))
  const result = await fetchCloudCodeQuota({ accessToken: 'live', expirySeconds: Math.floor(Date.now() / 1000) + 600 }, 'expired')
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'Standard')
  assert.deepEqual(calls.map(c => c.url), [
    'https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist',
    'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota',
  ])
  assert.deepEqual(calls[0].body, { metadata: { ideType: 'IDE_UNSPECIFIED', platform: 'PLATFORM_UNSPECIFIED', pluginType: 'GEMINI' } })
  assert.deepEqual(calls[1].body, { project: 'proj-123' })
  assert.equal(calls[0].headers['User-Agent'], 'tokmon')
})

test('CODE_ASSIST_ENDPOINT is followed only to https *.googleapis.com hosts', () => {
  const prod = ['https://cloudcode-pa.googleapis.com']
  assert.deepEqual(geminiBases(undefined), prod)
  assert.deepEqual(geminiBases('https://staging-cloudcode-pa.googleapis.com/'), ['https://staging-cloudcode-pa.googleapis.com'])
  for (const endpoint of [
    'https://attacker.example.com',
    'http://cloudcode-pa.googleapis.com',
    'https://googleapis.com.attacker.example',
    'https://evilgoogleapis.com',
    'https://user:pw@cloudcode-pa.googleapis.com',
    'not a url',
  ]) {
    assert.deepEqual(geminiBases(endpoint), prod, endpoint)
  }
})

test('a 403 from loadCodeAssist is access denied, not an expired token, unless it is the shutdown', async (t) => {
  let denial: unknown = { error: { status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }
  const calls = mockFetch(t, () => json(403, denial))
  const denied = await fetchCloudCodeQuota({ accessToken: 'live' }, 'expired')
  assert.deepEqual(denied, { ok: false, plan: null, error: ACCESS_DENIED_MESSAGE })
  // Not treated as an auth failure, so no refresh is attempted.
  assert.equal(calls.length, 1)
  denial = { error: { status: 'PERMISSION_DENIED', details: [{ reason: 'UNSUPPORTED_CLIENT' }] } }
  const shutdown = await fetchCloudCodeQuota({ accessToken: 'live' }, 'expired')
  assert.equal(!shutdown.ok && shutdown.error, CONSUMER_SHUTDOWN_MESSAGE)
})

test('consumer-tier shutdown: 200 loadCodeAssist with UNSUPPORTED_CLIENT and no current tier', async (t) => {
  const calls = mockFetch(t, () => json(200, {
    ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_CLIENT', tierId: 'free-tier', reasonMessage: 'This client is no longer supported' }],
  }))
  const result = await fetchCloudCodeQuota({ accessToken: 'live' }, 'expired')
  assert.deepEqual(result, { ok: false, plan: null, error: CONSUMER_SHUTDOWN_MESSAGE })
  assert.equal(calls.length, 1)
})

test('consumer-tier shutdown: quota 403 after an unsupported-client flag, but not for Workspace', async (t) => {
  const load = {
    currentTier: { id: 'free-tier' },
    cloudaicompanionProject: 'managed',
    ineligibleTiers: [{ reasonCode: 'UNSUPPORTED_CLIENT', tierId: 'free-tier' }],
  }
  mockFetch(t, (call) => call.url.endsWith(':loadCodeAssist') ? json(200, load) : json(403, { error: { status: 'PERMISSION_DENIED', message: 'SUBSCRIPTION_REQUIRED' } }))
  const consumer = await fetchCloudCodeQuota({ accessToken: 'live' }, 'expired')
  assert.equal(consumer.ok, false)
  assert.equal(!consumer.ok && consumer.error, CONSUMER_SHUTDOWN_MESSAGE)
  const workspace = await fetchCloudCodeQuota({ accessToken: 'live' }, 'expired', { hostedDomain: 'example.com' })
  assert.equal(!workspace.ok && workspace.error, 'Cloud Code quota denied (HTTP 403)')
  assert.equal(workspace.plan, 'Workspace')
})

test('expired token is refreshed in memory once and reused, never written anywhere', async (t) => {
  __setDiscoverClientForTest(async () => ({ clientId: FAKE_ID, clientSecret: FAKE_SECRET }))
  t.after(() => __setDiscoverClientForTest(null))
  let refreshes = 0
  const calls = mockFetch(t, (call) => {
    if (call.url === 'https://oauth2.googleapis.com/token') {
      refreshes++
      assert.equal(call.body.grant_type, 'refresh_token')
      return json(200, { access_token: 'fresh', expires_in: 3599 })
    }
    assert.equal(call.headers.Authorization, 'Bearer fresh')
    return call.url.endsWith(':loadCodeAssist') ? json(200, LOAD_STANDARD) : json(200, QUOTA)
  })
  const token = { accessToken: 'stale', refreshToken: 'rt-1', expirySeconds: 1 }
  assert.equal((await fetchCloudCodeQuota(token, 'expired')).ok, true)
  assert.equal((await fetchCloudCodeQuota(token, 'expired')).ok, true)
  assert.equal(refreshes, 1)
  assert.ok(calls.every(c => !c.url.startsWith('file:')))
})

test('a refresh Google rejects with the shutdown marker surfaces migration guidance', async (t) => {
  __setDiscoverClientForTest(async () => ({ clientId: FAKE_ID, clientSecret: FAKE_SECRET }))
  t.after(() => __setDiscoverClientForTest(null))
  mockFetch(t, () => json(400, { error: 'unauthorized_client', error_description: 'UNSUPPORTED_CLIENT' }))
  const gemini = await fetchCloudCodeQuota({ accessToken: 'stale', refreshToken: 'rt-2', expirySeconds: 1 }, 'Token expired — run gemini')
  assert.equal(!gemini.ok && gemini.error, CONSUMER_SHUTDOWN_MESSAGE)
})

test('OAuth client is read from bundles and from the unbundled core oauth2.js module', () => {
  const bundled = `var OAUTH_CLIENT_ID = "${FAKE_ID}"; var OAUTH_CLIENT_SECRET = "${FAKE_SECRET}";`
  assert.deepEqual(parseGoogleOAuthClient(bundled), { clientId: FAKE_ID, clientSecret: FAKE_SECRET })
  const source = [
    '//  OAuth Client ID used to initiate OAuth2Client class.',
    `const OAUTH_CLIENT_ID =\n  '${FAKE_ID}';`,
    '// Note: It is ok to save this in git because this is an installed application',
    `const OAUTH_CLIENT_SECRET = '${FAKE_SECRET}';`,
  ].join('\n')
  assert.deepEqual(parseGoogleOAuthClient(source), { clientId: FAKE_ID, clientSecret: FAKE_SECRET })
  const ambiguous = `${source}\nconst OAUTH_CLIENT_SECRET = '${OTHER_SECRET}';`
  assert.equal(parseGoogleOAuthClient(ambiguous), null)
})
