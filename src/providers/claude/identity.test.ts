import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeAccountConfigPaths, readClaudeIdentity } from './identity'

test('account config prefers the legacy .config.json, then CLAUDE_CONFIG_DIR, then ~/.claude.json', () => {
  assert.deepEqual(claudeAccountConfigPaths('/alt/home', {}), ['/alt/home/.claude/.config.json', '/alt/home/.claude.json'])
  const paths = claudeAccountConfigPaths(undefined, { CLAUDE_CONFIG_DIR: '/profiles/work' })
  assert.deepEqual(paths.slice(0, 2), ['/profiles/work/.config.json', '/profiles/work/.claude.json'])
})

test('a logged-in config wins over an empty one and the plan comes from organizationType', () => {
  const home = mkdtempSync(join(tmpdir(), 'tokmon-claude-identity-'))
  try {
    mkdirSync(join(home, '.claude'))
    writeFileSync(join(home, '.claude', '.config.json'), JSON.stringify({ numStartups: 3 }))
    writeFileSync(join(home, '.claude.json'), JSON.stringify({
      organizationType: 'claude_max',
      oauthAccount: { accountUuid: 'acct-1', emailAddress: ' dev@example.test ', displayName: 'Dev' },
    }))
    assert.deepEqual(readClaudeIdentity(home), { email: 'dev@example.test', displayName: 'Dev', plan: 'Claude Max', accountUuid: 'acct-1' })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
