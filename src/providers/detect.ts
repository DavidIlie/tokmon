import { existsSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { isExecutableFile, resolveBinary } from './_shared/binary'
import { t3CodeAntigravityProfileRoots } from './antigravity/paths'
import type { ProviderId } from './types'

export function onPath(names: string[]): boolean {
  return resolveBinary({ names }) !== null
}

function anyExists(paths: (string | undefined)[]): boolean {
  return paths.some(p => !!p && (isExecutableFile(p) || existsSync(p)))
}

export function installSignals(id: ProviderId): boolean {
  const home = homedir()
  const pf = process.env.ProgramFiles
  const pf86 = process.env['ProgramFiles(x86)']
  const lad = process.env.LOCALAPPDATA
  switch (id) {
    case 'claude':
      return onPath(['claude']) || anyExists([
        '/Applications/Claude.app', join(home, 'Applications', 'Claude.app'),
        lad && join(lad, 'Programs', 'claude', 'Claude.exe'),
      ])
    case 'codex':
      return resolveBinary({ names: ['codex'], envOverride: 'CODEX_BIN' }) !== null || anyExists([
        lad && join(lad, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        lad && join(lad, 'Programs', 'OpenAI', 'Codex', 'codex.exe'),
        lad && join(lad, 'Programs', 'codex', 'codex.exe'),
        pf && join(pf, 'OpenAI', 'Codex', 'bin', 'codex.exe'),
        join(home, '.codex', 'sessions'),
        join(home, '.codex', 'auth.json'),
      ])
    case 'cursor':
      return onPath(['cursor', 'cursor-agent']) || anyExists([
        '/Applications/Cursor.app', join(home, 'Applications', 'Cursor.app'),
        lad && join(lad, 'Programs', 'cursor', 'Cursor.exe'),
        pf && join(pf, 'Cursor', 'Cursor.exe'),
        pf86 && join(pf86, 'Cursor', 'Cursor.exe'),
        '/opt/Cursor/cursor', '/usr/share/cursor/cursor', '/usr/bin/cursor',
      ])
    case 'pi':
      return onPath(['pi'])
    case 'opencode':
      return onPath(['opencode'])
    case 'copilot': {
      // `gh` on PATH only means "GitHub user" — require Copilot-specific state
      // (IDE plugin config dir, standalone Copilot CLI dir, or gh-copilot extension).
      const appData = process.env.APPDATA
      const copilotHomeEnv = process.env.COPILOT_HOME?.trim()
      const xdgConfig = process.env.XDG_CONFIG_HOME?.trim()
      return [
        copilotHomeEnv && isAbsolute(copilotHomeEnv) ? copilotHomeEnv : null,
        xdgConfig && isAbsolute(xdgConfig) ? join(xdgConfig, 'github-copilot') : null,
        join(home, '.config', 'github-copilot'),
        join(home, '.copilot'),
        lad && join(lad, 'github-copilot'),
        appData && join(appData, 'GitHub Copilot'),
        join(home, '.local', 'share', 'gh', 'extensions', 'gh-copilot'),
      ].some(p => !!p && existsSync(p))
    }
    case 'antigravity':
      return resolveBinary({ names: ['agy', 'antigravity'], envOverride: 'ANTIGRAVITY_CLI_PATH' }) !== null || anyExists([
        '/Applications/Antigravity.app', join(home, 'Applications', 'Antigravity.app'),
        lad && join(lad, 'Programs', 'Antigravity', 'Antigravity.exe'),
        join(home, '.local', 'bin', 'agy'),
        lad && join(lad, 'agy', 'bin', 'agy.exe'),
        join(home, '.gemini', 'antigravity-cli'),
        join(home, '.gemini', 'antigravity-acp'),
        ...t3CodeAntigravityProfileRoots(),
      ])
    case 'gemini':
      return onPath(['gemini'])
    case 'grok':
      return resolveBinary({ names: ['grok'], envOverride: 'GROK_BIN', wellKnownDirs: [join(home, '.grok', 'bin')] }) !== null || anyExists([
        join(home, '.grok', 'auth.json'),
        join(home, '.grok', 'sessions'),
        join(home, '.grok', 'logs', 'unified.jsonl'),
      ])
    case 'kimi':
      return onPath(['kimi', 'kimi-code']) || !!process.env.KIMI_CODE_API_KEY?.trim() || anyExists([
        join(home, '.kimi-code', 'credentials', 'kimi-code.json'),
        join(home, '.kimi-code', 'sessions'),
        join(home, '.kimi', 'sessions'),
      ])
    default:
      return false
  }
}
