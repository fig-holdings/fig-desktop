import { createHash } from 'node:crypto'
import { unverifiedDsh } from '../dsh-versions'
import { ttlCache } from '../shared/cache.js'
import { directoryBody } from '../shared/model-discovery.js'
import { loadPiAi, noStoredAuth, piProfiles } from '../shared/pi-ai.js'
import { subscriptionAdapter } from '../shared/subscription-adapter.js'
import { coworkSessionHeader } from '../shared/team-models.ts'
import { uiText } from '../shared/ui-text'

// Fig Cowork's organization models in the team edition (Fig Cowork Desktop contract §8, QA29): the `cowork` route
// (Responses), the `cowork-chat` route (Chat Completions), and since #346 (2026-12-08) `cowork-messages` (Anthropic
// Messages) and `cowork-gemini` (Gemini), named as Cowork names them in `organizationProviders` and
// in each model's `route`, as the cloud workbench has them. All call main's loopback forwarder
// (app/main/cowork-model-forwarder.ts) with this launch's key; main signs each call and streams it to Cowork. The
// models come from GET /model/v1/models through the same forwarder, so the list follows the organization's policy.
//
// These are DSH LLM adapters of their own rather than rows in `llm-pi-ai`: a launch patch replaces that row's whole
// config, which would drop the routes a member adds in Settings, and a second pi-ai row redeclares pi-ai's catalog.
//
// The cloud workbench (Fig Cowork NOTICE 2026-12-13, #29) loads the same adapters: its wrapper's patch gives this row
// `config.baseUrl` (Cowork's `…/model/v1`) and passes the run's model key as FIG_COWORK_MODEL_KEY (launch.mjs
// --pass-env), so the key never sits in a patch or the composed config. Either way the list is read again every
// catalogTtl and a change emits `llm/models-updated`, on which DSH's model picker reads its catalog again: models the
// organization enables while the workbench runs appear without a restart.

export const routes = /** @type {const} */ ({ cowork: 'openai-responses', 'cowork-chat': 'openai-completions',
  'cowork-messages': 'anthropic-messages', 'cowork-gemini': 'google-generative-ai' })
const factories = { 'openai-responses': 'openAIResponsesApi', 'openai-completions': 'openAICompletionsApi',
  'anthropic-messages': 'anthropicMessagesApi', 'google-generative-ai': 'googleGenerativeAIApi' }

/**
 * Each protocol's base on the forwarder, from its OpenAI base (`…/model/v1`): the Anthropic SDK adds `/v1/messages` to
 * `…/model`; Gemini's base carries its version, `…/model/v1beta` (#346).
 * @param {keyof typeof routes} route @param {string} base
 */
export function routeBase(route, base) {
  const root = base.replace(/\/v1\/?$/, '')
  return routes[route] === 'anthropic-messages' ? root : routes[route] === 'google-generative-ai' ? root + '/v1beta' : base
}
export const displayName = 'Fig Cowork · 组织提供'
const catalogTtl = 60_000
const streamIdleTimeoutMs = 300_000
// No forwarder (personal edition, or a launch without main), or Cowork lists nothing: no models, as signed out.
export const unavailable = 'COWORK_MODELS_UNAVAILABLE'
const contextWindowDefault = 131_072
const outputDefault = 8_192

export const inject = ['llm']

/**
 * One route's models from Cowork's list: each entry's `route` names its route (contract §8 point 2); a name, an output
 * limit, text input, and thinking when Cowork marks it (`reasoning`, #346). Cowork does not give a context window, so
 * pi-ai gets a generous one and Cowork enforces the real one.
 * @param {any} document @param {keyof typeof routes} route @param {string} baseUrl
 */
export function routeModels(document, route, baseUrl) {
  const entries = Array.isArray(document?.data) ? document.data : []
  const models = new Map()
  for (const entry of entries) {
    if (entry?.route !== route || typeof entry.id !== 'string' || !/^[\w.:@/-]{1,200}$/.test(entry.id)) continue
    if (entry.api !== undefined && entry.api !== routes[route]) continue
    const maxTokens = Number.isSafeInteger(entry.max_output_tokens) && entry.max_output_tokens > 0 ? entry.max_output_tokens : outputDefault
    models.set(entry.id, {
      id: entry.id, name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim().slice(0, 200) : entry.id,
      api: routes[route], provider: route, baseUrl: routeBase(route, baseUrl), contextWindow: Math.max(contextWindowDefault, maxTokens), maxTokens,
      input: ['text'], reasoning: entry.reasoning === true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      // Cowork records usage against pi-ai's session id (x-client-request-id). pi-ai sends it on Responses by default,
      // on Chat Completions only when asked (it does so for OpenRouter); without the extra session_id header.
      ...route === 'cowork-chat' ? { compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: 'openai-nosession' } } : {}
    })
  }
  return [...models.values()]
}

