import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanUp, isolatedProfile, launchFig, until, workbenchPage } from '../scripts/isolated-fig.mjs'
import { openSettings } from './helpers/devices.mjs'
const code = fileURLToPath(new URL('..', import.meta.url))

// 设置 › 设备 follows project-navigation: on by default, gone when the plugin is switched off on the Plugins page,
// back when it is switched on again. Isolated Profile; no model calls; needs a build.
const title = JSON.parse(await readFile(join(code, 'harness/project-navigation/locale/zh.json'), 'utf8')).meta.title
const { profile, dshHome, env } = await isolatedProfile('devices-toggle')
const manifest = () => readFile(join(dshHome, 'profiles/web/package.json'), 'utf8').then(JSON.parse)
let app, passed = false
async function open() {
  app = await launchFig(env)
  const page = await workbenchPage(app, 240_000)
  await page.locator('[data-lexical-editor="true"]').first().waitFor({ timeout: 120_000 })
  return page
}
async function settingsNav(page) {
  const modal = await openSettings(page)
  await modal.locator('nav button', { hasText: '通用设置' }).waitFor({ timeout: 20000 })
  // The Profile is read after the page starts: give 设备 time to register before reading the list.
  await page.waitForTimeout(3000)
  const names = (await modal.locator('nav button').allInnerTexts()).map(text => text.trim()).filter(Boolean)
  await page.keyboard.press('Escape')
  return names
}
async function toggle(page, want) {
  await page.getByRole('button', { name: '插件', exact: true }).first().click()
  await page.getByRole('tab', { name: '个人版插件', exact: true }).click()
  const sw = page.getByRole('switch', { name: `启用 ${title}` })
  await sw.waitFor({ timeout: 30000 })
  assert.equal(await sw.getAttribute('aria-checked'), want ? 'false' : 'true')
  await sw.click()
  await until(async () => (await manifest()).dsh.profile.bundles.includes('@local/dsh-project-navigation') === want, { timeout: 60000, message: 'bundle selection did not change' })
}
try {
  let page = await open()
  let nav = await settingsNav(page)
  assert.ok(nav.includes('设备'), 'on: ' + nav.join(' · '))
  console.log('PASS on: 设置 lists 设备 —', nav.join(' · '))
  await toggle(page, false)
  await app.close(); app = undefined
  page = await open()
  nav = await settingsNav(page)
  assert.ok(!nav.includes('设备'), 'off: ' + nav.join(' · '))
  assert.equal(await page.locator('[data-fig-nav-rail-host],[data-fig-nav-host]').count(), 0, 'project-navigation is off')
  console.log('PASS off: no 设备 —', nav.join(' · '))
  await toggle(page, true)
  await app.close(); app = undefined
  page = await open()
  nav = await settingsNav(page)
  assert.ok(nav.includes('设备'), 'on again: ' + nav.join(' · '))
  console.log('PASS on again: 设备 is back')
  passed = true
} finally {
  await app?.close().catch(() => {})
  await cleanUp(profile, passed)
}
