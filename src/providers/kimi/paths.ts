import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

// Kimi Code (npm @moonshot-ai/kimi-code, binary `kimi`), checked 2026-12-10 against
// github.com/MoonshotAI/kimi-code:
// - apps/kimi-code/src/utils/paths.ts: home is $KIMI_CODE_HOME, else ~/.kimi-code.
// - docs/en/configuration/data-locations.md: sessions live in
//   <home>/sessions/<workspaceId>/<sessionId>/agents/<agentId>/wire.jsonl
//   (`main` for the main agent, `agent-N` for subagents).
// - packages/oauth: the managed sign-in is <home>/credentials/kimi-code.json.

function expandHome(path: string, home: string): string {
  if (path === '~') return home
  return path.startsWith('~/') || path.startsWith('~\\') ? join(home, path.slice(2)) : path
}

/** The Kimi Code home for an account. KIMI_CODE_HOME only applies to the default account. */
export function kimiHome(homeDir?: string): string {
  if (homeDir !== undefined) return join(homeDir, '.kimi-code')
  const configured = process.env.KIMI_CODE_HOME?.trim()
  if (configured) {
    const expanded = expandHome(configured, homedir())
    if (isAbsolute(expanded)) return resolve(expanded)
  }
  return join(homedir(), '.kimi-code')
}

export const kimiSessionsDir = (homeDir?: string): string => join(kimiHome(homeDir), 'sessions')
export const kimiConfigPath = (homeDir?: string): string => join(kimiHome(homeDir), 'config.toml')
export const kimiCredentialPath = (homeDir?: string): string => join(kimiHome(homeDir), 'credentials', 'kimi-code.json')
