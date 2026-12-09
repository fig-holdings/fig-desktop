import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startCoworkModelForwarder } from '../app/main/cowork-model-forwarder.ts'
import { prepareDshCache } from '../scripts/dsh-cache.mjs'
import { evidenceDir, writeResult } from './helpers/fig-smoke.mjs'

// Fig Cowork Desktop contract §8 (QA29), end to end without Cowork: the locked DSH in headless mode with Fig's
// provider-cowork plugin (built), main's model forwarder, and a stand-in for Cowork's /model/v1. Checks: the routes list
// the organization's models by `route`; a Responses, a Chat Completions, an Anthropic Messages and a Gemini turn (#346) stream their text through the
// forwarder, each call signed over the bytes Cowork received with pi-ai's request id; a refused model shows Cowork's own
// message; the local key never reaches Cowork. The signature itself is checked in tests/cowork-session.test.ts.
// Run: npm run build && node --import tsx tests/cowork-models-smoke.mjs
const code = fileURLToPath(new URL('..', import.meta.url))
const evidence = await evidenceDir('cowork-models')
const { verified } = JSON.parse(await readFile(join(code, 'harness/dsh-versions.json'), 'utf8'))
const { folder } = await prepareDshCache(verified[0], { code })
const plugin = join(code, '../work/build/main/provider-cowork/index.js')
await readFile(plugin).catch(() => { throw new Error('Run npm run build first') })

const models = [
  { id: 'deepseek-chat', object: 'model', source: 'platform', name: 'DeepSeek Chat', api: 'openai-responses', route: 'cowork', max_output_tokens: 8192 },
  { id: 'blocked', object: 'model', source: 'platform', name: 'Blocked', api: 'openai-responses', route: 'cowork' },
  { id: 'org:abc', object: 'model', source: 'tenant_api', name: 'Org Chat', api: 'openai-completions', route: 'cowork-chat' },
  { id: 'org:claude', object: 'model', source: 'tenant_api', name: 'Org Claude', api: 'anthropic-messages', route: 'cowork-messages', reasoning: true },
  { id: 'org:gemini', object: 'model', source: 'tenant_api', name: 'Org Gemini', api: 'google-generative-ai', route: 'cowork-gemini' }
]
const calls = []
const sse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-cowork-attempt': 'attempt-' + calls.length })
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`)
  res.end('data: [DONE]\n\n')
}
function responses(text) {
  const message = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
  const usage = { input_tokens: 5, output_tokens: 2, total_tokens: 7, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
  return [
    { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', output_index: 0, item_id: 'msg_1', content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, item_id: 'msg_1', content_index: 0, delta: text },
    { type: 'response.output_text.done', output_index: 0, item_id: 'msg_1', content_index: 0, text },
    { type: 'response.output_item.done', output_index: 0, item: message },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [message], usage } }
  ]
}
function completions(text) {
  const base = { id: 'chat_1', object: 'chat.completion.chunk', created: 1, model: 'org:abc' }
  return [
    { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { ...base, choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }
  ]
}

function messages(text) {
  const usage = { input_tokens: 5, output_tokens: 2 }
  return [
    ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'org:claude', content: [], stop_reason: null, usage } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }],
    ['message_stop', { type: 'message_stop' }]
  ]
}
const anthropicSse = (res, events) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  res.end()
}
const gemini = text => ({ candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } })
const geminiPath = '/model/v1beta/models/org:gemini:streamGenerateContent'

const cowork = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = Buffer.concat(chunks)
  calls.push({ path: req.url, method: req.method, auth: req.headers.authorization, proof: req.headers['x-cowork-proof'],
    requestId: req.headers['x-client-request-id'], anthropicVersion: req.headers['anthropic-version'], localKey: req.headers['x-api-key'] ?? req.headers['x-goog-api-key'],
    digest: createHash('sha256').update(body).digest('base64url') })
  if (req.url === '/model/v1/models') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: models, default: 'deepseek-chat' }))
  const payload = JSON.parse(body.toString('utf8'))
  if (payload.model === 'blocked') return res.writeHead(403, { 'content-type': 'application/json' })
    .end(JSON.stringify({ error: { type: 'cowork_model_proxy', code: 'model_not_enabled', message: '组织未启用这个模型，请改选其他模型。' } }))
  if (req.url === '/model/v1/responses') return sse(res, responses('组织模型回答 R'))
  if (req.url === '/model/v1/chat/completions') return sse(res, completions('组织模型回答 C'))
  // pi-ai calls the SDK's beta messages, which adds ?beta=true.
  if (req.url.split('?')[0] === '/model/v1/messages') return anthropicSse(res, messages('组织模型回答 A'))
  // Gemini's stream has no [DONE] line.
  if (req.url === geminiPath + '?alt=sse') return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`data: ${JSON.stringify(gemini('组织模型回答 G'))}\n\n`)
  res.writeHead(404).end()
}).listen(0, '127.0.0.1')
await new Promise(resolve => cowork.once('listening', resolve))
const origin = `http://127.0.0.1:${cowork.address().port}`

