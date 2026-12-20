import assert from 'node:assert/strict'

// End to end: a local stand-in for DeepSeek's Messages API answers the first request with a tool call whose arguments
// are not valid JSON, the next one with plain text. The turn should retry and end normally; the session log should hold
// an llm/retry event for that code. DSH 0.2.2-rc.5 called it MALFORMED_RESPONSE and did not retry it, so Fig patched the
// retry policy (2026-12-07); from DSH 0.3 it is INVALID_TOOL_ARGUMENTS, retried by default, and the patch is gone.
// Run after a build.
import http from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanUp, closeFig, isolatedProfile, launchFig, until, workbenchPage } from '../scripts/isolated-fig.mjs'
import { sessionEvents } from './helpers/session-events.mjs'
const requests = []
const sse = (res, events) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end() }
const start = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'deepseek-flash', stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }
const server = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    if (!req.url.includes('/messages')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-flash', object: 'model' }] })); return }
    requests.push(req.url)
    if (requests.length === 1) return sse(res, [start,
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path": "a.txt' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' }])
    sse(res, [start,
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK-RETRIED' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } },
      { type: 'message_stop' }])
  })
})
await new Promise(r => server.listen(0, '127.0.0.1', r))
const port = server.address().port
let state, app, passed = false
try {
  state = await isolatedProfile('retry-e2e', { extraEnv: () => ({ DEEPSEEK_API_KEY: 'stand-in', DEEPSEEK_BASE_URL: `http://127.0.0.1:${port}` }) })
  await writeFile(join(state.dshHome, 'cordis.patch.yml'), JSON.stringify([{ id: 'agent-default-model', config: { provider: 'deepseek-official', model: 'deepseek-flash' } }]))
  app = await launchFig(state.env)
  const page = await workbenchPage(app, 90_000)
  const editor = page.locator('[data-lexical-editor="true"]').first()
  await editor.waitFor({ timeout: 60_000 })
  await editor.click(); await page.keyboard.type('你好'); await page.keyboard.press('Enter')
  const events = () => sessionEvents(join(state.profile, 'dsh/sessions'))
  const summary = async () => {
    const ev = await events()
    return { requests: requests.length,
      retries: ev.filter(e => e.type === 'llm/retry').map(e => JSON.stringify(e.data).match(/"code":"([A-Z_]+)"/)?.[1]),
      turnEnd: ev.filter(e => e.type === 'turn/end').map(e => e.data?.reason?.kind),
      text: ev.filter(e => e.type === 'assistant/message').map(e => (e.data?.message?.content ?? []).filter(c => c.type === 'text').map(c => c.text).join('')).join('|') }
  }
  await until(async () => (await events()).some(e => e.type === 'turn/end'), { timeout: 90_000, interval: 1000, message: 'The turn did not end within 90 s' })
    .catch(async error => { console.log(JSON.stringify(await summary())); throw error })
  const result = await summary()
  console.log(JSON.stringify(result))
  assert.deepEqual(result.retries, ['INVALID_TOOL_ARGUMENTS'], 'the malformed tool call is retried')
  assert.deepEqual(result.turnEnd, ['completed'], 'the turn ends normally')
  assert.equal(result.text, 'OK-RETRIED')
  passed = true
} finally {
  try { if (app) await closeFig(app).catch(error => { if (passed) throw error }) } finally {
    server.close()
    // A failed run keeps its profile (and the session log) and says where.
    if (state) await cleanUp(state.profile, passed)
  }
}
console.log('PASSED')
