export type ServicePhase = 'idle' | 'checking' | 'starting' | 'ready' | 'stopping' | 'failed'
  /** A DSH a previous Fig left running speaks another shell contract; this Fig waits until it is idle (dsh-host.ts). */
  | 'waiting'
type Appearance = 'light' | 'dark' | 'system'
/** The language of Fig's own text: Chinese or English (main/language.ts). */
export type UiLanguage = 'zh' | 'en'
export type EditionAction = 'personal' | 'team' | 'signOut' | 'check' | 'removeDevice' | 'web' | 'devPluginsOn' | 'devPluginsOff'
export interface EditionState {
  edition: 'personal' | 'team'
  available: boolean
  /** A Cowork sign-in is stored on this Mac. Only the file is checked (opening it would ask the keychain); it may have expired. */
  signedIn?: boolean
  /** not-wired: Cowork answered 501 not_wired (the route is in the contract, not built yet); clock: this Mac's time is off. */
  screen?: 'signing-in' | 'waiting' | 'expired' | 'unavailable' | 'not-wired' | 'clock'
  /** Cowork's own text for the person when it gave one (problem+json `reason`), shown as is. */
  reason?: string
  /** Cowork named a page where the person fixes this (two-step setup): the screen offers 「去网页完成」 (action `web`). */
  webAction?: boolean
  name?: string
  /**
   * The person's picture, same origin: base's `/fig-cowork/team/v1/members/<member>/avatar` (the cloud adds `?v=`).
   * Only a hint: the page shows it while it loads and falls back to the initial on any error (404 when there is none).
   */
  avatarUrl?: string
  organization?: string
  adminConsoleUrl?: string
  allowPersonal?: boolean
  /**
   * Cowork's Lab plugins (test channel, NOTICE 2026-12-13): present only where the connection file offers them. `on` trusts
   * Cowork's test signing keys from the next DSH start; the page shows a 开发版插件 mark beside the account button.
   */
  devPlugins?: 'on' | 'off'
}

export function appearancePreference(value?: unknown): Appearance {
  return value === 'light' || value === 'dark' ? value : 'system'
}

/** A plugin that failed while DSH's page booted, and what the startup page may offer for it (main/plugin-failure.ts). */
export interface PluginFailure {
  /** The failed entries DSH named. */
  plugins: string[]
  /** The profile bundles Fig may turn off for them: the user's own, never DSH's official ones or a required one. */
  disablable: string[]
  /** Required external plugins among them (external-plugins.ts): stopped for one launch only, never turned off. */
  required: string[]
}

/** The UI receives diagnostics, never the authenticated launch URL. */
export interface ServiceState {
  phase: ServicePhase
  message: string
  appVersion?: string
  appearance?: Appearance
  nodeVersion?: string
  workbenchAvailable?: boolean
  /** An automatic workbench reload within the current DSH launch. */
  workbenchRecovery?: 'recovering' | 'rate-limited'
  /** Set while DSH is stopped for a native directory change, so the page does not show startup copy. */
  directoryChange?: boolean
  /** Set on first launch while Fig waits for the user to pick a startup folder; `suggested` is created if accepted. */
  startupChoice?: { suggested: string }
  /** Set when DSH's page could not load a plugin: the failed entries, and the user's bundles Fig can turn off. */
  pluginFailure?: PluginFailure
  /** The language of Fig's own text, following DSH's interface language. */
  language?: UiLanguage
  pid?: number
  error?: string
  logs: string[]
  cowork?: EditionState
}

export interface FigBridge {
  getState(): Promise<ServiceState>
  retry(): Promise<void>
  quit(): Promise<void>
  /** First-run startup folder: the suggested one, or one picked in the native folder dialog. */
  chooseStartup(how: 'suggested' | 'browse'): Promise<void>
  /** After a plugin failure: turn the failed user bundles off and start DSH again. */
  disablePlugins(): Promise<void>
  editionAction(action: EditionAction): Promise<void>
  onState(listener: (state: ServiceState) => void): () => void
}

export const IPC = {
  state: 'fig:state',
  getState: 'fig:get-state',
  retry: 'fig:retry',
  quit: 'fig:quit',
  chooseStartup: 'fig:choose-startup',
  disablePlugins: 'fig:disable-plugins',
  localeRead: 'fig:dsh-locale-read',
  localeChange: 'fig:dsh-locale-change',
  workbenchForeground: 'fig:dsh-foreground',
  editionRead: 'fig:edition-read',
  editionAction: 'fig:edition-action',
  editionChanged: 'fig:edition-changed',
  teamPickFiles: 'fig:dsh-team-pick-files',
  devicesRead: 'fig:devices-read',
  devicesAdd: 'fig:devices-add',
  devicesRemove: 'fig:devices-remove',
  devicesReconnect: 'fig:devices-reconnect',
  devicesChanged: 'fig:devices-changed',
  devicesSessions: 'fig:devices-sessions',
  devicesSessionsChanged: 'fig:devices-sessions-changed',
  devicesOpen: 'fig:devices-open'
} as const
