import type { Config, WebAccount, WebSnapshot } from '../../web/contract'
import type {
  DesktopLayoutTheme,
  DesktopLoginItemState,
  DesktopState,
  DesktopUpdateState,
  DesktopWindowRoute,
} from '../shared/desktop-contract'

export interface DesktopShellActions {
  onPatchConfig(mutate: (config: Config) => Config): void
  onRefresh(): void
  onSetLayoutTheme(theme: DesktopLayoutTheme): void
  onOpenAppWindow(route?: DesktopWindowRoute): void
  onSetDetached(detached: boolean, alwaysOnTop?: boolean): void
  onOpenWebDashboard(path?: '/' | '/settings' | '/settings/accounts'): void
  onCheckForUpdates(): void
  onInstallUpdate(): void
  onOpenDownloadPage(): void
  onQuit(): void
  onToast(message: string): void
  onRemoveAccount(account: WebAccount): void
}

export interface DesktopSurfaceProps extends DesktopShellActions {
  state: DesktopState
  snapshot: WebSnapshot
  rawSnapshot: WebSnapshot
  config: Config
  pins: string[]
  storedPins: string[]
  refreshing: boolean
  now: number
  /** Current active route when rendered inside the full native window. */
  route: DesktopWindowRoute
  onRouteChange(route: DesktopWindowRoute): void
}

export interface UnifiedSettingsProps {
  config: Config
  snapshot: WebSnapshot
  rawSnapshot: WebSnapshot
  pins: string[]
  platform: string
  displayWidthPt: number
  systemMode: 'light' | 'dark'
  layoutTheme: DesktopLayoutTheme
  update: DesktopUpdateState
  loginItem: DesktopLoginItemState
  appVersion: string
  daemon: DesktopState['daemon']
  onPatchConfig(mutate: (config: Config) => Config): void
  onSetLayoutTheme(theme: DesktopLayoutTheme): void
  onOpenWebDashboard(path?: '/' | '/settings' | '/settings/accounts'): void
  onCheckForUpdates(): void
  onToast(message: string): void
  /** Optional focus section when rendered inside Command Deck's Menu Bar rail item. */
  section?: 'all' | 'menubar'
}
