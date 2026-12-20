import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { startCoworkModelForwarder } from '../app/main/cowork-model-forwarder'
import { CoworkAuthorizationExpired } from '../app/main/cowork-session'

// Fig Cowork Desktop contract §8 (QA29): main's loopback forwarder signs each organization model call over the exact
// bytes it sends, streams the answer back, and leaves Cowork's errors as they are.

const key = 'a'.repeat(64)
type Seen = { method: string, path: string, body: Buffer, headers: IncomingMessage['headers'] }

async function upstream(handler: (seen: Seen, res: ServerResponse) => void) {
  const seen: Seen[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const item = { method: req.method!, path: req.url!, body: Buffer.concat(chunks), headers: req.headers }
    seen.push(item)
    handler(item, res)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return { seen, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close() } }
}

async function forwarder(origin: string, extra: { expired?: (code: string) => void } = {}) {
  const signed: { method: string, path: string, digest: string, renew?: boolean }[] = []
  const controller = new AbortController()
  const started = await startCoworkModelForwarder({ key, signal: controller.signal, ...extra,
    authorize: async (method, path, digest, renew) => {
      signed.push({ method, path, digest, ...renew ? { renew } : {} })
      return { origin, headers: { authorization: 'Bearer plugin-credential', 'x-cowork-proof': 'proof-' + signed.length }, expiresAt: '' }
    } })
  return { signed, url: `http://127.0.0.1:${started.port}`, close: () => controller.abort() }
}

test('only this launch\'s key, the three routes and no browser page reach Cowork', async t => {
  const cowork = await upstream((_seen, res) => res.end('{}'))
  const local = await forwarder(cowork.origin)
  t.after(() => { local.close(); cowork.close() })
  const call = (path: string, init: RequestInit = {}) => fetch(local.url + path, init).then(response => response.status)
  assert.equal(await call('/model/v1/models'), 404, 'no key')
  assert.equal(await call('/model/v1/models', { headers: { authorization: 'Bearer ' + 'b'.repeat(64) } }), 404, 'another key')
  const auth = { authorization: 'Bearer ' + key }
  assert.equal(await call('/model/v1/embeddings', { method: 'POST', headers: auth, body: '{}' }), 404, 'another route')
  assert.equal(await call('/model/v1/responses', { headers: auth }), 404, 'the wrong method')
  assert.equal(await call('/team/v1/me', { headers: auth }), 404, 'team routes are not model routes')
  assert.equal(await call('/model/v1/models', { headers: { ...auth, origin: 'http://evil.test' } }), 404, 'a page cannot use it')
  assert.equal(cowork.seen.length, 0)
  assert.equal(await call('/model/v1/models', { headers: auth }), 200)
  assert.equal(cowork.seen.length, 1)
})

test('a call is signed over its exact bytes, sent unchanged with the request id, and its stream comes back', async t => {
  const cowork = await upstream((_seen, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-cowork-attempt': 'attempt-1', 'x-upstream-secret': 'no' })
    res.write('data: {"type":"one"}\n\n')
    setTimeout(() => res.end('data: [DONE]\n\n'), 20)
  })
  const local = await forwarder(cowork.origin)
  t.after(() => { local.close(); cowork.close() })
  // Not canonical JSON: re-serializing it would change the bytes and fail Cowork's proof.
  const body = '{ "model":"deepseek-chat",  "input": "你好", "stream": true }'
  const response = await fetch(local.url + '/model/v1/responses', { method: 'POST', body,
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'x-client-request-id': 'session-1' } })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/event-stream')
  assert.equal(response.headers.get('x-cowork-attempt'), 'attempt-1')
  assert.equal(response.headers.get('x-upstream-secret'), null, 'only the listed headers come back')
  assert.equal(await response.text(), 'data: {"type":"one"}\n\ndata: [DONE]\n\n')
  const [sent] = cowork.seen
  assert.equal(sent.body.toString('utf8'), body)
  assert.deepEqual(local.signed, [{ method: 'POST', path: '/model/v1/responses', digest: createHash('sha256').update(Buffer.from(body)).digest('base64url') }])
  assert.equal(sent.path, '/model/v1/responses')
  assert.equal(sent.headers.authorization, 'Bearer plugin-credential', 'Cowork gets the plugin credential, never the local key')
  assert.equal(sent.headers['x-cowork-proof'], 'proof-1')
  assert.equal(sent.headers['x-client-request-id'], 'session-1')
  // GET /models signs the empty body.
  await fetch(local.url + '/model/v1/models', { headers: { authorization: 'Bearer ' + key } }).then(r => r.text())
  assert.deepEqual(local.signed[1], { method: 'GET', path: '/model/v1/models', digest: createHash('sha256').update('').digest('base64url') })
})

