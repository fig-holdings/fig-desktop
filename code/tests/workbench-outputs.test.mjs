import assert from 'node:assert/strict'
import test from 'node:test'
import { sessionOutputs, readOutputs } from '../harness/development-workbench/outputs.js'
import { checkoutContext } from '../harness/development-workbench/discovery.js'
const event = (seq, type, data) => ({ seq, type, data })
const call = (seq, id, name, args) => event(seq, 'tool/call', { callId: id, name, arguments: JSON.stringify(args) })
const result = (seq, id, path, isError = false) => event(seq, 'tool/result', { message: { source: { callId: id }, isError }, ...(path ? { meta: { path } } : {}) })
test('outputs collect successful session documents and explicit deliveries, not reads, failures or source code', () => {
  const events = [call(1, 'a', 'write', { file_path: 'one.md', content: 'x' }), result(2, 'a', '/repo/one.md'),
    call(3, 'b', 'read', { file_path: 'input.md' }), result(4, 'b', '/repo/input.md'),
    call(5, 'c', 'write', { file_path: 'fail.md', content: 'x' }), result(6, 'c', '/repo/fail.md', true),
    call(7, 'd', 'write', { file_path: 'code.js', content: 'x' }), result(8, 'd', '/repo/code.js'),
    call(9, 'e', 'edit', { file_path: 'one.md', old_string: 'x', new_string: 'y' }), result(10, 'e', '/repo/one.md'),
    event(11, 'deliverables/presented', { files: [{ path: 'chart.png', description: 'Chart' }, { path: 'one.md' }] })]
  assert.deepEqual(sessionOutputs(events, '/repo').map(f => f.path), ['/repo/chart.png', '/repo/one.md'])
  assert.equal(sessionOutputs(events, '/repo')[0].description, 'Chart')
  assert.equal(sessionOutputs(events, '/repo')[1].explicit, true)
  assert.equal(sessionOutputs(events.slice(0, -1), '/repo')[0].explicit, false)
  assert.deepEqual(sessionOutputs([], '/other'), [])
})
test('a delivery edited later retains its description but not a false current-version badge', () => {
  for (const name of ['one.md', 'chart.png']) {
    const files = [{ path: name, description: 'Report' }]
    const events = [event(1, 'deliverables/presented', { files }), call(2, 'e', 'edit', { file_path: name, old_string: 'x', new_string: 'y' }), result(3, 'e')]
    const [edited] = sessionOutputs(events, '/repo')
    assert.equal(edited.explicit, true); assert.equal(edited.updatedAfterDelivery, true); assert.equal(edited.description, 'Report')
    const [again] = sessionOutputs([...events, event(4, 'deliverables/presented', { files })], '/repo')
    assert.equal(again.updatedAfterDelivery, false)
  }
})

test('patch effects drive checkout selection; failed calls, deletions and stopped operations do not become outputs', () => {
  const input = '*** Begin Patch\n*** Add File: b/note.md\n+text\n*** Update File: b/old.js\n*** Move to: b/new.js\n*** Delete File: b/gone.md\n*** End Patch'
  const events = [call(1, 'p', 'apply_patch', { input }), event(2, 'tool/result', { meta: { diffs: [{ path: '/repo/b/gone.md' }] },
    message: { source: { callId: 'p' }, content: [{ type: 'text', text: 'Success. Updated the following files:\nA /repo/b/note.md\nM /repo/b/new.js\nD /repo/b/gone.md' }] } }),
    call(3, 'q', 'apply_patch', { input: input.replaceAll('b/', 'a/') }), result(4, 'q', null, true)]
  const writes = sessionOutputs(events, '/repo', true).map(f => f.path)
  assert.deepEqual(writes, ['/repo/b/gone.md', '/repo/b/new.js', '/repo/b/note.md', '/repo/b/old.js'])
  assert.deepEqual(sessionOutputs(events, '/repo').map(f => f.path), ['/repo/b/note.md'])
  const repos = ['a','b'].map(path => ({ path }))
  assert.equal(checkoutContext('/repo', repos, writes).selected.path, 'b')
  assert.equal(checkoutContext('/repo', repos, writes, 'a').selected.path, 'a')
  assert.equal(checkoutContext('/repo', repos, writes, 'gone').selected, undefined)
  events[1].data.meta = { stopped: true, diffs: [] }
  events[1].data.message.content[0].text = 'Patch stopped after 1 of 3 operations.\nCompleted:\nA /repo/b/note.md\nFailed:\n- operation 2'
  assert.deepEqual(sessionOutputs(events, '/repo', true).map(f => f.path), ['/repo/b/note.md'])
})
test('canonical metadata wins; invalid relative metadata does not guess a target', () => {
  assert.deepEqual(sessionOutputs([call(1, 'a', 'write', { file_path: 'x.md', content: '' }), result(2, 'a', 'relative.md')], '/repo'), [])
  assert.equal(sessionOutputs([call(1, 'a', 'write', { file_path: 'x.md', content: '' }), result(2, 'a', '/changed/x.md')], '/repo')[0].path, '/changed/x.md')
})
test('cold history is paged at a pinned cut, merged chronologically, without activating agents', async () => {
  const requests = []
  const controller = {
    async *follow(request) { assert.equal(request.activate, undefined); yield { type: 'snapshot', cursor: 4, header: { cwd: '/repo' } } },
    async events(request) { requests.push(request); return requests.length === 1
      ? { cursor: 4, hasMore: true, records: [{ event: result(4, 'a', '/repo/x.md') }] }
      : { cursor: 4, hasMore: false, records: [{ event: call(1, 'a', 'write', { file_path: 'x.md', content: 'x' }) }] } }
  }
  const value = await readOutputs(controller, 's', AbortSignal.timeout(1000))
  assert.equal(value.files[0].path, '/repo/x.md'); assert.equal(value.truncated, false)
  assert.equal(requests[1].beforeSeq, 4); assert.equal(requests[1].throughSeq, 4)
})
