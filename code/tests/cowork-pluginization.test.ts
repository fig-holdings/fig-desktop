import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { CoworkAuthorizationExpired, CoworkSession } from '../app/main/cowork-session'
import { coworkPackageEntries, readCoworkManifest, offlinePluginLimit } from '../app/main/cowork-plugin-manifest'
import { coworkConnection } from '../app/main/cowork-login'
import { ensureExternalPlugins } from '../app/main/external-plugins'
import { coworkPluginStatus } from '../app/main/cowork-plugin-status'
import { readWebProfile } from '../app/main/web-profile'
import { profileShellDefaults, type ProfileState } from '../harness/shared/profile-contract'
import { tempDir } from './helpers/temp-dir.mjs'

const origin = 'https://team.example'
const group = 'fig-cowork'
const device = 'device-id'
const publicDer = ({ publicKey }: { publicKey: KeyObject }) => publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const digest = (body: string) => createHash('sha256').update(body).digest('base64url')

test('managed desktop verifies downloads and offline grants, isolates business failures and revokes stale tickets', async t => {
  const home = await tempDir(t, 'fig-managed-profile-')
  const source = await tempDir(t, 'fig-managed-archives-')
  const release = generateKeyPairSync('ed25519'), trial = generateKeyPairSync('ed25519'), decision = generateKeyPairSync('ed25519')
  const keys = [{ keyId: 'release', publicKey: publicDer(release), channel: 'release' }, { keyId: 'trial', publicKey: publicDer(trial), channel: 'test' }]
  const responses = new Map<string, Uint8Array<ArrayBuffer>>()
  const packageFor = async (title: string, keyId: 'release' | 'trial') => {
    const folder = join(source, title, 'package'), path = join(source, title + '.tgz')
    await mkdir(folder, { recursive: true })
    const name = '@fig-cowork/' + title, version = '0.2.0', layer = title === 'base' ? 'base' : 'business'
    const membership = layer === 'base' ? { layer, group } : { layer, group, plugin: title, requires: { '@fig-cowork/base': '^0.2.0' } }
    await writeFile(join(folder, 'package.json'), JSON.stringify({ name, version, engines: { dsh: '^0.2.2-rc.1' },
      dsh: { bundle: { patch: 'bundle.patch.yml' } }, figCowork: membership,
      figDevelopment: { version: 1, entry: 'cowork-' + title, module: './index.js' } }))
    await writeFile(join(folder, 'bundle.patch.yml'), '[]')
    await writeFile(join(folder, 'index.js'), 'export function apply() {}')
    execFileSync('tar', ['-czf', path, '-C', join(source, title), 'package'])
    const archive = await readFile(path)
    const sha256 = createHash('sha256').update(archive).digest('hex')
    const signature = sign(null, archive, (keyId === 'release' ? release : trial).privateKey).toString('base64')
    responses.set('/api/desktop/v1/packages/' + sha256, new Uint8Array(archive))
    responses.set('/api/desktop/v1/packages/' + sha256 + '.sig.json', new TextEncoder().encode(JSON.stringify({ keyId, sha256, algorithm: 'ed25519', signature })))
    return { name, version, layer, ...layer === 'business' ? { plugin: title } : {}, keyId, sha256, size: archive.length, url: origin + '/api/desktop/v1/packages/' + sha256 }
  }
  const base = await packageFor('base', 'release'), tasks = await packageFor('tasks', 'release'), rd = await packageFor('rd', 'release')
  const testPackage = await packageFor('preview', 'trial')
  const stored = new Map<string, unknown>()
  const vault = { async read<T>(key: string) { return structuredClone(stored.get(key)) as T | undefined },
    async save(key: string, value: unknown) { stored.set(key, structuredClone(value)) }, async clear(key: string) { stored.delete(key) } }
  let now = Date.parse('2026-11-27T12:00:00Z'), accountVersion = 1, manifestVersion = 1, manifests = 0, downloads = 0, issued = 0
  let offline = false, revoked = false, recoveryEpoch = 1, wrongTicketEpoch = false
  let profile = '', registeredKey: ReturnType<typeof createPublicKey>
  let plugins: Record<string, { active: false, off: string }> = {}
  let packages = [base, rd, tasks, testPackage], manifestKeys = keys
  let adjustGrant = false
  const posted: any[] = []
  // The file offers the test channel; the switch starts off (NOTICE 2026-12-13). Each manifest and package request's
  // X-Fig-Plugin-Channel is recorded.
  const channels: [string, string | null][] = []
  const client = new CoworkSession({ issuer: origin, origin, clientId: 'synthetic', testChannelOffered: true }, vault, async (input, request) => {
    if (offline) throw new TypeError('fetch failed', { cause: { code: 'ENETUNREACH' } })
    const url = new URL(String(input)), body = String(request?.body ?? ''), headers = new Headers(request?.headers)
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'member', name: 'Test Member',
      organization: { id: 'tenant', name: 'Test Team' }, grantVersion: accountVersion, plugins })
    if (url.pathname === '/api/desktop/v1/devices') {
      const values = JSON.parse(body)
      profile = values.profile
      registeredKey = createPublicKey({ key: Buffer.from(values.publicKey, 'base64url'), format: 'der', type: 'spki' })
      return Response.json({ id: device, recoveryEpoch, decisionKeys: [{ keyId: 'decision', publicKey: publicDer(decision) }],
        pluginCredential: 'plugin-fixture', pluginCredentialExpiresAt: new Date(now + 2 * offlinePluginLimit).toISOString() })
    }
    if (url.pathname === '/api/desktop/v1/devices/' + device)
      return revoked ? Response.json({ type: '/problems/unauthenticated', title: 'Device revoked', status: 401, code: 'unauthenticated', desktopCode: 'device_revoked' }, { status: 401 }) : Response.json({ id: device, profile, status: 'active', recoveryEpoch })
    const proof = [request?.method ?? 'GET', url.pathname, device, String(now), headers.get('x-cowork-nonce'), digest(body)].join('\n')
    assert.equal(request?.redirect, 'error')
    assert.equal(verify(null, Buffer.from(proof), registeredKey, Buffer.from(headers.get('x-cowork-proof')!, 'base64url')), true)
    assert.equal(headers.get('authorization'), url.pathname === '/team/v1/plugin-tickets' ? 'Bearer plugin-fixture' : 'Bearer login-fixture')
    if (url.pathname === '/api/desktop/v1/plugin-group') {
      channels.push(['manifest', headers.get('x-fig-plugin-channel')])
      manifests++
      if (adjustGrant) { accountVersion = manifestVersion; adjustGrant = false }
      return Response.json({ group, grantVersion: manifestVersion, trustedKeys: manifestKeys, packages })
    }
    if (url.pathname === '/team/v1/plugin-tickets') {
      issued++
      const { plugin, action } = JSON.parse(body)
      const value = { plugin, actions: [action], expiresAt: new Date(now + offlinePluginLimit).toISOString() }
      const segment = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url')
      const signed = segment({ alg: 'EdDSA', kid: 'decision' }) + '.' + segment({ ...value, keyId: 'decision',
        tenant: 'tenant', member: 'member', device, profile, recoveryEpoch: recoveryEpoch + Number(wrongTicketEpoch) })
      return Response.json({ ...value, ticket: signed + '.' + sign(null, Buffer.from(signed), decision.privateKey).toString('base64url') })
    }
    if (url.pathname.endsWith('/status')) { posted.push(JSON.parse(body)); return new Response(null, { status: 204 }) }
    const contents = responses.get(url.pathname)
    assert.ok(contents, url.pathname)
    channels.push(['package', headers.get('x-fig-plugin-channel')])
    downloads++
    return new Response(contents)
  }, () => now)
  const login = await client.current({ access: 'login-fixture', refresh: 'refresh-fixture', expires: now + 3 * offlinePluginLimit })
  const installedPath = join(home, 'profiles/web/package.json')
  await mkdir(join(home, 'profiles/web'), { recursive: true })
  await writeFile(installedPath, JSON.stringify({ dependencies: { sample: '^1.0.0' }, dsh: { profile: { bundles: ['sample'] } } }))
  const run = async (set: NonNullable<Awaited<ReturnType<typeof client.pluginsForStart>>>) => {
    const providers: string[] = []
    const states = await ensureExternalPlugins({ entries: set.entries, trustedKeys: set.keys, managedCowork: true, teamPlugins: set.identity.plugins,
      dshHome: home, dshRelease: '0.2.2-rc.5', onWorkbenchProvider: entry => providers.push(entry.id), plugin: async ([command, ...args]) => {
        const profile = JSON.parse(await readFile(installedPath, 'utf8'))
        for (const arg of args) {
          if (command === 'add') {
            const { name } = JSON.parse(await readFile(join(arg, 'package.json'), 'utf8'))
            profile.dependencies[name] = 'link:' + arg
            if (!profile.dsh.profile.bundles.includes(name)) profile.dsh.profile.bundles.push(name)
          } else {
            delete profile.dependencies[arg]
            profile.dsh.profile.bundles = profile.dsh.profile.bundles.filter((item: string) => item !== arg)
          }
        }
        await writeFile(installedPath, JSON.stringify(profile))
      } })
    return { states, providers }
  }
  const start = async () => (await client.pluginsForStart(profile, home, login.identity))!
  const first = await run(await start())
  assert.deepEqual(first.states.map(({ name, status, failure }) => [name, status, failure]),
    [[base.name, 'ready', undefined], [rd.name, 'ready', undefined], [tasks.name, 'ready', undefined], [testPackage.name, 'failed', 'key_untrusted']])
  assert.deepEqual(first.providers, ['cowork-rd'])
  assert.equal(downloads, 6, 'The test channel must not be downloaded on a managed Profile')
  assert.ok(channels.length && channels.every(([, value]) => value === null), 'switch off: no channel header ' + JSON.stringify(channels))
  assert.ok((await client.authorizeLocalJob(profile, 'tasks', 'audit')).expiresAt)
  assert.equal(issued, 1)
  offline = true
  assert.equal((await client.current(undefined, { offline: true })).profile, profile)
  assert.equal((await run(await start())).states.find(item => item.name === tasks.name)?.status, 'ready')
  await client.authorizeLocalJob(profile, 'tasks', 'audit')
  await assert.rejects(client.authorizeLocalJob(profile, 'tasks', 'write'))
  assert.equal(issued, 1)
  const firstProfile: ProfileState = { id: profile, edition: 'team', dshGeneration: 1, shell: profileShellDefaults(), plugins: first.states }
  const status = await coworkPluginStatus(home, firstProfile, '0.1.107', '0.2.2-rc.5', {}, new Set())
  await assert.rejects(client.reportPlugins(profile, status))
  offline = false
  await client.reportPlugins(profile)
  assert.equal(posted.length, 1)
  assert.ok(posted[0].plugins.some((item: any) => item.name === 'sample' && item.source === 'market'))
  assert.ok(!JSON.stringify(posted[0]).includes(home))
  assert.equal(posted[0].profileKind, 'release')
  assert.ok(!('computerName' in posted[0]), 'no computer name was read')

  manifestVersion = 2
  packages = [base, tasks]
  plugins = { rd: { active: false, off: 'member' }, preview: { active: false, off: 'requires' } }
  adjustGrant = true // manifest arrives ahead of the session snapshot
  const before = manifests
  const second = await run(await start())
  assert.equal(manifests - before, 2)
  assert.equal(downloads, 6, 'The authorized archive is re-verified and reused')
  assert.deepEqual(second.providers, [])
  assert.equal(second.states.find(item => item.plugin === 'rd')?.unavailable?.off, 'member')
  assert.ok(!(await readWebProfile(home))?.bundles.includes(rd.name))
  assert.equal(second.states.find(item => item.plugin === 'preview')?.unavailable?.off, 'requires')
  const offStatus = await coworkPluginStatus(home, { ...firstProfile, plugins: second.states }, '0.1.107', '0.2.2-rc.5', {}, new Set())
  assert.deepEqual(offStatus.groups[0].business.find(item => item.plugin === 'rd')?.packages, [])
  await assert.rejects(client.authorizeLocalJob(profile, 'rd', 'write'), CoworkAuthorizationExpired)

  wrongTicketEpoch = true
  await assert.rejects(client.authorizeLocalJob(profile, 'tasks', 'audit'), /COWORK_JOB_TICKET/)
  wrongTicketEpoch = false
  await client.authorizeLocalJob(profile, 'tasks', 'audit')
  now += offlinePluginLimit - 30 * 60_000
  offline = true
  await client.authorizeLocalJob(profile, 'tasks', 'audit') // renewal unavailable; the existing ticket still covers the action
  now += 30 * 60_000
  await assert.rejects(client.authorizeLocalJob(profile, 'tasks', 'audit'), CoworkAuthorizationExpired)
  await assert.rejects(client.current(undefined, { offline: true }), /COWORK_NETWORK/)
  offline = false
  recoveryEpoch = 2
  // Switch on: the manifest request asks for the test channel.
  client.setPluginTestChannel(true)
  channels.length = 0
  const extra = await packageFor('extra', 'release')
  packages = [base, tasks, extra]
  await run(await start())
  assert.deepEqual([...new Set(channels.map(([kind]) => kind))], ['manifest', 'package'], 'a new package is downloaded: ' + JSON.stringify(channels))
  assert.ok(channels.every(([, value]) => value === 'test'), 'switch on: the manifest and every download ask for the test channel ' + JSON.stringify(channels))
  await client.reportPlugins(profile, { ...status, sequence: 2 })
  assert.equal(posted.at(-1).profileKind, 'test', 'the test channel reports a test Profile')
  client.setPluginTestChannel(false)
  packages = [base, tasks]
  await assert.rejects(client.authorizeLocalJob(profile, 'tasks', 'audit')) // the previous device trust did not survive the epoch change

  manifestKeys = []
  const stopped = await run(await start())
  assert.equal(stopped.states.find(item => item.name === base.name)?.failure, 'key_untrusted')
  assert.deepEqual((await readWebProfile(home))?.bundles, ['sample'])
  revoked = true
  await assert.rejects(client.current(undefined, { offline: true }), CoworkAuthorizationExpired)
  offline = true
  await assert.rejects(client.current(undefined, { offline: true }), /COWORK_NETWORK/)
})

