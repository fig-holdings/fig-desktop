import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import test from 'node:test'
import { CoworkAuthorizationExpired, CoworkSession, coworkVault } from '../app/main/cowork-session'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { coworkConnection, type CoworkGrant } from '../app/main/cowork-login'
import { startCoworkPluginBridge } from '../app/main/cowork-plugin-bridge'
// @ts-expect-error Host JS is checked separately by tsconfig.plugins.json.
import { coworkTeamCapability } from '../harness/shell-bridge/index.js'

test('Cowork enrolls only members, signs renewal with the enrolled device, and keeps the same Profile on sign-out', async () => {
  const records = new Map<string, unknown>()
  const vault = {
    async read<T>(key: string) { return records.get(key) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, value) },
    async clear(key: string) { records.delete(key) }
  }
  let now = 10_000, enrolled = 0, renewed = 0, pluginRenewed = 0, revoked = false, invited = false, publicKey = '', profile = ''
  let revokeBody: unknown
  let adminConsolePath: unknown
  const config = coworkConnection({issuer:'https://login.example/realms/test', origin:'https://team.example', clientId:'desktop'}, false)!
  const initial = (): CoworkGrant => ({access: 'initial-token', refresh:'renew-one', expires: now + 60_000})
  const pluginGrant = (token: string, lifetime: number) => ({ pluginCredential: token, pluginCredentialExpiresAt: new Date(now + lifetime).toISOString() })
  function checkProof(path: string, method: string, body: string, headers: Headers) {
    const key = createPublicKey({key: Buffer.from(publicKey, 'base64url'), type:'spki', format:'der'})
    const digest = createHash('sha256').update(body).digest('base64url')
    const proof = Buffer.from([method, path, 'device', String(now), headers.get('x-cowork-nonce'), digest].join('\n'))
    assert.equal(verify(null, proof, key, Buffer.from(headers.get('x-cowork-proof')!, 'base64url')), true)
    assert.equal(headers.get('x-cowork-device'), 'device')
  }
  const client = new CoworkSession(config, vault, async (input, options) => {
    const url = new URL(String(input)), headers = new Headers(options?.headers)
    const body = options?.body && JSON.parse(String(options.body))
    assert.equal(url.origin, 'https://team.example')
    assert.equal(options?.redirect, 'error')
    if (url.pathname === '/api/desktop/v1/session') {
      // Contract §8 point 1: Fig declares its organization model forwarder, so Cowork lists the organization routes.
      assert.equal(url.searchParams.get('capabilities'), 'org-model-forwarder')
      return Response.json({member:'one', name:'Test Member',
        organization: invited ? {id:'tenant', name:'Team', adminConsolePath} : null, models: {organizationProviders: ['org', 'fig-chatgpt']} })
    }
    if (url.pathname === '/api/desktop/v1/devices') {
      enrolled++
      publicKey = body.publicKey
      profile = body.profile
      return Response.json({id:'device', ...pluginGrant('plugin-initial', 75_000)})
    }
    if (url.pathname === '/api/desktop/v1/session/refresh') {
      assert.equal(body.refresh_token, 'renew-one')
      checkProof(url.pathname, 'POST', body.refresh_token, headers)
      renewed++
      return Response.json({access_token:'updated-token', refresh_token:'renew-two', expires_in:600})
    }
    if (url.pathname.endsWith('/plugin-credential')) {
      if (revoked) return Response.json({ type: '/problems/unauthenticated', title: 'Device revoked', status: 401, code: 'unauthenticated', desktopCode: 'device_revoked' }, { status: 401 })
      assert.equal(headers.get('authorization'), 'Bearer updated-token')
      checkProof(url.pathname, 'POST', String(options?.body), headers)
      pluginRenewed++
      return Response.json(pluginGrant('plugin-updated', 600_000))
    }
    if (url.pathname.endsWith('/revoke')) {
      revokeBody = body
      return new Response(null, { status: 204 })
    }
    assert.equal(url.pathname, '/api/desktop/v1/devices/device')
    if (revoked) return Response.json({ type: '/problems/forbidden', title: 'Forbidden', status: 403, code: 'forbidden', detail: 'server detail' }, { status: 403 })
    return Response.json({ id: 'device', profile, status: 'active', registeredAt: '1970-01-01T00:00:00Z', lastSeenAt: '1970-01-01T00:00:00Z' })
  }, () => now)

  assert.equal((await client.current(initial())).profile, undefined)
  assert.equal(enrolled, 0)
  invited = true
  const first = await client.current()
  assert.ok(first.profile)
  const get = { method: 'GET', path: '/team/v1/sample?page=2' }
  const put = { method: 'PUT', path: '/team/v1/sample', bodySha256: createHash('sha256').update('{"a":1}').digest('base64url') }
  const before = await client.authorizeTeamRequest(profile, get)
  assert.equal(before.origin, config.origin)
  assert.equal(before.headers.authorization, 'Bearer plugin-initial')
  checkProof('/team/v1/sample', 'GET', '', new Headers(before.headers))
  await assert.rejects(client.authorizeTeamRequest('another-profile', get), CoworkAuthorizationExpired)
  for (const path of ['/api/desktop/v1/session', '//outside.example/team/v1/read', '/team/v1/../desktop/admin', '/team/v1/a%2fb'])
    await assert.rejects(client.authorizeTeamRequest(profile, { method: 'GET', path }), /COWORK_TEAM_REQUEST/)
  // Confirmation contract v1: the person's own action is signed only once main says the person agreed.
  const publish = { method: 'POST', path: '/team/v1/items/item-1/publish', bodySha256: put.bodySha256, confirm: { action: 'publish', target: 'Task title' } }
  assert.equal(before.headers['x-cowork-confirm'], undefined)
  await assert.rejects(client.authorizeTeamRequest(profile, publish), /COWORK_CONFIRM_DECLINED/)
  await assert.rejects(client.authorizeTeamRequest(profile, { ...publish, confirm: { action: 'progress', target: 'Task title' } }, true), /COWORK_TEAM_REQUEST/)
  const confirmed = await client.authorizeTeamRequest(profile, publish, true)
  const confirmKey = createPublicKey({key: Buffer.from(publicKey, 'base64url'), type:'spki', format:'der'})
  const confirmText = (action: string, digest: string) => Buffer.from(['cowork-confirm/v1', action, 'POST', '/team/v1/items/item-1/publish', digest,
    confirmed.headers['x-cowork-time'], confirmed.headers['x-cowork-nonce']].join('\n'), 'utf8')
  const signature = Buffer.from(confirmed.headers['x-cowork-confirm'], 'base64url')
  assert.equal(verify(null, confirmText('publish', put.bodySha256), confirmKey, signature), true)
  assert.equal(verify(null, confirmText('approve', put.bodySha256), confirmKey, signature), false)
  checkProof('/team/v1/items/item-1/publish', 'POST', '{"a":1}', new Headers(confirmed.headers))
  const bodiless = await client.authorizeTeamRequest(profile, { method: 'POST', path: '/team/v1/splits/s-1/activate', confirm: { action: 'split_activate', target: 'Plan' } }, true)
  assert.equal(verify(null, Buffer.from(['cowork-confirm/v1', 'split_activate', 'POST', '/team/v1/splits/s-1/activate', '-',
    bodiless.headers['x-cowork-time'], bodiless.headers['x-cowork-nonce']].join('\n')), confirmKey, Buffer.from(bodiless.headers['x-cowork-confirm'], 'base64url')), true)
  // Contract §8 point 3: an organization model call is signed as a /team/v1 one, over its body; only the three routes.
  const modelBody = '{ "model": "deepseek-chat" }', modelDigest = createHash('sha256').update(modelBody).digest('base64url')
  const model = await client.authorizeModelRequest(profile, 'POST', '/model/v1/responses', modelDigest)
  assert.equal(model.headers.authorization, 'Bearer plugin-initial')
  assert.equal(model.headers['x-cowork-confirm'], undefined)
  checkProof('/model/v1/responses', 'POST', modelBody, new Headers(model.headers))
  checkProof('/model/v1/models', 'GET', '', new Headers((await client.authorizeModelRequest(profile, 'GET', '/model/v1/models', createHash('sha256').update('').digest('base64url'))).headers))
  // #346: Anthropic Messages, and Gemini's streaming call with the model reference's colons in the path, signed as they are.
  checkProof('/model/v1/messages', 'POST', modelBody, new Headers((await client.authorizeModelRequest(profile, 'POST', '/model/v1/messages', modelDigest)).headers))
  const gemini = '/model/v1beta/models/org:gemini-2.5-pro:streamGenerateContent'
  checkProof(gemini, 'POST', modelBody, new Headers((await client.authorizeModelRequest(profile, 'POST', gemini, modelDigest)).headers))
  for (const [method, path] of [['GET', '/model/v1/responses'], ['POST', '/model/v1/embeddings'], ['POST', '/team/v1/sample'], ['POST', '/model/v1/responses?x=1'],
    ['GET', gemini], ['POST', gemini + '?alt=sse'], ['POST', '/model/v1beta/models/org:x:generateContent'], ['POST', '/model/v1beta/models/../x:streamGenerateContent'],
    ['POST', '/model/v1beta/models/a//b:streamGenerateContent'], ['POST', '/model/v1/messages/batches']])
    await assert.rejects(client.authorizeModelRequest(profile, method, path, modelDigest), /COWORK_MODEL_REQUEST/)
  await assert.rejects(client.authorizeModelRequest(profile, 'POST', '/model/v1/responses', 'not-a-digest'), /COWORK_MODEL_REQUEST/)
  await assert.rejects(client.authorizeModelRequest('another-profile', 'POST', '/model/v1/responses', modelDigest), CoworkAuthorizationExpired)
  assert.deepEqual(first.identity.models.organizationProviders, ['org'])
  assert.equal(enrolled, 1)
  assert.equal(first.identity.organization?.adminConsoleUrl, undefined)
  adminConsolePath = '/admin'
  assert.equal((await client.current()).identity.organization?.adminConsoleUrl, 'https://team.example/admin')
  for (const invalid of ['//other.example/admin', '/\\other.example/admin', 'https://other.example/admin', '//user@team.example/admin']) {
    adminConsolePath = invalid
    assert.equal((await client.current()).identity.organization?.adminConsoleUrl, undefined)
  }
  await client.signOut()
  await assert.rejects(client.current(), CoworkAuthorizationExpired)
  await assert.rejects(client.authorizeTeamRequest(profile, get), CoworkAuthorizationExpired)
  assert.equal((await client.current(initial())).profile, first.profile)
  assert.equal(enrolled, 1)
  now += 55_000
  const [one, two] = await Promise.all([client.authorizeTeamRequest(profile, put), client.authorizeTeamRequest(profile, get)])
  assert.equal(renewed, 1)
  assert.equal(pluginRenewed, 1)
  assert.equal(one.headers.authorization, 'Bearer plugin-updated')
  checkProof(put.path, 'PUT', '{"a":1}', new Headers(one.headers))
  assert.notEqual(one.headers['x-cowork-nonce'], two.headers['x-cowork-nonce'])
  revoked = true
  await assert.rejects(client.current(undefined, {registeredOnly:true}), { name: 'Error', message: 'forbidden' })
  await assert.rejects(client.authorizeTeamRequest(profile, get), CoworkAuthorizationExpired)
  assert.doesNotMatch(JSON.stringify(records.get('device')), /plugin-updated/)
  // Re-enable the mock device to exercise the user's separate, explicit revocation action.
  revoked = false
  await client.revokeDevice(profile, 'Test device no longer in use')
  assert.deepEqual(revokeBody, { reason: 'Test device no longer in use' })
  assert.equal(records.has('device'), false)
  assert.equal(records.has('session'), false)
})

