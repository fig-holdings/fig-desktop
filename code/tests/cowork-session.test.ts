import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import test from 'node:test'
import { ConfirmPreviewRefused, CoworkApiError, CoworkAuthorizationExpired, CoworkSession, confirmedActions, coworkVault, deviceComputerName } from '../app/main/cowork-session'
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
  const bodiless = await client.authorizeTeamRequest(profile, { method: 'POST', path: '/team/v1/rd/split-drafts/d-1/confirm', confirm: { action: 'publish', target: 'Plan' } }, true)
  assert.equal(verify(null, Buffer.from(['cowork-confirm/v1', 'publish', 'POST', '/team/v1/rd/split-drafts/d-1/confirm', '-',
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
  // Review 16 M6: the limit counts bytes, and a request past it is 413, not 503 (Cowork unreachable).
  const wide = '中'.repeat(1_500_000)  // 1.5 M characters, 4.5 MB: under 4 MiB as characters, over it as bytes
  const big = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${cap}` }, body: JSON.stringify({ method: 'GET', path: '/team/v1/test', pad: wide }) }).catch(() => undefined)
  assert.equal(big?.status, 413)
  assert.deepEqual(calls, ['/team/v1/test'], 'nothing past the limit is authorized')
  // The Host side reads 413 as a refused request, not as Cowork unreachable (review 16 follow-up).
  await assert.rejects(coworkTeamCapability(bridge.port, cap).authorize({ method: 'GET', path: '/team/v1/test', pad: wide } as any), /COWORK_TEAM_REQUEST/)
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
  const registered: { member: string, profile: string, label?: string, computerName?: string, profileKind?: string }[] = []
  const devices = new Map<string, { member: string, profile: string }>()
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const client = new CoworkSession(config, vault, async (input, options) => {
    const url = new URL(String(input)), headers = new Headers(options?.headers)
    const member = headers.get('authorization')!.replace('Bearer token-', '')
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member, name: member, organization: { id: 'tenant', name: 'Team' }, models: {} })
    if (url.pathname === '/api/desktop/v1/devices') {
      const body = JSON.parse(String(options?.body))
      const id = 'device-' + (registered.length + 1)
      registered.push({ member, profile: body.profile, label: body.label, computerName: body.computerName, profileKind: body.profileKind })
      devices.set(id, { member, profile: body.profile })
      return Response.json({ id, pluginCredential: 'plugin-' + id, pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    }
    const id = decodeURIComponent(url.pathname.split('/').pop()!)
    const device = devices.get(id)!
    return Response.json({ id, profile: device.profile, status: 'active', registeredAt: '1970-01-01T00:00:00Z', lastSeenAt: '1970-01-01T00:00:00Z' })
  }, Date.now, { label: 'Fig Desktop test · macOS · arm64', computerName: '  Alice’s MacBook\u0007 Air\n' })
  const grant = (member: string): CoworkGrant => ({ access: 'token-' + member, refresh: 'refresh-' + member, expires: Date.now() + 600_000 })
  const a = await client.current(grant('alice'))
  const b = await client.current(grant('bob'))
  assert.notEqual(b.profile, a.profile)
  const again = await client.current(grant('alice'))
  assert.equal(again.profile, a.profile, 'alice is back on her own Profile')
  assert.deepEqual(registered.map(item => item.member), ['alice', 'bob'], 'no new device for alice')
  assert.equal(registered[0]!.label, 'Fig Desktop test · macOS · arm64')
  assert.equal(registered[0]!.computerName, 'Alice’s MacBook Air')
  assert.equal(registered[0]!.profileKind, 'release')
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

function memoryVault() {
  const records = new Map<string, unknown>()
  return { records, vault: {
    async read<T>(key: string) { return structuredClone(records.get(key)) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
    async clear(key: string) { records.delete(key) }
  } }
}

test('audit F-1: each of the five restriction 403s drops the offline plugin grant and its job tickets; another refusal keeps it', async () => {
  const { CoworkApiError, shownForbidden } = await import('../app/main/cowork-session')
  assert.deepEqual([...shownForbidden].sort(), ['mfa_enrollment_required', 'mfa_rebind_required', 'org_closed', 'org_platform_disabled', 'restricted_session'])
  for (const code of [...shownForbidden, 'rate_limited']) {
    const { records, vault } = memoryVault()
    let refusal: Response | undefined
    const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
    const client = new CoworkSession(config, vault, async input => {
      const url = new URL(String(input))
      if (refusal) return refusal
      if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'one', name: 'Member', organization: { id: 'tenant', name: 'Team' } })
      if (url.pathname === '/api/desktop/v1/devices') return Response.json({ id: 'device', pluginCredential: 'token', pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
      if (url.pathname === '/api/desktop/v1/devices/device') return Response.json({ id: 'device', status: 'active' })
      throw new Error('unexpected ' + url.pathname)
    })
    await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 })
    records.set('plugin-grant', { marker: true, tickets: { tasks: 'synthetic-ticket' } })
    // restricted_session and the two-step codes are named by `type` (code forbidden); the organization ones by code too.
    refusal = code === 'rate_limited' ? Response.json({ code }, { status: 429 }) : Response.json({ type: '/problems/forbidden/' + code, code: 'forbidden', reason: 'r' }, { status: 403 })
    const error = await client.current(undefined, { registeredOnly: true }).then(() => undefined, error => error)
    assert.ok(error instanceof CoworkApiError, code)
    assert.equal(error.code, code)
    assert.equal(records.has('plugin-grant'), code === 'rate_limited', code)
  }
})

test('audit F-7: a refusal body over 64 KB is not read whole, and the refusal still reads as unavailable', async () => {
  const { CoworkApiError, readLimited, boundedJson } = await import('../app/main/cowork-session')
  let pulled = 0
  const huge = () => new Response(new ReadableStream({
    pull(controller) { pulled++; controller.enqueue(new Uint8Array(16 * 1024).fill(120)); if (pulled > 512) controller.close() }
  }), { status: 500 })
  assert.equal(await readLimited(huge()), undefined)
  assert.ok(pulled < 16, `stopped after ${pulled} chunks of 8 MB`)
  assert.deepEqual(await boundedJson(Response.json({ code: 'x' })), { code: 'x' })
  pulled = 0
  const { vault } = memoryVault()
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const client = new CoworkSession(config, vault, async () => huge())
  const error = await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 }).then(() => undefined, error => error)
  assert.ok(error instanceof CoworkApiError)
  assert.equal(error.code, 'unavailable')
  assert.ok(pulled < 16)
})

test('audit F-4: a confirmed action is signed only for its own contract route, and main names the resource from that path', async () => {
  const { confirmRoutes, confirmationResource, teamConfirmation } = await import('../app/main/cowork-session')
  assert.deepEqual(Object.keys(confirmRoutes).sort(), [...confirmedActions].sort(), 'every confirmed action has its contract routes')
  assert.deepEqual(confirmationResource('review', 'POST', '/team/v1/items/it_1/rounds/r_2/review'),
    { route: '/team/v1/items/{itemId}/rounds/{roundId}/review', ids: [{ name: 'itemId', value: 'it_1' }, { name: 'roundId', value: 'r_2' }] })
  assert.deepEqual(confirmationResource('publish', 'POST', '/team/v1/items'), { route: '/team/v1/items', ids: [] })
  assert.deepEqual(confirmationResource('deliver', 'POST', '/team/v1/rd/items/it_1/close'),
    { route: '/team/v1/rd/items/{itemId}/close', ids: [{ name: 'itemId', value: 'it_1' }] })
  assert.deepEqual(confirmationResource('publish', 'POST', '/team/v1/rd/split-drafts/d_1/confirm'),
    { route: '/team/v1/rd/split-drafts/{draftId}/confirm', ids: [{ name: 'draftId', value: 'd_1' }] })
  assert.deepEqual(confirmationResource('review', 'POST', '/team/v1/items/it_1/prs/pr_9/review-agent'),
    { route: '/team/v1/items/{itemId}/prs/{prId}/review-agent', ids: [{ name: 'itemId', value: 'it_1' }, { name: 'prId', value: 'pr_9' }] })
  for (const [action, method, path] of [
    ['publish', 'POST', '/team/v1/items/it_1/cancel'], // another action's route
    ['approve', 'POST', '/team/v1/items/it_1/publish'],
    ['publish', 'PUT', '/team/v1/items/it_1/publish'], // the wrong method
    ['publish', 'POST', '/team/v1/items/it_1/publish/extra'],
    ['publish', 'POST', '/team/v1/items/../publish'],
    ['publish', 'POST', '/team/v1/items//publish'],
    ['model_api', 'POST', '/team/v1/me/model-apis/key'],
    ['toString', 'GET', '/team/v1/items'],
  ] as const) assert.equal(confirmationResource(action, method, path), undefined, `${action} ${method} ${path}`)
  assert.deepEqual(teamConfirmation({ method: 'POST', path: '/team/v1/items/it_1/publish?x=1', confirm: { action: 'publish', target: 'Shown title' } }),
    { action: 'publish', target: 'Shown title', method: 'POST', path: '/team/v1/items/it_1/publish', resource: { route: '/team/v1/items/{itemId}/publish', ids: [{ name: 'itemId', value: 'it_1' }] } })
  // A body for the preview (F-4 b): needed with a body digest, and only as the bytes that digest names.
  const review = { method: 'POST', path: '/team/v1/items/it_1/rounds/r_2/review', confirm: { action: 'review' } }
  const text = '{"verdict":"pass"}', sha = createHash('sha256').update(text).digest('base64url')
  assert.deepEqual(teamConfirmation({ ...review, bodySha256: sha, body: text }), { action: 'review', method: 'POST', path: review.path,
    resource: { route: '/team/v1/items/{itemId}/rounds/{roundId}/review', ids: [{ name: 'itemId', value: 'it_1' }, { name: 'roundId', value: 'r_2' }] },
    bodySha256: sha, body: text })
  assert.throws(() => teamConfirmation({ ...review, bodySha256: sha }), /COWORK_TEAM_REQUEST/, 'a digest without its body')
  assert.throws(() => teamConfirmation({ ...review, bodySha256: sha, body: '{"verdict":"return"}' }), /COWORK_TEAM_REQUEST/, 'another body')
  assert.throws(() => teamConfirmation({ ...review, body: text }), /COWORK_TEAM_REQUEST/, 'a body without its digest')
  assert.throws(() => teamConfirmation({ ...review, bodySha256: sha, body: 7 as unknown as string }), /COWORK_TEAM_REQUEST/)
  assert.throws(() => teamConfirmation({ method: 'POST', path: '/team/v1/items/it_1/cancel', confirm: { action: 'publish', target: 'Shown title' } }), /CONFIRM_TARGET_MISMATCH/)

  const { vault } = memoryVault()
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const client = new CoworkSession(config, vault, async input => {
    const url = new URL(String(input))
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'one', name: 'Member', organization: { id: 'tenant', name: 'Team' } })
    if (url.pathname === '/api/desktop/v1/devices') return Response.json({ id: 'device', pluginCredential: 'token', pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    throw new Error('unexpected ' + url.pathname)
  })
  const { profile } = await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 })
  // Confirmed as publishing one task, asked to sign cancelling another: refused even with the person's agreement.
  await assert.rejects(client.authorizeTeamRequest(profile!, { method: 'POST', path: '/team/v1/items/other/cancel', confirm: { action: 'publish', target: 'Task A' } }, true),
    /CONFIRM_TARGET_MISMATCH/)
  await assert.rejects(client.authorizeTeamRequest(profile!, { method: 'DELETE', path: '/team/v1/me/model-apis/m1', confirm: { action: 'credential_revoke' } }, true),
    /CONFIRM_TARGET_MISMATCH/)
  assert.ok((await client.authorizeTeamRequest(profile!, { method: 'POST', path: '/team/v1/items/it_1/cancel', confirm: { action: 'cancel', target: 'Task A' } }, true)).headers['x-cowork-confirm'])
  // Without an action nothing changes: a plain request is signed without x-cowork-confirm.
  assert.equal((await client.authorizeTeamRequest(profile!, { method: 'POST', path: '/team/v1/items/it_1/cancel' })).headers['x-cowork-confirm'], undefined)
})

test('audit F-4: the bridge refuses a mismatched route before any dialog, and the dialog gets the signed path\'s resource', async t => {
  const stop = new AbortController()
  t.after(() => stop.abort())
  const cap = 'd'.repeat(64)
  const asked: unknown[] = [], signed: unknown[] = []
  const bridge = await startCoworkPluginBridge(cap, stop.signal, async request => {
    signed.push(request.path)
    return { origin: 'https://team.example', headers: { authorization: 'Bearer synthetic-plugin' }, expiresAt: '2026-12-24T00:00:00Z' }
  }, { job: async () => ({ expiresAt: '' }), confirm: async (action, target, _signal, request) => { asked.push({ action, target, request }); return true } })
  const team = coworkTeamCapability(bridge.port, cap, true)
  await assert.rejects(team.authorize({ method: 'POST', path: '/team/v1/items/it_9/cancel', confirm: { action: 'publish', target: 'Task A' } }), /CONFIRM_TARGET_MISMATCH/)
  assert.deepEqual(asked, [], 'no dialog for a request that could not be signed')
  assert.deepEqual(signed, [])
  await team.authorize({ method: 'POST', path: '/team/v1/items/it_1/publish', confirm: { action: 'publish', target: 'Task A' } })
  assert.deepEqual(asked, [{ action: 'publish', target: 'Task A',
    request: { method: 'POST', path: '/team/v1/items/it_1/publish', resource: { route: '/team/v1/items/{itemId}/publish', ids: [{ name: 'itemId', value: 'it_1' }] } } }])
  assert.deepEqual(signed, ['/team/v1/items/it_1/publish'])
})

test('audit F-4 (b): the bridge sends the body to the preview, and a refused preview is 422 with nothing signed', async t => {
  const stop = new AbortController()
  t.after(() => stop.abort())
  const cap = 'e'.repeat(64)
  const asked: any[] = [], signed: unknown[] = [], lines: string[] = []
  let outcome: () => Promise<boolean> = async () => true
  const bridge = await startCoworkPluginBridge(cap, stop.signal, async request => {
    signed.push(request.path)
    return { origin: 'https://team.example', headers: { authorization: 'Bearer synthetic-plugin' }, expiresAt: '2026-12-24T00:00:00Z' }
  }, { job: async () => ({ expiresAt: '' }), confirm: async (action, _target, _signal, request) => { asked.push({ action, request }); return outcome() } }, line => lines.push(line))
  const team = coworkTeamCapability(bridge.port, cap, true)
  // A review conclusion larger than the bridge's old 8 KB limit still reaches the preview whole.
  const text = JSON.stringify({ verdict: 'pass', comment: '好'.repeat(20_000) }), sha = createHash('sha256').update(text).digest('base64url')
  const request = { method: 'POST', path: '/team/v1/items/it_1/rounds/r_2/review', bodySha256: sha, body: text, confirm: { action: 'review' } }
  await team.authorize(request)
  assert.equal(asked[0].request.body, text)
  assert.equal(asked[0].request.bodySha256, sha)
  assert.deepEqual(signed, [request.path])
  // A digest without the body cannot be previewed: refused before any dialog.
  await assert.rejects(team.authorize({ ...request, body: undefined }), /COWORK_TEAM_REQUEST/)
  assert.equal(asked.length, 1)
  // Cowork refused the preview, or it did not match: 422, as a mismatched route is; nothing is signed.
  outcome = async () => { throw new ConfirmPreviewRefused('404 not_found') }
  await assert.rejects(team.authorize(request), /CONFIRM_TARGET_MISMATCH/)
  assert.ok(lines.includes('Cowork plugin bridge /authorize refused: CONFIRM_PREVIEW_REFUSED (404 not_found)'))
  // The network: 503, nothing signed.
  outcome = async () => { throw new Error('COWORK_NETWORK') }
  await assert.rejects(team.authorize(request), /COWORK_TEAM_UNAVAILABLE/)
  assert.deepEqual(signed, [request.path])
})

test('audit F-4 (b): confirmPreview signs a read-only POST and checks the answer; Cowork\'s refusals come back as they are', async () => {
  const { vault } = memoryVault()
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const sent: { headers: Headers, body: any }[] = []
  let answer: () => Response | Promise<Response> = () => Response.json({})
  let credentials = 0, profileId = ''
  const client = new CoworkSession(config, vault, async (input, options) => {
    const url = new URL(String(input))
    if (url.pathname === '/api/desktop/v1/session') return Response.json({ member: 'one', name: 'Member', organization: { id: 'tenant', name: 'Team' } })
    if (url.pathname === '/api/desktop/v1/devices') { profileId = JSON.parse(String(options?.body)).profile; return Response.json({ id: 'device', pluginCredential: 'token-0', pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() }) }
    if (url.pathname === '/api/desktop/v1/devices/device/plugin-credential') {
      credentials++
      return Response.json({ pluginCredential: 'token-' + credentials, pluginCredentialExpiresAt: new Date(Date.now() + 600_000).toISOString() })
    }
    if (url.pathname === '/api/desktop/v1/devices/device')
      return Response.json({ id: 'device', profile: profileId, status: 'active', registeredAt: '1970-01-01T00:00:00Z', lastSeenAt: '1970-01-01T00:00:00Z' })
    assert.equal(url.pathname, '/team/v1/confirm-preview')
    assert.equal(options?.method, 'POST')
    sent.push({ headers: new Headers(options?.headers), body: JSON.parse(String(options?.body)) })
    return answer()
  })
  const { profile } = await client.current({ access: 'a', refresh: 'r', expires: Date.now() + 600_000 })
  const body = '{"memberId":"m_2"}', sha = createHash('sha256').update(body).digest('base64url')
  const preview = { action: 'assign', operationId: 'itemsAssign', bodySha256: sha, title: '指派任务', lines: [{ label: '指派给', value: '成员乙' }] }
  answer = () => Response.json(preview)
  assert.deepEqual(await client.confirmPreview(profile!, { method: 'POST', path: '/team/v1/items/it_1/assignment', body }), preview)
  assert.deepEqual(sent[0].body, { method: 'POST', path: '/team/v1/items/it_1/assignment', body })
  assert.equal(sent[0].headers.get('authorization'), 'Bearer token-0')
  assert.equal(sent[0].headers.get('idempotency-key'), null, 'read only: no Idempotency-Key')
  assert.ok(sent[0].headers.get('x-cowork-proof'))
  assert.equal(sent[0].headers.get('x-cowork-confirm'), null, 'the preview itself needs no confirmation')
  // No body: the field is left out.
  answer = () => Response.json({ ...preview, action: 'claim', bodySha256: '-', title: '认领任务' })
  assert.equal((await client.confirmPreview(profile!, { method: 'POST', path: '/team/v1/items/it_1/claims' })).bodySha256, '-')
  assert.deepEqual(sent[1].body, { method: 'POST', path: '/team/v1/items/it_1/claims' })
  // Cowork's refusals keep their status and type.
  const problem = (status: number, type: string, code: string) => () => Response.json({ type, title: 'x', status, code }, { status })
  for (const [status, type, code, expected] of [
    [404, '/problems/not_found', 'not_found', 'not_found'],
    [422, '/problems/action_rejected/confirmation_not_required', 'action_rejected', 'confirmation_not_required'],
    [422, '/problems/action_rejected/unknown_operation', 'action_rejected', 'unknown_operation'],
    [400, '/problems/validation_failed', 'validation_failed', 'validation_failed'],
  ] as const) {
    answer = problem(status, type, code)
    await assert.rejects(client.confirmPreview(profile!, { method: 'POST', path: '/team/v1/items/it_1/assignment', body }),
      (error: unknown) => error instanceof CoworkApiError && error.status === status && error.code === expected)
  }
  // An answer of another shape (an unknown action, a control character, a missing digest) is never shown.
  for (const wrong of [{ ...preview, action: 'progress' }, { ...preview, title: '指派\u202e任务' }, { ...preview, bodySha256: undefined },
    { ...preview, lines: [{ label: '指派给' }] }])
  {
    answer = () => Response.json(wrong)
    await assert.rejects(client.confirmPreview(profile!, { method: 'POST', path: '/team/v1/items/it_1/assignment', body }), /COWORK_CONFIRM_PREVIEW/)
  }
  // A credential Cowork ended early is renewed once, then the preview is asked again.
  let once = true
  answer = () => {
    if (!once) return Response.json(preview)
    once = false
    return Response.json({ type: '/problems/unauthenticated', title: 'x', status: 401, code: 'unauthenticated', desktopCode: 'plugin_credential_expired' }, { status: 401 })
  }
  assert.equal((await client.confirmPreview(profile!, { method: 'POST', path: '/team/v1/items/it_1/assignment', body })).title, '指派任务')
  assert.equal(credentials, 1)
  assert.equal(sent.at(-1)!.headers.get('authorization'), 'Bearer token-1')
  // The network: Cowork's own network error, not a refusal.
  answer = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }
  await assert.rejects(client.confirmPreview(profile!, { method: 'POST', path: '/team/v1/items/it_1/assignment', body }), /COWORK_NETWORK/)
})

test('the computer name is trimmed, without control characters, at most 64 characters; none when empty', () => {
  assert.equal(deviceComputerName(' \tStudio\u0000 Mac \r\n'), 'Studio Mac')
  assert.equal(deviceComputerName('\n \u0001'), undefined)
  assert.equal(deviceComputerName('😀'.repeat(70)), '😀'.repeat(64), 'cut by character, not UTF-16 unit')
})