/**
 * The message to show for a failed call. Cowork's `{ error: { message } }` is written for people (contract §8 point 5);
 * pi-ai passes it on as the failure message, sometimes after the HTTP status. Anything else gets a fixed text.
 * @param {string} code @param {string} [message]
 */
export function safeFailure(code, message = '') {
  const text = String(message).replace(/^\d{3}\s+/, '').trim()
  if (code === unavailable) return { code, message: text || emptyRoute() }
  if (text && text.length <= 500 && !/[\u0000-\u001f]/.test(text) && !/\b(?:sk|key|token|bearer)[-_ ]/i.test(text)) return { code, message: text }
  return { code, message: uiText('Fig Cowork 组织模型请求失败，请稍后重试。', 'The Fig Cowork organization model request failed. Try again shortly.') }
}

/** A route Cowork lists no model for (Lab offers only some protocols): DSH's model picker shows no group for it, as
 * for a signed-out provider. DSH's LlmError refuses an empty message, so the code alone cannot say it (Cowork #61). */
export const emptyRoute = () => uiText('Fig Cowork 没有为这条线路提供组织模型。', 'Fig Cowork lists no organization models for this route.')

/**
 * The organization's list, with the last one kept: once it has been read, a read that cannot reach Cowork (or gets a
 * 5xx) answers with it, so the picker keeps its models instead of an error row, and the next poll reads again
 * (Cowork #61). Other failures (a refused key, an invalid catalog) still fail.
 * @param {() => Promise<any>} read
 */
export function keepLastList(read) {
  let last
  return async () => {
    try { return (last = await read()) } catch (error) {
      if (last !== undefined && /** @type {{ code?: string }} */ (error)?.code === 'TRANSPORT') return last
      // A refused key or an invalid catalog: the list kept from before it is not the organization's any more (review 15).
      last = undefined
      throw error
    }
  }
}

/**
 * One route's view of a failed list: every route reads the same list, so only `reporter` shows the failure and the
 * others show no group; one error row in the picker, not one per route (Cowork #61).
 * @param {any} LlmError @param {string} route @param {string} reporter @param {unknown} error
 */
export function routeFailure(LlmError, route, reporter, error) {
  return route === reporter ? error : new LlmError(emptyRoute(), unavailable)
}

