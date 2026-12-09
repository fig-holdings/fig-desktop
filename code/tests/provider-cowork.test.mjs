import assert from 'node:assert/strict'
import test from 'node:test'
import { fetchList, routeBase, routeModels, routes, safeFailure } from '../harness/provider-cowork/index.js'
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
