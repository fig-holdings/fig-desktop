import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { CoworkApiError, CoworkAuthorizationExpired, CoworkSession, problemCode } from '../app/main/cowork-session'
import { coworkConnection, type CoworkGrant } from '../app/main/cowork-login'
// @ts-expect-error a plain ESM test helper without types
import { contractChecker } from './helpers/cowork-contract.mjs'

// Cowork desktop contract v1 (prd/cowork-desktop-contract-v1-plan.md §2 rows 1–7, 16): versioned paths, problem+json,
// Idempotency-Key on writes, ETag reuse, one re-signed retry for a refused proof, short Retry-After, not_wired.

const problem = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  Response.json({ type: '/problems/' + code, title: code, status, code, ...extra }, { status, headers: { 'content-type': 'application/problem+json' } })

test('problemCode reads desktopCode, then code, then the type for forbidden and action_rejected', () => {
  assert.equal(problemCode({ code: 'unauthenticated', desktopCode: 'clock_skew' }), 'clock_skew')
  assert.equal(problemCode({ code: 'forbidden', type: '/problems/restricted_session' }), 'restricted_session')
  assert.equal(problemCode({ code: 'action_rejected', type: '/problems/step_up_required' }), 'step_up_required')
  assert.equal(problemCode({ code: 'not_wired', type: '/problems/not_wired' }), 'not_wired')
  assert.equal(problemCode({ type: '/problems/rate_limited' }), 'rate_limited')
  assert.equal(problemCode({ code: 'Not A Code' }), 'unavailable')
  assert.equal(problemCode(undefined), 'unavailable')
})