test('Cowork rejects invalid manifest addresses or ambiguous package identities', () => {
  const value = { group, grantVersion: 1, trustedKeys: [], packages: [{ name: '@fig-cowork/base', version: '1.0.0',
    keyId: 'key', sha256: 'a'.repeat(64), size: 1, layer: 'base', url: origin + '/api/desktop/v1/packages/' + 'a'.repeat(64) }] }
  assert.equal(readCoworkManifest(value, origin).packages.length, 1)
  // Contract v1: same origin, /api/desktop/v1/packages/{its sha256}, no query or fragment.
  for (const url of ['https://foreign.example/api/desktop/v1/packages/' + 'a'.repeat(64), origin + '/test.tgz', origin + '/api/desktop/v1/packages/' + 'b'.repeat(64),
    origin + '/api/desktop/v1/packages/' + 'a'.repeat(64) + '?x=1', origin + '/api/desktop/v1/packages/' + 'a'.repeat(64) + '#fragment'])
    assert.throws(() => readCoworkManifest({ ...value, packages: [{ ...value.packages[0], url }] }, origin), /MANIFEST/)
  assert.throws(() => readCoworkManifest({ ...value, packages: [...value.packages, ...value.packages] }, origin), /MANIFEST/)
  const config = { issuer: origin, origin, clientId: 'synthetic', pluginChannel: 'test' }
  assert.equal(coworkConnection(config, false)?.pluginChannel, undefined)
  assert.equal(coworkConnection(config, false, true)?.pluginChannel, 'test')
  // NOTICE 2026-12-13: the file only offers the channel; trusting it needs a development run or the 开发版插件 switch.
  assert.equal(coworkConnection(config, false)?.testChannelOffered, true)
  const plain = { issuer: origin, origin, clientId: 'synthetic' }
  assert.equal(coworkConnection(plain, false, true)?.pluginChannel, undefined, 'the switch alone does not open the channel')
  assert.equal(coworkConnection(plain, false, true)?.testChannelOffered, undefined)
  const signed = { ...value, trustedKeys: [{ keyId: 'test-key', channel: 'test', publicKey: publicDer(generateKeyPairSync('ed25519')) }] }
  assert.deepEqual(readCoworkManifest(signed, origin).trustedKeys, [])
  assert.equal(readCoworkManifest(signed, origin, true).trustedKeys[0]?.channel, 'test')
})

