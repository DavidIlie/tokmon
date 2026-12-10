import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  __resetAgyCacheForTest, AGY_SIGN_IN_MESSAGE, AGY_UPDATE_MESSAGE, agyUsageEnvironment, classifyAgyFailure,
  readAgyQuota, resolveAgyBinary, runBounded, type ProcessResult, type ProcessRunner,
} from './cli'
import { antigravityBilling } from './billing'
import { parseQuotaSummaryResponse, parseUsageReport, quotaGroupsToMetrics, shortGroupName } from './quota'

// Recorded from `agy usage --json` 1.5.22 (pingdotgg/t3code antigravityUsageLimits.test.ts).
export const USAGE_OUTPUT = {
  conversation_id: '',
  status: 'SUCCESS',
  response: '',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.4327886402606964, reset_time: '2026-12-08T06:54:52Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0, reset_time: '2026-12-02T20:37:12Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
          ],
        },
      ],
    },
  },
}

const ok = (stdout: string): ProcessResult => ({ code: 0, stdout, stderr: '', timedOut: false, spawnError: false })
const fail = (stderr: string): ProcessResult => ({ code: 1, stdout: '', stderr, timedOut: false, spawnError: false })

test('agy usage report maps groups to session/weekly roles with per-family labels', () => {
  const parsed = parseUsageReport(JSON.stringify(USAGE_OUTPUT))
  assert.equal(parsed.ok, true)
  const metrics = quotaGroupsToMetrics(parsed.ok ? parsed.groups : [])
  assert.deepEqual(metrics.map(m => [m.key, m.role, m.label, m.used, m.resetsAt, m.primary]), [
    ['gemini-5h', 'session', 'Gemini · 5-hour', 100, '2026-12-02T20:37:12.000Z', true],
    ['gemini-weekly', 'weekly', 'Gemini · Weekly', 56.7, '2026-12-08T06:54:52.000Z', false],
    // The Unix-epoch reset marks a window that has not started.
    ['3p-5h', 'model', 'Claude/GPT · 5-hour', 0, null, false],
  ])
  assert.ok(metrics.every(m => m.limit === 100 && m.format.kind === 'percent'))
})

test('Gemini keeps the session roles even when listed after Claude/GPT', () => {
  const groups = [
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.6, resetTime: null },
      { id: '3p-5h', name: 'Five', window: '5h', remainingFraction: 0.9, resetTime: null },
    ] },
    { name: 'Gemini Models', buckets: [{ id: 'gemini-5h', name: 'Five', window: '5h', remainingFraction: 0.5, resetTime: null }] },
  ]
  assert.deepEqual(quotaGroupsToMetrics(groups).map(m => [m.key, m.role]), [
    ['gemini-5h', 'session'], ['3p-5h', 'model'], ['3p-weekly', 'model'],
  ])
})

test('two weekly buckets in one group: only the most constrained keeps the weekly role', () => {
  const groups = [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9, resetTime: null },
    { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.8, resetTime: null },
    { id: 'gemini-limited-weekly', name: '', window: 'weekly', remainingFraction: 0, resetTime: null },
  ] }]
  const metrics = quotaGroupsToMetrics(groups)
  assert.deepEqual(metrics.map(m => [m.key, m.role, m.label, m.used]), [
    ['gemini-5h', 'session', 'Gemini · 5-hour', 10],
    ['gemini-limited-weekly', 'weekly', 'Gemini · Weekly', 100],
    ['gemini-weekly', 'model', 'Weekly Limit Remaining', 20],
  ])
  assert.equal(metrics.filter(m => m.role === 'weekly').length, 1)
})

