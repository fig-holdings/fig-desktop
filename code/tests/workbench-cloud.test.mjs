// 研发工作台 in the cloud workbench (team edition plan v1.0 §5, check D6): no gh in the image and no GitHub token in the
// container, so the workbench runs `extension-only`. Pull requests, reviews and diffs come from the signed provider
// only (Fig Cowork's git-proxy behind it); the checkout's remote is the proxy's address, mapped by repoFromRemote.
// Nothing ever looks for or starts gh, with the provider registered or not.
import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { initRepo } from './helpers/git-fixture.mjs'

const PROXY_REMOTE = 'https://cowork.example/git/t1/app.git'
const PULL = 'https://github.com/fig-fixture/app/pull/7'
const HEAD = 'a'.repeat(40)

/** git through real processes, as DSH's subprocess service runs it; every executable asked for is recorded. */
function recordingSubprocess(asked) {
  return { resolveExecutable: async name => { asked.push(name); if (name === 'gh') throw new Error('gh is not in the cloud image'); return name },
    spawn({ argv, cwd, env: extra }) {
      asked.push(argv[0])
      const merged = { ...process.env }
      for (const [key, value] of Object.entries(extra)) { if (value === undefined) delete merged[key]; else merged[key] = value }
      const child = spawn(argv[0], argv.slice(1), { cwd, env: merged }), out = [], err = []
      child.stdout.on('data', chunk => out.push(chunk)); child.stderr.on('data', chunk => err.push(chunk))
      const done = new Promise(resolve => child.on('close', (exitCode, signal) => resolve({ exitCode, signal })))
      const read = parts => ({ readFrom: () => ({ text: Buffer.concat(parts).toString('utf8'), lossy: false }) })
      return { done, collected: { stdout: read(out), stderr: read(err) }, terminate: () => child.kill(), waitForExit: () => done }
    } }
}

