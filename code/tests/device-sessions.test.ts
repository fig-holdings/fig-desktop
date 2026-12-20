import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Devices, systemSsh } from '../app/main/devices'
import { DeviceSessions } from '../app/main/device-sessions'
import { shellContract } from '../app/main/dsh-host'
import { deviceSessions, gitRemote, mergeDeviceSessions, normalizeRemote, sessionsPerWorkspace, type DeviceSessionsSnapshot } from '../harness/shared/device-sessions'
import { desktopBridge } from '../harness/shell-bridge/bridge'
import { tempDir } from './helpers/temp-dir.mjs'
import { fakeSshExecutable, hostRecord } from './helpers/devices.mjs'

const directory = dirname(fileURLToPath(import.meta.url))
const scratch = join(directory, '../../work/verification/unit')
await mkdir(scratch, { recursive: true })
const posix = process.platform !== 'win32'

async function waitFor(check: () => boolean, timeout = 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (check()) return; await delay(30) }
  throw new Error('Timed out waiting for condition')
}

/** A DSH stand-in: its launch URL redirects, and the desktop bridge answers `sessions` (or 404 without it, as an older Fig). */
async function bridgeHost(t: TestContext, sessions?: () => Promise<unknown>) {
  const capability = randomBytes(32).toString('hex'), generation = 'g1', token = 'launch'
  const attention = { read: () => { throw new Error('unused') }, idle: async () => true } as any
  const bridge = desktopBridge(capability, generation, attention, sessions)
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === `/?token=${token}`) { res.writeHead(303, { location: '/' }); res.end(); return }
    void bridge(req, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = (server.address() as any).port
  return { origin: `http://127.0.0.1:${port}`, url: `http://127.0.0.1:${port}/?token=${token}`, capability, generation }
}

const snapshot = (workspaces: DeviceSessionsSnapshot['workspaces'], sessions: DeviceSessionsSnapshot['sessions']): DeviceSessionsSnapshot => ({ schema: 1, workspaces, sessions })

