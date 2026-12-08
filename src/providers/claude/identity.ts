import { readFileSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { expandHome } from '../../config'

export interface ClaudeIdentity {
  email?: string
  displayName?: string
  plan?: string
  accountUuid?: string
}

function titleWords(value: string): string {
  return value
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ')
}

function claudeOrgPlanLabel(orgType: unknown): string | null {
  if (typeof orgType !== 'string' || !orgType.trim()) return null
  const normalized = orgType.trim().toLowerCase()
  const stripped = normalized.startsWith('claude_') ? normalized.slice('claude_'.length) : normalized
  const label = titleWords(stripped)
  return label ? `Claude ${label}` : null
}

/**
 * Where Claude Code keeps its global config (the `oauthAccount` block), most
 * specific first: the legacy `<config root>/.config.json`, then
 * `$CLAUDE_CONFIG_DIR/.claude.json` when that variable is set, then
 * `~/.claude.json`. Alternate homes are HOME-style directories.
 */
export function claudeAccountConfigPaths(homeDir?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homeDir ? expandHome(homeDir) : homedir()
  const configDir = !homeDir && env.CLAUDE_CONFIG_DIR?.trim() && isAbsolute(env.CLAUDE_CONFIG_DIR.trim())
    ? env.CLAUDE_CONFIG_DIR.trim()
    : undefined
  const root = configDir ?? join(home, '.claude')
  const paths = [join(root, '.config.json')]
  if (configDir) paths.push(join(configDir, '.claude.json'))
  paths.push(join(home, '.claude.json'))
  return [...new Set(paths)]
}

function readConfig(path: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf-8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function identityFrom(parsed: Record<string, unknown>): ClaudeIdentity {
  const oauth = parsed.oauthAccount as Record<string, unknown> | undefined
  const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined
  const plan = claudeOrgPlanLabel(parsed.organizationType ?? oauth?.organizationType)
  return {
    email: text(oauth?.emailAddress),
    displayName: text(oauth?.displayName),
    plan: plan ?? undefined,
    accountUuid: text(oauth?.accountUuid),
  }
}

export function readClaudeIdentity(homeDir?: string): ClaudeIdentity {
  let fallback: ClaudeIdentity | null = null
  for (const path of claudeAccountConfigPaths(homeDir)) {
    const parsed = readConfig(path)
    if (!parsed) continue
    const identity = identityFrom(parsed)
    // A config without a logged-in account (a fresh profile) must not hide one that has it.
    if (identity.accountUuid || identity.email) return identity
    fallback ??= identity
  }
  return fallback ?? {}
}
