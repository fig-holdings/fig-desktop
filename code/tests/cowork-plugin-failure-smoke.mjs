import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isolatedDevEnvironment } from '../scripts/dev-isolation.mjs'
import { cleanUp, closeFig, isolatedProfile, launchFig, until, workbenchPage } from '../scripts/isolated-fig.mjs'
import { dshEngines, openWorkbench } from './helpers/fig-smoke.mjs'

// A Cowork business plugin that fails in DSH stops only itself (Fig Cowork NOTICE 2026-12-02, L4-8 B13; PRD 03 R07):
// a real Fig desktop and the locked DSH, a loopback Cowork that signs base, tasks and rd (rd requires tasks) with its
// release key. Each step serves one package that verifies but throws when DSH loads it, restarts Fig, and records the
// status report Fig sends to Cowork (each build raises grantVersion, as Cowork does to push packages) and the packages DSH actually loaded; after each step the good package comes back
// and the report returns to ready. Only synthetic grants and devices.
const state = await isolatedProfile('cowork-plugin-failure', { base: isolatedDevEnvironment() })
const fixture = file => fileURLToPath(new URL(`./fixtures/${file}`, import.meta.url))
const evidence = fileURLToPath(new URL('../../work/verification/cowork-plugin-failure/', import.meta.url))
await rm(evidence, { recursive: true, force: true })
await mkdir(evidence, { recursive: true })
const memberId = 'mem_01HZY3K7Q9W2XJ5V8N4M6T0RBC', organizationId = 'org_01HZY3K7Q9W2XJ5V8N4M6T0RBD', deviceId = 'dev_01HZY3K7Q9W2XJ5V8N4M6T0RBE'
const keyPair = generateKeyPairSync('ed25519')
const publicKey = keyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const assets = new Map(), reports = []
let origin, authorization, device, pluginToken, packages = []

/** The three packages, `broken` (if any) throwing when DSH evaluates it; each build is a new archive and sha256. */
let build = 0
async function publish(broken) {
  build++
  packages = []
  for (const kind of ['base', 'tasks', 'rd']) {
    const staging = join(state.profile, 'archives', `${build}-${kind}`), root = join(staging, 'package')
    await mkdir(root, { recursive: true })
    const name = '@fig-cowork/' + kind, version = '0.2.0', layer = kind === 'base' ? 'base' : 'business'
    await writeFile(join(root, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: './index.js', engines: { dsh: dshEngines() },
      dsh: { bundle: { patch: './bundle.patch.yml' } }, figCowork: { group: 'fig-cowork', layer, ...layer === 'business' ? { plugin: kind } : {},
        ...kind === 'rd' ? { requires: { '@fig-cowork/tasks': '^0.2.0' } } : {} } }))
    await writeFile(join(root, 'bundle.patch.yml'), JSON.stringify([{ insert: [{ id: 'fixture-cowork-' + kind, name }] }]))
    await writeFile(join(root, 'index.js'), (kind === broken ? `throw new Error('fixture: ${kind} is broken')\n` : '') +
      `// build ${build}\nexport function apply(ctx) { ctx.provide(${JSON.stringify('fixtureCowork-' + kind)}, true) }\n`)
    const archive = execFileSync('tar', ['-czf', '-', '-C', staging, 'package'])
    const sha256 = createHash('sha256').update(archive).digest('hex')
    const url = '/api/desktop/v1/packages/' + sha256
    assets.set(url, archive)
    assets.set(url + '.sig.json', JSON.stringify({ algorithm: 'ed25519', keyId: 'release-fixture', sha256, signature: sign(null, archive, keyPair.privateKey).toString('base64') }))
    packages.push({ name, version, layer, url, sha256, size: archive.length, keyId: 'release-fixture', ...layer === 'business' ? { plugin: kind } : {} })
  }
}

