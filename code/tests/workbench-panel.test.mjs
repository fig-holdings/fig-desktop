import assert from 'node:assert/strict'
import test from 'node:test'
import { checkoutContext } from '../harness/development-workbench/discovery.js'
import { comparisonRef } from '../harness/development-workbench/client-card.js'
import { checkoutGroups } from '../harness/development-workbench/client-pulls.js'
import { shapePulls } from '../harness/development-workbench/pulls.js'
import { subagentRows } from '../harness/fig-skin/client-subagents.js'

test('only successful writes select checkouts, deepest first, without adding the untouched parent', () => {
  const candidates = [{ path: 'app', branch: 'main', family: 'a' }, { path: 'app/.worktrees/ui', linked: true, family: 'a' }, { path: 'lib' }]
  const context = checkoutContext('/repo', candidates, ['/repo/lib/a', '/repo/app/.worktrees/ui/b', '/repo/lib/c', '/repo/library/file'])
  assert.deepEqual(context.related.map(c => c.path), ['lib', 'app/.worktrees/ui'])
  assert.deepEqual(checkoutContext('/repo', candidates).related, [candidates[0]])
})

test('only a unique current open PR in the same repo overrides comparison; no action target changes', () => {
  const repo = { branch: 'ui', actionBase: 'origin/main', choices: ['refs/heads/release', 'refs/remotes/origin/release'] }
  const pull = { repo: 'me/app', branch: 'ui', current: true, open: true, base: 'release' }
  const lookup = (...session) => comparisonRef(repo, { repo: 'me/app', session })
  assert.equal(lookup(pull), repo.choices[1])
  assert.equal(lookup(pull, { ...pull, base: 'other' }), undefined)
  for (const change of [{ current: false }, { open: false }, { repo: 'me/lib' }, { branch: 'other' }, { base: 'missing' }]) {
    assert.equal(lookup({ ...pull, ...change }), undefined)
  }
  assert.equal(repo.actionBase, 'origin/main')
})

test('a second worktree cannot duplicate or demote a related PR, or invent missing line stats', () => {
  const [related, other] = shapePulls(JSON.stringify([{ url: 'https://github.com/me/app/pull/2', number: 2, additions: 43, deletions: 0 },
    { url: 'https://github.com/me/app/pull/1', number: 1, additions: -1, deletions: null }]), null)
  assert.deepEqual([related.added, related.deleted, other.added, other.deleted], [43, 0, undefined, undefined])
  const rows = [{ pulls: { session: [related], pulls: [other] } }, { pulls: { pulls: [other, related] } }]
  assert.deepEqual(checkoutGroups(rows), { related: [related], other: [other], requests: [] })
  const request = { ...other, projectId: 2 }
  assert.deepEqual(checkoutGroups([...rows, { pulls: { requests: [related, request, request] } }]),
    { related: [related], other: [other], requests: [request] })
})

test('header follows DSH child addresses, live statuses, external entries and cycles', () => {
  const catalog = (...ids) => ({ values: { subagentCatalog: ids.map(id => ({ id, mode: id === 'external' ? 'external' : 'continuable' })) } })
  const state = { byId: { a: { running: true }, b: { running: false } }, projectionsBySession: {
    root: catalog('a', 'external'), a: catalog('b'), b: catalog('root'), external: catalog('ignored') } }
  const rows = subagentRows('root', state, new Map([['a', { running: false }], ['b', { running: true }]]))
  assert.deepEqual(rows.map(row => [row.id, row.state]), [['a', 'idle'], ['b', 'running'], ['external', 'external']])
  assert.deepEqual(rows[1].address, { parentSessionId: 'a', childSessionId: 'b', mode: 'continuable' })
  assert.equal(rows[2].address, undefined)
  assert.deepEqual(subagentRows('empty', state, new Map()), [])
})
