import assert from 'node:assert/strict'
import test from 'node:test'
import { catalogKeys, changedRoutes, cloudEndpoint, cloudKeyEnv, emptyRoute, fetchList, keepLastList, routeBase, routeFailure, routeModels, routes, safeFailure, unavailable, watchCatalog } from '../harness/provider-cowork/index.js'
import { coworkSessionHeader } from '../harness/shared/team-models.ts'

// Fig Cowork Desktop contract §8: each organization model joins the route its `route` names, with its API.

test('the list splits by route; names, output limits and the chat route\'s session header come from Cowork\'s entries', () => {
  const document = { object: 'list', data: [
    { id: 'deepseek-chat', name: 'DeepSeek Chat', api: 'openai-responses', route: 'cowork', max_output_tokens: 8192, source: 'platform' },
    { id: 'org:abc', name: 'Org Chat', api: 'openai-completions', route: 'cowork-chat', source: 'tenant_api' },
    { id: 'mismatch', api: 'openai-completions', route: 'cowork' },
    { id: 'bad id with spaces', route: 'cowork' },
    { id: 'other', route: 'elsewhere' }
  ] }
  const base = 'http://127.0.0.1:1/model/v1'
  const responses = routeModels(document, 'cowork', base)
  assert.deepEqual(responses.map(model => [model.id, model.name, model.api, model.provider, model.maxTokens]), [['deepseek-chat', 'DeepSeek Chat', routes.cowork, 'cowork', 8192]])
  assert.equal(responses[0].baseUrl, base)
  assert.equal(responses[0].compat, undefined)
  const chat = routeModels(document, 'cowork-chat', base)
  assert.deepEqual(chat.map(model => [model.id, model.name, model.api, model.maxTokens]), [['org:abc', 'Org Chat', 'openai-completions', 8192]])
  assert.equal(chat[0].compat.sendSessionAffinityHeaders, true)
  assert.deepEqual(routeModels({}, 'cowork', base), [])
})

test('Anthropic and Gemini routes (#346): each protocol\'s base on the forwarder, thinking as Cowork marks it, the session id on every call', () => {
  const base = 'http://127.0.0.1:1/model/v1'
  const document = { data: [
    { id: 'org:claude', name: 'Claude', api: 'anthropic-messages', route: 'cowork-messages', reasoning: true },
    { id: 'org:gemini', api: 'google-generative-ai', route: 'cowork-gemini' },
    { id: 'org:wrong', api: 'openai-responses', route: 'cowork-messages' },
    { id: 'deepseek-chat', api: 'openai-responses', route: 'cowork', reasoning: 'yes' }
  ] }
  const [claude] = routeModels(document, 'cowork-messages', base)
  assert.deepEqual([claude.id, claude.api, claude.baseUrl, claude.reasoning], ['org:claude', 'anthropic-messages', 'http://127.0.0.1:1/model', true])
  assert.deepEqual(routeModels(document, 'cowork-messages', base).map(model => model.id), ['org:claude'], 'an entry of another API is left out')
  const [gemini] = routeModels(document, 'cowork-gemini', base)
  assert.deepEqual([gemini.api, gemini.baseUrl, gemini.reasoning], ['google-generative-ai', 'http://127.0.0.1:1/model/v1beta', false])
  assert.equal(routeModels(document, 'cowork', base)[0].reasoning, false, 'only true turns thinking on')
  assert.equal(routeBase('cowork', base), base)
  assert.equal(routeBase('cowork-chat', base + '/'), base + '/')
  const headers = coworkSessionHeader({ sessionId: 'session-1' }, new Headers({ accept: 'application/json' }))
  assert.equal(headers.get('x-client-request-id'), 'session-1')
  assert.equal(coworkSessionHeader({}, new Headers()).has('x-client-request-id'), false)
})

test('Cowork\'s message is shown as it is; anything unreadable gets a fixed text', () => {
  assert.equal(safeFailure('HTTP', '403 组织未启用这个模型。').message, '组织未启用这个模型。')
  assert.match(safeFailure('HTTP', 'x'.repeat(600)).message, /Fig Cowork/)
  assert.match(safeFailure('HTTP', 'Bearer abc').message, /Fig Cowork/)
  assert.match(safeFailure('HTTP', '').message, /Fig Cowork/)
})

test('catalog reads distinguish an empty catalog, invalid data, and an interrupted body', async t => {
  class LlmError extends Error {
    constructor(message, code) { super(message); this.code = code }
  }
  let response
  t.mock.method(globalThis, 'fetch', async () => response)
  const read = () => fetchList(LlmError, { baseUrl: 'http://fixture.invalid', apiKey: 'fixture' }, new AbortController().signal)
  for (const value of ['private upstream text', '{}']) {
    response = new Response(value)
    await assert.rejects(read(), error => error.code === 'COWORK_MODELS' && !error.message.includes(value))
  }
  response = new Response(new ReadableStream({ start(controller) { controller.error(new Error('interrupted')) } }))
  await assert.rejects(read(), { code: 'TRANSPORT' })
  response = Response.json({ data: [] })
  assert.deepEqual(await read(), { data: [] })
})

// Cowork #61: DSH's LlmError refuses an empty message ("LlmError message must be a non-empty string"); this stand-in
// keeps that check, which the one above leaves out.
class StrictLlmError extends Error {
  constructor(message, code) {
    if (typeof message !== 'string' || message.length === 0) throw new Error('LlmError message must be a non-empty string')
    super(message); this.code = code
  }
}

