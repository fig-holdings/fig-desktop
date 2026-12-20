// The names Fig's main process (app/main/) and its page plugins in the DSH page agree on. Main reaches
// the page only through executeJavaScript and window-open/navigation requests, so each convention is a
// plain string; both sides import it from here. The page globals are typed in dsh-page-globals.d.ts.
// app/main/window.css and fig-skin/client-page-css.js cannot import it and repeat the `pageAttributes` they style by hand; a unit test
// (tests/page-contract.test.ts) checks that every data-fig-* attribute there is listed below.
import type { DeviceSessionsView } from './device-sessions'

/** Page global: the absolute path of the changed-file card under (x, y), for the native 复制路径 item. */
export const filePathAtGlobal = 'figFilePathAt'
/** Window event main dispatches for the app menu's Settings…; fig-skin opens Fig's Runtime section. */
export const openSettingsEvent = 'fig:open-settings'
/**
 * Page global: when main last asked for Settings… (Date.now()). DSH 0.3 loads page plugins after the workbench shows,
 * so a request can come before fig-skin listens; fig-skin honours one up to 10 s old when it starts listening.
 */
export const openSettingsRequestGlobal = '__figOpenSettingsAt'
/** Window CustomEvent main dispatches while a native directory change runs; `detail.busy` is a boolean. */
export const directoryStatusEvent = 'fig:directory-status'
/** Page global: whether the open conversation is visible, and its Session id (attention suppression). */
export const attentionContextGlobal = '__figAttentionContext'
/** Read-only preload function (app/preload/dsh-locale.ts) for the native window's visibility and focus. */
export const windowForegroundGlobal = '__figWorkbenchForeground'
/** Page global: opens the Session a clicked notification names and acknowledges the navigation. */
export const attentionNavigateGlobal = '__figAttentionNavigate'
/** Window-open URL prefix of the fixed, pathless native directory actions (app/main/directory-settings.ts). */
export const directoryActionPrefix = 'fig-settings://directory/'
/** Page global main sets to the one-time nonce a directory action must carry. */
export const directoryNonceGlobal = '__figDirectoryNonce'
/** The window-open URL for a directory action: `<prefix><kind>/<nonce>`. */
export const directoryActionUrl = (kind: string, nonce: string | undefined): string => directoryActionPrefix + kind + '/' + (nonce ?? '')

/**
 * The data-fig-* attributes Fig's page plugins put on the DSH page that main's window chrome (app/main/window.css) or fig-skin's page look (fig-skin/client-page-css.js, client-cloud-css.js)
 * styles, by who sets them. Renaming one means changing its setter and those styles together.
 */
export const pageAttributes = {
  /** Main, on <html> while the window is in full screen (no traffic lights to clear). */
  fullScreen: 'data-fig-fullscreen',
  /** On <html>: `cloud` from fig-skin in the cloud workbench (Profile `host: cloud`), `windows` from shell-bridge in Fig
   * Desktop's Windows window; client-cloud-css.js places the brand row by it. */
  host: 'data-fig-host',
  /** desktop-brand: the product name in the top bar, and the welcome mark (`hero-mark`). */
  productTitle: 'data-fig-product-title',
  /** desktop-brand: the 「i」 of 「Fig」 in the product title; only the cloud workbench colors it (client-cloud-css.js). */
  brandLetter: 'data-fig-brand-letter',
  brand: 'data-fig-brand',
  /** desktop-brand: the welcome headline's group (variant 0 or 1), the replaced headline and the added subtitle. */
  welcome: 'data-fig-welcome',
  welcomeHeadline: 'data-fig-welcome-headline',
  welcomeSubtitle: 'data-fig-welcome-subtitle',
  /** fig-skin: back and forward buttons in the top bar. */
  pageNavigation: 'data-fig-page-navigation',
  /** fig-skin: the collapsed rail's open-sidebar button in the conversation header. */
  railToggle: 'data-fig-rail-toggle',
  /** fig-skin: Session panel clearance and the header's child-session picker. */
  panelClearance: 'data-fig-clear-composer',
  subagents: 'data-fig-subagents',
  agentList: 'data-fig-agent-list',
  agentState: 'data-fig-agent-state',
  /** fig-skin: team plugins' sections in the settings dialog's list, and the first of them carrying the label. */
  settingsGroup: 'data-fig-settings-group',
  settingsGroupFirst: 'data-fig-settings-group-first',
  /** A settings section the cloud team workbench does not list (client-settings.js cloudTeamHiddenSections). */
  settingsHidden: 'data-fig-settings-hidden',
  /** A 通用设置 row Fig leaves out (client-settings.js installGeneralRows). */
  settingsRowHidden: 'data-fig-settings-row-hidden',
  /** fig-skin: the settings gear at the sidebar foot. */
  sidebarSettings: 'data-fig-sidebar-settings',
  /** fig-skin: the Cowork account button in the team settings launcher. */
  coworkTrigger: 'data-fig-cowork-trigger',
  /** fig-skin: Fig's sidebar open/close icons inside DSH's buttons. */
  sidebarIcon: 'data-fig-sidebar-icon',
  /** fig-skin: the signed-out account trigger's label. */
  signIn: 'data-fig-sign-in',
  /** fig-skin: 在本地打开 in the session's … menu. */
  openLocal: 'data-fig-open-local',
  /** composer: the next-step suggestion in the empty input's placeholder. */
  nextStep: 'data-fig-next-step'
} as const
/** Attribute main sets on <html> while the window is in full screen (no traffic lights to clear). */
export const fullScreenAttribute = pageAttributes.fullScreen
/**
 * A Session opened from another of the user's Macs (multi-device sessions, phase 4): this Mac's page frames the other
 * Mac's DSH page with these query parameters; fig-skin there shows only that Session's conversation (client-embed.js).
 */