export async function fetchList(LlmError, forwarder, signal) {
  const transport = uiText('暂时连不上 Fig Cowork 的组织模型，请稍后重试。', 'Fig Cowork organization models are unreachable for now. Try again shortly.')
  let response
  try {
    response = await fetch(forwarder.baseUrl + '/models', { headers: { authorization: 'Bearer ' + forwarder.apiKey, accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
  } catch {
    throw new LlmError(transport, 'TRANSPORT')
  }
  const body = await directoryBody(response, LlmError, transport)
  if (!response.ok) {
    const failure = safeFailure(response.status >= 500 ? 'TRANSPORT' : 'COWORK_MODELS', body?.error?.message)
    throw new LlmError(failure.message, failure.code)
  }
  if (!Array.isArray(body?.data)) throw new LlmError(uiText(
    'Fig Cowork 返回的组织模型目录无效。', 'Fig Cowork returned an invalid organization model catalog.'), 'COWORK_MODELS')
  return body
}

export const cloudKeyEnv = 'FIG_COWORK_MODEL_KEY'

/**
 * The cloud workbench's model endpoint: `config.baseUrl` from the wrapper's patch and the key from the environment;
 * undefined when either is missing or the base is not an http(s) URL without credentials, query or fragment.
 * @param {any} config @param {Record<string, string | undefined>} env
 */
export function cloudEndpoint(config, env = process.env) {
  const baseUrl = typeof config?.baseUrl === 'string' ? config.baseUrl.trim().replace(/\/+$/, '') : ''
  const apiKey = env[cloudKeyEnv]?.trim()
  if (!baseUrl || !apiKey) return undefined
  let url
  try { url = new URL(baseUrl) } catch { return undefined }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return undefined
  return { baseUrl, apiKey }
}

/**
 * Each route's models as one key, to tell when the organization's list changed.
 * @param {any} document @param {string} baseUrl
 */
export function catalogKeys(document, baseUrl) {
  return Object.fromEntries(Object.keys(routes).map(route => [route,
    createHash('sha256').update(JSON.stringify(routeModels(document, /** @type {keyof typeof routes} */ (route), baseUrl))).digest('hex')]))
}

/**
 * The routes whose models differ between two reads: none on the first read, every route after a failed read, since
 * the picker may have shown them empty.
 * @param {Record<string, string> | 'failed' | undefined} previous @param {Record<string, string>} current
 */
export function changedRoutes(previous, current) {
  if (previous === undefined) return []
  if (previous === 'failed') return Object.keys(current)
  return Object.keys(current).filter(route => previous[route] !== current[route])
}

/**
 * Reads the list now and every `interval` ms; each route whose models changed is passed to `changed`, which tells
 * DSH's picker to read its catalog again. A failed read is kept quiet. Returns the stop.
 * @param {{ read: () => Promise<any>, baseUrl: string, changed: (route: string) => void, signal: AbortSignal, interval?: number }} options
 */
export function watchCatalog({ read, baseUrl, changed, signal, interval = catalogTtl }) {
  /** @type {Record<string, string> | 'failed' | undefined} */
  let previous
  let running = false
  const poll = async () => {
    if (running || signal.aborted) return
    running = true
    try {
      const current = catalogKeys(await read(), baseUrl)
      if (signal.aborted) return
      for (const route of changedRoutes(previous, current)) changed(route)
      previous = current
    } catch {
      if (!signal.aborted) previous = 'failed'
    } finally { running = false }
  }
  const timer = setInterval(() => { void poll() }, interval)
  timer.unref?.()
  void poll()
  return () => clearInterval(timer)
}

export async function apply(ctx, config = {}) {
  const unverified = await unverifiedDsh('Fig Cowork Models')
  if (unverified) return ctx.logger.warn(unverified)
  if (config.baseUrl !== undefined) {
    const endpoint = cloudEndpoint(config)
    if (endpoint) return registerRoutes(ctx, endpoint)
    return ctx.logger.warn('Fig Cowork organization models: baseUrl needs an http(s) URL and ' + cloudKeyEnv + ' a key')
  }
  ctx.inject(['shellCapabilities'], scope => {
    const forwarder = scope.shellCapabilities?.coworkModels
    if (forwarder?.baseUrl && forwarder.apiKey) return registerRoutes(scope, forwarder)
  })
}

async function registerRoutes(ctx, forwarder) {
  try {
    const { PiAiAdapter, llm: { LlmAdapter, LlmError, resolveImageAttachmentAccess, resolveRetryPolicy }, piModule } = await loadPiAi()
    const wire = new Map(await Promise.all(Object.entries(factories).map(async ([api, factory]) =>
      /** @type {[string, any]} */ ([api, (await piModule('./api/*', `${api}.lazy`))[factory]()]))))
    const lifecycle = new AbortController()
    // One list for every route, kept for catalogTtl; a refused model (404 model_not_found) drops it.
    const listed = ttlCache(catalogTtl)
    const list = keepLastList(() => listed.get(() => fetchList(LlmError, forwarder, lifecycle.signal)))
    const [reporter] = Object.keys(routes)
    const registrations = []
    for (const route of /** @type {(keyof typeof routes)[]} */ (Object.keys(routes))) {
      const retryPolicy = resolveRetryPolicy(undefined, route)
      const makeAdapter = models => {
        const call = method => (model, context, options) => wire.get(model.api)[method](model, context, options)
        const profiles = piProfiles({ provider: route, displayName, baseUrl: routeBase(route, forwarder.baseUrl), models, call, retryPolicy, streamIdleTimeoutMs })
        return new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => forwarder.apiKey, auth: noStoredAuth, prepareHeaders: (request, headers) => coworkSessionHeader(request, headers),
          resolveAttachments: () => ctx.get('attachments'),
          resolveImageAccess: (attachments, ref) => resolveImageAttachmentAccess(attachments, hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath), ref) })
      }
      const { adapter } = subscriptionAdapter({
        LlmAdapter, provider: route, displayName, loginRequired: unavailable, ttl: catalogTtl, safeFailure,
        current: async () => {
          const document = await list().catch(error => { throw routeFailure(LlmError, route, reporter, error) })
          const models = routeModels(document, route, forwarder.baseUrl)
          if (!models.length) throw new LlmError(emptyRoute(), unavailable)
          return { key: createHash('sha256').update(JSON.stringify(models)).digest('hex'), load: async () => ({ models, adapter: makeAdapter(models) }) }
        },
        rejected: () => listed.clear(),
        around: async function* (stream, options) {
          for await (const chunk of stream(options)) {
            // Cowork says the model is gone from the list: read the list again for the next call (contract §8 point 5).
            if (chunk.type === 'finish' && chunk.reason.kind === 'error' && /model_not_found|\b404\b/.test(chunk.reason.failure?.message ?? '')) listed.clear()
            yield chunk
          }
        }
      })
      registrations.push(ctx.llm.registerAdapter([route], adapter))
    }
    const unwatch = watchCatalog({ read: () => { listed.expire(); return list() }, baseUrl: forwarder.baseUrl,
      changed: route => ctx.emit('llm/models-updated', route), signal: lifecycle.signal })
    ctx.on('dispose', () => { unwatch(); lifecycle.abort(); for (const dispose of registrations) dispose() })
  } catch (error) {
    ctx.logger.warn('Fig Cowork organization models could not load with this DSH version: ' + (error instanceof Error ? error.message : String(error)))
  }
}
