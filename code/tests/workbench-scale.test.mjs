import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixtureRepo, FIXTURE_GIT_ENV } from './helpers/git-fixture.mjs'
import { readRepository, readDiff } from '../harness/development-workbench/git.js'
import { carryRows, loadCheckouts } from '../harness/development-workbench/client-card.js'
import { readOutputs } from '../harness/development-workbench/outputs.js'
import { checkoutReads, forCheckout } from '../harness/development-workbench/checkout-reads.js'
import { worktreeName } from '../harness/development-workbench/worktree.js'

test('long history reuses an identical session cut but not a new cursor or a different session', async t => {
  let calls = 0, cursor = 8000
  const cache = new Map(), controller = {
    async *follow() { yield { type: 'snapshot', cursor, header: { cwd: '/repo' } } },
    async events({ beforeSeq, throughSeq }) {
      calls++
      const last = (beforeSeq ?? throughSeq + 1) - 1
      const records = Array.from({ length: 100 }, (_, i) => ({ event: { type: 'turn/finish', seq: last - i } }))
      return { cursor: throughSeq, records, hasMore: last > 100 }
    }
  }
  const read = id => readOutputs(controller, id, AbortSignal.timeout(2000), cache)
  const start = performance.now()
  await read('a'); assert.equal(calls, 80)
  const cold = performance.now() - start, again = performance.now()
  for (let i = 0; i < 10; i++) await read('a')
  assert.equal(calls, 80)
  t.diagnostic(`8000 events: cold ${cold.toFixed(1)} ms, 10 repeated reads ${(performance.now()-again).toFixed(1)} ms, zero extra pages`)
  cursor += 100; await read('a'); assert.equal(calls, 161)
  await read('b'); assert.equal(calls, 242)
})

test('32 checkouts: neither a slow local read nor a slow platform holds other results back', async t => {
  const local = Promise.withResolvers(), remote = Promise.withResolvers(), done = Promise.withResolvers()
  const related = Array.from({ length: 32 }, (_, i) => 'tree' + i)
  const repo = target => ({ root: target, remote: true, head: 'abc', branch: target })
  const active = { status: 0, 'checkout-pulls': 0 }, peaks = { ...active }
  let latest = [], progressed = false
  const run = loadCheckouts({ related, target: related[0], repository: repo(related[0]) }, async (method, { target }) => {
    peaks[method] = Math.max(peaks[method], ++active[method])
    try {
      if (target === 'tree1' && method === 'status') await local.promise
      if (target === 'tree0' && method === 'checkout-pulls') await remote.promise
      await new Promise(resolve => setImmediate(resolve))
      if (target === 'tree3') throw new Error('fixture: unavailable')
      return method === 'status' ? { repository: repo(target) } : repo(target)
    } finally { active[method]-- }
  }, rows => {
    latest = rows
    if (rows.at(-1).pulls && rows[1].pending && rows[0].pending) { progressed = true; local.resolve(); remote.resolve() }
    if (rows.every(row => !row.pending)) done.resolve()
  }, () => true)
  await Promise.all([run, done.promise])
  assert.equal(progressed, true); assert.equal(latest[3].failed, true)
  assert.deepEqual(latest.map(row => row.target), related)
  assert.deepEqual(peaks, { status: 3, 'checkout-pulls': 3 })
  t.diagnostic('32 checkouts, 2 held reads, 1 failed checkout; last result published before either held read resolved; peak 3+3')
})

test('platform reuse ends at the refresh, extension epoch and session boundaries; forks are never current', async () => {
  const batches = checkoutReads(); batches.begin('r', 's', 1)
  let reads = 0
  const load = (session, epoch, key) => batches.read('r', session, epoch, key, async () => ++reads)
  assert.deepEqual(await Promise.all([load('s', 1, 'app'), load('s', 1, 'app'), load('s', 1, 'other'), load('s', 2, 'app'), load('b', 1, 'app')]), [1,1,2,3,4])
  batches.clear(); assert.equal(await load('s', 1, 'app'), 5)
  const rows = [{ branch: 'topic', headRepository: 'me/app' }, { branch: 'topic', headRepository: 'fork/app' }, { platform: 'gitlab', sameProject: false, branch: 'topic' }]
  assert.deepEqual(forCheckout(rows, 'me/app', 'topic').map(r => r.current), [true, false, false])
  assert.deepEqual(forCheckout(rows, 'me/app', 'other').map(r => r.current), [false, false, false])
})