test('Cowork Host bridge requires its one-launch capability and closes on stop', async t => {
  const stop = new AbortController()
  t.after(() => stop.abort())
  const cap = 'a'.repeat(64)
  const calls: string[] = []
  const bridge = await startCoworkPluginBridge(cap, stop.signal, async request => {
    calls.push(request.path)
    return { origin: 'https://team.example', headers: { authorization: 'Bearer synthetic-plugin' }, expiresAt: '2026-12-24T00:00:00Z' }
  })
  const url = `http://127.0.0.1:${bridge.port}/authorize`
  const send = (headers: Record<string, string>) => fetch(url, { method: 'POST', headers, body: JSON.stringify({ method: 'GET', path: '/team/v1/test' }) })
  assert.equal((await send({})).status, 404)
  assert.equal((await send({ authorization: `Bearer ${cap}`, origin: 'http://127.0.0.1:1' })).status, 404)
  assert.deepEqual(calls, [])
  const response = await send({ authorization: `Bearer ${cap}` })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal((await response.json()).headers.authorization, 'Bearer synthetic-plugin')
  assert.deepEqual(calls, ['/team/v1/test'])
  stop.abort()
  await assert.rejects(send({ authorization: `Bearer ${cap}` }))
})

test('Cowork Host bridge asks the person before authorizing a confirmed action, and signs nothing when declined', async t => {
  const stop = new AbortController()
  t.after(() => stop.abort())
  const cap = 'b'.repeat(64)
  const asked: unknown[] = [], signed: boolean[] = []
  let answer = true
  const authorize = async (_request: any, confirmed: boolean) => {
    signed.push(confirmed)
    return { origin: 'https://team.example', headers: { authorization: 'Bearer synthetic-plugin' }, expiresAt: '2026-12-24T00:00:00Z' }
  }
  const managed = { job: async () => ({ expiresAt: '2026-12-24T00:00:00Z' }),
    confirm: async (action: unknown, target: unknown) => { asked.push([action, target]); return answer } }
  const send = (port: number, body: unknown) => fetch(`http://127.0.0.1:${port}/authorize`, { method: 'POST',
    headers: { authorization: `Bearer ${cap}` }, body: JSON.stringify(body) })
  const bridge = await startCoworkPluginBridge(cap, stop.signal, authorize, managed)
  const request = { method: 'POST', path: '/team/v1/items/item-1/publish', confirm: { action: 'publish', target: 'Task title' } }
  assert.equal((await send(bridge.port, request)).status, 200)
  assert.deepEqual(asked, [['publish', 'Task title']])
  assert.deepEqual(signed, [true])
  answer = false
  assert.equal((await send(bridge.port, request)).status, 409)
  assert.deepEqual(signed, [true])
  // A plain request is not asked about and is not marked confirmed.
  assert.equal((await send(bridge.port, { method: 'GET', path: '/team/v1/items' })).status, 200)
  assert.equal(asked.length, 2)
  assert.deepEqual(signed, [true, false])
  // A personal-style Host bridge (not managed) has no dialog, so a confirmed action is refused.
  const unmanaged = await startCoworkPluginBridge(cap, stop.signal, authorize)
  assert.equal((await send(unmanaged.port, request)).status, 409)
  assert.deepEqual(signed, [true, false])
  // The Host side (shell-bridge `coworkTeam.authorize`) turns the refusal into COWORK_CONFIRM_DECLINED for the plugin.
  const team = coworkTeamCapability(bridge.port, cap, true)
  await assert.rejects(team.authorize(request), /COWORK_CONFIRM_DECLINED/)
  answer = true
  assert.equal((await team.authorize(request)).headers.authorization, 'Bearer synthetic-plugin')
})