test('usage report rejects failures, empty data and corrupt fractions; accepts camelCase and oneof forms', () => {
  assert.deepEqual(parseUsageReport('not json'), { ok: false, reason: 'invalid' })
  assert.deepEqual(parseUsageReport(JSON.stringify({ status: 'ERROR', command: { name: 'usage', data: {} } })), { ok: false, reason: 'unsuccessful' })
  assert.deepEqual(parseUsageReport('{"status":"SUCCESS","command":{"name":"usage","data":{}}}'), { ok: false, reason: 'empty' })
  const corrupt = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ id: 'x', window: '5h', remaining_fraction: 1.7 }] }] } } }
  assert.deepEqual(parseUsageReport(JSON.stringify(corrupt)), { ok: false, reason: 'empty' })
  const summary = parseQuotaSummaryResponse({ response: { groups: [{ displayName: 'Gemini Models', buckets: [
    { bucketId: 'gemini-5h', window: '5h', remaining: { remainingFraction: 0.25 }, resetTime: '2026-12-08T10:00:00Z' },
    { bucketId: 'gemini-weekly', window: 'weekly', remaining: { case: 'remainingFraction', value: 0.5 } },
    { bucketId: 'gemini-off', window: 'weekly', remainingFraction: 0.1, disabled: true },
  ] }] } })
  assert.deepEqual(quotaGroupsToMetrics(summary).map(m => [m.key, m.used]), [['gemini-5h', 75], ['gemini-weekly', 50]])
  // stream-json style output: the final complete report wins.
  const stream = `{"type":"init"}\n${JSON.stringify(USAGE_OUTPUT)}\n`
  assert.equal(parseUsageReport(stream).ok, true)
  assert.equal(shortGroupName(''), 'Antigravity')
})

test('agy failures map to fixed, actionable messages', () => {
  assert.equal(classifyAgyFailure(fail('Error: Please sign in to view account usage.')), AGY_SIGN_IN_MESSAGE)
  assert.equal(classifyAgyFailure(fail('Error: unexpected argument "usage".')), AGY_UPDATE_MESSAGE)
  assert.match(classifyAgyFailure(fail("agy usage isn't available when you sign in with a Gemini API key")), /API key/)
  assert.equal(classifyAgyFailure(fail('Error: network unreachable token=secret')), 'agy usage failed')
  assert.equal(classifyAgyFailure({ ...fail(''), timedOut: true }), 'agy usage timed out')
})

