import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { listenLoopback } from '../app/main/loopback-server'

test('independent loopback listeners close on abort or explicit stop, including an abort during startup', async t => {
  const first = new AbortController(), second = new AbortController()
  const a = createServer(), b = createServer((_request, response) => response.end('ok'))
  t.after(() => { first.abort(); second.abort() })
  const left = await listenLoopback(a, first.signal)
  const right = await listenLoopback(b, second.signal)
  assert.notEqual(left.port, right.port)
  first.abort()
  assert.equal(a.listening, false)
  left.close()
  assert.equal(await (await fetch('http://127.0.0.1:' + right.port)).text(), 'ok')
  right.close()
  assert.equal(b.listening, false)

  const starting = new AbortController(), pending = createServer()
  const ready = listenLoopback(pending, starting.signal)
  starting.abort()
  await assert.rejects(ready, { name: 'AbortError' })
  assert.equal(pending.listening, false)
  await assert.rejects(listenLoopback(pending, starting.signal), { name: 'AbortError' })
})
