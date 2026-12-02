import { profileLifecycle } from '../scripts/verification-lifecycle.mjs'
import { launchFig, until, isolatedProfile } from '../scripts/isolated-fig.mjs'
import { startRendererServer } from './helpers/renderer-server.mjs'
import { readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { evidenceDir } from './helpers/fig-smoke.mjs'
import assert from 'node:assert/strict'
const evidence = await evidenceDir('first-run')
// Keep spaces in the durable data path: only the executable npm cache needs the workaround.
const lifecycle = await profileLifecycle({ evidence, prefix: 'onboarding home ', reportName: 'onboarding-lifecycle.json' })
const data = lifecycle.profile
let passed = false
const dev = process.argv.includes('--dev')
let vite
let application
const checks = []
const launches = []
const layouts = []

async function startDevelopmentServer() {
  vite = await startRendererServer()
  return vite.url
}

async function open(env, { chooseFolder = false } = {}) {
  application = lifecycle.track(await launchFig(env, { timeout: 30_000, language: null }))
  const startup = await application.firstWindow()
  await startup.waitForFunction(() => Boolean(window.fig))
  let asked = false
  const page = await until(async () => {
    const state = await startup.evaluate(() => window.fig.getState())
    if (state.startupChoice) {
      if (!chooseFolder) throw new Error('The first-run folder step appeared on a launch that has a saved folder')
      if (!asked) {
        asked = true
        assert.equal(state.startupChoice.suggested, join(data, 'Fig'))
        await startup.getByRole('heading', { name: '选择启动目录' }).waitFor()
        await startup.getByText(state.startupChoice.suggested, { exact: true }).waitFor()
        const size = await startup.evaluate(() => ({width: innerWidth, height: innerHeight}))
        assert.equal(size.width, 520, 'default startup window width')
        for (const theme of ['light', 'dark']) {
          await startup.emulateMedia({colorScheme: theme})
          for (const viewport of [size, {width: 390, height: 460}]) {
            await startup.setViewportSize(viewport)
            const layout = await startup.evaluate(() => {
              const {clientWidth, clientHeight, scrollWidth, scrollHeight} = document.documentElement
              const bottom = document.querySelector('.actions').getBoundingClientRect().bottom
              return {clientWidth, clientHeight, overflowX: scrollWidth - clientWidth, overflowY: scrollHeight - clientHeight, bottom}
            })
            assert.equal(layout.overflowX, 0, JSON.stringify(layout))
            assert.equal(layout.overflowY, 0, JSON.stringify(layout))
            assert.ok(layout.bottom <= layout.clientHeight, JSON.stringify(layout))
            layouts.push({theme, ...layout})
          }
        }
        await startup.setViewportSize(size)
        // Export the actual rendered markup for a standalone preview in both themes.
        const snapshot = await startup.evaluate(() => document.querySelector('.startup').outerHTML)
        const asset = path => readFile(new URL(path, import.meta.url))
        const [css, mono, wordmark, reverse] = await Promise.all([
          asset('../app/renderer/style.css'), asset('../../assets/brand/geist-mono.woff2'),
          asset('../../assets/brand/wordmark.svg'), asset('../../assets/brand/wordmark-reverse.svg')
        ])
        const svg = bytes => 'data:image/svg+xml;base64,' + bytes.toString('base64')
        const html = snapshot.replace(/srcset="[^"]*"/, `srcset="${svg(reverse)}"`).replace(/src="[^"]*"/, `src="${svg(wordmark)}"`)
        const style = css.toString().replace('../../../assets/brand/geist-mono.woff2', 'data:font/woff2;base64,' + mono.toString('base64'))
        await writeFile(join(evidence, 'startup-folder.html'), `<!doctype html><html lang="zh-CN" data-appearance="system"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Fig Desktop</title><style>${style}</style>${html}</html>`)
        await startup.screenshot({ path: join(evidence, 'startup-folder.png') })
        await startup.getByRole('button', { name: '使用此目录' }).click()
      }
      return undefined
    }
    if (state.phase === 'failed') throw new Error(`DSH startup failed: ${state.error}\n${state.logs.join('\n')}`)
    const page = application.context().pages().find(item => item !== startup && item.url().startsWith('http://127.0.0.1:'))
    if (state.phase !== 'ready' || !page) return undefined
    await page.locator('body').waitFor()
    launches.push(state.pid)
    return page
  }, { timeout: 300_000, message: 'Official DSH did not become ready' })
  if (chooseFolder !== asked) throw new Error('The first-run folder step did not appear on a launch without a saved folder')
  return page
}

async function checkWorkbench(page) {
  const notice = page.getByRole('dialog', {name: /^(预览版说明|Preview Notice)$/})
  // Opening the workspace picker also checks that no onboarding modal blocks the workbench.
  const workspace = page.getByRole('button', { name: /^(选择工作区|Choose workspace)$/ })
  await workspace.click({ timeout: 30_000 })
  const menu = page.getByRole('menu')
  await menu.waitFor()
  await page.keyboard.press('Escape')
  await menu.waitFor({ state: 'hidden' })
  assert.equal(await notice.count(), 0, 'the preview dialog must not be rendered')
  const patch = await readFile(join(data, 'dsh/profiles/web/cordis.patch.yml'), 'utf8')
  assert.doesNotMatch(patch, /welcomeNoticeVersion:/, 'Fig must not save a preview acknowledgement')
}

try {
  const rendererUrl = dev ? await startDevelopmentServer() : undefined
  // The startup Workspace, DSH's Documents folder, agents home and Grok CLI state all stay in the profile.
  const { env: isolated } = await isolatedProfile('onboarding', { profile: data })
  // No preset startup folder: this instance behaves like a new user's first launch inside the profile.
  const env = { ...isolated, FIG_DESKTOP_FIRST_RUN: '1', ...(rendererUrl ? { ELECTRON_RENDERER_URL: rendererUrl, NODE_ENV: 'development' } : {}) }
  delete env.FIG_DESKTOP_WORKSPACE_DIR
  let page = await open(env, { chooseFolder: true })
  const chosen = await realpath(join(data, 'Fig'))
  assert.ok((await stat(chosen)).isDirectory())
  assert.deepEqual(JSON.parse(await readFile(join(data, 'directory-settings.json'), 'utf8')), { schema: 1, startup: chosen })
  checks.push('A launch without a saved folder asks first, suggests <home>/Fig, creates it on confirmation and saves it before DSH starts')
  await checkWorkbench(page)
  checks.push('Fresh Fig Desktop skips the preview notice without writing an acknowledgement; the workspace picker opens and closes')
  await page.reload()
  await checkWorkbench(page)
  checks.push('Reload reaches the workbench without repeating the welcome notice')
  await lifecycle.close(application)
  application = undefined
  page = await open(env)
  await checkWorkbench(page)
  checks.push('A full Fig/DSH restart still skips the notice with a spaced data path and does not ask for a folder again')
  assert.notEqual(launches[0], launches[1])
  await page.screenshot({ path: join(evidence, dev ? 'onboarding-dev.png' : 'onboarding.png') })
  const report = { status: 'passed', mode: dev ? 'development' : 'production', layouts, checks,
    scope: 'Suggested first-run folder and direct entry to the workbench; no native folder dialog, account configuration or model calls' }
  await writeFile(join(evidence, dev ? 'onboarding-dev-result.json' : 'onboarding-result.json'), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report, null, 2))
  passed = true
} finally {
  await lifecycle.close(application).catch(error => { passed = false; console.error(error) })
  await vite?.close()
  await lifecycle.finish(passed)
}
