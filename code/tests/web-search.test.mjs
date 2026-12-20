import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, personalMode } from '../harness/web-search/index.js'
import { uiText } from '../harness/shared/ui-text.ts'
import { nativeSearch } from '../harness/shared/native-search.js'
import { searchModelRoute } from '../harness/web-search/model-route.js'

const request = { query: 'Electron', maxResults: 3 }
const citation = { type: 'url_citation', title: 'Electron', url: 'https://www.electronjs.org/' }
const completed = { output: [{ type: 'web_search_call', status: 'completed' },
  { type: 'message', content: [{ annotations: [citation] }] }] }

test('follow-model binds each tool call to its initiating model and rejects a stale route', async () => {
  let selected
  const routes = new Map()
  const ctx = { inject() {}, provide() {}, web: { registerSearchProvider(p) { routes.set(p.id, p) } },
    get(service) {
      if (service === 'agents') return { currentInitiator: () => ({ session: { requestContext: () => selected } }) }
      if (['figGrokSearch', 'figChatgptSearch'].includes(service)) return { search: async model => ({ service, model }) }
    } }
  apply(ctx)
  const follow = routes.get('fig-follow-model')
  selected = { provider: 'fig-grok-oauth', model: 'grok-model' }
  const one = follow.search({ ...request, llmProvider: selected.provider })
  selected = { provider: 'fig-chatgpt', model: 'chat-model' }
  const two = follow.search({ ...request, llmProvider: selected.provider })
  assert.deepEqual(await Promise.all([one, two]), [
    { service: 'figGrokSearch', model: 'grok-model' }, { service: 'figChatgptSearch', model: 'chat-model' }])
  await assert.rejects(follow.search({ ...request, llmProvider: 'mismatch' }))
  selected = undefined
  await assert.rejects(follow.search(request))
})

test('personal API search uses the selected endpoint, model and credential, including for a custom route', async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, options })
    return Response.json(completed)
  })
  const profile = { api: 'openai-responses', baseURL: 'https://gateway.example/v1', apiKeyEnv: 'MY_API' }
  const ctx = { llm: { listConfigurableProviders: () => [{ provider: 'custom', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'custom'], declared: true }] },
    get(name) {
      if (name === 'llm') return this.llm
      if (name === 'settings') return { describe: () => [{ ns: 'llm-pi-ai', value: { providers: { custom: profile } } }] }
      if (name === 'credentials') return { resolve: async ref => { assert.equal(ref, 'MY_API'); return { value: 'test-key' } } }
    } }
  const route = { provider: 'custom', model: 'user-selected-id' }
  const found = await searchModelRoute(ctx, route, request)
  assert.deepEqual(found.sources, [{ url: citation.url, title: citation.title }])
  const { url, options } = requests[0]
  assert.equal(url, profile.baseURL + '/responses')
  assert.equal(options.headers.authorization, 'Bearer test-key')
  assert.equal(JSON.parse(options.body).model, route.model)
  assert.equal(options.redirect, 'error')
  profile.api = 'openai-completions'
  await assert.rejects(searchModelRoute(ctx, route, request))
  assert.equal(requests.length, 1)
})

test('only legacy Brave selection migrates to follow; unrelated choices are preserved', async () => {
  for (const selected of ['fig-brave-search', 'fig-follow-model', 'fig-deepseek-search', 'custom-search']) {
    const writes = []
    const value = await personalMode({ settings: { describe: () => [{ ns: 'web', value: { searchProvider: selected } }],
      update: async (...args) => writes.push(args) } })
    assert.equal(value, selected === 'fig-brave-search' ? 'fig-follow-model' : selected)
    assert.deepEqual(writes, selected === 'fig-brave-search' ? [['web', { searchProvider: 'fig-follow-model' }]] : [])
  }
})

test('streamed hosted search accepts citations and rejects an answer made of prose alone', async t => {
  let result = completed
  t.mock.method(globalThis, 'fetch', async () => new Response('data: ' + JSON.stringify({ type: 'response.completed', response: result }) + '\n\n',
    { headers: { 'content-type': 'text/event-stream' } }))
  const route = { api: 'openai-responses', model: 'a', baseURL: 'https://model.example/v1', headers: {} }
  assert.equal((await nativeSearch(route, request)).sources[0].url, citation.url)
  result = { output: [{ type: 'message', content: [{ text: 'I searched' }] }] }
  await assert.rejects(nativeSearch(route, request))
})