test('Anthropic and Gemini calls (#346): their own key headers, the path and query kept, the protocol headers passed on', async t => {
  const cowork = await upstream((_seen, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {}\n\n'))
  const local = await forwarder(cowork.origin)
  t.after(() => { local.close(); cowork.close() })
  const gemini = '/model/v1beta/models/org:gemini-pro:streamGenerateContent'
  const call = (path: string, headers: Record<string, string>) => fetch(local.url + path, { method: 'POST', body: '{}', headers }).then(async r => { await r.text(); return r.status })
  // Each protocol's key header only: Bearer is not accepted on these paths, nor the other protocol's header.
  assert.equal(await call('/model/v1/messages', { authorization: 'Bearer ' + key }), 404)
  assert.equal(await call('/model/v1/messages', { 'x-goog-api-key': key }), 404)
  assert.equal(await call(gemini + '?alt=sse', { 'x-api-key': key }), 404)
  assert.equal(await call('/model/v1/responses', { 'x-api-key': key }), 404)
  assert.equal(await call('/model/v1/messages', { 'x-api-key': 'b'.repeat(64) }), 404)
  assert.equal(cowork.seen.length, 0)
  assert.equal(await call('/model/v1/messages', { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'interleaved-thinking-2025-05-14',
    'anthropic-dangerous-direct-browser-access': 'true', 'x-client-request-id': 'session-2' }), 200)
  assert.equal(await call(gemini + '?alt=sse', { 'x-goog-api-key': key, 'x-client-request-id': 'session-3' }), 200)
  const [messages, streamed] = cowork.seen
  assert.equal(messages.path, '/model/v1/messages')
  assert.equal(messages.headers['anthropic-version'], '2023-06-01')
  assert.equal(messages.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14')
  assert.equal(messages.headers['anthropic-dangerous-direct-browser-access'], undefined)
  assert.equal(messages.headers['x-api-key'], undefined, 'the local key never reaches Cowork')
  assert.equal(messages.headers['x-client-request-id'], 'session-2')
  assert.equal(streamed.path, gemini + '?alt=sse', 'the query goes to Cowork')
  assert.equal(streamed.headers['x-goog-api-key'], undefined)
  assert.equal(streamed.headers['x-client-request-id'], 'session-3')
  assert.deepEqual(local.signed.map(item => item.path), ['/model/v1/messages', gemini], 'signed without the query')
})

test('a refused proof is signed again once; a revoked credential starts main\'s sign-in check; Cowork\'s errors pass through', async t => {
  const answers = [
    { status: 401, code: 'nonce_replayed' }, { status: 200 },
    { status: 401, code: 'device_revoked' },
    { status: 403, code: 'model_not_enabled', message: '组织未启用这个模型。' }
  ]
  const cowork = await upstream((_seen, res) => {
    const next = answers.shift()!
    if (next.status === 200) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
    res.writeHead(next.status, { 'content-type': 'application/json' })
      .end(JSON.stringify({ error: { type: 'cowork_model_proxy', code: next.code, message: next.message ?? next.code } }))
  })
  const expired: string[] = []
  const local = await forwarder(cowork.origin, { expired: code => expired.push(code) })
  t.after(() => { local.close(); cowork.close() })
  const post = () => fetch(local.url + '/model/v1/chat/completions', { method: 'POST', body: '{"model":"m"}', headers: { authorization: 'Bearer ' + key } })
  const first = await post()
  assert.equal(first.status, 200)
  assert.equal(local.signed.length, 2, 'signed again with a new nonce')
  assert.deepEqual(cowork.seen.map(item => item.body.toString()), ['{"model":"m"}', '{"model":"m"}'])
  const revoked = await post()
  assert.equal(revoked.status, 401)
  assert.equal((await revoked.json()).error.code, 'device_revoked')
  assert.deepEqual(expired, ['device_revoked'])
  const refused = await post()
  assert.equal(refused.status, 403)
  assert.equal((await refused.json()).error.message, '组织未启用这个模型。')
})

test('without a usable sign-in nothing is sent; DSH hanging up cancels the call to Cowork', async t => {
  let aborted = false
  const cowork = await upstream((seen, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {}\n\n')
    res.on('close', () => { aborted = true })
  })
  const expired: string[] = []
  const controller = new AbortController()
  let refuse = true
  const started = await startCoworkModelForwarder({ key, signal: controller.signal, expired: code => expired.push(code),
    authorize: async () => { if (refuse) throw new CoworkAuthorizationExpired('session_expired'); return { origin: cowork.origin, headers: {}, expiresAt: '' } } })
  t.after(() => { controller.abort(); cowork.close() })
  const url = `http://127.0.0.1:${started.port}/model/v1/responses`
  const signedOut = await fetch(url, { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + key } })
  assert.equal(signedOut.status, 401)
  assert.equal((await signedOut.json()).error.type, 'cowork_model_proxy')
  assert.deepEqual(expired, ['session_expired'])
  assert.equal(cowork.seen.length, 0)
  refuse = false
  const stop = new AbortController()
  const response = await fetch(url, { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + key }, signal: stop.signal })
  const reader = response.body!.getReader()
  await reader.read()
  stop.abort()
  for (let i = 0; i < 50 && !aborted; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(aborted, true, 'the call to Cowork was cancelled')
})

test('a credential superseded by another sign-in is renewed once and the call sent again (U6 12-06)', async t => {
  let refusals = 1
  const cowork = await upstream((_seen, res) => {
    if (refusals-- > 0) { res.writeHead(401, { 'content-type': 'application/problem+json' }).end('{"type":"/problems/session_expired/plugin_credential_superseded","code":"session_expired","reason":"x"}'); return }
    res.end('{"data":[]}')
  })
  const expired: string[] = []
  const local = await forwarder(cowork.origin, { expired: code => expired.push(code) })
  t.after(() => { local.close(); cowork.close() })
  const response = await fetch(local.url + '/model/v1/models', { headers: { authorization: 'Bearer ' + key } })
  assert.equal(response.status, 200)
  assert.deepEqual(local.signed.map(item => item.renew ?? false), [false, true])
  assert.deepEqual(expired, [])
})

test('an early-ended plugin credential is renewed once and the call sent again; a second refusal goes back to DSH (code review 1)', async t => {
  let refusals = 1
  const cowork = await upstream((_seen, res) => {
    if (refusals-- > 0) { res.writeHead(401, { 'content-type': 'application/problem+json' }).end('{"type":"/problems/plugin_credential_expired/unbound","code":"plugin_credential_expired","reason":"x"}'); return }
    res.end('{"data":[]}')
  })
  const expired: string[] = []
  const local = await forwarder(cowork.origin, { expired: code => expired.push(code) })
  t.after(() => { local.close(); cowork.close() })
  const call = () => fetch(local.url + '/model/v1/models', { headers: { authorization: 'Bearer ' + key } })
  const first = await call()
  assert.equal(first.status, 200)
  assert.deepEqual(local.signed.map(item => item.renew ?? false), [false, true])
  refusals = 2
  const second = await call()
  assert.equal(second.status, 401)
  assert.deepEqual(local.signed.slice(2).map(item => item.renew ?? false), [false, true])
  assert.deepEqual(expired, [], 'not a sign-in failure by itself: a refused renewal is')
})

test('an oversized 401 body is cancelled before it is read whole and never written back (audit F-7)', async t => {
  const chunk = Buffer.alloc(64 * 1024, 'x')
  const total = 8 * 1024 * 1024
  let finished: Promise<{ sent: number, complete: boolean }> | undefined
  const cowork = await upstream((_seen, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' })
    finished = (async () => {
      let sent = 0
      while (sent < total && !res.destroyed) {
        sent += chunk.length
        if (!res.write(chunk)) await new Promise(resolve => { res.once('drain', resolve); res.once('close', resolve) })
      }
      if (!res.destroyed) res.end()
      await new Promise(resolve => res.writableFinished || res.destroyed ? resolve(undefined) : res.once('close', resolve))
      return { sent, complete: res.writableFinished }
    })()
  })
  const expired: string[] = []
  const local = await forwarder(cowork.origin, { expired: code => expired.push(code) })
  t.after(() => { local.close(); cowork.close() })
  const answer = await fetch(local.url + '/model/v1/chat/completions', { method: 'POST', body: '{"model":"m"}', headers: { authorization: 'Bearer ' + key } })
  assert.equal(answer.status, 401)
  const text = await answer.text()
  assert.ok(text.length < 1024, 'a fixed short error, not the upstream body')
  assert.ok(!text.includes('xxxx'))
  assert.equal(JSON.parse(text).error.code, 'unauthenticated')
  assert.equal(local.signed.length, 1, 'not signed again for an unreadable refusal')
  assert.deepEqual(expired, [])
  const upstreamSide = await finished!
  assert.equal(upstreamSide.complete, false, 'Cowork\'s side was cut off before the whole body was taken')
})

test('a small 401 refusal is still read and written back as it is (audit F-7)', async t => {
  const cowork = await upstream((_seen, res) => res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"device_revoked"}}'))
  const local = await forwarder(cowork.origin)
  t.after(() => { local.close(); cowork.close() })
  const answer = await fetch(local.url + '/model/v1/chat/completions', { method: 'POST', body: '{}', headers: { authorization: 'Bearer ' + key } })
  assert.equal(answer.status, 401)
  assert.equal(await answer.text(), '{"error":{"code":"device_revoked"}}')
  assert.equal(cowork.seen.length, 1)
})
