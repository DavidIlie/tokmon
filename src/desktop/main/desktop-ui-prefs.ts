import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DESKTOP_LAYOUT_THEMES, type DesktopLayoutTheme } from '../shared/desktop-contract'

const PREFS_FILENAME = 'desktop-ui.json'
const VALID_THEMES = new Set<string>(DESKTOP_LAYOUT_THEMES)

export function readDesktopLayoutTheme(userDataDir: string): DesktopLayoutTheme {
  try {
    const raw = readFileSync(path.join(userDataDir, PREFS_FILENAME), 'utf8')
    const parsed = JSON.parse(raw) as { layoutTheme?: unknown }
    if (typeof parsed?.layoutTheme === 'string' && VALID_THEMES.has(parsed.layoutTheme)) {
      return parsed.layoutTheme as DesktopLayoutTheme
    }
  } catch {
    // Missing, unreadable, or invalid prefs fall back to the default Command Deck theme.
  }
  return 'deck'
}

export function writeDesktopLayoutTheme(userDataDir: string, theme: DesktopLayoutTheme): void {
  if (!VALID_THEMES.has(theme)) return
  const target = path.join(userDataDir, PREFS_FILENAME)
  const tmp = path.join(userDataDir, `${PREFS_FILENAME}.${process.pid}.${Date.now()}.tmp`)
  try {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(tmp, `${JSON.stringify({ layoutTheme: theme }, null, 2)}\n`, 'utf8')
    renameSync(tmp, target)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}
