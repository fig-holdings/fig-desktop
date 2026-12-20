import { contextBridge, ipcRenderer } from 'electron'
import { devicesBridgeGlobal, type FigDevicesBridge } from '../../harness/shared/page-contract'

// The DSH page's multi-device bridge (`__FIG_DEVICES__`, shared/page-contract.ts), answered by app/main/devices-ipc.ts.
// Part of the dsh-locale preload, which calls exposeDevices() in its own order. The channel names repeat
// shared/protocol.ts on purpose, as dsh-locale.ts explains.

export function exposeDevices(): void {
  // 设置 › 设备 (multi-device sessions plan, phase 2): names, hosts and status only.
  const bridge: FigDevicesBridge = {
    read: () => ipcRenderer.invoke('fig:devices-read'),
    add: (name: unknown, host: unknown) => ipcRenderer.invoke('fig:devices-add', name, host),
    remove: (id: unknown) => ipcRenderer.invoke('fig:devices-remove', id),
    reconnect: (id: unknown) => ipcRenderer.invoke('fig:devices-reconnect', id),
    subscribe(listener) {
      const handler = (_event: Electron.IpcRendererEvent, devices: any) => listener(devices)
      ipcRenderer.on('fig:devices-changed', handler)
      return () => ipcRenderer.removeListener('fig:devices-changed', handler)
    },
    // The other devices' Sessions for the sidebar (app/main/device-sessions.ts), multi-device sessions phase 3.
    sessions: () => ipcRenderer.invoke('fig:devices-sessions'),
    // Signs this page in to a device's page for a framed Session (phase 4); answers its origin, or undefined.
    open: (id: unknown) => ipcRenderer.invoke('fig:devices-open', id),
    subscribeSessions(listener) {
      const handler = (_event: Electron.IpcRendererEvent, view: any) => listener(view)
      ipcRenderer.on('fig:devices-sessions-changed', handler)
      return () => ipcRenderer.removeListener('fig:devices-sessions-changed', handler)
    }
  }
  contextBridge.exposeInMainWorld(devicesBridgeGlobal, bridge)
}