test('Cowork Host bridge logs why a request failed with 503, and nothing for an expired sign-in', async t => {
  const stop = new AbortController()
  t.after(() => stop.abort())
  const cap = 'c'.repeat(64), lines: string[] = []
  let fail: Error = new Error('COWORK_PLUGIN_CREDENTIAL')
  const bridge = await startCoworkPluginBridge(cap, stop.signal, async () => { throw fail }, undefined, line => lines.push(line))
  const send = () => fetch(`http://127.0.0.1:${bridge.port}/authorize`, { method: 'POST',
    headers: { authorization: `Bearer ${cap}` }, body: JSON.stringify({ method: 'GET', path: '/team/v1/items' }) })
  assert.equal((await send()).status, 503)
  assert.deepEqual(lines, ['Cowork plugin bridge /authorize failed: COWORK_PLUGIN_CREDENTIAL'])
  fail = new CoworkAuthorizationExpired()
  assert.equal((await send()).status, 401)
  assert.equal(lines.length, 1)
})

test('a vault record the keychain can no longer open reads as missing, so Cowork asks to sign in again', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fig-vault-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const keychain = { isEncryptionAvailable: () => true, encryptString: (text: string) => Buffer.from(text),
    decryptString: () => { throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.') } }
  await mkdir(join(root, 'cowork'), { recursive: true })
  await writeFile(join(root, 'cowork', 'session.json'), JSON.stringify({ sealed: 'AAAA' }))
  const vault = coworkVault(root, keychain)
  assert.equal(await vault.read('session'), undefined)
  await writeFile(join(root, 'cowork', 'session.json'), '{damaged')
  assert.equal(await vault.read('session'), undefined)
  const session = new CoworkSession(coworkConnection({ issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'fig' }, false)!, vault)
  await assert.rejects(session.current(), CoworkAuthorizationExpired)
})

test('each member keeps their own device on this Mac: another member signing in parks it, and the first gets it back', async () => {
  const records = new Map<string, unknown>()
  const vault = {
    async read<T>(key: string) { return structuredClone(records.get(key)) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
    async clear(key: string) { records.delete(key) }
  }
  const registered: { member: string, profile: string, label?: string }[] = []
  const devices = new Map<string, { member: string, profile: string }>()
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const client = new CoworkSession(config, vault, async (input, options) => {
    const url = new URL(String(input)), headers = new Headers(options?.headers)
    const member = headers.get('authorization')!.replace('Bearer token-', '')
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member, name: member, organization: { id: 'tenant', name: 'Team' }, models: {} })
    if (url.pathname === '/api/desktop/v1/devices') {
      const body = JSON.parse(String(options?.body))
      const id = 'device-' + (registered.length + 1)
      registered.push({ member, profile: body.profile, label: body.label })
      devices.set(id, { member, profile: body.profile })
      return Response.json({ id, pluginCredential: 'plugin-' + id, pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    }
    const id = decodeURIComponent(url.pathname.split('/').pop()!)
    const device = devices.get(id)!
    return Response.json({ id, profile: device.profile, status: 'active', registeredAt: '1970-01-01T00:00:00Z', lastSeenAt: '1970-01-01T00:00:00Z' })
  }, Date.now, 'Fig Desktop test · macOS · arm64')
  const grant = (member: string): CoworkGrant => ({ access: 'token-' + member, refresh: 'refresh-' + member, expires: Date.now() + 600_000 })
  const a = await client.current(grant('alice'))
  const b = await client.current(grant('bob'))
  assert.notEqual(b.profile, a.profile)
  const again = await client.current(grant('alice'))
  assert.equal(again.profile, a.profile, 'alice is back on her own Profile')
  assert.deepEqual(registered.map(item => item.member), ['alice', 'bob'], 'no new device for alice')
  assert.equal(registered[0]!.label, 'Fig Desktop test · macOS · arm64')
  const backToBob = await client.current(grant('bob'))
  assert.equal(backToBob.profile, b.profile)
  assert.equal(registered.length, 2)
})

test('a tentative 401 keeps the plugin grant and credential for the second look; a final one or a revoked device drops them', async () => {
  for (const [route, code, tentative, kept] of [
    ['/api/desktop/v1/session', 'unauthenticated', true, true],
    ['/api/desktop/v1/devices/device', 'unauthenticated', true, true],
    ['/api/desktop/v1/devices/device', 'unauthenticated', false, false],
    ['/api/desktop/v1/devices/device', 'device_revoked', true, false],
  ] as const) {
    const records = new Map<string, unknown>()
    const vault = {
      async read<T>(key: string) { return structuredClone(records.get(key)) as T | undefined },
      async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
      async clear(key: string) { records.delete(key) }
    }
    let refuse = false
    const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
    const client = new CoworkSession(config, vault, async input => {
      const url = new URL(String(input))
      if (refuse && url.pathname === route)
        return Response.json({ type: '/problems/unauthenticated', status: 401, code: 'unauthenticated', desktopCode: code }, { status: 401 })
      if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'one', name: 'Member', organization: { id: 'tenant', name: 'Team' } })
      if (url.pathname === '/api/desktop/v1/devices') return Response.json({ id: 'device', pluginCredential: 'token', pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
      if (url.pathname === '/api/desktop/v1/devices/device') return Response.json({ id: 'device', status: 'active' })
      throw new Error('unexpected ' + url.pathname)
    })
    await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 })
    records.set('plugin-grant', { marker: true })
    refuse = true
    await assert.rejects(client.current(undefined, { registeredOnly: true, tentative }), CoworkAuthorizationExpired)
    const label = `${route} ${code} tentative=${tentative}`
    assert.equal(records.has('plugin-grant'), kept, label)
    assert.equal(Boolean((records.get('device') as { pluginCredential?: unknown })?.pluginCredential), kept, label)
  }
})

