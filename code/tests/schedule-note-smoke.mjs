import assert from 'node:assert/strict'
import { join } from 'node:path'
import { cleanUp, isolatedProfile, launchFig } from '../scripts/isolated-fig.mjs'
import { evidenceDir, openWorkbench, writeResult } from './helpers/fig-smoke.mjs'

// The 自动化任务 page carries Fig's line on when tasks run (fig-skin client-schedule-note.js), right under the
// heading, in the page's language, once, and gone with the page.
const evidence = await evidenceDir('schedule-note')
const { profile, env } = await isolatedProfile('schedule-note')
const text = {
  zh: 'Fig 未运行时不执行，重启后只补最近一次；投递记录只表示已投递，不表示执行成功。',
  en: 'Tasks run only while Fig is running; after a restart, only the most recent missed run is sent. A delivery record means the prompt was delivered, not that it succeeded.'
}
let app, page, passed = false
const checks = [], errors = []
async function toEnglish() {
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('fig-settings').click())
  await page.getByRole('button', { name: '通用设置', exact: true }).click()
  await page.locator('button[aria-haspopup="menu"]', { hasText: '中文' }).first().click()
  await page.getByRole('menu').last().getByRole('menuitem', { name: 'English', exact: true }).click()
  await page.locator('[data-shortcut-modal="settings"]').getByRole('button', { name: 'Close', exact: true }).click()
}
async function check(lang) {
  const tasks = page.locator('[data-testid="task-manager-page"]')
  await tasks.waitFor()
  const note = tasks.locator('[data-fig-schedule-note]')
  await page.waitForFunction(expected => document.querySelector('[data-fig-schedule-note]')?.textContent === expected, text[lang])
  assert.equal(await note.count(), 1)
  const placed = await note.evaluate(node => ({
    afterHeading: node.previousElementSibling?.className.includes('_pageHeading') ?? false,
    color: getComputedStyle(node).color, fontSize: getComputedStyle(node).fontSize,
    overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth)
  }))
  assert.ok(placed.afterHeading, 'note must follow the page heading')
  assert.equal(placed.fontSize, '13px'); assert.equal(placed.overflow, 0)
  await page.screenshot({ path: join(evidence, `${lang}.png`) })
  checks.push({ lang, ...placed })
}
try {
  app = await launchFig(env)
  page = await openWorkbench(app)
  page.on('pageerror', error => errors.push(error.message))
  await page.locator('[data-slot="sidebar"]').getByText('自动化任务', { exact: true }).first().click()
  await check('zh')
  await toEnglish()
  await check('en')
  await page.locator('[data-slot="sidebar"]').getByText('Plugins', { exact: true }).first().click()
  await page.locator('[data-testid="task-manager-page"]').waitFor({ state: 'detached' })
  assert.equal(await page.locator('[data-fig-schedule-note]').count(), 0, 'note leaves with the page')
  checks.push('note removed when leaving the page')
  assert.deepEqual(errors, [])
  passed = true
  await writeResult(evidence, { status: 'pass', checks, errors })
  console.log('PASS', evidence)
} catch (error) {
  await page?.screenshot({ path: join(evidence, 'failure.png') })
  throw error
} finally {
  await app?.close()
  await cleanUp(profile, passed)
}
