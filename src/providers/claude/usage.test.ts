import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeConfigDirEnv, claudeDesktopProjectRoots } from './usage'

test('Claude Desktop session trees contribute their nested projects roots on macOS only', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tokmon-claude-desktop-'))
  try {
    const support = join(home, 'Library', 'Application Support', 'Claude')
    const session = join(support, 'local-agent-mode-sessions', 'org', 'session-1')
    mkdirSync(join(session, '.claude', 'projects'), { recursive: true })
    mkdirSync(join(support, 'claude-code-sessions', 'node_modules', 'x', '.claude', 'projects'), { recursive: true })
    symlinkSync(session, join(support, 'claude-code-sessions', 'linked'))
    assert.deepEqual(await claudeDesktopProjectRoots(home, 'darwin'), [join(session, '.claude', 'projects')])
    assert.deepEqual(await claudeDesktopProjectRoots(home, 'linux'), [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('CLAUDE_CONFIG_DIR is one literal directory, with the comma list kept for compatibility', () => {
  if (process.platform === 'win32') return
  assert.deepEqual(claudeConfigDirEnv({ CLAUDE_CONFIG_DIR: '/a,b' }), ['/a,b', '/a'])
  assert.deepEqual(claudeConfigDirEnv({ CLAUDE_CONFIG_DIR: '/one, /two' }), ['/one, /two', '/one', '/two'])
  assert.deepEqual(claudeConfigDirEnv({ CLAUDE_CONFIG_DIR: 'relative' }), [])
})