const server = createServer(async (req, res) => {
  let body = ''
  const json = (value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  try {
    for await (const chunk of req) body += chunk
    if (req.url === '/.well-known/openid-configuration') return json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token' })
    if (req.url === '/token') return json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 })
    if (req.url === '/team/v1/plugin-tickets' || req.url.startsWith('/team/')) return json({}, 404)
    assert.equal(req.headers.authorization, 'Bearer fixture-access')
    if (req.url.split('?')[0] === '/api/desktop/v1/session') return json({ member: memberId, name: '唐溪', organization: { id: organizationId, name: '测试组织' },
      models: { organizationProviders: [{ id: 'organization-proxy', source: 'platform' }], allowPersonal: false,
        defaultModel: { provider: 'organization-proxy', model: 'organization-demo' } },
      plugins: {}, marketPlugins: { allowed: false }, version: 's' + build, grantVersion: build })
    if (req.url === '/api/desktop/v1/plugin-group') return json({ group: 'fig-cowork', grantVersion: build, version: 'g' + build,
      downloadToken: { token: 'fixture-download', expiresAt: new Date(Date.now() + 300_000).toISOString() },
      packages: packages.map(item => ({ ...item, url: origin + item.url })), trustedKeys: [{ keyId: 'release-fixture', publicKey, channel: 'release' }] })
    if (assets.has(req.url)) return res.end(assets.get(req.url))
    if (req.url === `/api/desktop/v1/devices/${deviceId}/status`) {
      reports.push(JSON.parse(body))
      return res.writeHead(204).end()
    }
    if (req.url === '/api/desktop/v1/devices') {
      device = { id: deviceId, profile: JSON.parse(body).profile }
      const home = join(state.profile, 'fig-cowork', 'profiles', device.profile)
      await mkdir(join(home, 'profiles/web'), { recursive: true })
      const model = id => ({ api: 'openai-responses', baseURL: 'http://127.0.0.1:1/v1', apiKeyEnv: 'COWORK_TEST_KEY', models: [{ id }] })
      await writeFile(join(home, 'profiles/web/cordis.patch.yml'), JSON.stringify([
        { id: 'workspace-controller', config: { documentsDirectory: state.documents } },
        { id: 'llm-pi-ai', config: { providers: { 'organization-proxy': model('organization-demo') } } },
        { insert: [{ id: 'cowork-team-probe', name: fixture('cowork-team-probe.mjs') }] }
      ]))
      pluginToken = 'fixture-plugin'
      return json({ id: device.id, pluginCredential: pluginToken, pluginCredentialExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        recoveryEpoch: 1, decisionKeys: [{ keyId: 'decision-fixture', publicKey }] }, 201)
    }
    if (req.url === `/api/desktop/v1/devices/${deviceId}/plugin-credential`) return json({ pluginCredential: pluginToken,
      pluginCredentialExpiresAt: new Date(Date.now() + 3_600_000).toISOString() })
    if (req.url === `/api/desktop/v1/devices/${deviceId}`) return json({ id: device.id, memberId, memberName: '唐溪', profile: device.profile,
      status: 'active', registeredAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), idleOver30Days: false, version: 'd1', actions: {} })
    json({}, 404)
  } catch (error) { console.error(error.message); json({}, 500) }
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
origin = 'http://127.0.0.1:' + server.address().port
await writeFile(join(state.profile, 'cowork-connection.json'), JSON.stringify({ issuer: origin, origin, clientId: 'fig-fixture' }))
state.env.COWORK_TEST_KEY = 'isolated-catalog-only'

let app, page, passed = false
const loaded = () => page.evaluate(async () => (await (await fetch('/cowork-team-probe/loadedPackages', { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: '{}' })).json()).value)
/** The report's Cowork group, shortened to what B13 checks. */
const summary = report => {
  const group = report.groups.find(item => item.group === 'fig-cowork')
  return { group: group.status, base: group.base.status, baseCulprit: group.base.culprit ?? null,
    business: Object.fromEntries(group.business.map(item => [item.plugin, { status: item.status, off: item.off ?? null, culprit: item.culprit ?? null }])) }
}

