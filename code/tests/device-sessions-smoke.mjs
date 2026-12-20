import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedProfile, launchFig, workbenchPage, cleanUp, closeFig, until } from '../scripts/isolated-fig.mjs'
import { fakeSshExecutable, hostRecord } from './helpers/devices.mjs'

// Multi-device sessions plan, phase 3, in a real isolated Fig: two "other Macs" reached through a stand-in ssh client
// (FIG_DESKTOP_SSH, development only). "Air" runs a DSH whose bridge lists Sessions: one of a Workspace at the same path
// as this Fig's first-use Workspace, one of a folder this Mac lacks, one in no Workspace. "Old" answers like an older
// Fig without the route. The sidebar shows Air's first Session inside the shared Workspace's group, the rest under the
// device below the list, Old as 版本不同; when Air's DSH goes away its Sessions show their last activity.
if (process.platform !== 'darwin') { console.log('SKIP: devices are macOS only'); process.exit(0) }
const evidence = process.argv.find(arg => arg.startsWith('--evidence='))?.slice(11)

const state = await isolatedProfile('device-sessions')
const servers = []
/** A DSH stand-in on loopback: its launch URL redirects; the desktop bridge answers `sessions` when given one. */
async function standIn(sessions) {
  const capability = randomBytes(32).toString('hex'), generation = 'smoke'
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/?token=smoke') { res.writeHead(303, { location: '/' }); res.end(); return }
    const ok = req.method === 'POST' && req.url === '/fig-desktop/sessions' && req.headers['x-fig-attention'] === capability
      && req.headers.host === `127.0.0.1:${req.socket.localPort}`
    req.resume()
    if (!ok || !sessions) { res.writeHead(ok ? 404 : 403); res.end(); return }
    void Promise.resolve(typeof sessions === 'function' ? sessions() : sessions).then(value => {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  servers.push(server)
  const url = `http://127.0.0.1:${server.address().port}/?token=smoke`
  return { server, record: hostRecord(url, { attention: { capability, generation } }) }
}
const now = Date.now()
// DSH registers the resolved path (/private/var/…), so Air's shared Workspace is that one, read once Fig has made it.
const air = await standIn(async () => ({ schema: 1, workspaces: [{ id: 'R1', path: await realpath(state.workspace).catch(() => state.workspace) }, { id: 'R2', path: '/Users/elsewhere/notes' }], sessions: [
  { id: 'far-shared', title: '远端会话甲', workspaceId: 'R1', updatedAt: now - 60_000, running: true },
  // Seven more in the shared Workspace: it shows five, as DSH shows a Workspace's own, and the rest behind 展开.
  ...Array.from({ length: 7 }, (_, index) => ({ id: `far-more-${index + 1}`, title: `远端旧会话 ${index + 1}`, workspaceId: 'R1', updatedAt: now - 120_000 * (index + 1), running: false })),
  { id: 'far-notes', title: '远端笔记', workspaceId: 'R2', updatedAt: now - 3_600_000, running: false },
  { id: 'far-loose', title: '无归属会话', updatedAt: now - 7_200_000, running: false }] }))
const old = await standIn(undefined)
let passed = false
try {
  const homes = {}
  for (const [host, dsh] of [['air', air], ['old', old]]) {
    const home = join(state.profile, 'fake-' + host)
    await mkdir(join(home, '.fig/fig/host'), { recursive: true })
    await writeFile(join(home, '.fig/fig/host/dsh.json'), JSON.stringify(dsh.record))
    homes[host] = home
  }
  await mkdir(join(state.profile, 'bin'))
  const ssh = await fakeSshExecutable(join(state.profile, 'bin'), homes)
  await writeFile(join(state.profile, 'devices.json'), JSON.stringify({ schema: 1, devices: [{ id: 'd-air', name: 'Air', host: 'air' }, { id: 'd-old', name: 'Old', host: 'old' }] }))
  const app = await launchFig({ ...state.env, FIG_DESKTOP_SSH: ssh })
  const page = await workbenchPage(app, 240_000)

  // The first-use Workspace starts folded; Sessions from other devices show only in an unfolded group, as its own do.
  const workspaceRow = page.locator('[data-slot="sidebar.workspaces"] [data-row-key^="workspace:"]').first()
  await workspaceRow.waitFor({ timeout: 60_000 })
  if (await workspaceRow.getAttribute('aria-expanded') === 'false') await workspaceRow.click()
  const shared = page.locator('[class*="_groupSection"] [data-fig-device-session="far-shared"]')
  await shared.waitFor({ timeout: 60_000 })
  const joined = await shared.evaluate(row => {
    const group = row.closest('[class*="_groupSection"]')
    return group?.querySelector(':scope [data-row-key^="workspace:"]') ? group.innerText : null
  })
  if (!joined && evidence) {
    await page.screenshot({ path: join(evidence, 'device-sessions-failed.png') })
    await writeFile(join(evidence, 'sidebar-failed.html'), await page.locator('[data-slot="sidebar.workspaces"]').evaluate(node => node.outerHTML))
  }
  assert.ok(joined, 'the shared Workspace\'s Session is inside a Workspace group')
  assert.equal((await shared.innerText()).trim().startsWith('远端会话甲'), true, 'no device tag on the row (its tooltip names the device)')
  assert.match(await shared.getAttribute('title'), /Air/)
  // Five of the eight show; 展开其余 3 个会话 shows the rest (three, fewer than five, so all), 收起 folds them again.
  const sharedGroup = page.locator('[class*="_groupSection"]').filter({ has: page.locator('[data-fig-device-session="far-shared"]') }).last()
  const remoteRows = sharedGroup.locator('[data-fig-device-session]')
  assert.equal(await remoteRows.count(), 5)
  await sharedGroup.getByRole('button', { name: '展开其余 3 个会话' }).click()
  await until(async () => await remoteRows.count() === 8, { timeout: 5_000 })
  await sharedGroup.locator('[data-fig-device-more]').filter({ hasText: '收起' }).click()
  await until(async () => await remoteRows.count() === 5, { timeout: 5_000 })
  console.log('PASS the shared Workspace shows five of the other Mac\'s Sessions, the rest behind 展开其余 N 个会话; rows carry no device tag')
  const rest = page.locator('.fig-device-rest')
  const air_ = rest.locator('[data-fig-device-block="d-air"]')
  await air_.waitFor()
  assert.match(await air_.innerText(), /Air[\s\S]*已连接[\s\S]*notes[\s\S]*远端笔记[\s\S]*未分组[\s\S]*无归属会话/)
  assert.match(await rest.locator('[data-fig-device-block="d-old"]').innerText(), /Old[\s\S]*版本不同/)
  assert.equal(await page.locator('[data-fig-device-session="far-shared"][data-online]').count(), 1)
  console.log('PASS 侧栏 joins the shared Workspace and groups the rest under the device; Old reads 版本不同')
  if (evidence) await page.screenshot({ path: join(evidence, 'device-sessions-online.png') })

  // Air's DSH goes away: the device reads 离线 and its Sessions stay with their last activity.
  await new Promise(resolve => air.server.close(resolve)); air.server.closeAllConnections?.()
  await page.locator('[data-fig-device-session="far-shared"]:not([data-online])').waitFor({ timeout: 60_000 })
  assert.match(await air_.innerText(), /离线[\s\S]*最后活动/)
  console.log('PASS 离线 keeps the Sessions with their last activity')
  if (evidence) await page.screenshot({ path: join(evidence, 'device-sessions-offline.png') })
  await closeFig(app)
  passed = true
} finally {
  for (const server of servers) server.close()
  await cleanUp(state.profile, passed)
}