test('a retired signing key verifies only a package this Profile already holds (contract 08)', async t => {
  const home = await tempDir(t, 'fig-retired-key-')
  const retired = generateKeyPairSync('ed25519')
  const archive = Buffer.from('synthetic package bytes')
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const signature = JSON.stringify({ keyId: 'old-key', sha256, algorithm: 'ed25519', signature: sign(null, archive, retired.privateKey).toString('base64') })
  const pkg = { name: '@fig-cowork/base', version: '0.3.0', layer: 'base', keyId: 'old-key', sha256, size: archive.length,
    url: origin + '/api/desktop/v1/packages/' + sha256 }
  const value = { group, grantVersion: 1, packages: [pkg],
    trustedKeys: [{ keyId: 'old-key', channel: 'release', status: 'retired', publicKey: publicDer(retired) }] }
  const manifest = readCoworkManifest(value, origin)
  assert.equal(manifest.trustedKeys[0]?.status, 'retired')
  assert.equal(readCoworkManifest({ ...value, trustedKeys: [{ ...value.trustedKeys[0], status: 'active' }] }, origin).trustedKeys[0]?.status, undefined)
  assert.throws(() => readCoworkManifest({ ...value, trustedKeys: [{ ...value.trustedKeys[0], status: 'grace' }] }, origin), /MANIFEST/)
  // Not held yet: refused without downloading anything.
  let fetched = 0
  const get = async () => { fetched++; return new Response(archive) }
  const [fresh] = await coworkPackageEntries(home, manifest, get)
  assert.equal(fresh?.managed?.failure, 'key_untrusted')
  assert.equal(fetched, 0)
  // Already verified and cached before the key was retired: still accepted.
  const root = join(home, 'fig', 'cowork-downloads')
  await mkdir(root, { recursive: true })
  await writeFile(join(root, sha256 + '.tgz'), archive)
  await writeFile(join(root, sha256 + '.tgz.sig.json'), signature)
  const [held] = await coworkPackageEntries(home, manifest, get)
  assert.equal(held?.managed?.failure, undefined)
  assert.equal(fetched, 0)
})