test('the desktop transport follows contract v1', async () => {
  const records = new Map<string, unknown>()
  const vault = {
    async read<T>(key: string) { return records.get(key) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
    async clear(key: string) { records.delete(key) }
  }
  let now = 10_000
  const seen: { method: string, path: string, headers: Headers, body?: unknown, status?: number }[] = []
  // Per-path answers; a function may answer differently on each call.
  const answers = new Map<string, (headers: Headers, body: any) => Response>()
  const client = new CoworkSession(coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'cowork-desktop' }, false)!,
    vault, async (input, options) => {
      const url = new URL(String(input)), headers = new Headers(options?.headers)
      const entry: (typeof seen)[number] = { method: options?.method ?? 'GET', path: url.pathname, headers }
      seen.push(entry)
      const answer = answers.get(url.pathname)
      assert.ok(answer, 'unexpected ' + url.pathname)
      if (url.pathname.endsWith('/revoke')) assert.match(String(options?.body), /token=refresh-token-three-003&token_type_hint=refresh_token&client_id=cowork-desktop/)
      entry.body = options?.body && (headers.get('content-type')?.includes('json') ? JSON.parse(String(options.body)) : String(options.body))
      const response = answer(headers, entry.body)
      entry.status = response.status
      return response
    }, () => now)
  const grant = (): CoworkGrant => ({ access: 'access-one', refresh: 'refresh-token-one-0001', expires: now + 60_000 })
  let session = 0
  answers.set('/api/desktop/v1/session', headers => {
    session++
    if (headers.get('if-none-match') === '"s1"') return new Response(null, { status: 304 })
    return Response.json({ member: 'mem_one', name: 'Member', organization: { id: 'org_one', name: 'Org' }, models: { organizationProviders: [], allowPersonal: true },
      plugins: {}, grantVersion: 0, marketPlugins: { allowed: false }, version: 1 }, { headers: { etag: '"s1"' } })
  })
  let registered = 0, lastProfile = ''
  answers.set('/api/desktop/v1/devices', (headers, body) => {
    registered++
    lastProfile = body.profile
    assert.match(headers.get('idempotency-key') ?? '', /^[0-9a-f-]{36}$/, 'a write carries an Idempotency-Key')
    return Response.json({ id: 'dev_' + registered, pluginCredential: 'credential', pluginCredentialExpiresAt: new Date(now + 600_000).toISOString() }, { status: 201 })
  })
  let deviceAnswer = () => Response.json({ id: 'dev_1', profile: lastProfile, status: 'active' })
  answers.set('/api/desktop/v1/devices/dev_1', () => deviceAnswer())
  answers.set('/api/desktop/v1/devices/dev_2', () => Response.json({ id: 'dev_2', profile: lastProfile, status: 'active' }))

  // Sign-in: the session is read and the device registered under /api/desktop/v1.
  const first = await client.current(grant())
  assert.equal(registered, 1)
  assert.ok(first.profile)
  // The next read sends the ETag and reuses the body on 304.
  const again = await client.current()
  assert.equal(again.identity.name, 'Member')
  assert.equal(seen.filter(item => item.path === '/api/desktop/v1/session').at(-1)!.headers.get('if-none-match'), '"s1"')

  // Renewal: the refresh token's digest is the Idempotency-Key; a replayed nonce is signed again once.
  now += 45_000
  const nonces: string[] = []
  answers.set('/api/desktop/v1/session/refresh', (headers, body) => {
    assert.equal(body.refresh_token, 'refresh-token-one-0001')
    assert.equal(headers.get('idempotency-key'), createHash('sha256').update('refresh-token-one-0001').digest('base64url'))
    nonces.push(headers.get('x-cowork-nonce')!)
    if (nonces.length === 1) return problem(401, 'unauthenticated', { desktopCode: 'nonce_replayed' })
    return Response.json({ access_token: 'access-two', refresh_token: 'refresh-token-two-0002', expires_in: 300 })
  })
  await client.current()
  assert.equal(nonces.length, 2)
  assert.notEqual(nonces[0], nonces[1], 'the retry is signed with a new nonce')

  // A short Retry-After is waited out once.
  let limited = 0
  answers.set('/api/desktop/v1/session', () => (++limited === 1 ? problem(429, 'rate_limited') : null) ??
    Response.json({ member: 'mem_one', name: 'Member', organization: { id: 'org_one', name: 'Org' }, models: { organizationProviders: [] }, plugins: {}, grantVersion: 0, marketPlugins: { allowed: false }, version: 1 }))
  const realLimited = answers.get('/api/desktop/v1/session')!
  answers.set('/api/desktop/v1/session', (headers, body) => { const response = realLimited(headers, body); if (response.status === 429) response.headers.set('retry-after', '0'); return response })
  await client.current()
  assert.equal(limited, 2)

  // Not wired yet: its own code, not an expired sign-in.
  answers.set('/api/desktop/v1/session', () => problem(501, 'not_wired'))
  await assert.rejects(client.current(), (error: unknown) => error instanceof CoworkApiError && error.code === 'not_wired')
  // A restricted session shows Cowork's reason instead of signing out.
  answers.set('/api/desktop/v1/session', () => problem(403, 'forbidden', { type: '/problems/restricted_session', reason: '请先完成两步验证' }))
  await assert.rejects(client.current(), (error: unknown) => error instanceof CoworkApiError && error.code === 'restricted_session' && error.reason === '请先完成两步验证')

  // A revoked device: signed out, and the next sign-in registers a new key for the same Profile.
  answers.set('/api/desktop/v1/session', () => Response.json({ member: 'mem_one', name: 'Member', organization: { id: 'org_one', name: 'Org' },
    models: { organizationProviders: [] }, plugins: {}, grantVersion: 0, marketPlugins: { allowed: false }, version: 1 }))
  deviceAnswer = () => problem(401, 'unauthenticated', { desktopCode: 'device_revoked' })
  await assert.rejects(client.current(undefined, { registeredOnly: true }), CoworkAuthorizationExpired)
  assert.equal((records.get('device') as { stale?: boolean }).stale, true)
  const back = await client.current({ access: 'access-three', refresh: 'refresh-token-three-003', expires: now + 300_000 })
  assert.equal(registered, 2, 'a new key is registered')
  assert.equal(back.profile, first.profile, 'for the same Profile')
  assert.equal(lastProfile, first.profile)
  assert.equal((records.get('device') as { stale?: boolean, id: string }).stale, undefined)
  assert.equal(session > 0, true)
  assert.equal(back.identity.allowMemberMarketPlugins, false, 'marketPlugins.allowed is read')

  // Sign-out revokes the refresh token at the issuer (RFC 7009), then forgets the session here.
  answers.set('/realms/test/.well-known/openid-configuration', () => Response.json({ issuer: 'https://login.example/realms/test',
    revocation_endpoint: 'https://login.example/realms/test/protocol/openid-connect/revoke' }))
  answers.set('/realms/test/protocol/openid-connect/revoke', () => new Response(null, { status: 200 }))
  const revokeSeen = seen.length
  await client.signOut()
  const call = seen.slice(revokeSeen).find(item => item.path.endsWith('/revoke'))
  assert.ok(call, 'the refresh token is revoked')
  assert.equal(records.has('session'), false)
  assert.ok(records.has('device'), 'the device stays registered')

  // Every request Fig made against Cowork's desktop contract, when this Mac has it (tests/helpers/cowork-contract.mjs).
  const contract = await contractChecker()
  if (contract) {
    const problems = seen.flatMap(item => contract.check({ method: item.method, path: item.path, status: item.status,
      headers: Object.fromEntries(item.headers), body: item.body }))
    assert.deepEqual(problems, [])
  }
})
