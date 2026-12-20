import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { tempDir } from './helpers/temp-dir.mjs'

test('settings open only the three fixed folders', async t => {
  const home = await tempDir(t, 'fig-settings-home-')
  const workspace = await tempDir(t, 'fig-settings-ws-')
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(join(home, 'storages'))
  const record = { path: workspace, title: 'w', sessionIds: [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }
  await writeFile(join(home, 'storages/workspace.json'), JSON.stringify({
    unit: { name: 'workspace', version: 2 }, global: { initialized: true, defaultWorkspaceId: 'w', workspaceIds: ['w'] }, tables: { workspaces: { w: record } }
  }))
  const opened = []
  const { settingsService } = await import('../harness/fig-skin/settings.js')
  const { verifiedDsh } = await import('../harness/dsh-versions.ts')
  const version = async () => verifiedDsh[0]
  const settings = settingsService({ home, startup: tmpdir(), open: async path => { opened.push(path) }, version })
  const { dsh, ...info } = await settings.info()
  assert.deepEqual(info, { startup: tmpdir(), defaultWorkspace: workspace, dshHome: home, defaultWorkspaceFollows: true, nodeVersion: process.version })
  assert.equal(dsh.latest, undefined, 'no npm latest noted yet')
  await mkdir(join(home, 'fig'))
  await writeFile(join(home, 'fig/dsh-latest.json'), JSON.stringify({ latest: '9.9.9-rc.1' }))
  assert.deepEqual((({ latest, latestVerified }) => ({ latest, latestVerified }))((await settings.info()).dsh), { latest: '9.9.9-rc.1', latestVerified: false })
  for (const kind of ['startup', 'defaultWorkspace', 'dshHome']) await settings.open(kind)
  assert.deepEqual(opened, [tmpdir(), workspace, home])
  await assert.rejects(settings.open('/tmp'))
  await assert.rejects(settings.open(undefined))
  // The registry is read only on a release Fig verified, as the native default-workspace change does.
  const unverified = settingsService({ home, startup: tmpdir(), open: async () => {}, version: async () => '9.0.0' })
  assert.equal((await unverified.info()).defaultWorkspace, undefined)
  const empty = settingsService({ home: workspace, startup: tmpdir(), open: async () => {}, version })
  assert.equal((await empty.info()).defaultWorkspace, undefined)
  await assert.rejects(empty.open('defaultWorkspace'))
  // The extra skill folder shows and opens only when one is set.
  await assert.rejects(settings.open('skillDirectory'))
  const skills = settingsService({ home, startup: tmpdir(), skillDirectory: workspace, open: async path => { opened.push(path) }, version })
  assert.equal((await skills.info()).skillDirectory, workspace)
  await skills.open('skillDirectory')
  assert.equal(opened.at(-1), workspace)
})

test('the first-use workspace is claimed under the startup directory, and only for a start by Fig', async () => {
  const { claimDefaultWorkspace } = await import('../harness/fig-skin/index.js')
  const asked = []
  const registry = { initializeDefault: async resolve => { asked.push(await resolve()); return { id: 'w' } } }
  assert.deepEqual(await claimDefaultWorkspace(registry, '/Users/x/Fig'), { id: 'w' })
  assert.deepEqual(asked, ['/Users/x/Fig'], 'the startup directory itself (user 2026-12-14)')
  assert.equal(await claimDefaultWorkspace(registry, undefined), undefined, 'no startup directory, nothing claimed')
  assert.equal(await claimDefaultWorkspace({}, '/Users/x/Fig'), undefined, 'a DSH without the method')
  assert.equal(asked.length, 1)
  const warnings = []
  assert.equal(await claimDefaultWorkspace({ initializeDefault: async () => { throw new Error('EACCES') } }, '/Users/x/Fig', { warn: line => warnings.push(line) }), undefined)
  assert.match(warnings[0], /EACCES/)
})

test('figEditionSource: the desktop provider wraps the Electron bridge and refuses unknown actions', async () => {
  const { desktopEditionSource, desktopEditionActions } = await import('../harness/shell-bridge/client-edition-source.js')
  const { editionCapabilities } = await import('../harness/fig-skin/client-edition-source.js')
  assert.equal(desktopEditionSource(undefined), undefined, 'no bridge: no desktop provider')
  const calls = [], listeners = new Set()
  const bridge = {
    read: async () => ({ edition: 'team', available: true, name: 'A' }),
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
    action: async action => { calls.push(action) }
  }
  const source = desktopEditionSource(bridge)
  assert.ok(Object.isFrozen(source))
  assert.equal(source.version, 1)
  assert.deepEqual(source.actions, desktopEditionActions)
  assert.deepEqual(await source.read(), { edition: 'team', available: true, name: 'A' })
  const seen = []
  const stop = source.subscribe(state => seen.push(state))
  for (const listener of listeners) listener({ allowPersonal: false })
  stop()
  assert.deepEqual(seen, [{ allowPersonal: false }])
  assert.equal(listeners.size, 0, 'unsubscribing reaches the bridge')
  await source.action('removeDevice')
  await assert.rejects(source.action('authorize'))
  assert.deepEqual(calls, ['removeDevice'])
  assert.deepEqual(editionCapabilities(source), { switchEdition: true, signIn: true, signOut: true, removeDevice: true, devPlugins: true })
})

test('figEditionSource: the account menu offers only what a source carries out', async () => {
  const { editionCapabilities } = await import('../harness/fig-skin/client-edition-source.js')
  // A cloud provider: sign-out through the gateway, no edition switch, no device.
  assert.deepEqual(editionCapabilities({ actions: ['signOut'] }), { switchEdition: false, signIn: false, signOut: true, removeDevice: false, devPlugins: false })
  assert.deepEqual(editionCapabilities({ actions: ['team'] }), { switchEdition: false, signIn: true, signOut: false, removeDevice: false, devPlugins: false })
  assert.deepEqual(editionCapabilities(undefined), { switchEdition: false, signIn: false, signOut: false, removeDevice: false, devPlugins: false })
  assert.deepEqual(editionCapabilities({ actions: 'signOut' }), { switchEdition: false, signIn: false, signOut: false, removeDevice: false, devPlugins: false })
  // The 开发版插件 switch needs both of its actions (desktop only, NOTICE 2026-12-13).
  assert.equal(editionCapabilities({ actions: ['devPluginsOn'] }).devPlugins, false)
})
