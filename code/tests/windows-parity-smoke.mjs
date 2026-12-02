import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { dshLauncher, testedDsh } from './helpers/dsh-launcher.mjs'
import { evidenceDir, writeResult } from './helpers/fig-smoke.mjs'
import { until } from '../scripts/isolated-fig.mjs'

// Run the Windows bundle's actual page assets in Chromium on the build host. This is a renderer
// test, not execution of the Windows executable or of Windows caption/taskbar APIs.
const evidence = await evidenceDir('windows-parity')
const build = resolve(process.argv[2] ?? '../work/build-windows-pilot/main')
const home = await mkdtemp(join(tmpdir(), 'fig-win-parity-'))
const workspace = join(home, 'workspace')
await mkdir(workspace)
const fixture = join(home, 'test.patch.yml')
await writeFile(fixture, JSON.stringify([
  { id: 'workspace-controller', config: { documentsDirectory: workspace } },
  { insert: ['activity-probe', 'handoff-probe'].map(id => ({ id, name: fileURLToPath(new URL(`./fixtures/${id}.mjs`, import.meta.url)) })) }
]))
const patches = ['fig-skin', 'desktop-brand', 'composer', 'attention'].map(name => join(build, name, 'cordis.patch.yml'))
const entry = await dshLauncher(await testedDsh())
const child = spawn(process.execPath, [entry, 'web', ...[...patches, fixture].flatMap(path => ['--patch', path]),
  '--no-open', '--host', '127.0.0.1', '--port', '0'], { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'],
  env: { PATH: process.env.PATH, HOME: process.env.HOME, DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'agents'),
    DSH_TELEMETRY_DISABLED: '1', DEEPSEEK_API_KEY: 'synthetic-catalog-only', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1' } })
const exited = new Promise(done => child.once('close', done))
let stdout = '', stderr = '', browser, page
const errors = [], checks = []
child.stdout.on('data', chunk => { stdout += chunk })
child.stderr.on('data', chunk => { stderr += chunk })
try {
  const url = await until(() => {
    if (child.exitCode !== null) throw new Error(stderr)
    return /dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/\S*)/.exec(stdout + stderr)?.[1]
  }, { timeout: 60_000 })
  browser = await chromium.launch({ channel: 'chrome' })
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 } })
  page.on('pageerror', error => errors.push(error.message))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'Win32' })
    Object.defineProperty(globalThis, '__FIG_WINDOWS_WINDOW__', { value: true })
  })
  await page.goto(url)
  await page.getByRole('dialog', {name: '预览版说明'}).getByRole('button', {name: '继续', exact: true}).click({timeout: 60_000})
  const title = page.locator('[data-fig-product-title]')
  const nav = page.locator('[data-fig-page-navigation]')
  const sidebar = page.locator('[data-slot="sidebar"]').first()
  const collapse = sidebar.getByRole('button', { name: '收起左侧栏' })
  const expand = page.getByRole('button', { name: '展开左侧栏' })
  const login = sidebar.getByRole('button', { name: '登录', exact: true })
  const back = nav.getByRole('button', { name: '后退' })
  const forward = nav.getByRole('button', { name: '前进' })
  await title.locator('img[data-fig-brand="window-mark"]').waitFor()
  assert.equal(await page.locator('html').getAttribute('data-fig-host'), 'windows')
  const rpc = (path, payload) => page.evaluate(async ({path, payload}) => (await fetch(path, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(payload)
  })).json(), {path, payload}).then(result => { assert.ok(result.ok, JSON.stringify(result)); return result.value })
  await rpc('/activity-probe/configure', {text: '普通正文，**重点文字**，`inline-token`。[正文链接](https://example.invalid/)\n\n```text\nplain-code\n```'})
  const item = await rpc('/handoff-probe/parent', { workspacePath: workspace, preset: 'workspace-write',
    route: { provider: 'synthetic-activity', model: 'offline' }, title: '样式验证' })
  const group = page.locator(`[data-row-key="workspace:${item.workspaceId}"]`)
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await rpc('/handoff-probe/followup', {id: item.id, text: '验证荷载'})
  await page.locator(`[data-row-key="session:${item.id}"]`).click()
  const bold = page.locator('[data-chat-flow-kind="assistant-step"] strong', {hasText: '重点文字'})
  await bold.waitFor()
  const plugins = sidebar.getByRole('button', {name: '插件', exact: true})
  await plugins.click()
  await back.click()
  await bold.waitFor()
  await forward.click()
  await bold.waitFor({state: 'hidden'})
  await back.click()
  await bold.waitFor()
  await collapse.click()
  await expand.click()
  checks.push('Windows chrome: brand mark, Back/Forward and collapse/restore work')
  for (const [theme, label, orange] of [['light', '浅色', 'rgb(182, 64, 0)'], ['dark', '深色', 'rgb(255, 138, 76)']]) {
    await login.click()
    const menu = page.locator('[role="menu"][data-fig-more=""]')
    await menu.getByRole('menuitem', {name: '主题外观'}).hover()
    await page.getByRole('menuitemradio', {name: label, exact: true}).click()
    await page.waitForFunction(value => document.documentElement.style.colorScheme === value, theme)
    const color = locator => locator.evaluate(node => getComputedStyle(node).color)
    assert.equal(await color(bold), orange)
    assert.equal(await color(page.locator('code').filter({hasText: /^inline-token$/})), orange)
    assert.equal(await color(page.getByRole('link', {name: '正文链接'})), orange)
    assert.notEqual(await color(page.locator('pre code').filter({hasText: 'plain-code'})), orange)
    for (const width of [1440, 760, 390]) {
      await page.setViewportSize({width, height: 900})
      const boxes = await page.evaluate(() => {
        const at = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON()
        return { title: at('[data-fig-product-title]'), nav: at('[data-fig-page-navigation]'), toggle: at('[data-sidebar-toggle]'),
          overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth) }
      })
      assert.equal(boxes.overflow, 0)
      if (width >= 768) assert.ok(boxes.title.right + 6 <= boxes.nav.left && boxes.nav.right + 6 <= boxes.toggle.left, JSON.stringify(boxes))
      else {
        const drawer = page.locator('[data-sidebar-opener]:visible')
        await drawer.waitFor()
        await page.locator('[data-fig-rail-toggle]').waitFor({state: 'hidden'})
        await drawer.click()
      }
      await login.click()
      const settings = menu.getByRole('menuitem', {name: /^设置/})
      assert.doesNotMatch(await settings.getAttribute('aria-keyshortcuts') ?? '', /Meta/)
      await menu.getByRole('menuitem', {name: '界面语言'}).hover()
      const flyout = page.locator('[role="menu"][data-fig-more="locale"]')
      assert.deepEqual(await flyout.getByRole('menuitemradio').allInnerTexts(), ['简体中文', 'English'])
      const box = await flyout.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width && box.y >= 0 && box.y + box.height <= 900, JSON.stringify(box))
      if (width === 1440 || width === 390) {
        await page.screenshot({path: join(evidence, `${theme}-${width}.png`)})
        const html = await page.evaluate(() => {
          const root = document.documentElement.cloneNode(true)
          root.querySelectorAll('script, link').forEach(node => node.remove())
          const css = document.createElement('style')
          css.textContent = [...document.adoptedStyleSheets].flatMap(sheet => [...sheet.cssRules].map(rule => rule.cssText)).join('\n')
          root.querySelector('head').append(css)
          return '<!doctype html>' + root.outerHTML
        })
        await writeFile(join(evidence, `${theme}-${width}.html`), html)
      }
      await page.keyboard.press('Escape')
      await menu.waitFor({state: 'hidden'})
      if (width < 768) { await collapse.click(); await page.locator('[data-sidebar-opener]:visible').waitFor() }
      checks.push({ theme, width, overflow: boxes.overflow, menuFits: true, orange })
    }
    await page.setViewportSize({width: 1440, height: 900})
  }
  await login.click()
  await page.getByRole('menuitem', {name: '界面语言'}).hover()
  await page.getByRole('menuitemradio', {name: 'English'}).click()
  await page.waitForFunction(() => document.documentElement.lang.startsWith('en'))
  await sidebar.getByRole('button', {name: 'Sign in', exact: true}).click()
  await page.getByRole('menuitem', {name: /^Settings/}).click()
  await page.locator('[data-shortcut-modal="settings"]').waitFor()
  assert.deepEqual(errors, [])
  await writeResult(evidence, {status: 'pass', scope: 'Windows page bundle in macOS Chromium with Windows platform and preload marker simulated', checks, errors})
  console.log('PASS Windows page parity', evidence)
} catch (error) {
  await page?.screenshot({path: join(evidence, 'failure.png')}).catch(() => {})
  await writeResult(evidence, {status: 'fail', error: String(error.stack), checks, errors})
  throw error
} finally {
  await browser?.close()
  child.kill('SIGTERM')
  await exited
}
