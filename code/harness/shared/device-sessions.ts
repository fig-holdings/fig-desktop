// What a personal DSH tells Fig about its Workspaces and Sessions, read on the desktop bridge's /fig-desktop/sessions
// (shell-bridge/bridge.ts), by this Mac's Fig and, through an SSH forward, by Fig on the user's other Macs
// (app/main/device-sessions.ts), which joins them into the sidebar's view (mergeDeviceSessions). Multi-device sessions plan, phase 3.
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { DeviceLinkState, DeviceState } from './page-contract.ts'

export interface DeviceWorkspace { id: string; path: string; git?: string }
export interface DeviceSession { id: string; title?: string; workspaceId?: string; updatedAt: number; running: boolean }
/** `embed`: this Fig's page can show one Session alone, framed by another Mac's page (fig-skin client-embed.js, phase 4). */
export interface DeviceSessionsSnapshot { schema: 1; workspaces: DeviceWorkspace[]; sessions: DeviceSession[]; embed?: 1 }

/** `embed`: its Fig can show one of its Sessions inside this Mac's page (phase 4); false for an older Fig. */
export interface DeviceSessionsDevice { id: string; name: string; state: DeviceState; seenAt?: number; embed: boolean }
/** One device's Sessions of one Workspace. `workspaceId`: this Mac's Workspace it joins; `label`: the device's own folder name. */
export interface DeviceSessionsGroup { device: string; workspaceId?: string; label?: string; sessions: DeviceSession[] }
/** What the sidebar shows of the other devices (the `__FIG_DEVICES__` bridge's sessions()). */
export interface DeviceSessionsView { devices: DeviceSessionsDevice[]; groups: DeviceSessionsGroup[] }
/** What was last read from one device: its snapshot and when, or that it answers in another shape. */
export interface DeviceSessionsRead { snapshot?: DeviceSessionsSnapshot; seenAt?: number; incompatible?: boolean }

/** Most recent Sessions kept per Workspace, and in all: the snapshot stays far below the bridge's 256 KiB answer. */
export const sessionsPerWorkspace = 30
export const sessionsInAll = 300

interface Summary { sessionId: string; updatedAt: number | string; running: boolean; blank: boolean; origin?: string; projections?: { values?: { title?: unknown } } }
interface Registry { list(): readonly { id: string; path: string; sessionIds: readonly string[] }[]; archivedSessionIds: readonly string[] }

/** The snapshot from DSH's Session list and Workspace registry: no blank, subagent or archived Sessions; titles cut to 200. */
export async function deviceSessions(items: readonly Summary[], registry: Registry): Promise<DeviceSessionsSnapshot> {
  const listed = registry.list()
  const archived = new Set(registry.archivedSessionIds)
  const workspaceOf = new Map<string, string>()
  for (const workspace of listed) for (const id of workspace.sessionIds) if (!workspaceOf.has(id)) workspaceOf.set(id, workspace.id)
  const time = (value: number | string) => typeof value === 'number' && Number.isFinite(value) ? value : Date.parse(String(value)) || 0
  const kept = new Map<string | undefined, number>()
  const sessions: DeviceSession[] = []
  for (const item of [...items].filter(item => !item.blank && item.origin !== 'subagent' && !archived.has(item.sessionId))
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt))) {
    const workspaceId = workspaceOf.get(item.sessionId)
    const count = kept.get(workspaceId) ?? 0
    if (count >= sessionsPerWorkspace) continue
    if (sessions.length >= sessionsInAll) break
    kept.set(workspaceId, count + 1)
    const title = item.projections?.values?.title
    sessions.push({ id: item.sessionId, ...typeof title === 'string' && title ? { title: [...title].slice(0, 200).join('') } : {},
      ...workspaceId ? { workspaceId } : {}, updatedAt: time(item.updatedAt), running: item.running === true })
  }
  const workspaces = await Promise.all(listed.slice(0, 200).map(async ({ id, path }) => {
    const git = await gitRemote(path)
    return { id, path, ...git ? { git } : {} }
  }))
  return { schema: 1, workspaces, sessions, embed: 1 }
}

/** The `origin` remote of the Git repository at `path`, normalized (normalizeRemote); undefined when there is none. */
export async function gitRemote(path: string): Promise<string | undefined> {
  const text = await readFile(join(path, '.git', 'config'), 'utf8').catch(() => undefined)
  if (!text || text.length > 64 * 1024) return undefined
  let inOrigin = false
  for (const line of text.split('\n')) {
    const section = /^\s*\[(.+)\]\s*$/.exec(line)
    if (section) { inOrigin = /^remote\s+"origin"$/.test(section[1].trim()); continue }
    const url = inOrigin && /^\s*url\s*=\s*(.+?)\s*$/.exec(line)
    if (url) return normalizeRemote(url[1])
  }
  return undefined
}

/** One spelling for one repository: `git@host:a/b.git`, `ssh://git@host/a/b` and `https://host/a/b.git` all read `host/a/b`. */
export function normalizeRemote(url: string): string | undefined {
  const value = url.trim()
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(value)
  let host: string, path: string
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) { host = scp[1]; path = scp[2] }
  else {
    try { const parsed = new URL(value); if (!parsed.hostname) return undefined; host = parsed.hostname; path = parsed.pathname }
    catch { return undefined }
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  return path ? `${host.toLowerCase()}/${path}` : undefined
}

/** Joins each device's Workspaces to this Mac's: same path, else same Git remote (preferring the same folder name). */
export function mergeDeviceSessions(local: DeviceSessionsSnapshot | undefined, devices: readonly { id: string; name: string; status: DeviceLinkState }[], cache: ReadonlyMap<string, DeviceSessionsRead>): DeviceSessionsView {
  const own = local?.workspaces ?? []
  const join = (workspace: DeviceWorkspace) => own.find(item => item.path === workspace.path)?.id
    ?? (workspace.git ? (own.filter(item => item.git === workspace.git).sort((a, b) =>
      Number(basename(b.path) === basename(workspace.path)) - Number(basename(a.path) === basename(workspace.path)))[0]?.id) : undefined)
  const groups: DeviceSessionsGroup[] = []
  const view: DeviceSessionsDevice[] = devices.map(device => {
    const cached = cache.get(device.id)
    const state: DeviceState = cached?.incompatible && device.status === 'online' ? 'incompatible' : device.status
    if (cached?.snapshot && !cached.incompatible) {
      const workspaces = new Map(cached.snapshot.workspaces.map(workspace => [workspace.id, workspace]))
      const byWorkspace = new Map<string | undefined, DeviceSession[]>()
      for (const session of cached.snapshot.sessions) {
        const key = session.workspaceId && workspaces.has(session.workspaceId) ? session.workspaceId : undefined
        byWorkspace.set(key, [...byWorkspace.get(key) ?? [], session])
      }
      for (const [key, sessions] of byWorkspace) {
        const workspace = key === undefined ? undefined : workspaces.get(key)
        const workspaceId = workspace && join(workspace)
        groups.push({ device: device.id, ...workspaceId ? { workspaceId } : {}, ...workspace ? { label: basename(workspace.path) || workspace.path } : {}, sessions })
      }
    }
    return { id: device.id, name: device.name, state, ...cached?.seenAt ? { seenAt: cached.seenAt } : {}, embed: cached?.snapshot?.embed === 1 && !cached.incompatible }
  })
  return { devices: view, groups }
}