const key = createHash('sha256').update('cowork-models-smoke').digest('hex')
const signed = []
const stop = new AbortController()
const forwarder = await startCoworkModelForwarder({ key, signal: stop.signal, authorize: async (method, path, digest) => {
  signed.push({ method, path, digest })
  return { origin, headers: { authorization: 'Bearer plugin-credential', 'x-cowork-proof': 'proof-' + signed.length }, expiresAt: '' }
} })

const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-cowork-models-')))
const results = {}
let passed = false
async function turn(name, provider, model) {
  const home = join(root, name), workspace = join(home, 'workspace')
  await mkdir(workspace, { recursive: true })
  const patch = join(home, 'test.patch.yml')
  await writeFile(patch, JSON.stringify([
    { insert: [
      { id: 'fig-test-cowork-capabilities', name: fileURLToPath(new URL('./fixtures/cowork-models/capabilities.mjs', import.meta.url)),
        config: { baseUrl: `http://127.0.0.1:${forwarder.port}/model/v1`, apiKey: key } },
      { id: 'fig-cowork-provider', name: plugin }
    ] },
    { id: 'agent-default-model', config: { provider, model } }
  ]))
  const child = spawn(process.execPath, [join(folder, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), '--profile', 'headless', '--patch', patch, '--permission-mode', 'read-only', '--json', '-'],
    { cwd: workspace, env: { PATH: process.env.PATH, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1', LANG: 'zh_CN.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', data => { out += data }); child.stderr.on('data', data => { err += data })
  child.stdin.end('只回答一句话。')
  const status = await new Promise(resolve => child.on('close', resolve))
  const events = out.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return undefined } }).filter(Boolean)
  return { status, text: JSON.stringify(events), err: err.slice(-1500) }
}

try {
  const listed = await fetch(`http://127.0.0.1:${forwarder.port}/model/v1/models`, { headers: { authorization: 'Bearer ' + key } }).then(r => r.json())
  assert.equal(listed.data.length, 5)

  const r = await turn('responses', 'cowork', 'deepseek-chat')
  assert.match(r.text, /组织模型回答 R/, 'the Responses turn streams its text: ' + r.text.slice(0, 600) + r.err)
  results.responses = { status: r.status }

  const c = await turn('completions', 'cowork-chat', 'org:abc')
  assert.match(c.text, /组织模型回答 C/, 'the Chat Completions turn streams its text: ' + c.text.slice(0, 600) + c.err)
  results.completions = { status: c.status }

  const a = await turn('messages', 'cowork-messages', 'org:claude')
  assert.match(a.text, /组织模型回答 A/, 'the Anthropic Messages turn streams its text: ' + a.text.slice(0, 600) + a.err)
  results.messages = { status: a.status }

  const g = await turn('gemini', 'cowork-gemini', 'org:gemini')
  assert.match(g.text, /组织模型回答 G/, 'the Gemini turn streams its text: ' + g.text.slice(0, 600) + g.err)
  results.gemini = { status: g.status }

  const b = await turn('blocked', 'cowork', 'blocked')
  assert.match(b.text + b.err, /组织未启用这个模型，请改选其他模型。/, 'Cowork\'s own message is shown: ' + b.text.slice(0, 600) + b.err)
  results.refused = { status: b.status }

  const modelCalls = calls.filter(call => call.path !== '/model/v1/models')
  assert.ok(modelCalls.some(call => call.path === '/model/v1/responses') && modelCalls.some(call => call.path === '/model/v1/chat/completions'))
  for (const call of calls) {
    assert.equal(call.auth, 'Bearer plugin-credential', 'Cowork gets the plugin credential, never the local key')
    assert.equal(call.localKey, undefined, 'the local key never reaches Cowork')
    const path = call.path.split('?')[0]
    assert.ok(signed.some(item => item.path === path && item.method === call.method && item.digest === call.digest), 'signed over the bytes Cowork received, without the query')
  }
  assert.ok(modelCalls.some(call => call.path.split('?')[0] === '/model/v1/messages' && call.anthropicVersion), 'the Anthropic call carries its version')
  assert.ok(modelCalls.some(call => call.path === geminiPath + '?alt=sse'), 'the Gemini call keeps the model reference and ?alt=sse')
  assert.ok(modelCalls.every(call => typeof call.requestId === 'string' && call.requestId.length > 0), 'pi-ai\'s request id reaches Cowork')
  results.calls = calls.map(({ path, method, requestId }) => ({ path, method, requestId: Boolean(requestId) }))
  passed = true
  await writeResult(evidence, { status: 'pass', dsh: verified[0], results })
  console.log('PASS: organization models through the forwarder: list, Responses, Chat Completions, Anthropic Messages, Gemini, Cowork\'s refusal message')
} catch (error) {
  await writeResult(evidence, { status: 'fail', error: String(error?.message ?? error), results }).catch(() => {})
  throw error
} finally {
  stop.abort()
  cowork.closeAllConnections(); cowork.close()
  if (passed) await rm(root, { recursive: true, force: true })
  else console.error('Kept for inspection: ' + root)
}