test('Git remotes read as one spelling per repository', async t => {
  for (const url of ['git@github.com:fig-holdings/fig-desktop.git', 'ssh://git@github.com/fig-holdings/fig-desktop', 'https://GitHub.com/fig-holdings/fig-desktop.git/', 'https://user:x@github.com/fig-holdings/fig-desktop'])
    assert.equal(normalizeRemote(url), 'github.com/fig-holdings/fig-desktop', url)
  assert.equal(normalizeRemote('/srv/repo.git'), undefined)
  assert.equal(normalizeRemote('not a url'), undefined)
  const repo = await tempDir(t, 'device-git-', scratch)
  assert.equal(await gitRemote(repo), undefined)
  await mkdir(join(repo, '.git'))
  await writeFile(join(repo, '.git/config'), '[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@x.org:a/up.git\n[remote "origin"]\n\turl = git@github.com:me/repo.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
  assert.equal(await gitRemote(repo), 'github.com/me/repo')
})

test('a snapshot keeps recent, titled, visible Sessions under their Workspace', async () => {
  const items = [
    { sessionId: 'a1', updatedAt: 30, running: true, blank: false, projections: { values: { title: 'Fix the build' } } },
    { sessionId: 'a2', updatedAt: '1970-01-01T00:00:00.040Z', running: false, blank: false },
    { sessionId: 'blank', updatedAt: 50, running: false, blank: true },
    { sessionId: 'child', updatedAt: 50, running: false, blank: false, origin: 'subagent' },
    { sessionId: 'old', updatedAt: 50, running: false, blank: false },
    { sessionId: 'loose', updatedAt: 10, running: false, blank: false, projections: { values: { title: 'x'.repeat(500) } } },
    ...Array.from({ length: sessionsPerWorkspace + 5 }, (_, i) => ({ sessionId: 'b' + i, updatedAt: 100 + i, running: false, blank: false }))
  ]
  const registry = { list: () => [{ id: 'wa', path: '/nowhere/a', sessionIds: ['a1', 'a2', 'blank', 'child', 'old'] }, { id: 'wb', path: '/nowhere/b', sessionIds: items.filter(i => i.sessionId.startsWith('b')).map(i => i.sessionId) }], archivedSessionIds: ['old'] }
  const value = await deviceSessions(items, registry)
  assert.deepEqual(value.workspaces, [{ id: 'wa', path: '/nowhere/a' }, { id: 'wb', path: '/nowhere/b' }])
  assert.equal(value.embed, 1)
  assert.deepEqual(value.sessions.filter(s => s.workspaceId === 'wa'), [{ id: 'a2', workspaceId: 'wa', updatedAt: 40, running: false }, { id: 'a1', title: 'Fix the build', workspaceId: 'wa', updatedAt: 30, running: true }])
  assert.equal(value.sessions.filter(s => s.workspaceId === 'wb').length, sessionsPerWorkspace)
  assert.equal(value.sessions.find(s => s.workspaceId === 'wb')?.id, 'b' + (sessionsPerWorkspace + 4))
  const loose = value.sessions.find(s => s.id === 'loose')
  assert.equal(loose?.workspaceId, undefined); assert.equal(loose?.title?.length, 200)
})

test('device Workspaces join this Mac\'s by path, then by Git remote; the rest stay with their device', () => {
  const local = snapshot([{ id: 'L1', path: '/Users/me/Workspace' }, { id: 'L2', path: '/Users/me/code/app', git: 'github.com/me/app' }, { id: 'L3', path: '/Users/me/other/app', git: 'github.com/me/app' }], [])
  const remote = snapshot([{ id: 'R1', path: '/Users/me/Workspace' }, { id: 'R2', path: '/Volumes/x/app', git: 'github.com/me/app' }, { id: 'R3', path: '/Users/me/notes' }],
    [{ id: 's1', workspaceId: 'R1', updatedAt: 3, running: true }, { id: 's2', workspaceId: 'R2', updatedAt: 2, running: false }, { id: 's3', workspaceId: 'R3', updatedAt: 1, running: false },
     { id: 's4', updatedAt: 1, running: false }, { id: 's5', workspaceId: 'gone', updatedAt: 1, running: false }])
  const devices = [{ id: 'd1', name: 'studio', status: 'online' as const }, { id: 'd2', name: 'old', status: 'online' as const }, { id: 'd3', name: 'away', status: 'offline' as const }]
  const view = mergeDeviceSessions(local, devices, new Map([['d1', { snapshot: remote, seenAt: 9 }], ['d2', { incompatible: true }], ['d3', { snapshot: remote, seenAt: 5 }]]))
  assert.deepEqual(view.devices, [{ id: 'd1', name: 'studio', state: 'online', seenAt: 9, embed: false }, { id: 'd2', name: 'old', state: 'incompatible', embed: false }, { id: 'd3', name: 'away', state: 'offline', seenAt: 5, embed: false }])
  // A Fig that can show one Session framed (phase 4) says so in its snapshot.
  assert.equal(mergeDeviceSessions(local, devices.slice(0, 1), new Map([['d1', { snapshot: { ...remote, embed: 1 as const } }]])).devices[0].embed, true)
  const d1 = view.groups.filter(group => group.device === 'd1')
  assert.deepEqual(d1.map(group => [group.workspaceId, group.label, group.sessions.map(s => s.id)]), [
    ['L1', 'Workspace', ['s1']], ['L2', 'app', ['s2']], [undefined, 'notes', ['s3']], [undefined, undefined, ['s4', 's5']]])
  // An offline device keeps its last Sessions (the sidebar shows their last activity).
  assert.equal(view.groups.filter(group => group.device === 'd3').length, 4)
  assert.deepEqual(mergeDeviceSessions(undefined, devices.slice(0, 1), new Map([['d1', { snapshot: remote }]])).groups.every(group => !group.workspaceId), true)
})

test('Sessions come from this Mac\'s bridge and through each device\'s SSH forward; an older Fig there reads 版本不同', { skip: !posix }, async t => {
  const local = await bridgeHost(t, async () => snapshot([{ id: 'L1', path: '/Users/me/Workspace' }], []))
  const remoteSessions = snapshot([{ id: 'R1', path: '/Users/me/Workspace' }], [{ id: 'far', title: 'On the other Mac', workspaceId: 'R1', updatedAt: 7, running: true }])
  const far = await bridgeHost(t, async () => remoteSessions)
  const older = await bridgeHost(t)
  const homes: Record<string, string> = {}
  for (const [host, dsh] of [['studio', far], ['laptop', older]] as const) {
    const home = await tempDir(t, 'device-sessions-home-', scratch)
    await mkdir(join(home, 'Library/Application Support/Fig Desktop'), { recursive: true })
    await mkdir(join(home, '.fig/fig/host'), { recursive: true })
    await writeFile(join(home, '.fig/fig/host/dsh.json'), JSON.stringify(hostRecord(dsh.url, { attention: { capability: dsh.capability, generation: dsh.generation }, contract: shellContract })))
    homes[host] = home
  }
  // The host argument picks the fake HOME, as each Mac has its own.
  const ssh = await fakeSshExecutable(await tempDir(t, 'device-sessions-bin-', scratch), homes)
  const userData = await tempDir(t, 'device-sessions-data-', scratch)
  const devices = new Devices(userData, systemSsh(ssh), { checkMs: 200, retryMs: 200, timeoutMs: 5000 })
  const sessions = new DeviceSessions(devices, () => local, { pollMs: 200 })
  t.after(() => { sessions.stop(); devices.stop() })
  await devices.start()
  sessions.start()
  assert.deepEqual(sessions.view(), { devices: [], groups: [] })
  await devices.add('Air', 'studio')
  await devices.add('', 'laptop')
  await waitFor(() => sessions.view().groups.length === 1 && sessions.view().devices.some(d => d.state === 'incompatible'))
  const view = sessions.view()
  assert.deepEqual(view.groups, [{ device: view.devices.find(d => d.name === 'Air')!.id, workspaceId: 'L1', label: 'Workspace', sessions: remoteSessions.sessions }])
  assert.deepEqual(view.devices.map(d => [d.name, d.state]).sort(), [['Air', 'online'], ['laptop', 'incompatible']])
  // The page is told when it changes.
  const changed = new Promise(resolve => sessions.once('changed', resolve))
  await devices.remove(view.devices.find(d => d.name === 'laptop')!.id)
  await changed
  assert.deepEqual(sessions.view().devices.map(d => d.name), ['Air'])
})

test('the bridge answers sessions only with its capability, generation and exact Host', async t => {
  const host = await bridgeHost(t, async () => snapshot([], []))
  const post = (headers: Record<string, string>, body: object) => fetch(host.origin + '/fig-desktop/sessions', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }).then(res => res.status)
  assert.equal(await post({ 'x-fig-attention': host.capability }, { generation: host.generation }), 200)
  assert.equal(await post({ 'x-fig-attention': 'b'.repeat(64) }, { generation: host.generation }), 403)
  assert.equal(await post({ 'x-fig-attention': host.capability }, { generation: 'other' }), 409)
  assert.equal(await post({ 'x-fig-attention': host.capability }, { generation: host.generation, extra: 1 }), 409)
  const older = await bridgeHost(t)
  assert.equal(await fetch(older.origin + '/fig-desktop/sessions', { method: 'POST', headers: { 'x-fig-attention': older.capability }, body: JSON.stringify({ generation: older.generation }) }).then(res => res.status), 404)
})

