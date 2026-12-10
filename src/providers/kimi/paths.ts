import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

// Kimi Code (npm @moonshot-ai/kimi-code, binary `kimi`), checked 2026-12-10 against
// github.com/MoonshotAI/kimi-code and legacy github.com/MoonshotAI/kimi-cli:
// - Current home: $KIMI_CODE_HOME, else ~/.kimi-code
//   Sessions: <home>/sessions/<workspaceId>/<sessionId>/agents/<agentId>/wire.jsonl
//   OAuth:    <home>/credentials/kimi-code.json
// - Legacy Python kimi-cli home: $KIMI_SHARE_DIR, else ~/.kimi
//   Sessions: <legacy>/sessions/<groupId>/<sessionId>/wire.jsonl

function expandHome(path: string, home: string): string {
  if (path === '~') return home
  return path.startsWith('~/') || path.startsWith('~\\') ? join(home, path.slice(2)) : path
}

function envPath(name: string, fallback: string, homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  if (homeDir !== undefined) return fallback
  const configured = env[name]?.trim()
  if (configured) {
    const expanded = expandHome(configured, homedir())
    if (isAbsolute(expanded)) return resolve(expanded)
  }
  return fallback
}

/** The Kimi Code home for an account. KIMI_CODE_HOME only applies to the default account. */
export function kimiHome(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = homeDir ?? homedir()
  return envPath('KIMI_CODE_HOME', join(base, '.kimi-code'), homeDir, env)
}

/** Legacy Python kimi-cli share directory. KIMI_SHARE_DIR only applies to the default account. */
export function kimiLegacyHome(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = homeDir ?? homedir()
  return envPath('KIMI_SHARE_DIR', join(base, '.kimi'), homeDir, env)
}

export const kimiSessionsDir = (homeDir?: string, env?: NodeJS.ProcessEnv): string =>
  join(kimiHome(homeDir, env), 'sessions')

export const kimiLegacySessionsDir = (homeDir?: string, env?: NodeJS.ProcessEnv): string =>
  join(kimiLegacyHome(homeDir, env), 'sessions')

export function kimiSessionDirs(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([kimiSessionsDir(homeDir, env), kimiLegacySessionsDir(homeDir, env)])]
}

export const kimiConfigPath = (homeDir?: string, env?: NodeJS.ProcessEnv): string =>
  join(kimiHome(homeDir, env), 'config.toml')

export const kimiLegacyConfigPath = (homeDir?: string, env?: NodeJS.ProcessEnv): string =>
  join(kimiLegacyHome(homeDir, env), 'config.toml')

export const kimiCredentialPath = (homeDir?: string, env?: NodeJS.ProcessEnv): string =>
  join(kimiHome(homeDir, env), 'credentials', 'kimi-code.json')
