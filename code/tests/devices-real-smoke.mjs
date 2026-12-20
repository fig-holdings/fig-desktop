import assert from 'node:assert/strict'
import { isolatedProfile, launchFig, workbenchPage, cleanUp, closeFig } from '../scripts/isolated-fig.mjs'
import { openSettings } from './helpers/devices.mjs'

// Multi-device sessions plan, phase 2, between real Macs: an isolated Fig here adds the SSH host given with
// --host=<name> under 设置 › 设备 and waits until it reads 已连接. The other Mac must run Fig 0.1.137 or later
// (its background DSH record and dsh-home pointer) and accept key sign-in from this Mac.
//
// The other end is the user's everyday Fig on another Mac, with their real Sessions. So:
// - each run needs the user's consent for that run, and says so with --i-have-consent; it is not an npm script and is
//   not part of any verification batch;
// - it is read only: it reads that Fig's DSH record and Session list and opens a Session in place (--open), but never
//   types into it, sends a message, changes a setting or starts or stops anything there;
// - it puts the other Mac back as it was: the ssh forward and the page opened in place end with this isolated Fig;
//   if Fig there was quit or reopened for --watch, it is left running as it was before the run.
// --open and --watch=<seconds> exclude each other (--open leaves the settings dialog closed, --watch reads its rows).
const host = process.argv.find(arg => arg.startsWith('--host='))?.slice(7)
const usage = 'usage: node tests/devices-real-smoke.mjs --host=<ssh host> --i-have-consent [--open | --watch=<seconds>] [--evidence=<folder>]'
if (!process.argv.includes('--i-have-consent')) {
  console.error('This smoke connects to the Fig the user runs every day on another Mac. Ask the user for this run, then pass --i-have-consent.\n' + usage)
  process.exit(2)
}
assert.ok(host, usage)
const open = process.argv.includes('--open')
const watch = Number(process.argv.find(arg => arg.startsWith('--watch='))?.slice(8) ?? 0)
if (open && watch) { console.error('--open and --watch exclude each other: --open closes 设置, whose device row --watch reads.\n' + usage); process.exit(2) }

const state = await isolatedProfile('devices-real')
/** Closes 设置 after adding the device, so the sidebar is in view. */
async function settingsDone(page) {
  const modal = page.locator('[data-shortcut-modal="settings"]')
  for (let i = 0; i < 5 && await modal.isVisible(); i++) { await page.keyboard.press('Escape'); await page.waitForTimeout(300) }
}
let passed = false
try {
  const app = await launchFig(state.env)
  const page = await workbenchPage(app, 240_000)
  await openSettings(page, '设备')
  const section = page.locator('[data-fig-devices-settings]')
  await section.getByLabel('SSH 主机', { exact: true }).fill(host)
  await section.getByRole('button', { name: '添加', exact: true }).click()
  const row = section.locator(`[data-fig-device="${host}"]`)
  const begun = Date.now()
  await row.locator('[data-fig-device-status="online"], [data-fig-device-status="error"], [data-fig-device-status="offline"]').first().waitFor({ timeout: 60_000 })
  const status = await row.locator('[data-fig-device-status]').getAttribute('data-fig-device-status')
  const text = await row.innerText()
  console.log(`${host}: ${status} after ${Date.now() - begun} ms — ${text.replace(/\s+/g, ' ')}`)
  assert.equal(status, 'online', text)
  console.log(`PASS ${host} connected through SSH`)
  // --open (phase 3-4): the other Mac's Sessions appear in the sidebar; the newest opens in place, read only (nothing is
  // typed into the user's real Session); its device mark opens this page's device menu. --evidence=<folder> keeps screenshots.
  const evidence = process.argv.find(arg => arg.startsWith('--evidence='))?.slice(11)
  if (open) {
    await settingsDone(page)
    const first = page.locator('[data-fig-device-session]').first()
    await first.waitFor({ timeout: 60_000 })
    const listed = await page.locator('[data-fig-device-session]').count()
    const joined = await page.locator('[class*="_groupSection"] [data-fig-device-session]').count()
    console.log(`${host}: ${listed} Sessions listed, ${joined} inside this Mac's Workspace groups`)
    if (evidence) await page.screenshot({ path: evidence + '/real-sidebar.png' })
    await first.click()
    const frame = page.frameLocator('[data-fig-remote-frame]')
    const begunOpen = Date.now()
    await frame.locator('[data-conversation-session]').first().waitFor({ timeout: 60_000 })
    await frame.locator('[data-fig-embed-device]').waitFor({ timeout: 30_000 })
    console.log(`PASS opened in place in ${Date.now() - begunOpen} ms`)
    await page.waitForTimeout(1500)
    if (evidence) await page.screenshot({ path: evidence + '/real-in-place.png' })
    await frame.locator('[data-fig-embed-device]').click()
    const menu = page.locator('[data-fig-device-menu]')
    await menu.waitFor({ timeout: 10_000 })
    assert.match(await menu.innerText(), /已连接[\s\S]*重新连接[\s\S]*管理设备/)
    if (evidence) await page.screenshot({ path: evidence + '/real-menu.png' })
    await page.keyboard.press('Escape')
    console.log('PASS device menu')
  }
  // --watch=<seconds>: log each status change meanwhile (quit and reopen Fig on the other Mac by hand to see it follow).
  let last = status
  for (const end = Date.now() + watch * 1000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 500))) {
    const now = await row.locator('[data-fig-device-status]').getAttribute('data-fig-device-status')
    if (now !== last) { console.log(`${new Date().toISOString()} ${host}: ${now} — ${(await row.innerText()).replace(/\s+/g, ' ')}`); last = now }
  }
  await closeFig(app)
  passed = true
} finally {
  await cleanUp(state.profile, passed)
}