test('a device\'s page sign-in is its launch URL\'s session cookie, for the forwarded origin only', { skip: !posix }, async t => {
  const server = createServer((req, res) => {
    if (req.url === '/?token=launch') { res.writeHead(303, { location: './', 'set-cookie': 'dsh-auth-abc_DEF=v.1-2_3; Max-Age=600; Path=/; HttpOnly; SameSite=Strict' }); res.end(); return }
    res.writeHead(404); res.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${(server.address() as any).port}`
  const devices = new Devices(await tempDir(t, 'device-login-', scratch))
  ;(devices as any).links.set('d', { connection: { origin, url: origin + '/?token=launch', record: {} } })
  assert.deepEqual(await devices.pageLogin('d'), { origin, name: 'dsh-auth-abc_DEF', value: 'v.1-2_3', maxAge: 600 })
  assert.equal(await devices.pageLogin('missing'), undefined)
  ;(devices as any).links.set('e', { connection: { origin, url: origin + '/?token=wrong', record: {} } })
  assert.equal(await devices.pageLogin('e'), undefined)
})

test('a 409 from the other Mac\'s bridge asks for a reconnect instead of reading as 版本不同; stop() forgets what was read', async t => {
  const remote = await bridgeHost(t, async () => snapshot([], [{ id: 'far', updatedAt: 1, running: false }]))
  const older = await bridgeHost(t)
  const reconnects: string[] = []
  let generation = 'restarted'
  const links: Record<string, any> = {
    studio: { origin: remote.origin, url: remote.url, record: { url: remote.url, attention: { capability: remote.capability, get generation() { return generation } } } },
    laptop: { origin: older.origin, url: older.url, record: { url: older.url, attention: { capability: older.capability, generation: older.generation } } }
  }
  const devices = Object.assign(new EventEmitter(), {
    list: () => [{ id: 'studio', name: 'studio', host: 'studio', status: 'online' }, { id: 'laptop', name: 'laptop', host: 'laptop', status: 'online' }],
    connection: (id: string) => links[id],
    reconnect: (id: string) => { reconnects.push(id) }
  })
  const sessions = new DeviceSessions(devices as any, () => undefined, { pollMs: 60_000 })
  await sessions.refresh()
  assert.deepEqual(reconnects, ['studio'])
  assert.deepEqual(sessions.view().devices.map(d => [d.id, d.state]), [['studio', 'online'], ['laptop', 'incompatible']])
  generation = remote.generation
  await sessions.refresh()
  assert.deepEqual(sessions.view().groups.map(group => group.sessions.map(s => s.id)), [['far']])
  sessions.stop()
  assert.deepEqual(sessions.view().groups, [])
})