test('a download that stops part way is a missing package, not a bad signature; a wrong package still is', async t => {
  const home = await tempDir(t, 'fig-download-stop-')
  const key = generateKeyPairSync('ed25519')
  const archive = Buffer.from('synthetic package bytes')
  const sha256 = createHash('sha256').update(archive).digest('hex')
  const signature = JSON.stringify({ keyId: 'key', sha256, algorithm: 'ed25519', signature: sign(null, archive, key.privateKey).toString('base64') })
  const manifest = readCoworkManifest({ group, grantVersion: 1, trustedKeys: [{ keyId: 'key', channel: 'release', publicKey: publicDer(key) }],
    packages: [{ name: '@fig-cowork/base', version: '0.3.0', layer: 'base', keyId: 'key', sha256, size: archive.length,
      url: origin + '/api/desktop/v1/packages/' + sha256 }] }, origin)
  // The body stream fails as an aborted fetch's does when its timeout passes mid-download.
  const stalled = () => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array([1])); controller.error(new DOMException('The operation timed out.', 'TimeoutError')) } }))
  const [stopped] = await coworkPackageEntries(home, manifest, async url => url.pathname.endsWith('.sig.json') ? new Response(signature) : stalled())
  assert.equal(stopped?.managed?.failure, 'package_missing')
  const [wrong] = await coworkPackageEntries(home, manifest, async url =>
    new Response(url.pathname.endsWith('.sig.json') ? signature : Buffer.from('other package bytes!!!')))
  assert.equal(wrong?.managed?.failure, 'signature_invalid')
})
