import assert from 'node:assert/strict'
import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, rename, writeFile, readdir, realpath } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedDevEnvironment } from '../scripts/dev-isolation.mjs'
import { cleanUp, closeFig, isolatedProfile, launchFig, until, workbenchPage } from '../scripts/isolated-fig.mjs'
import { dshEngines, openWorkbench } from './helpers/fig-smoke.mjs'
import { contractChecker } from './helpers/cowork-contract.mjs'

// A real Fig desktop and loopback authorization/login service. Only synthetic grants and devices.
const state = await isolatedProfile('cowork-edition', { base: isolatedDevEnvironment() })
let origin, opened, authorization, invited = false, revoked = false, device, registrations = 0, adminConsolePath, pluginRenewals = 0, pluginToken
const fixture = file => fileURLToPath(new URL(`./fixtures/${file}`, import.meta.url))
const evidence = fileURLToPath(new URL('../../work/verification/cowork-account-menu/', import.meta.url))
await mkdir(evidence, { recursive: true })
// Cowork desktop contract v1 ids (prefix + ULID) and every exchange, checked against the contract when this Mac has it
// (tests/helpers/cowork-contract.mjs; skipped in a checkout without Cowork's private repository).
const memberId = 'mem_01HZY3K7Q9W2XJ5V8N4M6T0RBC', organizationId = 'org_01HZY3K7Q9W2XJ5V8N4M6T0RBD', deviceId = 'dev_01HZY3K7Q9W2XJ5V8N4M6T0RBE'
const contract = await contractChecker()
const exchanges = []
let revocations = 0
/** Every desktop exchange so far against Cowork's contract, when this Mac has it; only the managed runs follow it. */
async function checkContract() {
  if (!managed) return console.log('SKIP: the contract check runs with --managed-plugins or --market-policy')
  if (!contract) return console.log('SKIP: Cowork desktop contract not on this Mac')
  const problems = [...new Set(exchanges.flatMap(item => contract.check(item)))]
  await writeFile(join(evidence, 'contract.json'), JSON.stringify({ contract: contract.file, exchanges: exchanges.length, problems }, null, 2))
  assert.deepEqual(problems, [], 'Fig and the test service follow the Cowork desktop contract')
  console.log(`PASS: ${exchanges.length} desktop exchanges follow the Cowork contract`)
}
const models = {
  // §4.9 (2026-11-24): each organization provider says whether the platform or the tenant supplies it.
  // `cowork` and `cowork-chat` are Fig Cowork's own routes (contract §8), listed by /model/v1/models below through main's forwarder.
  organizationProviders: [{ id: 'organization-proxy', source: 'platform' }, { id: 'cowork', source: 'platform' }, { id: 'cowork-chat', source: 'tenant' }], allowPersonal: false,
  defaultModel: { provider: 'organization-proxy', model: 'organization-demo' }
}
const marketPolicy = process.argv.includes('--market-policy')
const managed = marketPolicy || process.argv.includes('--managed-plugins')
const assets = new Map(), packages = [], reports = []
let offline = false
let allowMemberMarketPlugins
const marketName = 'fig-member-market-fixture', marketSpec = join(state.profile, marketName)
if (marketPolicy) {
  await mkdir(marketSpec, { recursive: true })
  await writeFile(join(marketSpec, 'package.json'), JSON.stringify({ name: marketName, version: '1.0.0', type: 'module', exports: './index.js',
    dsh: { bundle: { patch: './bundle.patch.yml' } }, engines: { dsh: dshEngines() } }))
  await writeFile(join(marketSpec, 'bundle.patch.yml'), JSON.stringify([{ insert: [{ id: 'fixture-member-market', name: marketName }] }]))
  await writeFile(join(marketSpec, 'index.js'), "export function apply(ctx) { ctx.provide('fixtureMemberMarket', true) }")
}
const keyPair = generateKeyPairSync('ed25519')
const publicKey = keyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
if (managed) for (const kind of ['base', 'tasks', 'rd']) {
  const staging = join(state.profile, 'archives', kind), root = join(staging, 'package')
  await mkdir(root, { recursive: true })
  const name = '@fig-cowork/' + kind, version = '0.2.0', layer = kind === 'base' ? 'base' : 'business'
  await writeFile(join(root, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: './index.js', engines: { dsh: dshEngines() },
    dsh: { bundle: { patch: './bundle.patch.yml' } }, figCowork: { group: 'fig-cowork', layer, ...layer === 'business' ? { plugin: kind } : {} } }))
  await writeFile(join(root, 'bundle.patch.yml'), JSON.stringify([{ insert: [{ id: 'fixture-cowork-' + kind, name }] }]))
  await writeFile(join(root, 'index.js'), 'export function apply(ctx) { ctx.provide(' + JSON.stringify('fixtureCowork-' + kind) + ', true) }')
  const archive = execFileSync('tar', ['-czf', '-', '-C', staging, 'package'])
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const url = '/api/desktop/v1/packages/' + sha256
  const keyId = kind === 'rd' ? 'test-fixture' : 'release-fixture'
  assets.set(url, archive)
  assets.set(url + '.sig.json', JSON.stringify({ algorithm: 'ed25519', keyId, sha256, signature: sign(null, archive, keyPair.privateKey).toString('base64') }))
  packages.push({ name, version, layer, url, sha256, size: archive.length, keyId, ...layer === 'business' ? { plugin: kind } : {} })
}
const server = createServer(async (req, res) => {
  if (offline) { req.socket.destroy(); return }
  let body = ''
  const record = (status, response) => exchanges.push({ method: req.method, path: req.url, status, headers: req.headers,
    body: body && /json/.test(req.headers['content-type'] ?? '') ? JSON.parse(body) : undefined, response })
  const json = (value, status = 200) => {
    record(status, value)
    res.writeHead(status, { 'content-type': status >= 400 ? 'application/problem+json' : 'application/json' }).end(JSON.stringify(value))
  }
  const problem = (status, code, extra = {}) => json({ type: '/problems/' + code, title: code, status, code, ...extra }, status)
  try {
    for await (const chunk of req) body += chunk
    if (req.url === '/.well-known/openid-configuration') return json({
      issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', revocation_endpoint: origin + '/revoke'
    })
    // Sign-out revokes the refresh token here (RFC 7009, contract D-13).
    if (req.url === '/revoke') {
      const form = new URLSearchParams(body)
      assert.equal(form.get('token_type_hint'), 'refresh_token')
      assert.equal(form.get('client_id'), 'fig-fixture')
      assert.ok(form.get('token'))
      revocations++
      return res.writeHead(200).end()
    }
    if (req.url === '/token') {
      assert.ok(authorization)
      const form = new URLSearchParams(body)
      assert.equal(form.get('grant_type'), 'authorization_code')
      assert.equal(form.get('redirect_uri'), authorization.searchParams.get('redirect_uri'))
      assert.equal(form.get('client_id'), 'fig-fixture')
      assert.equal(form.get('code'), 'synthetic-code')
      assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), authorization.searchParams.get('code_challenge'))
      return json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 })
    }
    const checkProof = (path, content) => {
      const digest = createHash('sha256').update(content).digest('base64url')
      const proof = [req.method, path, device.id, req.headers['x-cowork-time'], req.headers['x-cowork-nonce'], digest].join('\n')
      assert.equal(req.headers['x-cowork-device'], device.id)
      assert.equal(verify(null, Buffer.from(proof), device.key, Buffer.from(req.headers['x-cowork-proof'], 'base64url')), true)
    }
    if (req.url === '/team/v1/fig-smoke?proof=1') {
      assert.equal(req.headers.authorization, `Bearer ${pluginToken}`)
      checkProof('/team/v1/fig-smoke', '')
      return json({ ok: true })
    }
    if (req.url === '/model/v1/models') {
      assert.equal(req.headers.authorization, 'Bearer ' + pluginToken)
      checkProof(req.url, '')
      record(200, undefined)
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', default: null, data: [
        { id: 'deepseek-chat', object: 'model', source: 'platform', name: 'DeepSeek Chat', api: 'openai-responses', route: 'cowork' },
        { id: 'org:abc', object: 'model', source: 'tenant_api', name: 'Org Chat', api: 'openai-completions', route: 'cowork-chat' }] }))
    }
    if (req.url === '/team/v1/plugin-tickets') {
      assert.equal(req.headers.authorization, 'Bearer ' + pluginToken)
      checkProof(req.url, body)
      const { plugin, action } = JSON.parse(body)
      const value = { plugin, actions: [action], expiresAt: new Date(Date.now() + 3_600_000).toISOString() }
      const segment = item => Buffer.from(JSON.stringify(item)).toString('base64url')
      const signed = segment({ alg: 'EdDSA', kid: 'decision-fixture' }) + '.' + segment({ ...value, keyId: 'decision-fixture',
        tenant: organizationId, member: memberId, device: device.id, profile: device.profile, recoveryEpoch: 1 })
      return json({ ...value, keyId: 'decision-fixture', ticket: signed + '.' + sign(null, Buffer.from(signed), keyPair.privateKey).toString('base64url') }, 201)
    }
    assert.equal(req.headers.authorization, 'Bearer fixture-access')
    if (req.url.split('?')[0] === '/api/desktop/v1/session') return json({ member: memberId, name: '唐溪',
      organization: invited ? { id: organizationId, name: '测试组织', ...adminConsolePath !== undefined ? { adminConsolePath } : {} } : null, models,
      plugins: {}, marketPlugins: { allowed: allowMemberMarketPlugins === true }, version: 's1',
      // The default run is Cowork before team plugins (no grant, no plugin group), outside the contract; the managed runs
      // are the contract's Cowork and are checked against it.
      ...managed ? { grantVersion: 1 } : {} })
    if (managed && req.url === '/api/desktop/v1/plugin-group') {
      checkProof(req.url, '')
      return json({ group: 'fig-cowork', grantVersion: 1, version: 'g1',
        downloadToken: { token: 'fixture-download', expiresAt: new Date(Date.now() + 300_000).toISOString() },
        packages: packages.map(item => ({ ...item, url: origin + item.url })),
        trustedKeys: [{ keyId: 'release-fixture', publicKey, channel: 'release' }, { keyId: 'test-fixture', publicKey, channel: 'test' }] })
    }
    if (managed && assets.has(req.url)) {
      assert.ok(!req.url.startsWith(packages.find(item => item.name === '@fig-cowork/rd').url))
      checkProof(req.url, '')
      record(200)
      return res.end(assets.get(req.url))
    }
    if (req.url === `/api/desktop/v1/devices/${deviceId}/status`) {
      checkProof(req.url, body)
      reports.push(JSON.parse(body))
      record(204)
      return res.writeHead(204).end()
    }
    if (req.url === '/api/desktop/v1/devices') {
      const request = JSON.parse(body)
      const key = createPublicKey({ key: Buffer.from(request.publicKey, 'base64url'), format: 'der', type: 'spki' })
      assert.equal(key.asymmetricKeyType, 'ed25519')
      registrations++
      device = { id: deviceId, profile: request.profile, key }
      const home = join(state.profile, 'fig-cowork', 'profiles', device.profile)
      await mkdir(join(home, 'profiles/web'), {recursive:true})
      await mkdir(join(home, 'fig'), {recursive:true})
      await writeFile(join(home, 'fig/profile.json'), JSON.stringify({ schema: 1, plugins: [fixture('external-plugin-sample')] }))
      const model = id => ({ api: 'openai-responses', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'COWORK_TEST_KEY', models: [{ id }] })
      await writeFile(join(home, 'profiles/web/cordis.patch.yml'), JSON.stringify([
        { id: 'workspace-controller', config: { documentsDirectory: state.documents } },
        { id: 'llm-pi-ai', config: { providers: { 'organization-proxy': model('organization-demo'), 'personal-demo': model('personal-demo') } } },
        { insert: ['handoff-probe', 'workbench-outputs-probe', 'cowork-team-probe'].map(id => ({ id, name: fixture(`${id}.mjs`) })) }
      ]))
      pluginToken = 'fixture-plugin-initial'
      return json({ id: device.id, pluginCredential: pluginToken, pluginCredentialExpiresAt: new Date(Date.now() + 20_000).toISOString(),
        ...managed ? { recoveryEpoch: 1, decisionKeys: [{ keyId: 'decision-fixture', publicKey }] } : {} }, 201)
    }
    if (req.url === `/api/desktop/v1/devices/${deviceId}/plugin-credential`) {
      assert.equal(body, '{}')
      checkProof(req.url, body)
      pluginToken = 'fixture-plugin-renewed'
      pluginRenewals++
      return json({ pluginCredential: pluginToken, pluginCredentialExpiresAt: new Date(Date.now() + 3_600_000).toISOString() })
    }
    // A revoked device is forbidden to read (contract deviceGet 403).
    if (req.url === `/api/desktop/v1/devices/${deviceId}`) return revoked ? problem(403, 'forbidden', { reason: 'Fixture revoked' })
      : json({ id: device.id, memberId, memberName: '唐溪', profile: device.profile, status: 'active', registeredAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(), idleOver30Days: false, version: 'd1', actions: {} })
    json({}, 404)
  } catch (error) { console.error(error.message); json({}, 500) }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