export const embedParams = { session: 'fig-embed', device: 'fig-device', parent: 'fig-parent', theme: 'fig-theme' } as const
/** The settings section id of 设备 (project-navigation registers it in a personal desktop Profile; its 管理设备 opens it). */
export const devicesSettingsSection = 'fig-devices'
/**
 * Page global the DSH page's preload (app/preload/dsh-devices.ts) offers for multi-device sessions: the user's other
 * Macs and their Sessions, answered by Fig's main process (app/main/devices-ipc.ts). Desktop only.
 */
export const devicesBridgeGlobal = '__FIG_DEVICES__'
/**
 * A device's state on the bridge. A link (app/main/devices.ts) is one of the first four; the Sessions view
 * (shared/device-sessions.ts) shows `incompatible` for an online device whose Fig answers in another shape (版本不同).
 */
export const deviceStates = ['online', 'connecting', 'offline', 'error', 'incompatible'] as const
export type DeviceState = typeof deviceStates[number]
export type DeviceLinkState = Exclude<DeviceState, 'incompatible'>
/** One of the user's other Macs as 设置 › 设备 lists it: names, SSH host and status, never a remote address. */
export interface DeviceView { id: string, name: string, host: string, status: DeviceLinkState, message?: string, checkedAt?: string }
/** The `__FIG_DEVICES__` bridge as the page sees it (app/preload/dsh-devices.ts). */
export interface FigDevicesBridge {
  read(): Promise<{ devices: DeviceView[], hosts: string[] }>
  add(name: unknown, host: unknown): Promise<unknown>
  remove(id: unknown): Promise<unknown>
  reconnect(id: unknown): Promise<unknown>
  subscribe(listener: (devices: DeviceView[]) => void): () => void
  /** The other devices' Sessions for the sidebar (phase 3). */
  sessions(): Promise<DeviceSessionsView>
  /** Signs this page in to a device's page for a framed Session (phase 4); its origin, or undefined. */
  open(id: unknown): Promise<{ origin: string } | undefined>
  subscribeSessions(listener: (view: DeviceSessionsView) => void): () => void
}
/** The preload's bridge, or undefined outside the desktop workbench (an older shell may lack its later methods). */
export const devicesBridge = (): FigDevicesBridge | undefined => (globalThis as any)[devicesBridgeGlobal]
/** postMessage type from a framed Session's device mark to this Mac's page, which shows the device menu. */
export const deviceMenuMessage = 'fig-device-menu'
/** postMessage type from this Mac's page to a framed Session: this page's light or dark theme, which the frame follows. */
export const embedThemeMessage = 'fig-theme'
/** postMessage from this Mac's page to a framed Session: `inset`, the px its own floating top-left controls take over the frame's header. */
export const embedLayoutMessage = 'fig-embed-layout'
/** postMessage from a framed Session to this Mac's page: its header controls' boxes, where this page opens holes in the window's drag strip. */
export const embedControlsMessage = 'fig-embed-controls'
