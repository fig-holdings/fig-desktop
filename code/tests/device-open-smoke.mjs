import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedProfile, launchFig, workbenchPage, cleanUp, closeFig, until } from '../scripts/isolated-fig.mjs'
import { fakeSshExecutable, hostRecord } from './helpers/devices.mjs'

// Multi-device sessions plan, phase 4, with two real isolated Figs: B plays the other Mac and runs a Session with the
// deterministic offline model (tests/fixtures/activity-probe.mjs); A reaches B's background DSH through a stand-in ssh
// client (FIG_DESKTOP_SSH, development only). In A: the Session opens in place, B's page shows only the conversation,
// a message typed there runs on B, the device mark opens A's device menu, a Session row of A's returns to A's own
// conversation area, B quitting shows 已离线 with 重新连接, and a device with an older Fig shows the update notice.
if (process.platform !== 'darwin') { console.log('SKIP: devices are macOS only'); process.exit(0) }
const directory = dirname(fileURLToPath(import.meta.url))
const evidence = process.argv.find(arg => arg.startsWith('--evidence='))?.slice(11)
const shot = async (page, name) => { if (evidence) await page.screenshot({ path: join(evidence, name + '.png') }) }
/** Switches a Fig page's own theme through its account menu (主题外观), as the user would. */
async function setTheme(page, theme) {
  await page.locator('[data-slot="sidebar"]').first().locator('[data-slot="settings.launcher"] button[data-signed-out]').click()
  await page.getByRole('menuitem', { name: '主题外观', exact: true }).hover()
  await page.getByRole('menuitemradio', { name: theme === 'dark' ? '深色' : '浅色', exact: true }).click()
  await page.keyboard.press('Escape')
}
/** Whether a page is drawn in the dark theme: the color-scheme DSH's theme runtime sets on the document. */
const panelDark = target => target.locator('html').first().evaluate(node => getComputedStyle(node).colorScheme.includes('dark'))

const remote = await isolatedProfile('device-open-remote')
const local = await isolatedProfile('device-open-local')
const probes = [['handoff-probe', 'handoff-probe.mjs'], ['activity-probe', 'activity-probe.mjs']]
await writeFile(join(remote.dshHome, 'profiles/web/cordis.patch.yml'), JSON.stringify([{ id: 'workspace-controller', config: { documentsDirectory: remote.documents } },
  { insert: probes.map(([id, file]) => ({ id, name: join(directory, 'fixtures', file) })) }]))