test('agy runs as the user CLI: usage --json, auth overrides removed, no self-update, cached per home', async (t) => {
  __resetAgyCacheForTest()
  const home = await mkdtemp(join(tmpdir(), 'tokmon-agy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const calls: { args: string[]; env: NodeJS.ProcessEnv; cwd: string }[] = []
  const runner: ProcessRunner = async (_cmd, args, options) => {
    calls.push({ args, env: options.env, cwd: options.cwd })
    return ok(JSON.stringify(USAGE_OUTPUT))
  }
  const env = { PATH: '/usr/bin', GEMINI_API_KEY: 'k', gemini_home: '/x', HOME: '/real' }
  // Never run for a home where agy has never been used.
  assert.deepEqual(await readAgyQuota(home, { env, runner, binary: '/bin/agy' }), { kind: 'absent' })
  assert.equal(calls.length, 0)
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  const first = await readAgyQuota(home, { env, runner, binary: '/bin/agy' })
  const second = await readAgyQuota(home, { env, runner, binary: '/bin/agy' })
  assert.equal(first.kind, 'ok')
  assert.equal(second.kind, 'ok')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['usage', '--json'])
  assert.equal(calls[0].env.GEMINI_API_KEY, undefined)
  assert.equal(calls[0].env.gemini_home, undefined)
  assert.equal(calls[0].env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  assert.equal(calls[0].env.HOME, home)
  assert.equal(calls[0].cwd, home)
  // The default account keeps the user's own HOME and keyring.
  const defaultEnv = agyUsageEnvironment({ HOME: '/real' })
  assert.equal(defaultEnv.HOME, '/real')
  assert.equal(defaultEnv.SSH_CONNECTION, undefined)
  assert.equal(defaultEnv.AGY_ACP_FORCE_FILE_STORAGE, undefined)
})

test('billing reports the CLI message when agy fails and no IDE is installed', async (t) => {
  __resetAgyCacheForTest()
  const home = await mkdtemp(join(tmpdir(), 'tokmon-agy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  const account = { id: 'x', providerId: 'antigravity' as const, name: 'x', color: 'blue', homeDir: home }
  const signedOut = await antigravityBilling(account, { binary: '/bin/agy', runner: async () => fail('Error: Please sign in to view account usage.') })
  assert.deepEqual(signedOut, { plan: null, metrics: [], error: AGY_SIGN_IN_MESSAGE })
  __resetAgyCacheForTest()
  const absent = await antigravityBilling(account, { binary: null })
  assert.equal(absent.metrics.length, 0)
  assert.match(absent.error ?? '', /agy|Antigravity/)
  __resetAgyCacheForTest()
  const good = await antigravityBilling(account, { binary: '/bin/agy', runner: async () => ok(JSON.stringify(USAGE_OUTPUT)) })
  assert.equal(good.error, null)
  assert.equal(good.metrics[0].label, 'Gemini · 5-hour')
})

test('binary discovery honours ANTIGRAVITY_CLI_PATH and PATH but never the IDE launcher', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tokmon-agy-bin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'antigravity'), '#!/bin/sh\n')
  await chmod(join(bin, 'antigravity'), 0o755)
  assert.equal(resolveAgyBinary({ PATH: bin, HOME: root }, root), null)
  await writeFile(join(bin, 'agy'), '#!/bin/sh\n')
  await chmod(join(bin, 'agy'), 0o755)
  assert.equal(resolveAgyBinary({ PATH: bin, HOME: root }, root), join(bin, 'agy'))
  assert.equal(resolveAgyBinary({ PATH: bin, ANTIGRAVITY_CLI_PATH: join(root, 'missing') }, root), null)
  const local = join(root, '.local', 'bin')
  await mkdir(local, { recursive: true })
  await writeFile(join(local, 'agy'), '#!/bin/sh\n')
  await chmod(join(local, 'agy'), 0o755)
  assert.equal(resolveAgyBinary({ PATH: '', HOME: root }, root), join(local, 'agy'))
})

test('runBounded spawns without a shell, ignores stdin and enforces the timeout', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'tokmon-agy-run-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const script = join(root, 'agy')
  await writeFile(script, [
    '#!/bin/sh',
    '[ "$1 $2" = "usage --json" ] || exit 9',
    // stdin is /dev/null, so read hits EOF immediately instead of hanging.
    'read -r line && exit 8',
    `printf '%s' '${JSON.stringify(USAGE_OUTPUT)}'`,
  ].join('\n'))
  await chmod(script, 0o755)
  const result = await runBounded(script, ['usage', '--json'], { env: { PATH: '/usr/bin:/bin' }, cwd: root, timeoutMs: 10_000 })
  assert.equal(result.code, 0)
  assert.equal(parseUsageReport(result.stdout).ok, true)
  const slow = join(root, 'slow')
  await writeFile(slow, '#!/bin/sh\nexec sleep 10\n')
  await chmod(slow, 0o755)
  const timed = await runBounded(slow, [], { env: { PATH: '/usr/bin:/bin' }, cwd: root, timeoutMs: 200 })
  assert.equal(timed.timedOut, true)
})

test('readAgyQuota bridges T3-managed ACP oauth token via temporary home and cleans it up', async (t) => {
  __resetAgyCacheForTest()
  const home = await mkdtemp(join(tmpdir(), 'tokmon-agy-bridge-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const acpDir = join(home, '.t3', 'userdata', 'providers', 'antigravity', 'profile1', 'antigravity-acp')
  await mkdir(acpDir, { recursive: true })
  await writeFile(join(acpDir, 'antigravity-oauth-token'), 'oauth-token-bytes')

  let stagedHome = ''
  let stagedTokenContent = ''
  const runner: ProcessRunner = async (_cmd, args, opts) => {
    assert.deepEqual(args, ['usage', '--json'])
    stagedHome = opts.env.HOME ?? ''
    assert.notEqual(stagedHome, home)
    assert.equal(opts.env.AGY_ACP_FORCE_FILE_STORAGE, '1')
    const { readFile } = await import('node:fs/promises')
    stagedTokenContent = await readFile(join(stagedHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')
    return ok(JSON.stringify(USAGE_OUTPUT))
  }

  const res = await readAgyQuota(home, { binary: '/bin/agy', runner })
  assert.equal(res.kind, 'ok')
  assert.equal(stagedTokenContent, 'oauth-token-bytes')
  // Temporary staged home must be cleaned up unconditionally.
  const { existsSync } = await import('node:fs')
  assert.equal(existsSync(stagedHome), false)
})