async function cloudHost(t, { register }) {
  const tmp = realpathSync(await mkdtemp(join(tmpdir(), 'fig-workbench-cloud-')))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const repo = join(tmp, 'app')
  const git = await initRepo(repo, { remote: PROXY_REMOTE })
  await writeFile(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-q', '-m', 'base')
  const module = join(tmp, 'provider.mjs')
  await writeFile(module, 'export const provider = true\n')
  const asked = [], calls = []
  const pull = { number: 7, title: 'Cloud change', url: PULL, headRefName: 'main', baseRefName: 'dev', headRefOid: HEAD, state: 'OPEN', mergeable: 'MERGEABLE',
    headRepository: 'fig-fixture/app', isDraft: false, statusCheckRollup: [{ id: 'c1', __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }], checksComplete: true }
  const record = (name, value) => input => { calls.push([name, input.remote ?? input.repo]); return value(input) }
  const extension = { version: 1,
    provider: {
      owns: record('owns', () => 'managed'),
      repoFromRemote: record('repoFromRemote', ({ remote }) => ({ repo: remote.host === 'cowork.example' && remote.path === 'git/t1/app' ? 'fig-fixture/app' : undefined })),
      listPulls: record('listPulls', ({ repo }) => ({ repo, pulls: [pull] })),
      viewPull: record('viewPull', () => pull),
      reviews: record('reviews', ({ url }) => ({ url, approved: ['alice'], pending: [], changes: [], resolved: 0, more: false, threads: [] })),
      reviewRequests: record('reviewRequests', ({ repo }) => ({ repo, requests: [] })),
      // Offered anyway: the workbench must not merge through it (merging is on the platform).
      mergeMethods: record('mergeMethods', ({ repo }) => ({ repo, methods: ['squash'] })),
      pullDiff: record('pullDiff', ({ url }) => ({ url, head: HEAD, patchHead: HEAD, title: 'Cloud change', author: 'bob', open: true,
        patch: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n' }))
    },
    sessionPolicy: () => ({}),
    pullPolicy: () => ({ managed: false, allowed: ['merge'], actions: [] }),
    tools: { merge: {} } }
  const services = {
    sessionController: { resolveAgent: async id => ({ agent: id === 's1' ? { session: { id }, model: { current: () => 'm' } } : undefined }),
      state: async () => ({ running: false }), events: async () => ({ cursor: 0, hasMore: false, records: [] }) },
    workingDirectory: { get: () => repo },
    subprocess: recordingSubprocess(asked),
    sandbox: { confine: () => { throw new Error('unconfined in this test') } },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) }
  }
  let handler, provided
  const ctx = { get: name => services[name], effect: () => {}, provide: (_name, value) => { provided = value }, logger: { warn() {} },
    inject: (_names, callback) => callback({ webServer: { register: route => { handler = route.handler; return () => {} } }, effect: fn => fn() }) }
  const { apply } = await import('../harness/development-workbench/index.js')
  // What launch.mjs gives the workbench in form B; Fig Cowork's wrapper adds workbenchProvider for its signed package.
  apply(ctx, { githubSource: 'extension-only', workbenchProvider: { id: 'ext', module } })
  if (register) {
    const entry = { options: { id: 'ext' }, fiber: { effect() {} }, moduleNamespace: await import(pathToFileURL(module).href) }
    entry.parent = { tree: { store: { ext: entry } } }
    await provided.register.call({ ctx: { fiber: { entry } } }, extension)
  }
  const server = createServer((req, res) => handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = /** @type {any} */ (server.address()).port
  const call = async (endpoint, payload = {}) => {
    const reply = await (await fetch(`http://127.0.0.1:${port}/fig-development-workbench/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: 's1', ...payload }) })).json()
    if (!reply.ok) throw new Error(JSON.stringify(reply))
    return reply.value
  }
  return { call, asked, calls }
}

test('D6: extension-only reads pull requests, reviews and a diff from the provider through the proxy remote, never gh', async t => {
  const { call, asked, calls } = await cloudHost(t, { register: true })
  assert.equal((await call('extension-state')).mode, 'extension-only')
  const status = await call('status')
  assert.equal(status.githubSource, 'extension-only')
  assert.equal(status.repository.branch, 'main')
  const before = calls.filter(([name]) => name === 'owns').length
  const pulls = await call('pulls', { force: true })
  assert.ok(!pulls.extensionUnavailable)
  // One refresh asks the provider who owns the repository once, not once per list, policy, PR and review read.
  assert.equal(calls.filter(([name]) => name === 'owns').length - before, 1)
  assert.deepEqual(pulls.session.map(row => [row.url, row.source]), [[PULL, 'extension']], "the Session's own pull request")
  // The proxy remote is passed as host and path only, and mapped to the GitHub repository.
  assert.deepEqual(calls.find(([name]) => name === 'repoFromRemote'), ['repoFromRemote', { host: 'cowork.example', path: 'git/t1/app' }])
  const diff = await call('pull-diff', { url: PULL })
  assert.equal(diff.head, HEAD)
  assert.equal(diff.source, 'extension')
  assert.equal(diff.files.length, 1)
  // Nothing allowed: no review, no Agent review from the page.
  assert.equal(diff.allowReview, false)
  // No merge from the workbench in the team edition, even when the provider offers one.
  assert.equal((await call('merge-options', { url: PULL })).refused, 'not-authorized')
  assert.equal((await call('merge', { url: PULL, head: HEAD, method: 'squash' })).refused, 'not-authorized')
  assert.ok(!calls.some(([name]) => name === 'mergeMethods'), 'mergeMethods was called')
  assert.ok(asked.includes('git'), 'git runs in the container')
  assert.ok(!asked.includes('gh'), `gh was looked for: ${asked.join(', ')}`)
})

test('D6: without a registered provider the pull request part reads as unavailable and gh is still never looked for', async t => {
  const { call, asked } = await cloudHost(t, { register: false })
  const status = await call('status')
  assert.equal(status.repository.branch, 'main')
  const pulls = await call('pulls', { force: true })
  assert.equal(pulls.problem ?? (pulls.extensionUnavailable ? 'extension-unavailable' : undefined), 'extension-unavailable')
  // Not in this Session's (empty) list, so refused before any source is asked.
  const diff = await call('pull-diff', { url: PULL })
  assert.ok(diff.refused || diff.problem, JSON.stringify(diff))
  assert.equal(diff.files, undefined)
  assert.ok(!asked.includes('gh'), `gh was looked for: ${asked.join(', ')}`)
})
