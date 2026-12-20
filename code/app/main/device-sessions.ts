import { EventEmitter } from 'node:events'
import { readBridge } from './attention'
import type { Devices } from './devices'
import { mergeDeviceSessions, sessionsInAll, type DeviceSession, type DeviceSessionsRead, type DeviceSessionsSnapshot, type DeviceSessionsView,
  type DeviceWorkspace } from '../../harness/shared/device-sessions'

// Multi-device sessions plan, phase 3: every 10 s, this Mac's Workspaces and the recent Sessions of each connected device,
// read on the desktop bridge's /fig-desktop/sessions (the other Mac's through its SSH forward, devices.ts). A device's
// Workspace joins this Mac's of the same path, else of the same Git remote; one that matches neither stays under its device
// (mergeDeviceSessions, harness/shared/device-sessions.ts).

interface Connection { origin: string; generation: string; capability: string }

export class DeviceSessions extends EventEmitter {
  private cache = new Map<string, DeviceSessionsRead>()
  private local?: DeviceSessionsSnapshot
  private timer?: NodeJS.Timeout
  private reading = false
  private again = false
  private last = ''
  private readonly onDevices = () => { void this.refresh() }

  constructor(private devices: Devices, private connection: () => Connection | undefined, private options: { pollMs?: number, timeoutMs?: number } = {}) { super() }

  start(): void {
    if (this.timer) return
    this.devices.on('changed', this.onDevices)
    this.timer = setInterval(() => { void this.refresh() }, this.options.pollMs ?? 10_000)
    void this.refresh()
  }

  /** Stops polling and forgets what was read (the team edition, quitting); start() reads again. */
  stop(): void {
    clearInterval(this.timer); this.timer = undefined
    this.devices.off('changed', this.onDevices)
    this.cache.clear()
    this.local = undefined
    this.last = ''
  }

  view(): DeviceSessionsView { return mergeDeviceSessions(this.local, this.devices.list(), this.cache) }

  /** One round: this Mac first, then every online device at once. A round asked for during one runs right after it. */
  async refresh(): Promise<void> {
    if (this.reading) { this.again = true; return }
    this.reading = true
    try {
      do {
        this.again = false
        const timeout = this.options.timeoutMs ?? 5000
        const listed = this.devices.list()
        // No devices, nothing to join: this Mac's DSH is not asked.
        if (!listed.length) { this.cache.clear(); continue }
        const own = this.connection()
        if (own) this.local = await readBridge(own, '/fig-desktop/sessions', {}, timeout).then(snapshot).catch(() => this.local)
        for (const id of this.cache.keys()) if (!listed.some(device => device.id === id)) this.cache.delete(id)
        await Promise.all(listed.filter(device => device.status === 'online').map(async device => {
          const link = this.devices.connection(device.id)
          if (!link) return
          const cached = this.cache.get(device.id) ?? {}
          const attention = link.record.attention
          if (!attention) { this.cache.set(device.id, { ...cached, incompatible: true }); return }
          try {
            const value = await readBridge({ origin: link.origin, ...attention, host: `127.0.0.1:${new URL(link.record.url).port}` }, '/fig-desktop/sessions', {}, timeout)
            this.cache.set(device.id, { snapshot: snapshot(value), seenAt: Date.now() })
          } catch (error: any) {
            // An older Fig there has no such route, or answers in another shape: 版本不同, not an error.
            if (error?.status === 404 || error instanceof TypeError) this.cache.set(device.id, { ...cached, incompatible: true })
            // 409: the other Mac's DSH was started again (another generation); its new record has the new one.
            else if (error?.status === 409) this.devices.reconnect(device.id)
          }
        }))
      } while (this.again && this.timer)
    } finally { this.reading = false }
    const view = this.view(), text = JSON.stringify(view)
    if (text !== this.last) { this.last = text; this.emit('changed', view) }
  }
}

/** The bridge's answer, checked field by field; anything else throws a TypeError (read as 版本不同). */
function snapshot(value: any): DeviceSessionsSnapshot {
  const text = (item: unknown, max: number) => typeof item === 'string' && item.length > 0 && item.length <= max
  if (value?.schema !== 1 || !Array.isArray(value.workspaces) || !Array.isArray(value.sessions)) throw new TypeError('Unknown sessions answer')
  const workspaces: DeviceWorkspace[] = value.workspaces.slice(0, 200).filter((item: any) => text(item?.id, 200) && text(item?.path, 4096))
    .map((item: any) => ({ id: item.id, path: item.path, ...text(item.git, 1024) ? { git: item.git } : {} }))
  const sessions: DeviceSession[] = value.sessions.slice(0, sessionsInAll).filter((item: any) => text(item?.id, 200) && Number.isFinite(item?.updatedAt))
    .map((item: any) => ({ id: item.id, ...text(item.title, 800) ? { title: item.title } : {}, ...text(item.workspaceId, 200) ? { workspaceId: item.workspaceId } : {},
      updatedAt: item.updatedAt, running: item.running === true }))
  return { schema: 1, workspaces, sessions, ...value.embed === 1 ? { embed: 1 as const } : {} }
}
