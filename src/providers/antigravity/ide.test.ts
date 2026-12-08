import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeIdeOAuthToken, fetchIdeQuota, IDE_EXPIRED_MESSAGE, modelQuotasToMetrics, parseAvailableModels } from './ide'
import { bytesField, varintField } from './proto.test-helpers'

function ideStateValue(accessToken: string, expirySeconds: number, keyring = false): string {
  const tokenInfo = Buffer.concat([
    bytesField(1, accessToken),
    bytesField(3, 'refresh-placeholder'),
    bytesField(4, varintField(1, expirySeconds)),
  ])
  const payload = bytesField(1, tokenInfo.toString('base64'))
  const wrapper = Buffer.concat([bytesField(1, 'oauthTokenInfoSentinelKey'), bytesField(2, payload)])
  const outer = bytesField(1, wrapper).toString('base64')
  return keyring ? `go-keyring-base64:${Buffer.from(outer).toString('base64')}` : outer
}

test('IDE unified-state token decodes with and without the keyring wrapper', () => {
  for (const keyring of [false, true]) {
    assert.deepEqual(decodeIdeOAuthToken(ideStateValue('access-placeholder', 1_900_000_000, keyring)), {
      accessToken: 'access-placeholder', expirySeconds: 1_900_000_000,
    })
  }
  assert.equal(decodeIdeOAuthToken(Buffer.from('not a token').toString('base64')), null)
})

function mockFetch(t: { after(fn: () => void): void }, handler: (url: string, body: any) => { status: number; json?: unknown }) {
  const original = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push(url)
    const { status, json } = handler(url, init?.body ? JSON.parse(String(init.body)) : null)
    return new Response(json === undefined ? '' : JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } })
  }) as typeof fetch
  t.after(() => { globalThis.fetch = original })
  return calls
}

test('expired IDE token is never refreshed or sent', async (t) => {
  const calls = mockFetch(t, () => ({ status: 500 }))
  const result = await fetchIdeQuota({ accessToken: 'a', expirySeconds: 100 }, 200_000)
  assert.deepEqual(result, { ok: false, plan: null, error: IDE_EXPIRED_MESSAGE })
  assert.equal(calls.length, 0)
})

test('IDE fallback prefers the grouped quota summary and reads the plan', async (t) => {
  const calls = mockFetch(t, (url, body) => {
    if (url.endsWith(':loadCodeAssist')) {
      assert.equal(body.metadata.ideType, 'ANTIGRAVITY')
      return { status: 200, json: { paidTier: { name: 'Google AI Pro' }, cloudaicompanionProject: 'proj-1' } }
    }
    if (url.endsWith(':retrieveUserQuotaSummary')) {
      assert.equal(body.project, 'proj-1')
      return { status: 200, json: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'gemini-5h', window: '5h', remainingFraction: 0.8, resetTime: '2026-12-08T12:00:00Z' }] }] } }
    }
    return { status: 500 }
  })
  const result = await fetchIdeQuota({ accessToken: 'a', expirySeconds: null })
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'Google AI Pro')
  assert.deepEqual(result.ok && result.metrics.map(m => [m.label, m.role, m.used]), [['Gemini · 5-hour', 'session', 20]])
  assert.ok(!calls.some(url => url.includes('onboardUser') || url.includes('oauth2')))
})

test('IDE fallback falls back to per-model quota and reports 401 as expired', async (t) => {
  mockFetch(t, url => {
    if (url.endsWith(':loadCodeAssist')) return { status: 200, json: {} }
    if (url.endsWith(':retrieveUserQuotaSummary')) return { status: 404 }
    if (url.endsWith(':fetchAvailableModels')) return { status: 200, json: { models: {
      a: { displayName: 'Gemini 3.1 Pro (High)', quotaInfo: { remainingFraction: 0.4, resetTime: '2026-12-08T12:00:00Z' } },
      b: { displayName: 'Gemini 3.1 Pro (Low)', quotaInfo: { remainingFraction: 0.9 } },
      c: { displayName: 'Claude Opus 5.5', quotaInfo: { remainingFraction: 1 } },
      d: { model: 'MODEL_PLACEHOLDER_M9', displayName: 'Hidden', quotaInfo: { remainingFraction: 0 } },
    } } }
    return { status: 500 }
  })
  const result = await fetchIdeQuota({ accessToken: 'a', expirySeconds: null })
  assert.deepEqual(result.ok && result.metrics.map(m => [m.label, m.used, m.primary]), [['Gemini Pro', 60, true], ['Claude', 0, false]])
})

test('401 from Cloud Code means the IDE must refresh its own sign-in', async (t) => {
  mockFetch(t, () => ({ status: 401 }))
  assert.deepEqual(await fetchIdeQuota({ accessToken: 'a', expirySeconds: null }), { ok: false, plan: null, error: IDE_EXPIRED_MESSAGE })
})

test('per-model parsing rejects out-of-range fractions', () => {
  assert.deepEqual(parseAvailableModels({ models: { a: { displayName: 'Gemini 3 Flash', quotaInfo: { remainingFraction: 2 } } } }), [])
  assert.deepEqual(modelQuotasToMetrics([]), [])
})
