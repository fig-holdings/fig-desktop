// Isolated Fig + rc.5: drive the actual mode picker and DeepSeek readiness hint, then restart
// the same test Profile. No vendor credentials or external search requests.
// --bundle=<path to Fig Desktop.app> tests its exact packaged payload in the isolated dev host.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { isolatedDevEnvironment } from '../scripts/dev-isolation.mjs'
import { cleanUp, closeFig, isolatedProfile, launchFig, workbenchPage } from '../scripts/isolated-fig.mjs'
import { openWorkbench } from './helpers/fig-smoke.mjs'

const bundle = process.argv.find(arg => arg.startsWith('--bundle='))?.slice(9)
const appPath = bundle && resolve(bundle, 'Contents/Resources/app')
const { profile, dshHome, env, documents, workspace } = await isolatedProfile('search-settings', { base: isolatedDevEnvironment() })
env.DEEPSEEK_SEARCH_BASE_URL = 'http://127.0.0.1:1/fixed'
delete env.DSH_WEB_SEARCH_PROVIDER
await mkdir(env.GROK_HOME)
await writeFile(env.GROK_AUTH_PATH, JSON.stringify({ 'https://auth.x.ai::00000000-0000-0000-0000-000000000001': {
  auth_mode: 'oidc', key: 'fig-synthetic-grok-access-token', expires_at: new Date(Date.now() + 3600000).toISOString() } }))
await writeFile(join(env.GROK_HOME, 'version.json'), '{"version":"1.2.3"}')
await writeFile(join(dshHome, '.credentials.yaml'), JSON.stringify({ version: 1, records: {
  'fig-chatgpt/subscription': { kind: 'grant', payload: { type: 'oauth', clientId: 'test', refresh: 'test', access: 'fig-synthetic-chatgpt-token', expires: Date.now() + 3600000 } }
} }), { mode: 0o600 })
env.FIG_SEARCH_TEST_KEY = 'fig-synthetic-personal-key'
await writeFile(join(dshHome, 'profiles/web/cordis.patch.yml'), JSON.stringify([
  { id: 'web', config: { searchProvider: 'fig-brave-search' } },
  { id: 'workspace-controller', config: { documentsDirectory: documents } },
  { id: 'llm-pi-ai', config: { providers: { personal: { api: 'openai-responses', baseURL: 'https://custom.example/v1',
    apiKeyEnv: 'FIG_SEARCH_TEST_KEY', models: [{ id: 'personal-model' }] } } } },
  { insert: ['web-search-vendors', 'harness-probe'].map(id => ({ id, name: fileURLToPath(new URL('./fixtures/' + id + '.mjs', import.meta.url)) })) }
]))

async function toolSearch(page, route, host) {
  const rpc = async (endpoint, payload) => {
    const result = await page.evaluate(async ({ endpoint, payload }) => (await fetch('/harness-probe/' + endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
    })).json(), { endpoint, payload })
    assert.ok(result.ok, result.error?.message)
    return result.value
  }
  const agent = await rpc('create', { route, cwd: workspace })
  const result = await rpc('call', { id: agent.id, requestContext: route, name: 'web_search', args: { queries: ['Electron'] } })
  assert.equal(result.results[0].result.value?.sources[0]?.title, host, JSON.stringify(result))
  await rpc('close', {})
}
let app, passed = false
async function openSettings(restart = false) {
  app = await launchFig(env, { appPath })
  const page = restart ? await workbenchPage(app) : await openWorkbench(app)
  await page.locator('[data-lexical-editor="true"]').first().waitFor()
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('fig-settings').click())
  await page.getByRole('button', { name: '联网搜索', exact: true }).click()
  const mode = page.getByRole('combobox', { name: '搜索方式' })
  await mode.waitFor()
  return { page, mode }
}
try {
  let { page, mode } = await openSettings()
  assert.equal(await mode.inputValue(), 'fig-follow-model')
  for (const [provider, model, host] of [
    ['deepseek-official', 'deepseek-flash', '127.0.0.1'], ['fig-grok-oauth', 'grok-4.7', 'cli-chat-proxy.grok.com'],
    ['fig-chatgpt', 'gpt-6.1-sol', 'api.openai.com'], ['personal', 'personal-model', 'custom.example']
  ]) await toolSearch(page, { provider, model }, host)
  await mode.selectOption('fig-deepseek-search')
  await page.getByText('搜索使用 DeepSeek，聊天模型不变。').waitFor()
  await toolSearch(page, { provider: 'fig-chatgpt', model: 'gpt-6.1-sol' }, '127.0.0.1')
  await closeFig(app)
  app = undefined
  delete env.DEEPSEEK_API_KEY
  ;({ page, mode } = await openSettings(true))
  assert.equal(await mode.inputValue(), 'fig-deepseek-search')
  await page.getByText('请先登录 DeepSeek 或配置 API Key。').waitFor()
  const dir = fileURLToPath(new URL('../../work/verification/search-mode/', import.meta.url))
  await mkdir(dir, { recursive: true })
  const section = mode.locator('xpath=ancestor::section[1]')
  const html = await section.evaluate(el => {
    const clone = el.cloneNode(true)
    clone.querySelector('select').selectedOptions[0]?.removeAttribute('selected')
    clone.querySelector('option[value="fig-deepseek-search"]').setAttribute('selected','')
    return '<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:light dark;font:14px system-ui}body{margin:16px}section{max-width:700px}</style>'+clone.outerHTML
  })
  await writeFile(join(dir, 'section.html'), html)
  await mode.selectOption('fig-follow-model')
  await page.getByText('请先登录 DeepSeek 或配置 API Key。').waitFor({ state: 'detached' })
  assert.equal(await mode.inputValue(), 'fig-follow-model')
  passed = true
  console.log('PASS: legacy migration, follow routes, fixed DeepSeek search, restart, missing credential and switch back')
} finally {
  if (app) await closeFig(app)
  await cleanUp(profile, passed)
}