test('a hosted search the service stops reports the failure, not a model without search; an incomplete one keeps its sources', async t => {
  let events = []
  t.mock.method(globalThis, 'fetch', async () => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } }))
  const route = { api: 'openai-responses', model: 'a', baseURL: 'https://model.example/v1', headers: {} }
  events = [{ type: 'error', error: { code: 'rate_limit_exceeded', message: 'secret upstream text' } }]
  await assert.rejects(nativeSearch(route, request), error => /rate_limit_exceeded/.test(error.message)
    && !/secret|native search|原生搜索/.test(error.message))
  events = [{ type: 'response.failed', response: { error: { code: 'server error!' } } }]
  await assert.rejects(nativeSearch(route, request), { name: 'Error', message: uiText(
    '搜索服务中途出错。请稍后重试，或检查账号的用量额度。',
    'The search service stopped with an error. Try again later, or check the account’s usage limits.') })
  events = [{ type: 'response.incomplete', response: completed }]
  assert.equal((await nativeSearch(route, request)).sources[0].url, citation.url)
})

test('subscription search accepts an event stream without a content type', async t => {
  const event = { type: 'response.completed', response: completed }
  const encoder = new TextEncoder()
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode('eve'))
    controller.enqueue(encoder.encode('nt: response.completed\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n'))
    controller.close()
  } })
  t.mock.method(globalThis, 'fetch', async () => new Response(stream))
  const result = await nativeSearch({ api: 'openai-responses', model: 'gpt-6.1-sol',
    baseURL: 'https://api.openai.com/v1', headers: {} }, request)
  assert.deepEqual(result.sources, [{ url: citation.url, title: citation.title }])
})

test('team sessions use the Cowork search service and cannot borrow a personal search key for an organization model', async () => {
  const services = new Map(), providers = new Map()
  services.set('agents', { currentInitiator: () => ({ session: { requestContext: () => ({ provider: 'organization', model: 'one' }) } }) })
  const ctx = { get: service => services.get(service), inject() {}, provide: (key, value) => services.set(key, value),
    web: { registerSearchProvider: provider => providers.set(provider.id, provider) } }
  apply(ctx, { team: true, organizationProviders: ['organization'] })
  const request = { query: 'synthetic', llmProvider: 'organization' }
  assert.equal(providers.has('fig-deepseek-search'), false)
  await assert.rejects(providers.get('fig-follow-model').search(request))
  await assert.rejects(async () => services.get('figNativeModelSearch').search(request))
  const result = { sources: [{ url: 'https://example.com' }], truncated: false }
  services.set('figCoworkSearch', { search: received => { assert.equal(received, request); return result } })
  assert.equal(await providers.get('fig-follow-model').search(request), result)
})

test('a cloud team Profile known only from fig-skin searches through Cowork and leaves the personal DeepSeek credentials out', async () => {
  const services = new Map(), providers = new Map()
  services.set('agents', { currentInitiator: () => ({ session: { requestContext: () => ({ provider: 'cowork', model: 'one' }) } }) })
  const ctx = { get: service => services.get(service), provide: (key, value) => services.set(key, value),
    inject() {},
    web: { registerSearchProvider: provider => providers.set(provider.id, provider) } }
  apply(ctx)
  // Before fig-skin's service is there, as on the personal desktop: fixed DeepSeek search is offered.
  assert.equal(providers.get('fig-deepseek-search').available(), true)
  // The product's fig-skin row (Fig Cowork's cloud wrapper) names a team Profile with organization routes as {id, source}.
  services.set('figProfileState', { id: 'cloud', edition: 'team', host: 'cloud',
    teamModels: { organizationProviders: [{ id: 'cowork', source: 'platform' }] } })
  assert.equal(providers.get('fig-deepseek-search').available(), false)
  await assert.rejects(providers.get('fig-deepseek-search').search({ query: 'synthetic' }))
  const request = { query: 'synthetic', llmProvider: 'cowork' }
  await assert.rejects(providers.get('fig-follow-model').search(request))
  await assert.rejects(async () => services.get('figNativeModelSearch').search(request))
  const result = { sources: [{ url: 'https://example.com' }], truncated: false }
  services.set('figCoworkSearch', { search: received => { assert.equal(received, request); return result } })
  assert.equal(await providers.get('fig-follow-model').search(request), result)
})