test('a route Cowork lists nothing for is a signed-out route with a message, not a failed load (#61)', () => {
  const error = new StrictLlmError(emptyRoute(), unavailable)
  assert.equal(error.code, unavailable)
  assert.ok(safeFailure(unavailable, '').message.length > 0, 'a stream failure of this code keeps a message too')
})

test('every route reads one list: only the first reports its failure, the others show no group (#61)', () => {
  const failed = new StrictLlmError('暂时连不上', 'TRANSPORT')
  const [reporter, ...others] = Object.keys(routes)
  assert.equal(routeFailure(StrictLlmError, reporter, reporter, failed), failed)
  for (const route of others) assert.equal(routeFailure(StrictLlmError, route, reporter, failed).code, unavailable)
})

test('once listed, a read that cannot reach Cowork keeps the last list; other failures still fail (#61)', async () => {
  const answers = [new StrictLlmError('暂时连不上', 'TRANSPORT'), { data: [1] }, new StrictLlmError('暂时连不上', 'TRANSPORT'), new StrictLlmError('密钥被拒', 'COWORK_MODELS'), new StrictLlmError('暂时连不上', 'TRANSPORT'), { data: [2] }]
  const list = keepLastList(async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next })
  await assert.rejects(list(), { code: 'TRANSPORT' }, 'nothing listed yet: the failure shows')
  assert.deepEqual(await list(), { data: [1] })
  assert.deepEqual(await list(), { data: [1] }, 'unreachable: the last list')
  await assert.rejects(list(), { code: 'COWORK_MODELS' })
  await assert.rejects(list(), { code: 'TRANSPORT' }, 'after a refusal the list from before it is not kept')
  assert.deepEqual(await list(), { data: [2] })
})

// The cloud workbench (Fig Cowork NOTICE 2026-12-13): the endpoint from the wrapper's patch, the key from the environment.
test('the cloud endpoint needs an http(s) base from the patch and the key from FIG_COWORK_MODEL_KEY', () => {
  const env = { [cloudKeyEnv]: ' run-key ' }
  assert.equal(cloudKeyEnv, 'FIG_COWORK_MODEL_KEY')
  assert.deepEqual(cloudEndpoint({ baseUrl: 'https://cp.example/model/v1/' }, env), { baseUrl: 'https://cp.example/model/v1', apiKey: 'run-key' })
  assert.deepEqual(cloudEndpoint({ baseUrl: 'http://control:8080/model/v1' }, env), { baseUrl: 'http://control:8080/model/v1', apiKey: 'run-key' })
  assert.equal(cloudEndpoint({ baseUrl: 'https://cp.example/model/v1' }, {}), undefined, 'no key')
  assert.equal(cloudEndpoint({}, env), undefined, 'no base')
  for (const baseUrl of ['file:///etc/model/v1', 'https://user:pw@cp.example/model/v1', 'https://cp.example/model/v1?x=1', 'https://cp.example/model/v1#a', 'not a url', 42])
    assert.equal(cloudEndpoint({ baseUrl }, env), undefined, String(baseUrl))
})

test('a changed list names the routes whose models changed; none on the first read, all after a failed read', () => {
  const base = 'https://cp.example/model/v1'
  const one = catalogKeys({ data: [{ id: 'deepseek-chat', route: 'cowork' }] }, base)
  const two = catalogKeys({ data: [{ id: 'deepseek-chat', route: 'cowork' }, { id: 'org:abc', route: 'cowork-chat' }] }, base)
  assert.deepEqual(Object.keys(one).sort(), Object.keys(routes).sort())
  assert.deepEqual(changedRoutes(undefined, one), [])
  assert.deepEqual(changedRoutes(one, one), [])
  assert.deepEqual(changedRoutes(one, two), ['cowork-chat'])
  assert.deepEqual(changedRoutes('failed', one).sort(), Object.keys(routes).sort())
})

test('the watch reads the list on start and each interval, reports changed routes, keeps failures quiet and stops', async () => {
  const lists = [
    { data: [{ id: 'deepseek-chat', route: 'cowork' }] },
    { data: [{ id: 'deepseek-chat', route: 'cowork' }] },
    { data: [{ id: 'deepseek-chat', route: 'cowork' }, { id: 'org:claude', api: 'anthropic-messages', route: 'cowork-messages' }] },
    new Error('down'),
    { data: [{ id: 'deepseek-chat', route: 'cowork' }] }
  ]
  let reads = 0
  const changed = []
  const lifecycle = new AbortController()
  const stop = watchCatalog({ read: async () => { const next = lists[Math.min(reads++, lists.length - 1)]; if (next instanceof Error) throw next; return next },
    baseUrl: 'https://cp.example/model/v1', changed: route => changed.push(route), signal: lifecycle.signal, interval: 20 })
  // Bounded: a watcher that stops polling fails here instead of hanging the run (review 15).
  for (const deadline = Date.now() + 5000; reads < lists.length + 1;) {
    assert.ok(Date.now() < deadline, `polled ${reads} times in 5 s`)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  stop()
  const after = reads
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.ok(reads <= after + 1, 'no reads after the stop')
  // Read 1 reports nothing, 2 is the same, 3 adds a Messages model, 4 fails, 5 reports every route, later reads are the same.
  assert.deepEqual(changed, ['cowork-messages', ...Object.keys(routes)])
})