origin = 'http://127.0.0.1:' + server.address().port
// The file offers Cowork's test channel; this Mac's 开发版插件 switch starts off (NOTICE 2026-12-13), so test keys stay refused.
await writeFile(join(state.profile, 'cowork-connection.json'), JSON.stringify({ issuer: origin, origin, clientId: 'fig-fixture', pluginChannel: 'test' }))
await mkdir(join(state.profile, 'cowork'), { recursive: true })
await writeFile(join(state.profile, 'cowork', 'plugin-channel.json'), JSON.stringify({ test: false }))
state.env.COWORK_TEST_KEY = 'isolated-catalog-only'

let app, passed = false
async function verifyDesktop() {
  app = await launchFig(state.env, { args: ['--use-mock-keychain'] })
  await app.evaluate(({ shell }) => {
    shell.openExternal = async target => { globalThis.coworkBrowser = target }
  })
  let startup = await app.firstWindow()
  let page = await openWorkbench(app)
  const openPlugins = async () => {
    await page.getByRole('button', { name: '插件', exact: true }).first().click()
    await page.getByRole('tab', { name: '已安装', exact: true }).waitFor()
  }
  if (marketPolicy) {
    await openPlugins()
    await page.getByRole('button', { name: /添加插件/ }).first().waitFor()
  }
  const clickAndLeave = async locator => {
    const previous = page
    await locator.click().catch(error => {
      if (!previous.isClosed()) throw error // a successful click can stop DSH before Playwright returns
    })
    await until(() => previous.isClosed(), { timeout: 25_000, message: 'The previous edition workbench did not close' })
  }
  // The personal edition keeps DSH's account area; its menu has 登录协作版 (no Cowork sign-in stored) or 切换到协作版.
  const personalAccount = () => page.locator('[data-slot="settings.launcher"] button[data-signed-out]')
  async function signIn() {
    const previousOrigin = new URL(page.url()).origin
    await personalAccount().click()
    await clickAndLeave(page.getByRole('menuitem', { name: '登录协作版', exact: true }))
    const previous = opened
    opened = await until(async () => {
      const target = await app.evaluate(() => globalThis.coworkBrowser)
      return typeof target === 'string' && target !== previous && new URL(target).pathname === '/authorize' && target
    },
      { timeout: 25_000, message: 'No authorization opened' })
    await assert.rejects(fetch(previousOrigin), 'the personal DSH must stop before the Team edition runs')
    authorization = new URL(opened)
    assert.equal(authorization.origin, origin)
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256')
    const callback = new URL(authorization.searchParams.get('redirect_uri'))
    assert.equal(callback.hostname, '127.0.0.1')
    callback.searchParams.set('code', 'synthetic-code')
    callback.searchParams.set('state', 'wrong')
    assert.equal((await fetch(callback)).status, 404)
    callback.searchParams.set('state', authorization.searchParams.get('state'))
    assert.equal((await fetch(callback)).status, 200)
    await assert.rejects(fetch(callback))
  }
  await signIn()
  await startup.getByRole('heading', { name: '等待邀请' }).waitFor()
  assert.equal(registrations, 0)
  assert.deepEqual(await readdir(join(state.profile, 'fig-cowork/profiles')).catch(() => []), [])

  invited = true
  await startup.getByRole('button', { name: '重新检查' }).click()
  page = await workbenchPage(app)
  // Team Profiles live in fig-cowork (~/.fig-cowork outside isolation; user 2026-12-14). One left in the old place
  // (<userData>/cowork/profiles) moves at the next start, and its plugins link again from the new place.
  await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
  {
    const profiles = await readdir(join(state.profile, 'fig-cowork/profiles'))
    assert.equal(profiles.length, 1)
    await closeFig(app); app = undefined
    await mkdir(join(state.profile, 'cowork/profiles'), { recursive: true })
    await rename(join(state.profile, 'fig-cowork/profiles', profiles[0]), join(state.profile, 'cowork/profiles', profiles[0]))
    app = await launchFig(state.env, { args: ['--use-mock-keychain'] })
    await app.evaluate(({ shell }) => { shell.openExternal = async target => { globalThis.coworkBrowser = target } })
    startup = await app.firstWindow()
    page = await workbenchPage(app)
    await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
    assert.deepEqual(await readdir(join(state.profile, 'cowork/profiles')), [], 'moved out of the old place')
    const web = JSON.parse(await readFile(join(state.profile, 'fig-cowork/profiles', profiles[0], 'profiles/web/package.json'), 'utf8'))
    const specs = Object.values(web.dependencies ?? {}).map(String)
    assert.ok(specs.some(spec => spec.includes('/fig-cowork/profiles/')), 'plugins linked from the new place')
    assert.equal(specs.filter(spec => spec.includes('/cowork/profiles/') && !spec.includes('/fig-cowork/')).length, 0, 'none from the old place')
    console.log('PASS: a team Profile in the old place moves to fig-cowork and its plugins link again')
  }
  const account = page.getByRole('button', { name: 'Cowork 账号' })
  await account.waitFor()
  assert.match(await account.innerText(), /唐溪.*测试组织/s)
  assert.equal(registrations, 1)
  const post = (prefix, endpoint, payload = {}) => page.evaluate(async ({ prefix, endpoint, payload }) => {
    const response = await fetch(`/${prefix}/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    if (!response.ok) throw new Error(`${prefix}/${endpoint}: HTTP ${response.status}`)
    const value = await response.json()
    if (value.error) throw new Error(JSON.stringify(value))
    return value.value
  }, { prefix, endpoint, payload })
  assert.equal(await post('cowork-team-probe', 'roundTrip'), true)
  assert.equal(pluginRenewals, 1)
  assert.equal(await page.evaluate(() => ['__FIG_EDITION__', '__FIG_TEAM_FILES__'].some(key => /authorize|credential/i.test(Object.keys(window[key] ?? {}).join(',')))), false)
  console.log('PASS: private Host bridge, device proof, plugin credential renewal and signed team request')
  if (marketPolicy) {
    const market = (operation, values = {}) => post('cowork-team-probe', 'market', { operation, ...values })
    const refused = { refused: 'COWORK_MARKET_PLUGINS_DISABLED' }
    const webManifest = () => readFile(join(state.profile, 'fig-cowork/profiles', device.profile, 'profiles/web/package.json'), 'utf8').then(JSON.parse)
    const restart = async value => {
      await closeFig(app)
      app = undefined
      allowMemberMarketPlugins = value
      app = await launchFig(state.env, { args: ['--use-mock-keychain'] })
      page = await workbenchPage(app)
      await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
    }
    await openPlugins()
    assert.equal(await page.getByRole('button', { name: /添加插件/ }).count(), 0)
    await page.getByRole('tab', { name: '协作版插件' }).click()
    await page.locator('[data-fig-market-policy]').waitFor()
    assert.deepEqual(await market('install', { spec: marketSpec }), refused)
    assert.deepEqual(await market('update', { name: marketName }), refused)
    assert.equal(Object.hasOwn((await webManifest()).dependencies, marketName), false)

    await restart(true)
    await openPlugins()
    await page.getByRole('button', { name: /添加插件/ }).first().waitFor()
    const installed = await market('install', { spec: marketSpec })
    assert.ok(Object.hasOwn((await webManifest()).dependencies, marketName), JSON.stringify(installed))
    await until(async () => (await market('loaded')).loaded)

    await restart(false)
    const closed = await webManifest()
    assert.ok(Object.hasOwn(closed.dependencies, marketName))
    assert.ok(!closed.dsh.profile.bundles.includes(marketName))
    assert.ok(closed.dsh.profile.bundles.includes('@fig-cowork/base'))
    assert.deepEqual(await market('loaded'), { loaded: false })
    assert.deepEqual(await market('enable', { name: marketName }), refused)
    await until(() => reports.some(report => report.plugins.some(item => item.name === marketName && item.source === 'market' && item.status === 'off')))
    await restart(true)
    assert.ok((await webManifest()).dsh.profile.bundles.includes(marketName))
    assert.deepEqual(await market('loaded'), { loaded: true })
    assert.equal(registrations, 1)
    console.log('PASS: personal add button, team missing policy defaults off, Host refuses install/update/enable, existing member bundle is paused and restored')
    await checkContract()
    return
  }
  if (managed) {
    await until(() => reports.length)
    assert.deepEqual(reports[0].plugins.filter(item => item.group === 'fig-cowork').map(({ name, status }) => [name, status]),
      [['@fig-cowork/base', 'ready'], ['@fig-cowork/tasks', 'ready'], ['@fig-cowork/rd', 'failed']])
    const web = JSON.parse(await readFile(join(state.profile, 'fig-cowork/profiles', device.profile, 'profiles/web/package.json'), 'utf8'))
    assert.deepEqual(web.dsh.profile.bundles.filter(name => name.startsWith('@fig-cowork/')).sort(), ['@fig-cowork/base', '@fig-cowork/tasks'])
    assert.deepEqual(await post('cowork-team-probe', 'loadedPackages'), ['base', 'tasks'])
    assert.ok((await post('cowork-team-probe', 'ticket')).expiresAt)
    const realDialog = await app.evaluate(({ dialog }) => {
      globalThis.restoreCoworkDialog = dialog.showMessageBox
      dialog.showMessageBox = async (_parent, options) => {
        globalThis.coworkConfirmDetail = options.detail
        return { response: Number(globalThis.allowCoworkConfirm === true) }
      }
      return typeof globalThis.restoreCoworkDialog === 'function'
    })
    assert.ok(realDialog)
    assert.equal(await post('cowork-team-probe', 'confirm'), false)
    await app.evaluate(() => { globalThis.allowCoworkConfirm = true })
    assert.equal(await post('cowork-team-probe', 'confirm'), true)
    assert.equal(await app.evaluate(({ dialog }) => { dialog.showMessageBox = globalThis.restoreCoworkDialog; return globalThis.coworkConfirmDetail }), 'fixture-task-1')
    console.log('PASS: managed package selection, test-key rejection, bound local-job ticket, native confirmation and status report')
    await closeFig(app)
    app = undefined
    offline = true
    app = await launchFig(state.env, { args: ['--use-mock-keychain'] })
    page = await workbenchPage(app)
    await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
    assert.ok((await post('cowork-team-probe', 'ticket')).expiresAt)
    assert.equal(registrations, 1)
    offline = false
    revoked = true
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].emit('focus') })
    await (await app.firstWindow()).getByRole('heading', { name: '重新登录 Cowork' }).waitFor()
    await assert.rejects(readFile(join(state.profile, 'cowork/plugin-grant.json')))
    console.log('PASS: offline desktop restart uses a cached ticket, and known device revocation clears it')
    await checkContract()
    return
  }
  page.setDefaultTimeout(8_000)
  const item = name => page.getByRole('menuitem', { name, exact: true })
  const gear = page.locator('[data-fig-sidebar-settings]')
  const settings = page.locator('[data-shortcut-modal="settings"]')
  const accountBox = await account.boundingBox()
  const gearBox = await gear.boundingBox()
  assert.ok(accountBox && gearBox && Math.abs(accountBox.x + accountBox.width - gearBox.x) < 1
    && Math.abs(accountBox.y - gearBox.y) < 1 && Math.abs(accountBox.height - gearBox.height) < 1,
    JSON.stringify({ accountBox, gearBox }))
  const hoverColors = () => account.evaluate(button => {
    const footer = button.closest('[class*="_footArea"]')
    return [footer, button, footer.querySelector('[data-fig-sidebar-settings]')].map(node => getComputedStyle(node).backgroundColor)
  })
  await account.hover()
  const hover = await hoverColors()
  assert.notEqual(hover[0], 'rgba(0, 0, 0, 0)')
  assert.deepEqual(hover.slice(1), ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)'])
  await gear.hover()
  assert.deepEqual(await hoverColors(), hover)
  await page.mouse.click(gearBox.x - 2, gearBox.y + 2)
  await item('设置').waitFor()
  await page.keyboard.press('Escape')
  await item('设置').waitFor({ state: 'hidden' })
  await page.mouse.click(gearBox.x + 2, gearBox.y + 2)
  await settings.waitFor()
  await page.keyboard.press('Escape')
  await settings.waitFor({ state: 'hidden' })

  await account.click()
  const rootItems = page.locator('.fig-cowork-menu [role="menuitem"]:visible')
  await rootItems.first().waitFor()
  assert.deepEqual(await rootItems.evaluateAll(rows => rows.map(row => row.textContent.trim().replace(/\s+/g, ' '))),
    ['设置⌥⌘,', '主题外观', '界面语言', '切换到个人版', '退出 Cowork 账号'])
  assert.equal(await page.locator('.fig-cowork-menu [aria-haspopup="menu"]').count(), 2)
  assert.ok(await item('设置').getAttribute('aria-keyshortcuts'))
  assert.ok(await rootItems.evaluateAll(rows => rows.every(row => row.querySelector('svg'))))
  await item('设置').click()
  await settings.waitFor()
  // 开发版插件 (NOTICE 2026-12-13): in 通用设置 because the connection file offers the test channel; off, no mark.
  await settings.locator('nav button').filter({ hasText: /^通用设置$/ }).click()
  const devSwitch = settings.locator('[data-fig-dev-plugins-setting] [role="switch"]')
  await devSwitch.waitFor()
  assert.equal(await devSwitch.getAttribute('aria-checked'), 'false')
  // Its own heading, above 任务提醒 (Lab 2026-12-13: as a bare row at the foot of 通用设置 it was missed).
  assert.equal(await settings.locator('[data-fig-dev-plugins-setting] h3').textContent(), 'Cowork 测试')
  assert.ok(await settings.evaluate(dialog => { const mine = dialog.querySelector('[data-fig-dev-plugins-setting]'), alerts = dialog.querySelector('[data-fig-attention-settings]')
    return !alerts || Boolean(mine.compareDocumentPosition(alerts) & Node.DOCUMENT_POSITION_FOLLOWING) }), 'Cowork 测试 comes before 任务提醒')
  assert.equal(await page.locator('[data-fig-dev-plugins]').count(), 0)
  // The team mode's folders (方案 v2, user 2026-12-14): set here like the personal ones, the personal ones until then;
  // its data folder is Fig's. 联网搜索 only says the team edition sets the search, so it is not listed.
  assert.equal(await settings.locator('nav button:visible').filter({ hasText: /^联网搜索$/ }).count(), 0, '联网搜索 hidden')
  await settings.locator('nav button').filter({ hasText: /^运行环境$/ }).click()
  await settings.getByText('沿用个人模式的启动目录', { exact: false }).waitFor()
  assert.equal(await settings.getByRole('button', { name: /^设置启动目录/ }).isEnabled(), true, 'the team startup folder can be set')
  // The default Workspace row is back in both editions, following the startup folder until set apart (Cowork #62).
  assert.equal(await settings.getByRole('button', { name: '设置默认工作区目录', exact: true }).isEnabled(), true, 'the team default workspace can be set')
  await settings.getByText('跟随启动目录', { exact: true }).first().waitFor()
  assert.equal(await settings.getByRole('button', { name: /^设置DSH数据目录/ }).count(), 0, 'the team data folder cannot')
  await settings.getByText('由 Fig Cowork 管理', { exact: false }).waitFor()
  await settings.screenshot({ path: join(evidence, 'team-directories.png') })
  await page.keyboard.press('Escape')
  await settings.waitFor({ state: 'hidden' })

  const accountFocus = () => account.evaluate(element => element === document.activeElement)
  await account.click()
  await item('主题外观').focus()
  await page.keyboard.press('ArrowRight')
  await item('深色').waitFor()
  await page.keyboard.press('ArrowLeft')
  await item('主题外观').waitFor()
  await page.keyboard.press('Escape')
  await until(accountFocus)

  const checkTheme = async (label, scheme) => {
    await account.click()
    await item('主题外观').click()
    await item(label).click()
    await page.waitForFunction(expected => document.documentElement.dataset.dsThemeSource === expected, scheme ?? 'system')
  }
  const boxes = []
  for (const [label, scheme] of [['浅色', 'light'], ['深色', 'dark']]) {
    await checkTheme(label, scheme)
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 })
      if (width === 390) {
        const sidebarOpener = page.locator('[data-sidebar-opener]:visible, [data-fig-rail-toggle]:visible').first()
        await sidebarOpener.click()
      }
      await account.click()
      await item('切换到个人版').waitFor()
      assert.equal(await item('切换到个人版').locator('svg use[href="#dsw-icon-user-outline-regular"]').count(), 1)
      await item('主题外观').click()
      await item('深色').waitFor()
      // QA03: DSH's submenu draws no selection, so the chosen theme carries Fig's check mark.
      assert.deepEqual(await Promise.all(['浅色', '深色', '跟随系统'].map(name => item(name).locator('[data-fig-selected]').count())),
        ['浅色', '深色', '跟随系统'].map(name => name === label ? 1 : 0))
      const layout = await page.evaluate(() => ({ width: innerWidth, scheme: document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light',
        scrollWidth: document.documentElement.scrollWidth, menus: [...document.querySelectorAll('[role="menu"]:not([hidden])')]
          .filter(element => element.getClientRects().length).map(element => { const { left, right } = element.getBoundingClientRect(); return { left, right } }) }))
      assert.equal(layout.width, width)
      assert.equal(layout.scheme, scheme)
      assert.ok(layout.scrollWidth <= width, JSON.stringify(layout))
      assert.ok(layout.menus.length && layout.menus.every(({ left, right }) => left >= 0 && right <= width), JSON.stringify(layout))
      boxes.push(layout)
      await page.screenshot({ path: join(evidence, `${scheme}-${width}-menu.png`) })
      await account.press('Escape').catch(() => {})
      if (await account.getAttribute('aria-expanded') === 'true') await account.click()
    }
  }
  await writeFile(join(evidence, 'layout.json'), JSON.stringify(boxes, null, 2) + '\n')
  await page.setViewportSize({ width: 1440, height: 900 })
  await checkTheme('跟随系统')
  await account.click()
  await item('界面语言').click()
  const chineseGlyph = await item('简体中文').locator('svg path').first().getAttribute('d')
  const englishGlyph = await item('English').locator('svg path').first().getAttribute('d')
  assert.ok(chineseGlyph && englishGlyph && chineseGlyph !== englishGlyph)
  await page.screenshot({ path: join(evidence, 'team-language.png') })
  await item('English').click()
  const englishAccount = page.getByRole('button', { name: 'Cowork account' })
  await englishAccount.click()
  await item('Language').click()
  await item('简体中文').click()
  await account.waitFor()

  adminConsolePath = '//not-the-cowork-origin.invalid/admin'
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].emit('focus') })
  await account.click()
  assert.equal(await item('租户管理工作台').count(), 0)
  await page.keyboard.press('Escape')
  adminConsolePath = '/admin'
  await until(async () => {
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].emit('focus') })
    return await page.evaluate(async () => Boolean((await window.__FIG_EDITION__.read()).adminConsoleUrl))
  })
  await account.click()
  await item('租户管理工作台').click()
  await until(async () => (await app.evaluate(() => globalThis.coworkBrowser)) === `${origin}/admin`)
  console.log('PASS: native account menu, gear, settings, keyboard, themes, language, switch row, administrator capability and narrow layout')
  // DSH's own picker: the organization group first as 「… 组织」 with its default badged 默认;
  // personal groups greyed with the reason while the tenant closes personal models; source icons on the trigger.
  const modelTrigger = page.locator('button[aria-haspopup="menu"][class*="_trigger"]').filter({ has: page.locator('[data-provider-id]') }).first()
  const triggerSource = modelTrigger.locator('[data-fig-model-trigger]')
  await triggerSource.waitFor({ timeout: 30_000 })
  assert.deepEqual([await triggerSource.getAttribute('data-fig-model-source'), await triggerSource.getAttribute('title')], ['organization', '组织提供 · 计入团队额度'])
  const openModels = async () => {
    await modelTrigger.click()
    await page.locator('[role="menu"] [role="menuitem"]').filter({ hasText: /^模型/ }).first().click()
    await page.locator('[role="menu"] [role="group"][data-fig-model-source]').first().waitFor()
  }
  await openModels()
  // In the order shown: DSH puts DeepSeek's API first in the DOM; Fig moves organization groups ahead on screen.
  const groups = () => page.locator('[role="menu"] [role="group"][data-fig-model-source]').evaluateAll(nodes => nodes
    .toSorted((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(node =>
    [node.getAttribute('data-fig-model-source'), node.querySelector('[data-menu-group-heading]')?.textContent, node.getAttribute('data-fig-model-blocked')]))
  await page.locator('[role="menu"] [role="group"]').filter({ hasText: 'Org Chat' }).first().waitFor({ timeout: 30_000 })
  const before = await groups()
  // #61: this fixture lists no Anthropic or Gemini model, so those routes show no group and no 「加载失败」 row.
  assert.deepEqual(await page.getByText(/加载失败|failed to load/i).allTextContents(), [], 'no failed-load row')
  // QA35: Fig Cowork's two routes are one group under one heading, first; the other organization route keeps 「… 组织」.
  assert.deepEqual(before.slice(0, 3).map(group => [group[0], group[1]]), [['organization', 'Fig Cowork · 组织提供'], ['organization', 'Fig Cowork · 组织提供'], ['organization', before[2][1]]])
  assert.match(before[2][1], / 组织$/)
  const headings = await page.locator('[role="menu"] [role="group"][data-fig-model-source="organization"] > [data-menu-group-heading]').evaluateAll(nodes =>
    nodes.filter(node => node.getBoundingClientRect().height > 0).map(node => node.textContent))
  assert.deepEqual(headings.filter(text => text === 'Fig Cowork · 组织提供'), ['Fig Cowork · 组织提供'], 'one Fig Cowork heading')
  await page.locator('[role="menu"] [role="group"][data-fig-model-source="organization"]').first().screenshot({ path: join(evidence, 'qa35-cowork-group.png') }).catch(() => {})
  await page.locator('[role="menu"]').filter({ has: page.locator('[role="menuitemradio"]') }).last().screenshot({ path: join(evidence, 'qa35-model-menu.png') })
  assert.deepEqual(before.slice(3).map(group => [group[0], group[2]]), [['personal-api', '组织已停用个人模型'], ['personal-api', '组织已停用个人模型']])
  assert.match(await page.locator('[role="menu"] [role="group"][data-fig-model-source="organization"] [role="menuitemradio"]').filter({ hasText: 'organization-demo' }).first().textContent(), /organization-demo.*默认/)
  await page.keyboard.press('Escape'); await page.keyboard.press('Escape')
  models.allowPersonal = true
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].emit('focus') })
  await until(async () => page.evaluate(async () => (await window.__FIG_EDITION__.read()).allowPersonal === true),
    {timeout:10_000, message:'The tenant policy update did not reach the page'})
  await openModels()
  assert.deepEqual((await groups()).map(group => group[2]), [null, null, null, null, null], 'Personal groups open again')
  await page.locator('[role="menu"] [role="group"][data-fig-model-source="personal-api"] [role="menuitemradio"]').first().click()
  await until(async () => await triggerSource.getAttribute('data-fig-model-source') === 'personal-api')
  assert.equal(await triggerSource.getAttribute('title'), '我的 API · 不占团队额度')
  await until(() => page.evaluate(() => window.__figSample?.fileActions === 1))
  const folder = join(state.documents, 'cloud-folder')
  const document = join(state.documents, 'cloud-document.md')
  await mkdir(folder, { recursive: true })
  const session = await post('handoff-probe', 'parent', { workspacePath: state.documents, preset: 'workspace-write', title: 'Cloud file actions' })
  const sessionId = { id: session.id }
  await post('handoff-probe', 'hold', sessionId)
  await post('handoff-probe', 'followup', { ...sessionId, text: 'Offline Cloud Drive file test' })
  await post('handoff-probe', 'call', { ...sessionId, name: 'write', args: { file_path: document, content: '# Cloud file' } })
  await post('outputs-probe', 'declare', { ...sessionId, files: [{ path: document }] })
  await post('handoff-probe', 'stop', sessionId)
  const workspaceRow = page.locator(`[data-row-key="workspace:${session.workspaceId}"]`)
  await workspaceRow.waitFor()
  if (await workspaceRow.getAttribute('aria-expanded') !== 'true') await workspaceRow.click()
  await page.locator(`[data-row-key="session:${session.id}"]`).click()

  const uploadFrom = async (trigger, label, paths) => {
    await page.evaluate(() => { window.__figSample.upload = undefined })
    await trigger.click({ button: 'right' })
    await item(label).click()
    const seen = await until(() => page.evaluate(() => window.__figSample?.upload), { message: `No upload callback after ${label}` })
    assert.equal(seen.sessionId, session.id)
    assert.deepEqual(await Promise.all(seen.paths.map(path => realpath(path))), await Promise.all(paths.map(path => realpath(path))))
  }
  const deliveredCard = page.locator('[data-presented-file]').filter({ hasText: 'cloud-document.md' }).getByTitle(document, { exact: true }).last()
  await uploadFrom(deliveredCard, '上传到云盘', [document])
  // The offline turn has no Git diff summary. Exercise rc.5's changed-card markup against the same real file and Session.
  await deliveredCard.evaluate((trigger, path) => {
    const card = document.createElement('div'), button = document.createElement('button'), description = document.createElement('span')
    card.setAttribute('data-changed-files', '')
    card.setAttribute('data-cowork-test-change', '')
    button.textContent = 'cloud-document.md'
    description.id = 'cowork-test-file-description'
    description.textContent = path
    description.hidden = true
    button.setAttribute('aria-describedby', description.id)
    card.append(button, description)
    trigger.closest('[data-presented-file]').after(card)
  }, document)
  const changeCard = page.locator('[data-cowork-test-change] button')
  await uploadFrom(changeCard, '上传到云盘', [document])
  await changeCard.evaluate(trigger => trigger.parentElement.remove())
  await app.evaluate(({ dialog }, selected) => {
    dialog.showOpenDialog = async (_window, options) => {
      globalThis.coworkFilePicker = options.properties
      return { canceled: false, filePaths: selected }
    }
  }, [document, folder])
  await uploadFrom(deliveredCard, '选择多个文件或文件夹上传…', [document, folder])
  assert.deepEqual(await app.evaluate(() => globalThis.coworkFilePicker), ['openFile', 'openDirectory', 'multiSelections'])
  await page.keyboard.press('Meta+p')
  const treeFolder = page.locator('[data-files-entry="directory"]').filter({ hasText: 'cloud-folder' }).locator('button').first()
  if (!await treeFolder.waitFor({ timeout: 1500 }).then(() => true, () => false)) await page.keyboard.press('Meta+Alt+p')
  await uploadFrom(treeFolder, '上传到云盘', [folder])
  console.log('PASS: native delivered and changed file menus, file tree folder, Cloud Drive callback, mixed native multi-picker dispatch')

  const teamHome = join(state.profile, 'fig-cowork/profiles', device.profile)
  await writeFile(join(teamHome, 'retained-data'), 'synthetic')
  const sealed = await readFile(join(state.profile, 'cowork/session.json'), 'utf8')
  assert.doesNotMatch(sealed, /fixture-access|fixture-refresh/)
  assert.doesNotMatch(await readFile(join(state.profile, 'cowork/device.json'), 'utf8'), /PRIVATE KEY|fixture-plugin/)
  assert.doesNotMatch(await readFile(join(teamHome, 'fig/profile.json'), 'utf8'), /fixture-access|fixture-refresh|fixture-plugin/)

  await account.click()
  await clickAndLeave(item('切换到个人版'))
  page = await workbenchPage(app)
  await personalAccount().click()
  assert.equal(await item('意见反馈').count(), 0, 'no feedback row in a build with Cowork')
  await item('登录个人版').waitFor()
  await clickAndLeave(item('切换到协作版'))
  page = await workbenchPage(app)
  await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
  assert.equal(registrations, 1, 'Switching editions does not sign out or enroll again')

  await page.getByRole('button', { name: 'Cowork 账号' }).click()
  await clickAndLeave(page.getByRole('menuitem', { name: '退出 Cowork 账号', exact: true }))
  page = await workbenchPage(app)
  await personalAccount().waitFor()
  await assert.rejects(readFile(join(state.profile, 'cowork/session.json')))
  assert.equal(revocations, 1, 'Sign-out revokes the refresh token at the issuer')
  await signIn()
  page = await workbenchPage(app)
  await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
  assert.equal(registrations, 1, 'Signing in again with the same device must reuse the Profile')
  assert.equal(await readFile(join(teamHome, 'retained-data'), 'utf8'), 'synthetic')

  // 开发版插件 on (NOTICE 2026-12-13): Fig asks, saves it for this Mac and restarts the team Profile, which shows the mark.
  await app.evaluate(({ dialog }) => {
    globalThis.restoreDevDialog = dialog.showMessageBox
    dialog.showMessageBox = async (_parent, options) => { (globalThis.devDialogs ??= []).push(options.message); return { response: 1 } }
  })
  await page.locator('[data-fig-sidebar-settings]').click()
  const devSettings = page.locator('[data-shortcut-modal="settings"]')
  await devSettings.locator('nav button').filter({ hasText: /^通用设置$/ }).click()
  await clickAndLeave(devSettings.locator('[data-fig-dev-plugins-setting] [role="switch"]'))
  page = await workbenchPage(app)
  await page.locator('[data-fig-dev-plugins="wide"]').waitFor()
  assert.equal(await page.locator('[data-fig-dev-plugins="wide"]').textContent(), '开发版插件')
  assert.deepEqual(JSON.parse(await readFile(join(state.profile, 'cowork', 'plugin-channel.json'), 'utf8')), { test: true })
  await page.screenshot({ path: join(evidence, 'dev-plugins-on.png') })
  // Off: test keys are dropped again and the mark goes.
  const devPage = page
  await page.evaluate(() => { void window.__FIG_EDITION__.action('devPluginsOff') })
  await until(() => devPage.isClosed(), { timeout: 25_000, message: 'turning development plugins off did not restart the team Profile' })
  page = await workbenchPage(app)
  await page.getByRole('button', { name: 'Cowork 账号' }).waitFor()
  assert.equal(await page.locator('[data-fig-dev-plugins]').count(), 0)
  assert.deepEqual(JSON.parse(await readFile(join(state.profile, 'cowork', 'plugin-channel.json'), 'utf8')), { test: false })
  const devDialogs = await app.evaluate(({ dialog }) => { dialog.showMessageBox = globalThis.restoreDevDialog; return globalThis.devDialogs })
  assert.equal(devDialogs[0], '开启开发版插件？', JSON.stringify(devDialogs))
  console.log('PASS: 开发版插件 switch offered by the connection file, saved per Mac, mark while on, team Profile restarts both ways')

  // Server-side revocation is reflected in the native screen, while local Profile data remains available.
  revoked = true
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].emit('focus') })
  await startup.getByRole('heading', { name: '重新登录 Cowork' }).waitFor()
  assert.doesNotMatch(await readFile(join(state.profile, 'cowork/device.json'), 'utf8'), /fixture-plugin/)
  await startup.getByRole('button', { name: '回到个人版' }).click()
  page = await workbenchPage(app)
  await personalAccount().waitFor()
  assert.equal(await page.getByRole('button', { name: 'Cowork 账号' }).count(), 0)
  assert.equal(await readFile(join(teamHome, 'retained-data'), 'utf8'), 'synthetic')

  await checkContract()
  console.log('PASS: native PKCE, state validation, invitation gate, one DSH at a time, organization default, live model policy, sign-out and Profile reuse, revocation and personal return')
}

try {
  await verifyDesktop()
  passed = true
} finally {
  if (app) await closeFig(app)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await cleanUp(state.profile, passed)
}