/** A reply whose body comes in chunks from `chunks` (strings), recording how much was pulled and whether it was cancelled. */
function trackedResponse(chunks, headers) {
  const encoder = new TextEncoder(), state = { pulled: 0, cancelled: false }
  const iterator = chunks[Symbol.iterator]()
  const body = new ReadableStream({
    pull(controller) {
      const next = iterator.next()
      if (next.done) { controller.close(); return }
      state.pulled++
      controller.enqueue(encoder.encode(next.value))
    },
    cancel() { state.cancelled = true }
  }, { highWaterMark: 0 })
  return { response: new Response(body, { headers }), state }
}

function* repeat(first, chunk, times, last = '') {
  yield first
  for (let index = 0; index < times; index++) yield chunk
  if (last) yield last
}

const unsupported = { message: uiText('当前模型接入未提供可用的原生搜索。可在联网搜索设置中选择独立服务。',
  'This model connection does not provide native search. You can select an independent service in Web search settings.') }

test('F-20: an oversized JSON reply is cancelled before it is parsed, on all three search APIs', async t => {
  const megabyte = 'x'.repeat(1 << 20)
  const routes = [
    { api: 'openai-responses', model: 'a', baseURL: 'https://model.example/v1', headers: {} },
    { api: 'google-generative-ai', model: 'g', baseURL: 'https://model.example/v1beta', headers: {} },
    { api: 'anthropic-messages', model: 'c', baseURL: 'https://model.example', headers: {} }]
  for (const route of routes) {
    // 32 MB of one JSON string: refused after about 4 MB, the rest never read.
    const { response, state } = trackedResponse(repeat('{"padding":"', megabyte, 32, '"}'), { 'content-type': 'application/json' })
    t.mock.method(globalThis, 'fetch', async () => response)
    await assert.rejects(nativeSearch(route, request), unsupported, route.api)
    assert.equal(state.cancelled, true, route.api)
    assert.ok(state.pulled < 8, `${route.api} read ${state.pulled} chunks`)
    t.mock.restoreAll()
  }
})

test('F-20: a stream is limited by its bytes in all and by the number of output items', async t => {
  const route = { api: 'openai-responses', model: 'a', baseURL: 'https://model.example/v1', headers: {} }
  const done = 'data: ' + JSON.stringify({ type: 'response.completed', response: { output: [] } }) + '\n\n'
  // Many output items, each a completed search with a source: refused, not collected.
  const item = index => 'data: ' + JSON.stringify({ type: 'response.output_item.done',
    item: { type: 'web_search_call', status: 'completed', action: { sources: [{ url: `https://example.com/${index}` }] } } }) + '\n\n'
  const many = trackedResponse((function* () { for (let index = 0; index < 200; index++) yield item(index); yield done })(), { 'content-type': 'text/event-stream' })
  t.mock.method(globalThis, 'fetch', async () => many.response)
  await assert.rejects(nativeSearch(route, request), unsupported)
  assert.equal(many.state.cancelled, true)
  assert.ok(many.state.pulled <= 70, `read ${many.state.pulled} events`)
  t.mock.restoreAll()
  // Lines that are not data never pile up in the buffer, but they still count: refused past the byte budget.
  const keepalive = ': keepalive\n'.repeat(5_000)
  const chatter = trackedResponse(repeat('', keepalive, 200, item(0) + done), { 'content-type': 'text/event-stream' })
  t.mock.method(globalThis, 'fetch', async () => chatter.response)
  await assert.rejects(nativeSearch(route, request), unsupported)
  assert.equal(chatter.state.cancelled, true)
  assert.ok(chatter.state.pulled < 200)
})
