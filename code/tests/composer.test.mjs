import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { route } from '../harness/composer/index.js'

// Fig's per-workspace input history was removed (DSH 0.3 recalls this Session's prompts itself, user 2026-12-15);
// the route serves the next-step hint only.
function call(endpoint, body, services, { method = 'POST' } = {}) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)])
  Object.assign(req, { method, url: '/fig-composer/' + endpoint })
  return new Promise(resolve => {
    const res = { writeHead(status) { this.status = status }, end(text) { resolve({ status: this.status, body: JSON.parse(text) }) } }
    route({}, req, res, services)
  })
}

test('the route answers only checked POSTs to its known endpoints', async () => {
  const services = { nextStep: { next: async id => ({ text: 'hint for ' + id }) } }
  assert.deepEqual(await call('next-step/get', { sessionId: 's1' }, services), { status: 200, body: { ok: true, value: { text: 'hint for s1' } } })
  assert.equal((await call('next-step/get', {}, services)).status, 400)
  assert.equal((await call('next-step/get', { sessionId: 's1' }, services, { method: 'GET' })).status, 404)
  for (const gone of ['history/list', 'history/add']) assert.equal((await call(gone, { scope: '/w' }, services)).status, 404, gone)
})
