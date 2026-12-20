import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { prepareDshCache } from '../scripts/dsh-cache.mjs'
import { evidenceDir, writeResult } from './helpers/fig-smoke.mjs'

// The cloud workbench's organization models (Fig Cowork NOTICE 2026-12-13), end to end without Cowork: the locked DSH
// in headless mode with Fig's provider-cowork plugin (built), its row given only `config.baseUrl`, as the wrapper's
// patch gives it, and the run's key in FIG_COWORK_MODEL_KEY. Checks: a Responses turn streams through the stand-in for
// Cowork's /model/v1 with that key as the bearer; the key is not in the composed config. The list's refresh and its
// `llm/models-updated` are checked in tests/provider-cowork.test.mjs.
// Run: npm run test:desktop:cowork-cloud-models
const code = fileURLToPath(new URL('..', import.meta.url))
const evidence = await evidenceDir('cowork-cloud-models')
const { verified } = JSON.parse(await readFile(join(code, 'harness/dsh-versions.json'), 'utf8'))
const { folder } = await prepareDshCache(verified[0], { code })
const plugin = join(code, '../work/build/main/provider-cowork/index.js')
await readFile(plugin).catch(() => { throw new Error('Run npm run build first') })

const key = 'cloud-run-key-' + process.pid
const calls = []
const cowork = createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  calls.push({ path: req.url, auth: req.headers.authorization })
  if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"bad key"}}')
  if (req.url === '/model/v1/models') return res.writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-chat', object: 'model', name: 'DeepSeek Chat', api: 'openai-responses', route: 'cowork' }] }))
  if (req.url === '/model/v1/responses') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const message = { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '云端组织模型回答', annotations: [] }] }
    for (const event of [
      { type: 'response.created', response: { id: 'resp_1', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: '云端组织模型回答' },
      { type: 'response.output_item.done', output_index: 0, item: message },
      { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [message], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } }
    ]) res.write(`data: ${JSON.stringify(event)}\n\n`)
    return res.end('data: [DONE]\n\n')
  }
  res.writeHead(404).end()
}).listen(0, '127.0.0.1')
await new Promise(resolve => cowork.once('listening', resolve))
const baseUrl = `http://127.0.0.1:${cowork.address().port}/model/v1`

const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-cowork-cloud-models-')))
let passed = false
function dsh(args, home, workspace, input) {
  const child = spawn(process.execPath, [join(folder, 'node_modules/@deepseek-ai/dsh/lib/bin.js'), ...args],
    { cwd: workspace, env: { PATH: process.env.PATH, HOME: home, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', NO_COLOR: '1', LANG: 'zh_CN.UTF-8', FIG_COWORK_MODEL_KEY: key }, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout.on('data', data => { out += data }); child.stderr.on('data', data => { err += data })
  child.stdin.end(input)
  // A DSH that hangs (a retry loop, a stuck stream) fails the smoke instead of holding it open (review 15).
  const timer = setTimeout(() => { err += '\n[killed after 120 s]'; child.kill('SIGKILL') }, 120_000)
  return new Promise(resolve => child.on('close', status => { clearTimeout(timer); resolve({ status, out, err: err.slice(-1500) }) }))
}
try {
  const home = join(root, 'home'), workspace = join(home, 'workspace')
  await mkdir(workspace, { recursive: true })
  const patch = join(home, 'test.patch.yml')
  await writeFile(patch, JSON.stringify([
    { insert: [{ id: 'fig-cowork-provider', name: plugin, config: { baseUrl } }] },
    { id: 'agent-default-model', config: { provider: 'cowork', model: 'deepseek-chat' } }
  ]))
  const turn = await dsh(['--profile', 'headless', '--patch', patch, '--permission-mode', 'read-only', '--json', '-'], home, workspace, '只回答一句话。')
  assert.match(turn.out, /云端组织模型回答/, 'the turn streams its text: ' + turn.out.slice(0, 600) + turn.err)
  assert.ok(calls.some(call => call.path === '/model/v1/models') && calls.some(call => call.path === '/model/v1/responses'))
  assert.ok(calls.every(call => call.auth === 'Bearer ' + key), 'every call carries the run key')
  const dump = await dsh(['--profile', 'headless', '--patch', patch, '--dump-config'], home, workspace, '')
  assert.equal(dump.status, 0, dump.err)
  assert.match(dump.out, /fig-cowork-provider/)
  assert.ok(!dump.out.includes(key), 'the key is not in the composed config')
  passed = true
  await writeResult(evidence, { status: 'pass', dsh: verified[0], calls: calls.map(({ path }) => path) })
  console.log('PASS: cloud organization models: base from the patch, key from FIG_COWORK_MODEL_KEY, a Responses turn, no key in the config')
} catch (error) {
  await writeResult(evidence, { status: 'fail', error: String(error?.message ?? error) }).catch(() => {})
  throw error
} finally {
  cowork.closeAllConnections(); cowork.close()
  if (passed) await rm(root, { recursive: true, force: true })
  else console.error('Kept for inspection: ' + root)
}
