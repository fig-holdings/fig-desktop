// Exercise the real sandbox, not an unrestricted Git stand-in. The only removed tree is created below.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedProfile, launchFig, closeFig, cleanUp } from '../scripts/isolated-fig.mjs'
import { evidenceDir, insertProbes, openWorkbench, openSessionById, writeResult } from './helpers/fig-smoke.mjs'
import { initRepo } from './helpers/git-fixture.mjs'

const evidence = await evidenceDir('workbench-local')
const state = await isolatedProfile('workbench-local')
await insertProbes(state, ['handoff-probe'])
const repo = join(state.documents, 'search'), git = await initRepo(repo)
await writeFile(join(repo, 'search.test.js'), 'require("node:assert").ok(true)\n')
git('add', '.'); git('commit', '-qm', 'baseline')
const checks = [], forge = process.argv.includes('--forge')
if (forge) {
  const manifestPath = join(state.dshHome, 'profiles/web/package.json')
  const manifest = { name: 'dsh-profile-web', private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }
  manifest.dsh.profile.bundles.push('@deepseek-ai/dsh-experimental-forge-bundle')
  await writeFile(manifestPath, JSON.stringify(manifest))
}
let app, page, passed = false
const post = (route, data) => page.evaluate(async ([route, data]) => {
  const reply = await (await fetch('/' + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })).json()
  if (!reply.ok) throw new Error(JSON.stringify(reply.error))
  return reply.value
}, [route, data])
const probe = (key, data) => post('handoff-probe/' + key, data)
const wb = (key, data) => post('fig-development-workbench/' + key, data)
const bash = async (id, command) => (await probe('call', { id, name: 'bash', args: { command, description: 'Test isolated fixture' } })).result
const refresh = () => page.evaluate(() => window.dispatchEvent(new Event('focus')))
async function capture(name) {
  const metric = await page.locator('[data-fig-workbench]:visible').evaluate(el => {
    const b = el.getBoundingClientRect()
    return { width: innerWidth, overflow: document.documentElement.scrollWidth - innerWidth, left: b.left, right: b.right, extra: el.scrollWidth - el.clientWidth }
  })
  assert.ok(metric.left >= 0 && metric.right <= metric.width && !metric.overflow && metric.extra <= 1, JSON.stringify(metric))
  checks.push({ name, ...metric })
  await page.screenshot({ path: join(evidence, name + '.png') })
  const shell = await readFile(new URL('../app/main/window.css', import.meta.url), 'utf8')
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
  app = await launchFig(state.env); page = await openWorkbench(app); page.setDefaultTimeout(10000)
  await page.setViewportSize({ width: 1600, height: 960 })
  if (forge) { const services = await probe('forgeFixture', {}); assert.ok(services.forge, JSON.stringify(services)) }
  const { id } = await probe('parent', { workspacePath: repo, cwd: repo, preset: 'workspace-write', title: 'Search' })
  await probe('hold', { id }); await probe('followup', { id, text: 'Offline sample' }); await openSessionById(page, id); await probe('stop', { id })
  const panel = page.locator('[data-session-panel-toggle]:visible').first()
  const toggle = page.locator('[data-fig-workbench-worktrees-toggle]:visible')
  const expand = async () => {
    if (!await page.locator('[data-fig-workbench]:visible').count()) await panel.click()
    await toggle.waitFor()
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
    await page.locator('[data-fig-worktree]').first().waitFor()
  }
  await expand(); await page.locator('[data-fig-workbench-new-worktree]').click()
  await page.locator('[data-fig-action-branch]').fill('fig/local-search')
  assert.equal(await page.locator('[data-fig-action-from="base"]').count(), 0)
  const creating = page.waitForResponse(r => r.url().endsWith('/create-worktree'))
  await page.locator('[data-fig-action-send]').click()
  const reply = await (await creating).json(), child = reply.value?.sessionId
  assert.ok(child, JSON.stringify(reply))
  await page.locator(`[data-conversation-session="${child}"]`).waitFor()
  const tree = await realpath(join(repo, '.agents/worktrees/fig-local-search'))
  await probe('hold', { id: child }); await probe('followup', { id: child, text: 'Check search in this worktree' })
  await panel.waitFor(); await probe('stop', { id: child })
  const details = await probe('inspect', { id: child })
  assert.equal(details.cwd, tree); assert.equal(details.preset, 'workspace-write')
  assert.equal((await probe('inspect', { id })).cwd, await realpath(repo))
  const change = await bash(child, 'mkdir src && printf hello > src/a && git add -- src/a && git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgSign=false commit -qm feature')
  assert.equal(change.value?.exitCode, 0, JSON.stringify(change)); assert.equal(change.value.sandbox.mode, 'workspace-write')
  assert.equal(git('-C', tree, 'show', 'HEAD:src/a'), 'hello')
  const test = await bash(child, 'node --test'); assert.equal(test.value?.exitCode, 0, JSON.stringify(test))
  const check = page.locator('[data-fig-validation]')
  await refresh(); await expand(); await page.locator('[data-fig-validation="passed"]').waitFor(); await check.click()
  await capture('light-1600')
  await writeFile(join(tree, 'src/a'), 'world'); await page.locator('[data-fig-refresh-checks]').click()
  await page.locator('[data-fig-validation="stale"]').waitFor()
  await writeFile(join(tree, 'src/a'), 'hello'); await writeFile(join(tree, 'broken.test.js'), 'throw Error("fixture")\n')
  assert.equal((await bash(child, 'node --test')).value.exitCode, 1); await refresh()
  await page.locator('[data-fig-validation="failed"]').waitFor()
  await page.locator('[data-slot="sidebar"]').first().locator('[data-slot="settings.launcher"] button[data-signed-out]').click()
  await page.getByRole('menuitem', { name: '主题外观', exact: true }).hover()
  await page.getByRole('menuitemradio', { name: '深色', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 900 }); await page.locator('[data-sidebar-opener]').click(); await page.keyboard.press('Escape'); await page.waitForTimeout(500)
  await expand(); if (await check.getAttribute('aria-expanded') !== 'true') await check.click()
  await page.locator('[data-fig-check="failed"]').waitFor(); await capture('dark-390')
  await page.keyboard.press('Escape'); await page.setViewportSize({ width: 1600, height: 960 }); await page.waitForTimeout(450)
  await openSessionById(page, id); await expand()
  const resume = page.locator(`[data-fig-tree-session="${child}"]`)
  await resume.click(); await page.locator(`[data-conversation-session="${child}"]`).waitFor()
  await openSessionById(page, id)
  const { id: other } = await probe('parent', { workspacePath: repo, cwd: join(tree, 'src'), preset: 'workspace-write', title: 'Search tests' })
  await probe('archiveFixture', { id: child }); assert.ok(existsSync(tree))
  const inspect = async () => (await wb('worktrees', { session: id })).worktrees.find(entry => entry.path === tree)
  const blocked = await inspect(); assert.equal(blocked.removable.reason, 'open'); assert.deepEqual(blocked.users.map(user => user.id), [other])
  assert.equal((await wb('remove-worktree', { session: id, path: tree, token: blocked.token })).refused, 'worktree-open')
  await probe('archiveFixture', { id: other }); assert.equal((await inspect()).removable.reason, 'dirty')
  assert.equal(tree, join(await realpath(repo), '.agents/worktrees/fig-local-search'))
  const { unlink } = await import('node:fs/promises')
  await unlink(join(tree, 'broken.test.js'))
  const clean = await inspect(); assert.ok(clean.removable.ok, JSON.stringify(clean))
  await expand(); await page.locator('[data-fig-tree-refresh]').click(); await page.locator('[data-fig-worktree-remove]').click()
  const removing = page.waitForResponse(r => r.url().endsWith('/remove-worktree'))
  await page.locator('[data-fig-action-send]').click(); const removed = await (await removing).json()
  assert.equal(removed.value?.removed, true, JSON.stringify(removed))
  assert.equal(existsSync(tree), false); assert.equal(git('show', 'fig/local-search:src/a'), 'hello')
  await writeResult(evidence, { status: 'pass', checks, forge, noOrigin: true, sandbox: change.value.sandbox.mode, checksPassedStaleFailed: true, resume: true,
    thirdSessionBlocked: true, archiveRetained: true, dirtyBlocked: true, removedTreeKeptBranch: true })
  passed = true; console.log('PASS', evidence)
} catch (error) {
  await page?.screenshot({ path: join(evidence, 'failure.png') }).catch(() => {})
  throw error
} finally { try { if (app) await closeFig(app) } finally { await cleanUp(state.profile, passed) } }
