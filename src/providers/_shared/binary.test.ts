import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProbeCache, isExecutableFile, resolveBinary, windowsCmdInvocation } from './binary'

test('resolveBinary rejects directories and relative env overrides, accepts executable files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tokmon-bin-'))
  try {
    // Directory named `mytool` on PATH must never be treated as an executable binary.
    const fakeDir = join(dir, 'mytool')
    mkdirSync(fakeDir, { mode: 0o755 })
    assert.equal(isExecutableFile(fakeDir), false)
    assert.equal(resolveBinary({ names: ['mytool'], env: { PATH: dir }, wellKnownDirs: [] }), null)

    const tool = join(dir, 'realtool')
    writeFileSync(tool, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    chmodSync(tool, 0o755)
    assert.equal(isExecutableFile(tool), true)
    assert.equal(resolveBinary({ names: ['realtool'], env: { PATH: dir } }), tool)

    // Relative override is rejected even if a file exists.
    assert.equal(resolveBinary({ names: ['realtool'], envOverride: 'MY_BIN', env: { MY_BIN: './realtool', PATH: dir } }), null)
    // Absolute executable override wins.
    assert.equal(resolveBinary({ names: ['other'], envOverride: 'MY_BIN', env: { MY_BIN: tool, PATH: '' } }), tool)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('windowsCmdInvocation quotes paths with spaces and refuses embedded quotes', () => {
  const ok = windowsCmdInvocation('C:\\Users\\Jane Doe\\codex.cmd', ['-s', 'read-only'])
  assert.deepEqual(ok, {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', '""C:\\Users\\Jane Doe\\codex.cmd" -s read-only"'],
  })
  assert.equal(windowsCmdInvocation('C:\\bad"path\\codex.cmd', []), null)
})

test('ProbeCache applies separate TTLs for successes and failures', async () => {
  const cache = new ProbeCache<{ ok: boolean; n: number }>(10_000, 1_000, v => v.ok)
  let calls = 0
  const first = await cache.get('k', async () => ({ ok: false, n: ++calls }), 1000)
  const hitFail = await cache.get('k', async () => ({ ok: true, n: ++calls }), 1500)
  assert.equal(first.n, 1)
  assert.equal(hitFail.n, 1)

  // After fail TTL (1000ms), reloads and caches ok for 10s.
  const recovered = await cache.get('k', async () => ({ ok: true, n: ++calls }), 2100)
  const hitOk = await cache.get('k', async () => ({ ok: false, n: ++calls }), 10_000)
  assert.equal(recovered.n, 2)
  assert.equal(hitOk.n, 2)
})
