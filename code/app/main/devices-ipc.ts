import { ipcMain, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { IPC } from '../shared/protocol'
import { Devices, readSshHosts, relabelSameSite, type FrameRequest, type SshRunner } from './devices'
import { DeviceSessions } from './device-sessions'

// The workbench page's side of multi-device sessions (plan phases 2–4): the user's other Macs (devices.ts) and their
// Sessions (device-sessions.ts), answered on the DSH preload's __FIG_DEVICES__ bridge (app/preload/dsh-devices.ts) and
// pushed to it on change. Personal edition only: the team edition reaches no other Mac and lists none of their Sessions.

export interface DeviceLinksOptions {
  userData: string
  ssh: SshRunner
  /** This Mac's own DSH bridge connection (DshService.attentionConnection), for its Workspaces. */
  connection: () => { origin: string, generation: string, capability: string } | undefined
  /** Whether the team edition is selected (EditionController.selected). */
  teamSelected: () => boolean
  /** The running DSH's Profile edition (DshService.profile). */
  profileEdition: () => string | undefined
  quitting: () => boolean
  /** The current workbench page (DshView), which the changes go to and an opened Session's cookie is set on. */
  page: () => WebContents | undefined
}

export class DeviceLinks {
  /** The user's other Macs reached over SSH (multi-device sessions plan, phase 2). */
  readonly devices: Devices
  /** The other devices' Sessions for the sidebar, read with this Mac's own DSH bridge connection (phase 3). */
  readonly sessions: DeviceSessions
  private running = false

  constructor(private readonly options: DeviceLinksOptions) {
    this.devices = new Devices(options.userData, options.ssh)
    this.sessions = new DeviceSessions(this.devices, options.connection)
  }

  /** Multi-device sessions are personal only: the team edition reaches no other Mac and lists none of their Sessions. */
  personal(): boolean { return !this.options.teamSelected() && this.options.profileEdition() !== 'team' }

  /** Starts the device links and the Sessions poll in the personal edition and stops them in the team edition. */
  sync(): void {
    if (this.options.quitting()) return
    if (!this.options.teamSelected()) {
      if (this.running) return
      this.running = true
      void this.devices.start().then(() => { if (this.running) this.sessions.start() })
    } else if (this.running) {
      this.running = false
      this.sessions.stop()
      this.devices.stop()
    }
  }

  /** Ends the Sessions poll and every link and ssh client (quitting). */
  stop(): void {
    this.sessions.stop()
    this.devices.stop()
  }

  killOnExit(): void { this.devices.killOnExit() }

  /** Sends the device list and the Sessions view to the workbench page whenever they change. */
  forwardChanges(): void {
    this.devices.on('changed', list => {
      const page = this.options.page()
      if (page && !page.isDestroyed()) page.send(IPC.devicesChanged, list)
    })
    this.sessions.on('changed', view => {
      const page = this.options.page()
      if (page && !page.isDestroyed()) page.send(IPC.devicesSessionsChanged, view)
    })
  }

  /** The bridge's IPC, answered only for the workbench page's main frame (`fromPage`). */
  registerIpc(fromPage: (event: IpcMainInvokeEvent) => boolean): void {
    // 设置 › 设备: the user's other Macs (devices.ts). The page gets names, hosts and status, never a remote URL.
    // The team edition has no devices: an empty list and no Sessions; changes and opening are refused.
    ipcMain.handle(IPC.devicesRead, async event => {
      if (!fromPage(event)) throw new Error('Workbench only')
      if (!this.personal()) return { devices: [], hosts: [] }
      return { devices: this.devices.list(), hosts: await readSshHosts() }
    })
    ipcMain.handle(IPC.devicesAdd, (event, name: unknown, host: unknown) => {
      if (!fromPage(event)) throw new Error('Workbench only')
      if (!this.personal()) throw new Error('PERSONAL_ONLY')
      return this.devices.add(name, host)
    })
    ipcMain.handle(IPC.devicesRemove, (event, id: unknown) => {
      if (!fromPage(event)) throw new Error('Workbench only')
      if (!this.personal()) throw new Error('PERSONAL_ONLY')
      return this.devices.remove(id)
    })
    ipcMain.handle(IPC.devicesReconnect, (event, id: unknown) => {
      if (!fromPage(event)) throw new Error('Workbench only')
      if (this.personal()) this.devices.reconnect(id)
    })
    ipcMain.handle(IPC.devicesSessions, event => {
      if (!fromPage(event)) throw new Error('Workbench only')
      return this.personal() ? this.sessions.view() : { devices: [], groups: [] }
    })
    // A device's Session opened in place (phase 4): its page's session cookie goes on this page's partition for the
    // forwarded origin; the page gets the origin only. The forward is at [::1] and this Mac's DSH at 127.0.0.1 (code
    // review 14, C14): cookies are kept per host whatever the port, so neither DSH's cookie is sent to the other, and
    // the two are different sites, so the frame's requests to this Mac's DSH carry no cookie and DSH refuses them as
    // cross-site. A frame from another site gets its own cookies only with SameSite=None, which needs Secure (allowed on
    // http://[::1], a trustworthy origin); the other Mac's DSH still refuses cross-site requests by its Origin check.
    // Its earlier sign-ins (one per forward port, all sent to every [::1] port) are removed, so they do not pile up.
    ipcMain.handle(IPC.devicesOpen, async (event, id: unknown) => {
      if (!fromPage(event)) throw new Error('Workbench only')
      if (!this.personal()) throw new Error('PERSONAL_ONLY')
      const contents = this.options.page()
      const login = await this.devices.pageLogin(id)
      if (!login || !contents || contents.isDestroyed()) return undefined
      const cookies = contents.session.cookies, url = login.origin + '/'
      for (const cookie of await cookies.get({ url })) {
        if (cookie.name.startsWith('dsh-auth-') && cookie.name !== login.name) await cookies.remove(url, cookie.name)
      }
      await cookies.set({ url, name: login.name, value: login.value, path: '/', httpOnly: true, secure: true,
        sameSite: 'no_restriction', expirationDate: Math.floor(Date.now() / 1000) + login.maxAge })
      opened.add(login.origin)
      frameNavigation(contents, () => this.options.connection()?.origin)
      return { origin: login.origin }
    })
  }
}

const framed = new WeakSet<Electron.Session>()
/** The forwards devicesOpen has opened on this page: only their navigations are relabelled. */
const opened = new Set<string>()

/**
 * From DSH 0.3 the other Mac's DSH refuses every request a browser labels cross-site (Sec-Fetch-Site), the navigation
 * of the frame Fig opens on this Mac's page included: [::1] is another site than this page's 127.0.0.1 by design (C14).
 * Only that navigation is relabelled same-site (relabelSameSite): a frame's document load at a forward Fig opened
 * ([::1], path /), started by the top frame of this Mac's own DSH page. The frame's own requests are same-origin; every
 * other request keeps its label, so the fence still refuses them, and requests from the frame to this Mac's DSH are
 * still cross-site and refused.
 */
function frameNavigation(contents: WebContents, localOrigin: () => string | undefined): void {
  const session = contents.session
  if (framed.has(session)) return
  framed.add(session)
  // The only listener on the page's session (Electron keeps one); a filter cannot name [::1] with any port.
  session.webRequest.onBeforeSendHeaders({ urls: ['http://*/*'] }, (details, callback) => {
    const headers = details.requestHeaders, parent = details.frame?.parent
    let parentUrl: string | undefined
    try { parentUrl = parent?.url } catch {}
    const request: FrameRequest = { resourceType: details.resourceType, url: details.url, fetchSite: headers['Sec-Fetch-Site'],
      parent: parent && parentUrl !== undefined ? { url: parentUrl, top: !parent.parent } : undefined }
    if (relabelSameSite(request, opened, localOrigin())) headers['Sec-Fetch-Site'] = 'same-site'
    callback({ requestHeaders: headers })
  })
}