test('a confirmed action without a display target is signed as one with a target; another target type is refused', async () => {
  const records = new Map<string, unknown>()
  const vault = {
    async read<T>(key: string) { return structuredClone(records.get(key)) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
    async clear(key: string) { records.delete(key) }
  }
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const client = new CoworkSession(config, vault, async input => {
    const url = new URL(String(input))
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'one', name: 'Member', organization: { id: 'tenant', name: 'Team' } })
    if (url.pathname === '/api/desktop/v1/devices') return Response.json({ id: 'device', pluginCredential: 'token', pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    throw new Error('unexpected ' + url.pathname)
  })
  const { profile } = await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 })
  const request = { method: 'POST', path: '/team/v1/items/item-1/publish' }
  const untargeted = await client.authorizeTeamRequest(profile!, { ...request, confirm: { action: 'publish' } }, true)
  assert.ok(untargeted.headers['x-cowork-confirm'])
  await assert.rejects(client.authorizeTeamRequest(profile!, { ...request, confirm: { action: 'publish', target: 7 as unknown as string } }, true), /COWORK_TEAM_REQUEST/)
})

test('code review 1: a renew request issues a new plugin credential; two-step and organization refusals keep Cowork\'s reason and page', async () => {
  const { CoworkApiError, problemActionUrl } = await import('../app/main/cowork-session')
  const records = new Map<string, unknown>()
  const vault = {
    async read<T>(key: string) { return structuredClone(records.get(key)) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
    async clear(key: string) { records.delete(key) }
  }
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  let issued = 0, refusal: Response | undefined
  const client = new CoworkSession(config, vault, async input => {
    const url = new URL(String(input))
    if (refusal) return refusal
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'one', name: 'Member', organization: { id: 'tenant', name: 'Team' } })
    if (url.pathname === '/api/desktop/v1/devices') return Response.json({ id: 'device', pluginCredential: 'token-0', pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    if (url.pathname === '/api/desktop/v1/devices/device') return Response.json({ id: 'device', status: 'active' })
    if (url.pathname === '/api/desktop/v1/devices/device/plugin-credential')
      return Response.json({ pluginCredential: 'token-' + ++issued, pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    throw new Error('unexpected ' + url.pathname)
  })
  const { profile } = await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 })
  const request = { method: 'GET', path: '/team/v1/me' }
  assert.equal((await client.authorizeTeamRequest(profile!, request)).headers.authorization, 'Bearer token-0', 'the cached one')
  assert.equal((await client.authorizeTeamRequest(profile!, { ...request, renew: true })).headers.authorization, 'Bearer token-1')
  assert.equal((await client.authorizeTeamRequest(profile!, request)).headers.authorization, 'Bearer token-1', 'the new one is kept')
  // A new sign-in on this device supersedes that credential (U6 12-06): the next call renews instead of handing it back.
  assert.equal((await client.current({ access: 'b', refresh: 'r2', expires: Date.now() + 600_000 })).profile, profile)
  assert.equal((await client.authorizeTeamRequest(profile!, request)).headers.authorization, 'Bearer token-2', 'not the superseded one')
  assert.equal((await client.authorizeTeamRequest(profile!, request)).headers.authorization, 'Bearer token-2')
  // Reading the session without a new sign-in keeps it.
  await client.current()
  assert.equal((await client.authorizeTeamRequest(profile!, request)).headers.authorization, 'Bearer token-2')
  await assert.rejects(client.authorizeTeamRequest(profile!, { ...request, renew: 'yes' as unknown as true }), /COWORK_TEAM_REQUEST/)

  for (const code of ['mfa_enrollment_required', 'mfa_rebind_required', 'org_platform_disabled', 'org_closed']) {
    refusal = Response.json({ type: '/problems/forbidden/' + code, code: 'forbidden', reason: 'Reason ' + code,
      actionUrl: 'https://team.example/account/security' }, { status: 403 })
    const error = await client.current(undefined, { registeredOnly: true }).then(() => undefined, error => error)
    assert.ok(error instanceof CoworkApiError, code)
    assert.equal(error.code, code)
    assert.equal(error.reason, 'Reason ' + code)
    assert.equal(error.actionUrl, 'https://team.example/account/security')
  }
  refusal = Response.json({ code: 'session_expired', reason: 'Your password was reset.' }, { status: 401 })
  const ended = await client.current(undefined, { registeredOnly: true }).then(() => undefined, error => error)
  assert.ok(ended instanceof CoworkAuthorizationExpired)
  assert.equal(ended.message, 'session_expired')
  assert.equal(ended.reason, 'Your password was reset.')

  assert.equal(problemActionUrl({ actionUrl: 'https://team.example/mfa?step=1' }, 'https://team.example'), 'https://team.example/mfa?step=1')
  for (const actionUrl of ['http://team.example/mfa', 'https://evil.example/mfa', 'https://user:pw@team.example/', 'javascript:alert(1)', 7])
    assert.equal(problemActionUrl({ actionUrl }, 'https://team.example'), undefined, String(actionUrl))
})
