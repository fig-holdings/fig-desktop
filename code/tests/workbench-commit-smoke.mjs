// Offline Electron + real Session queue. Never dispatch to a model; the fixture commits the expected index itself.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedProfile, launchFig, closeFig, cleanUp } from '../scripts/isolated-fig.mjs'
import { evidenceDir, insertProbes, openWorkbench, openSessionById, writeResult } from './helpers/fig-smoke.mjs'
import { initRepo } from './helpers/git-fixture.mjs'

const evidence = await evidenceDir('workbench-commit')
const state = await isolatedProfile('workbench-commit')
await insertProbes(state, ['handoff-probe'])
let app, page, passed = false
const checks = []
const repo = join(state.documents, 'search')
const git = await initRepo(repo)
const write = text => writeFile(join(repo, 'search.js'), text)
const probe = (key, data) => page.evaluate(async ([key, data]) => (await (await fetch('/handoff-probe/' + key,
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })).json()).value, [key, data])
async function capture(name) {
  const shell = await readFile(new URL('../app/main/window.css', import.meta.url), 'utf8')
  const metrics = await page.evaluate(() => {
    const el = document.querySelector('[data-fig-commit-dialog] > div')
    const b = el?.getBoundingClientRect()
    return { width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth,
      fits: !b || b.top >= 0 && b.bottom <= innerHeight && b.left >= 0 && b.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1 }
  })
  assert.equal(metrics.overflow, 0); assert.ok(metrics.fits); checks.push({ name, ...metrics })
  await page.screenshot({ path: join(evidence, name + '.png') })
  await writeFile(join(evidence, name + '.html'), await page.evaluate(shell => {
    const clone = document.documentElement.cloneNode(true)
    clone.querySelectorAll('script,link,img').forEach(n => n.remove())
    const style = document.createElement('style')
    style.textContent = [...document.styleSheets, ...document.adoptedStyleSheets].flatMap(s => {
      try { return [...s.cssRules].map(r => r.cssText) } catch { return [] }
    }).join('\n') + '\n' + shell
    clone.querySelector('head').append(style)
    return '<!doctype html>' + clone.outerHTML
  }, shell))
}
try {
  await write('const query = text\n'); git('add', '.'); git('commit', '-qm', 'base'); git('switch', '-qc', 'feature/search')
  await write('const query = text.trim()\n'); git('add', 'search.js')
  await write('const query = text.trim()\nconst normalized = query.toLowerCase()\n')
  await writeFile(join(repo, 'todo.md'), 'not included\n')
  app = await launchFig(state.env); page = await openWorkbench(app); page.setDefaultTimeout(12000)
  await page.setViewportSize({ width: 1600, height: 950 })
  const { id } = await probe('parent', { workspacePath: repo, cwd: repo, preset: 'workspace-write', title: 'Local commit preview' })
  await probe('hold', { id }); await probe('followup', { id, text: 'Offline preview' })
  await openSessionById(page, id); await probe('stop', { id })
  const open = page.locator('[data-fig-workbench-commit]')
  const panel = page.locator('[data-session-panel-toggle]:visible').first()
  const dialog = page.locator('[data-fig-commit-dialog]')
  const patch = dialog.locator('[data-fig-commit-patch]')
  const submit = dialog.locator('[data-fig-commit-send]')
  const mode = key => dialog.locator(`[data-fig-commit-mode="${key}"]`)
  for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width: 1600, height: 950 })
    await page.locator('[data-slot="sidebar"]').first().locator('[data-slot="settings.launcher"] button[data-signed-out]').click()
    await page.getByRole('menuitem', { name: '主题外观', exact: true }).hover()
    await page.getByRole('menuitemradio', { name: theme === 'dark' ? '深色' : '浅色', exact: true }).click()
    if (!await page.locator('[data-fig-workbench="docked"]').isVisible()) await panel.click()
    await open.click(); await patch.waitFor()
    assert.equal(await mode('staged').getAttribute('aria-pressed'), 'true')
    assert.match(await patch.innerText(), /text.trim/); assert.doesNotMatch(await patch.innerText(), /normalized|todo.md/)
    await capture(`${theme}-1600`)
    await mode('unstaged').click(); await patch.waitFor(); assert.match(await patch.innerText(), /normalized/); assert.equal(await submit.count(), 0)
    await mode('files').click(); assert.equal(await dialog.locator('input:checked').count(), 0)
    await dialog.locator('[data-fig-commit-file="search.js"] input').check(); await patch.waitFor()
    assert.match(await patch.innerText(), /normalized/); assert.ok(await submit.isDisabled())
    await page.setViewportSize({ width: 390, height: 844 }); await page.waitForTimeout(450); await capture(`${theme}-390`)
    await dialog.locator('[data-fig-commit-partial] input').check(); assert.ok(await submit.isEnabled())
    await page.setViewportSize({ width: 1600, height: 950 }); await page.waitForTimeout(450)
    if (theme === 'light') {
      await write('const query = text.trim()\nconst normalized = query.toUpperCase()\n')
      await submit.click(); await dialog.getByRole('alert').waitFor(); assert.ok(await submit.isDisabled())
      assert.match(await dialog.getByRole('alert').innerText(), /变化/)
      await dialog.getByText('取消', { exact: true }).click()
    }
  }
  await mode('staged').click(); await patch.waitFor(); await submit.click(); await dialog.waitFor({ state: 'hidden' })
  await page.locator('[data-fig-commit-result="sent"]').waitFor()
  const held = JSON.stringify((await probe('held', { id })).entries)
  assert.match(held, /set -o pipefail/); assert.match(held, /--cached/); assert.doesNotMatch(held, /--literal-pathspecs add --/)
  git('commit', '-qm', 'approved fixture')
  assert.doesNotMatch(git('show', 'HEAD:search.js'), /normalized/); assert.match(git('diff'), /normalized/)
  await probe('stop', { id }); await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await page.locator('[data-fig-commit-result="matched"]').waitFor()
  await page.locator('[data-fig-workbench-worktrees-toggle]').click()
  await page.locator('[data-fig-preflight]').click()
  await page.locator('[data-fig-preflight-result]').getByText(/当前工作区有改动/).waitFor()
  await capture('verified-preflight')
  await open.click(); await mode('files').waitFor()
  assert.equal(await mode('files').getAttribute('aria-pressed'), 'true')
  assert.equal(await dialog.locator('input:checked').count(), 0)
  await dialog.locator('[data-fig-commit-file="todo.md"] input').check(); await patch.waitFor()
  assert.match(await patch.innerText(), /not included/); assert.ok(await submit.isEnabled())
  await dialog.getByText('取消', { exact: true }).click()
  await writeResult(evidence, { status: 'pass', checks, staleRefused: true, partialOptIn: true, indexPreservedUnstaged: true, verified: true })
  passed = true; console.log('PASS', evidence)
} catch (error) {
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {})
  throw error
} finally {
  try { if (app) await closeFig(app) } finally { await cleanUp(state.profile, passed) }
}
