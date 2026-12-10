import test from 'node:test'
import assert from 'node:assert/strict'
import { openStdioJsonRpc } from './stdio-jsonrpc'
import { callAcpMethod, openAcpConnection, parseAcpQuotaStatus } from './acp'

const nodeScript = (code: string) => [process.execPath, ['-e', code]] as const

test('stdio-jsonrpc drains a final reply followed by immediate process exit', async () => {
  const [binary, args] = nodeScript(`
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk;
      if (buf.includes('\\n')) {
        const msg = JSON.parse(buf.trim());
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
        process.exit(0);
      }
    });
  `)
  const opened = openStdioJsonRpc({ binary, args, label: 'test' })
  assert.equal(opened.ok, true)
  if (!opened.ok) return
  try {
    const reply = await opened.client.request('ping', {}, 3000)
    assert.deepEqual(reply, { ok: true, result: { ok: true } })
  } finally {
    opened.client.close(0)
  }
})

test('stdio-jsonrpc decodes multi-byte UTF-8 split across chunks and ignores unsolicited server requests', async () => {
  const [binary, args] = nodeScript(`
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk;
      const idx = buf.indexOf('\\n');
      if (idx < 0) return;
      const msg = JSON.parse(buf.slice(0, idx));
      buf = buf.slice(idx + 1);
      // Unsolicited notification and server-initiated request must not hijack the waiter.
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'log', params: { note: 'hi' } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, method: 'fs/read', params: {} }) + '\\n');
      const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { text: 'café 🚀' } }) + '\\n', 'utf8');
      const split = payload.indexOf(0xf0) + 2; // split inside 4-byte rocket emoji
      process.stdout.write(payload.subarray(0, split));
      setTimeout(() => process.stdout.write(payload.subarray(split)), 15);
    });
  `)
  const notifications: Array<{ method: string; params: unknown }> = []
  const opened = openStdioJsonRpc({
    binary,
    args,
    label: 'test',
    onNotification: (method, params) => notifications.push({ method, params }),
  })
  assert.equal(opened.ok, true)
  if (!opened.ok) return
  try {
    const reply = await opened.client.request('echo', {}, 3000)
    assert.deepEqual(reply, { ok: true, result: { text: 'café 🚀' } })
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].method, 'log')
  } finally {
    opened.client.close(0)
  }
})

test('stdio-jsonrpc rejects an oversized complete newline-terminated frame', async () => {
  const [binary, args] = nodeScript(`
    process.stdin.on('data', () => {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pad: 'x'.repeat(2048) } }) + '\\n');
    });
  `)
  const opened = openStdioJsonRpc({ binary, args, label: 'test', maxLineBytes: 512 })
  assert.equal(opened.ok, true)
  if (!opened.ok) return
  try {
    const reply = await opened.client.request('big', {}, 3000)
    assert.equal(reply.ok, false)
    if (!reply.ok) assert.match(reply.error.message, /too large/i)
  } finally {
    opened.client.close(0)
  }
})

test('ACP client initializes, lists sessions, and reads capability-gated quota/status', async () => {
  const [binary, args] = nodeScript(`
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'mock-acp', version: '2.0.0' },
              agentCapabilities: { sessionCapabilities: { list: true }, quota: true },
            },
          }) + '\\n');
        } else if (msg.method === 'session/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessions: [{ sessionId: 's-1', cwd: '/tmp', title: 'Test' }] },
          }) + '\\n');
        } else if (msg.method === 'quota/status') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              windows: [
                { id: 'w-5h', label: '5-hour', kind: 'session', remaining_fraction: 0.75, reset_time: '2026-12-10T18:00:00Z' },
                { id: 'w-7d', label: 'Weekly', kind: 'weekly', used_ratio: 0.4 },
              ],
            },
          }) + '\\n');
        } else if (msg.method === '_ext/ping') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { pong: true },
          }) + '\\n');
        }
      }
    });
  `)
  const opened = await openAcpConnection({ binary, args, label: 'Mock ACP' })
  assert.equal(opened.ok, true)
  if (!opened.ok) return
  try {
    assert.equal(opened.connection.init.agentInfo?.name, 'mock-acp')
    const sessions = await opened.connection.listSessions()
    assert.deepEqual(sessions, [{ sessionId: 's-1', cwd: '/tmp', title: 'Test' }])
    const quota = await opened.connection.quotaStatus()
    assert.equal(quota?.length, 2)
    assert.equal(quota?.[0].label, '5-hour')
    assert.equal(quota?.[0].used, 25)
    assert.equal(quota?.[0].primary, true)
    assert.equal(quota?.[1].label, 'Weekly')
    assert.equal(quota?.[1].used, 40)
  } finally {
    opened.connection.close(0)
  }

  const ext = await callAcpMethod({ binary, args, method: '_ext/ping', exitGraceMs: 0 })
  assert.equal(ext.ok, true)
  if (ext.ok) assert.deepEqual(ext.result, { pong: true })
})

test('parseAcpQuotaStatus handles empty/invalid payloads and ratio/count windows', () => {
  assert.deepEqual(parseAcpQuotaStatus(null), [])
  const metrics = parseAcpQuotaStatus({
    limits: [
      { id: 'x', name: 'Monthly', used: 30, limit: 120, resetsAt: '2026-12-31T00:00:00Z' },
    ],
  })
  assert.equal(metrics.length, 1)
  assert.equal(metrics[0].used, 25)
  assert.equal(metrics[0].primary, true)
})