async function step(name, broken, expected, expectedLoaded) {
  await publish(broken)
  if (app) await closeFig(app)
  const from = reports.length
  app = await launchFig(state.env, { args: ['--use-mock-keychain'] })
  // A failing base layer makes Fig suspend the group and start DSH again, which replaces the workbench page; with DSH 0.3
  // loading page plugins later, the first page found can be that one. Take the next page when it closes.
  for (let attempt = 0; ; attempt++) {
    page = await workbenchPage(app, 120_000)
    try { await page.getByRole('button', { name: 'Cowork 账号' }).waitFor({ timeout: 60_000 }); break }
    catch (error) { if (!page.isClosed() || attempt >= 2) throw error }
  }
  const matches = report => JSON.stringify(summary(report)) === JSON.stringify(expected)
  let last
  try {
    await until(() => { last = reports.slice(from).at(-1); return last && matches(last) }, { timeout: 60_000, interval: 500 })
  } catch {
    await writeFile(join(evidence, `${name}.json`), JSON.stringify({ broken, expected, reports: reports.slice(from) }, null, 2))
    assert.fail(`${name}: the report is ${JSON.stringify(last && summary(last))}, expected ${JSON.stringify(expected)}`)
  }
  const packagesLoaded = await loaded()
  await writeFile(join(evidence, `${name}.json`), JSON.stringify({ broken, figVersion: last.app.version, dsh: last.dsh.version,
    summary: summary(last), loaded: packagesLoaded, report: last }, null, 2))
  assert.deepEqual(packagesLoaded, expectedLoaded, `${name}: packages DSH loaded`)
  console.log(`PASS: ${name}`, JSON.stringify(summary(last)), 'loaded', packagesLoaded.join(','))
}

const ready = { group: 'ready', base: 'ready', baseCulprit: null, business: {
  tasks: { status: 'ready', off: null, culprit: null }, rd: { status: 'ready', off: null, culprit: null } } }
try {
  // Sign in once (PKCE against the loopback issuer), then every step restarts Fig on that sign-in.
  await publish()
  app = await launchFig(state.env, { args: ['--use-mock-keychain'] })
  await app.evaluate(({ shell }) => { shell.openExternal = async target => { globalThis.coworkBrowser = target } })
  page = await openWorkbench(app)
  await page.locator('[data-slot="settings.launcher"] button[data-signed-out]').click()
  await page.getByRole('menuitem', { name: '登录协作版', exact: true }).click().catch(() => undefined)
  authorization = new URL(await until(() => app.evaluate(() => globalThis.coworkBrowser), { timeout: 25_000, message: 'No authorization opened' }))
  const callback = new URL(authorization.searchParams.get('redirect_uri'))
  callback.searchParams.set('code', 'synthetic-code')
  callback.searchParams.set('state', authorization.searchParams.get('state'))
  assert.equal((await fetch(callback)).status, 200)
  page = await workbenchPage(app, 120_000)
  await page.getByRole('button', { name: 'Cowork 账号' }).waitFor({ timeout: 60_000 })

  await step('0-all-good', undefined, ready, ['base', 'tasks', 'rd'])
  await step('1-broken-rd', 'rd', { ...ready, business: { ...ready.business, rd: { status: 'unavailable', off: 'load_failed', culprit: '@fig-cowork/rd' } } }, ['base', 'tasks'])
  await step('1-recovered', undefined, ready, ['base', 'tasks', 'rd'])
  await step('2-broken-tasks', 'tasks', { ...ready, business: { tasks: { status: 'unavailable', off: 'load_failed', culprit: '@fig-cowork/tasks' },
    rd: { status: 'unavailable', off: 'requires', culprit: '@fig-cowork/tasks' } } }, ['base'])
  await step('2-recovered', undefined, ready, ['base', 'tasks', 'rd'])
  await step('3-broken-base', 'base', { group: 'stopped', base: 'failed', baseCulprit: '@fig-cowork/base', business: {
    tasks: { status: 'unavailable', off: 'requires', culprit: '@fig-cowork/base' }, rd: { status: 'unavailable', off: 'requires', culprit: '@fig-cowork/base' } } }, [])
  await step('3-recovered', undefined, ready, ['base', 'tasks', 'rd'])
  passed = true
} finally {
  if (app) await closeFig(app)
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await cleanUp(state.profile, passed)
}