test('Unicode branches have distinct worktree folders and bulk untracked files respect the shared byte budget', async t => {
  const { root, git } = await fixtureRepo(t)
  assert.notEqual(worktreeName('功能/修复'), worktreeName('功能/更新'))
  git('commit', '--allow-empty', '-qm', 'initial'); git('switch', '-qc', '功能/修复')
  const block = Buffer.alloc(1024 * 1024, 'x')
  for (let i = 0; i < 4; i++) await writeFile(join(root, 'a' + i), block)
  for (let i = 0; i < 510; i += 30) await Promise.all(Array.from({ length: 30 }, (_, j) => writeFile(join(root, 'b' + (i+j)), 'y\n')))
  const { repository } = await readRepository(async args => {
    const p = spawnSync('git', args, { encoding: 'utf8', cwd: root, env: FIXTURE_GIT_ENV })
    return { stdout: p.stdout, stderr: p.stderr, exitCode: p.status }
  }, root)
  assert.equal(repository.branch, '功能/修复')
  assert.equal(repository.uncommitted.files, 514); assert.equal(repository.uncommitted.added, 4)
  assert.equal(repository.untrackedTruncated, true)
})

test('large checkout: 10000 tracked deletions load one manifest and only the requested patch', async t => {
  const { root, git } = await fixtureRepo(t)
  const run = (args, input) => {
    const p = spawnSync('git', args, { encoding: 'utf8', cwd: root, env: FIXTURE_GIT_ENV, input, maxBuffer: 4194304 })
    return { stdout: p.stdout, stderr: p.stderr, exitCode: p.status }
  }
  const blob = run(['hash-object','-w','--stdin'], 'fixture\n').stdout.trim()
  const index = Array.from({ length: 10000 }, (_, i) => `100644 ${blob}\tpath-${i}.txt\n`).join('')
  assert.equal(run(['update-index', '--index-info'], index).exitCode, 0)
  git('commit', '-qm', 'large fixture')
  let calls = 0
  const read = async (args, allowed = [0]) => {
    const p = run(args); calls++; assert.ok(allowed.includes(p.exitCode), p.stderr); return p
  }
  const start = performance.now()
  const card = await readRepository(read, root)
  assert.equal(card.repository.uncommitted.files, 10000)
  const manifest = await readDiff(read, 'uncommitted')
  assert.equal(manifest.files.length, 10000); assert.ok(manifest.files.every(f => !f.hunks))
  const patch = await readDiff(read, 'uncommitted', { file: 'path-9999.txt', snapshot: manifest.snapshot })
  assert.equal(patch.files.length, 1); assert.equal(patch.files[0].deleted, 1)
  assert.ok(calls < 50)
  t.diagnostic(`10000 tracked deletions: card + manifest + one patch, ${calls} git calls, ${(performance.now()-start).toFixed(1)} ms`)
})

test('a failed shared read is not handed to the other checkouts of the refresh', async () => {
  const reads = checkoutReads()
  reads.begin('b', 's', 1)
  let loads = 0
  const flaky = () => { loads++; return loads === 1 ? Promise.reject(new Error('timeout')) : Promise.resolve({ pulls: [] }) }
  await assert.rejects(reads.read('b', 's', 1, 'list', flaky))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await reads.read('b', 's', 1, 'list', flaky), { pulls: [] })
  const unavailable = () => { loads++; return Promise.resolve({ problem: 'extension-unavailable' }) }
  await reads.read('b', 's', 1, 'requests', unavailable); await new Promise(resolve => setImmediate(resolve))
  await reads.read('b', 's', 1, 'requests', unavailable)
  assert.equal(loads, 4)
  // A good read is still shared.
  assert.deepEqual(await reads.read('b', 's', 1, 'list', flaky), { pulls: [] })
  assert.equal(loads, 4)
})

test('a refresh keeps each checkout\'s last row until its own read lands, but shows a failure', () => {
  const repo = (head, extra = {}) => ({ root: '/r/' + head[0], branch: 'main', head, ...extra })
  const previous = [{ target: 'a', repository: repo('a1'), pending: false, pulls: { session: [1] } },
    { target: 'b', repository: repo('b1'), pending: false, pulls: { session: [2] } }, { target: 'c', repository: repo('c1'), pending: false }]
  // Not read yet: the old row stays, PRs included.
  assert.deepEqual(carryRows([{ target: 'a', pending: true }, { target: 'b', pending: true }], previous), previous.slice(0, 2))
  // Re-read at the same head while its PRs load: the old PRs stay, the row is no longer pending.
  assert.deepEqual(carryRows([{ target: 'a', repository: repo('a1'), pending: true }], previous)[0].pulls, { session: [1] })
  // A new head drops the old PRs; a failed read is shown as failed; a new checkout has nothing to carry.
  assert.equal(carryRows([{ target: 'a', repository: repo('a2'), pending: true }], previous)[0].pulls, undefined)
  assert.equal(carryRows([{ target: 'c', failed: true, pending: false }], previous)[0].failed, true)
  assert.deepEqual(carryRows([{ target: 'd', pending: true }], previous), [{ target: 'd', pending: true }])
})