let older, passed = false, remoteApp, localApp
try {
  // An older Fig: its bridge lists a Session but has no single-Session page mode (no `embed`).
  const capability = randomBytes(32).toString('hex')
  older = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/?token=old') { res.writeHead(303, { location: '/' }); res.end(); return }
    req.resume()
    if (req.url !== '/fig-desktop/sessions' || req.headers['x-fig-attention'] !== capability) { res.writeHead(403); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ schema: 1, workspaces: [], sessions: [{ id: 'old-session', title: '旧版上的会话', updatedAt: Date.now(), running: false }] }))
  })
  await new Promise(resolve => older.listen(0, '127.0.0.1', resolve))

  remoteApp = await launchFig(remote.env)
  const remotePage = await workbenchPage(remoteApp, 240_000)
  const rpc = (prefix, endpoint, payload = {}) => remotePage.evaluate(async ({ prefix, endpoint, payload }) => {
    const answer = await (await fetch(prefix + '/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).json()
    if (!answer.ok) throw new Error(JSON.stringify(answer)); return answer.value
  }, { prefix, endpoint, payload })
  const made = await rpc('/handoff-probe', 'parent', { workspacePath: remote.documents, preset: 'workspace-write', title: '远端会话甲', route: { provider: 'synthetic-activity', model: 'offline' } })
  await rpc('/handoff-probe', 'followup', { id: made.id, text: '在 B 上开始' })
  await setTheme(remotePage, 'dark')
  await until(() => panelDark(remotePage), { timeout: 10_000 })
  await until(async () => !(await rpc('/handoff-probe', 'state', { id: made.id })).running, { timeout: 20_000 })

  // A's view of the two other Macs.
  const homes = { air: join(local.profile, 'fake-air'), old: join(local.profile, 'fake-old') }
  await mkdir(join(homes.air, 'Library/Application Support/Fig Desktop'), { recursive: true })
  await writeFile(join(homes.air, 'Library/Application Support/Fig Desktop/dsh-home'), remote.dshHome)
  await mkdir(join(homes.old, '.fig/fig/host'), { recursive: true })
  await writeFile(join(homes.old, '.fig/fig/host/dsh.json'), JSON.stringify(hostRecord(`http://127.0.0.1:${older.address().port}/?token=old`,
    { attention: { capability, generation: 'old' } })))
  await mkdir(join(local.profile, 'bin'))
  const ssh = await fakeSshExecutable(join(local.profile, 'bin'), homes)
  await writeFile(join(local.profile, 'devices.json'), JSON.stringify({ schema: 1, devices: [{ id: 'd-air', name: 'Air', host: 'air' }, { id: 'd-old', name: 'Old', host: 'old' }] }))
  localApp = await launchFig({ ...local.env, FIG_DESKTOP_SSH: ssh })
  const page = await workbenchPage(localApp, 240_000)

  const row = page.locator(`[data-fig-device-session="${made.id}"]`)
  await row.waitFor({ timeout: 60_000 })
  await row.click()
  const frameElement = page.locator('[data-fig-remote-frame="d-air"]')
  await frameElement.waitFor({ timeout: 30_000 })
  const frame = page.frameLocator('[data-fig-remote-frame="d-air"]')
  await frame.locator(`[data-conversation-session="${made.id}"]`).waitFor({ timeout: 60_000 })
  await frame.getByText('在 B 上开始').first().waitFor({ timeout: 30_000 })
  assert.equal(await frame.locator('[class*="_frame"]>[class*="_sidebarCol"]').isVisible(), false, 'B\'s sidebar is hidden in place')
  const panel = await page.locator('[class*="_frame"] [class*="_mainPanel"]').first().boundingBox(), framed = await frameElement.boundingBox()
  assert.ok(panel && framed && Math.abs(panel.x - framed.x) < 2 && Math.abs(panel.width - framed.width) < 2, 'the Session fills A\'s conversation area')
  assert.equal(await row.getAttribute('aria-current'), 'true')
  assert.equal(await frame.locator('[data-conversation-header-leading]').isVisible(), false, 'no sidebar toggle in place')
  assert.equal(await frame.getByRole('button', { name: '展开左侧栏' }).isVisible(), false, 'no floating sidebar toggle in place')
  console.log('PASS 原位打开: B\'s Session shows in A\'s conversation area, conversation only')
  // B is set to dark, A is light: the Session in place follows A, and B's own page (its Host setting) stays dark.
  await until(async () => !(await panelDark(frame)), { timeout: 10_000 })
  assert.equal(await panelDark(remotePage), true, 'B keeps its own theme')
  await frameElement.evaluate(node => { node.dataset.loads = '0'; node.addEventListener('load', () => { node.dataset.loads = String(Number(node.dataset.loads) + 1) }) })
  await setTheme(page, 'dark')
  await until(() => panelDark(frame), { timeout: 10_000 })
  assert.equal(await frameElement.getAttribute('data-loads'), '0', 'the frame followed without reloading')
  await shot(page, 'device-open-dark')
  await setTheme(page, 'light')
  await until(async () => !(await panelDark(frame)), { timeout: 10_000 })
  assert.equal(await panelDark(remotePage), true, 'B still keeps its own theme')
  console.log('PASS the Session in place follows this Mac\'s theme, live, and leaves B\'s own setting')
  await shot(page, 'device-open-in-place')

  // A wide window: B's page does not fold its own sidebar there, and its own top-left controls (product title, back and
  // forward, sidebar toggle) must not show over the conversation header in place.
  const size = await localApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getSize())
  // The screen may grant less than 1700 (a 13-inch Mac), so the check follows the window's actual width: once the page
  // has it, neither A nor B folds its sidebar, and the frame takes the width right of A's sidebar.
  await localApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1700, 950))
  const wide = async () => {
    const [content] = await localApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getContentSize())
    const inner = await page.evaluate(() => innerWidth)
    const box = await frameElement.boundingBox()
    const folded = await page.locator('[data-sidebar-collapsed]').count(), remoteFolded = await frame.locator('[data-sidebar-collapsed]').count()
    return { content, inner, left: box?.x ?? 0, framed: box?.width ?? 0, folded, remoteFolded }
  }
  await until(async () => { const now = await wide(); return now.inner === now.content && !now.folded && !now.remoteFolded && now.left > 0 && now.framed > now.inner - now.left - 80 },
    { timeout: 10_000 }).catch(async error => { console.log('wide', await wide()); throw error })
  await page.waitForTimeout(500)
  await shot(page, 'device-open-wide')
  assert.equal(await frame.locator('[data-fig-product-title], [data-fig-page-navigation], [data-fig-rail-toggle]').evaluateAll(nodes => nodes.filter(node => node.getBoundingClientRect().width > 0).length), 0,
    'B\'s own top-left controls are hidden in place')
  // A narrow window folds A's sidebar: A's own top-left controls then float over the frame's header row. The frame's
  // header starts after them, and its controls get no-drag holes in A's window drag strip (a drag region takes clicks
  // at the system level, before they reach the frame, so a synthetic click cannot show it; the holes are checked instead).
  await localApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(820, 700))
  await page.locator('[data-sidebar-collapsed]').first().waitFor({ timeout: 15_000 })
  const layout = async () => {
    const at = await frameElement.boundingBox()
    const controls = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll('[data-fig-product-title], [data-fig-page-navigation], [data-fig-rail-toggle]')]
      .map(node => node.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0 && box.top < 60).map(box => box.right)))
    const start = await frame.locator('[data-slot="conversation.header"]').first().evaluate(root => Math.min(...[...root.querySelectorAll('*')]
      .filter(node => !node.children.length && (node.textContent?.trim() || node.tagName === 'svg' || node.tagName === 'IMG'))
      .map(node => node.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0 && box.top < 60).map(box => box.left)))
    return { frameLeft: at.x, controls, start: at.x + start }
  }
  await until(async () => { const now = await layout(); return now.controls > now.frameLeft && now.start >= now.controls }, { timeout: 10_000 }).catch(async error => { console.log('layout', await layout()); throw error })
  const covered = await page.evaluate(() => [...document.querySelectorAll('[data-fig-product-title], [data-fig-rail-toggle]')].filter(node => node.getBoundingClientRect().width > 0)
    .every(node => { const box = node.getBoundingClientRect(); const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); return hit === node || node.contains(hit) }))
  assert.ok(covered, 'A\'s own top-left controls stay above the frame')
  const mark = await frame.locator('[data-fig-embed-device]').boundingBox()
  await until(async () => (await page.locator('.fig-remote-hole').evaluateAll((holes, box) => holes.some(hole => {
    const r = hole.getBoundingClientRect()
    return getComputedStyle(hole).getPropertyValue('-webkit-app-region') === 'no-drag' && r.left <= box.x + 1 && r.top <= box.y + 1 && r.right >= box.x + box.width - 1 && r.bottom >= box.y + box.height - 1
  }), mark)), { timeout: 10_000 })
  await shot(page, 'device-open-narrow')
  await localApp.evaluate(({ BrowserWindow }, [width, height]) => BrowserWindow.getAllWindows()[0].setSize(width, height), size)
  console.log('PASS wide and narrow windows: no stray controls over the header in place, it starts after A\'s own, and its controls are outside the drag strip')

  // Typing there runs on B.
  const input = frame.locator('[data-slot="conversation.composer"] [contenteditable="true"], [data-slot="conversation.composer"] textarea').first()
  await input.click()
  await input.pressSequentially('从 A 继续')
  await input.press('Enter')
  await frame.getByText('从 A 继续').first().waitFor({ timeout: 30_000 })
  await frame.getByText('SYNTHETIC-RESULT').nth(1).waitFor({ timeout: 30_000 })
  await until(async () => !(await rpc('/handoff-probe', 'state', { id: made.id })).running, { timeout: 30_000 })
  console.log('PASS a message typed in place reaches B\'s Session')

  // The device mark opens A's menu.
  await frame.locator('[data-fig-embed-device]').click()
  const menu = page.locator('[data-fig-device-menu="d-air"]')
  await menu.waitFor({ timeout: 10_000 })
  assert.match(await menu.innerText(), /Air[\s\S]*已连接[\s\S]*重新连接[\s\S]*管理设备/)
  await shot(page, 'device-open-menu')
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'detached' })
  await frame.locator('[data-fig-embed-device]').click()
  await menu.getByRole('menuitem', { name: '管理设备' }).click()
  await page.locator('[data-fig-devices-settings]').waitFor({ timeout: 10_000 })
  await page.keyboard.press('Escape')
  await page.locator('[data-shortcut-modal="settings"]').waitFor({ state: 'hidden', timeout: 10_000 })
  console.log('PASS the device mark opens the device menu; 管理设备 opens 设置 › 设备')

  // New Session in A's sidebar returns to A's own conversation area.
  await page.locator('[data-slot="sidebar.session.action"] button').first().click()
  await page.locator('.fig-remote').waitFor({ state: 'detached', timeout: 10_000 })
  console.log('PASS New Session returns to this Mac')

  // An older Fig: the update notice.
  await page.locator('[data-fig-device-session="old-session"]').click()
  await page.locator('.fig-remote-notice', { hasText: 'Old 上的 Fig 版本较旧' }).waitFor({ timeout: 30_000 })
  console.log('PASS an older Fig shows the update notice')

  // B quits: 已离线 with 重新连接.
  await row.click()
  await frame.locator(`[data-conversation-session="${made.id}"]`).waitFor({ timeout: 60_000 })
  await closeFig(remoteApp); remoteApp = undefined
  await page.locator('.fig-remote-notice', { hasText: 'Air 已离线' }).waitFor({ timeout: 90_000 })
  await page.locator('.fig-remote-notice').getByRole('button', { name: '重新连接' }).waitFor()
  await shot(page, 'device-open-offline')
  console.log('PASS B quitting shows 已离线 with 重新连接')
  await closeFig(localApp); localApp = undefined
  passed = true
} finally {
  older?.close()
  if (localApp) await closeFig(localApp).catch(() => {})
  if (remoteApp) await closeFig(remoteApp).catch(() => {})
  await cleanUp(local.profile, passed)
  await cleanUp(remote.profile, passed)
}
