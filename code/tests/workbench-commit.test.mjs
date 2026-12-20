import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixtureRepo, FIXTURE_GIT_ENV } from './helpers/git-fixture.mjs'
import { changedFiles, commitPreview, localPreflight, verifyCommit } from '../harness/development-workbench/commit-plan.js'
import { commitInstruction } from '../harness/development-workbench/commit.js'
import { readDiff, readRepository } from '../harness/development-workbench/git.js'
import { codeSnapshot } from '../harness/development-workbench/validation.js'

async function fixture(t) {
  const { root, git } = await fixtureRepo(t)
  const cwd = join(root, 'sub')
  await mkdir(cwd)
  const env = { ...FIXTURE_GIT_ENV, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }
  // Like gitRunner, config overrides (the repository's filters switched off) apply to this command only.
  const run = async (args, allowed = [0], config = {}) => {
    const p = spawnSync('git', [...Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${value}`]), ...args], { cwd, env, encoding: 'utf8' })
    assert.ok(allowed.includes(p.status), `${args.join(' ')}: ${p.stderr}`)
    return { stdout: p.stdout, stderr: p.stderr, exitCode: p.status }
  }
  const write = (path, text) => writeFile(join(root, path), text)
  await write('a', 'base\n'); await write('b', 'base\n'); git('add', '.'); git('commit', '-qm', 'base'); git('switch', '-qc', 'topic')
  const preview = async (mode, files = []) => commitPreview(run, { mode, files, token: (await changedFiles(run)).token })
  const execute = (value, success = true) => {
    const text = commitInstruction(value.picked, { ...value.plan, chinese: true })
    const script = text.slice(text.indexOf('set -o pipefail')).replace('<message>', 'approved fixture')
    const result = spawnSync('bash', ['-c', script], { cwd, env, encoding: 'utf8' })
    assert.equal(result.status === 0, success, result.stderr + script)
  }
  return { git, root: await realpath(root), write, run, preview, execute }
}

test('an ignored gitlink staged after preview blocks the actual instruction and cannot verify as matched', async t => {
  const { git, write, run, preview, execute } = await fixture(t)
  git('config', 'diff.ignoreSubmodules', 'all')
  await write('a', 'staged\n'); git('add', 'a')
  const approved = await preview('staged')
  git('update-index', '--add', '--cacheinfo', '160000,' + approved.plan.head + ',lib')
  execute(approved, false)
  assert.ok((await preview('staged')).refused)
  git('commit', '-qm', 'manual commit with gitlink')
  assert.equal((await verifyCommit(run, approved.plan)).state, 'unknown')
})

test('hidden tracked paths cannot certify the snapshot even from a subdirectory', async t => {
  const { git, write, run } = await fixture(t)
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('update-index', '--' + flag, 'a'); await write('a', 'hidden\n')
    assert.equal(await codeSnapshot(run), null)
    await write('a', 'base\n'); git('update-index', '--no-' + flag, 'a')
  }
  assert.ok((await codeSnapshot(run)).id)
})

test('relative diff config cannot hide siblings; staged deletion and recreation retain both sides', async t => {
  const { git, write, run } = await fixture(t)
  git('config', 'diff.relative', 'true'); await write('a', 'updated\n')
  const read = async () => {
    const { files, snapshot } = await readDiff(run, 'uncommitted')
    assert.deepEqual(files.map(row => row.path), ['a'])
    return (await readDiff(run, 'uncommitted', { file: 'a', snapshot })).files[0]
  }
  assert.equal((await readRepository(run, '.')).repository.uncommitted.files, 1)
  assert.equal((await read()).added, 1)
  git('rm', '--cached', '-q', 'a')
  const recreated = await read()
  assert.equal(recreated.status, 'recreated')
  assert.deepEqual(recreated.hunks.flatMap(h => h.lines.map(line => line.text)), ['base', 'updated'])
  assert.equal((await changedFiles(run)).blocked, true)
})

test('index commit runs the actual guarded instruction from a subfolder and preserves unstaged edits', async t => {
  const { git, write, run, preview, execute } = await fixture(t)
  await write('a', 'staged\n'); git('add', 'a'); await write('a', 'staged\nnot staged\n')
  await write('b', 'unrelated\n')
  const value = await preview('staged')
  assert.match(value.text, /\+staged/); assert.doesNotMatch(value.text, /not staged|unrelated/)
  const inspected = await preview('unstaged', ['a'])
  assert.match(inspected.text, /\+not staged/); assert.equal(inspected.plan, undefined)
  assert.equal((await verifyCommit(run, value.plan)).state, 'unchanged')
  execute(value)
  assert.equal(git('show', 'HEAD:a'), 'staged\n'); assert.match(git('diff'), /not staged/)
  assert.equal((await verifyCommit(run, value.plan)).state, 'matched')
  execute(value, false)
})

test('whole-file guard uses literal paths, excludes other staged files, and checks same-size edits', async t => {
  const { git, write, run, preview, execute } = await fixture(t)
  await write('b', 'other\n'); git('add', 'b'); await write('a', 'part\n'); git('add', 'a'); await write('a', 'full\n')
  await write(':(glob)*', 'new\n'); await write('hidden', 'unrelated\n')
  const value = await preview('files', ['a', ':(glob)*'])
  assert.equal(value.partial, true); assert.match(value.text, /\+full/); assert.doesNotMatch(value.text, /other|unrelated/)
  await write('a', 'edit\n'); assert.notEqual((await preview('files', ['a', ':(glob)*'])).proof, value.proof)
  execute(value, false); assert.equal(git('diff', '--cached', '--name-only'), 'a\nb\n')
  await write('a', 'full\n'); execute(value)
  assert.equal(git('show', 'HEAD:a'), 'full\n'); assert.equal(git('diff', '--cached', '--name-only'), 'b\n')
  assert.equal((await verifyCommit(run, value.plan)).state, 'matched')
})

test('index-only edits, branch changes, unexpected commits and active Git operations cannot masquerade as success', async t => {
  const { git, write, run, preview, execute } = await fixture(t)
  await write('a', 'edit\n'); git('add', 'a'); await write('a', 'base\n')
  assert.equal((await readRepository(run, '.')).repository.stagedOnly, true)
  const value = await preview('staged')
  git('switch', '-qc', 'other'); execute(value, false); git('switch', '-q', 'topic')
  await write('a', 'next\n'); git('add', 'a'); await write('a', 'base\n'); execute(value, false)
  git('commit', '-qm', 'different'); assert.equal((await verifyCommit(run, value.plan)).state, 'unknown')
  await write('.git/MERGE_HEAD', git('rev-parse', 'HEAD')); assert.equal((await changedFiles(run)).blocked, true)
})

test('renames keep both paths together and a new merge state invalidates a queued command', async t => {
  const { git, write, run, preview, execute } = await fixture(t)
  git('mv', 'a', 'renamed file')
  const value = await preview('files', ['renamed file'])
  assert.equal(value.picked[0].from, 'a'); execute(value)
  assert.equal((await verifyCommit(run, value.plan)).state, 'matched')
  await write('b', 'index\n'); git('add', 'b'); const pending = await preview('staged')
  await write('.git/MERGE_HEAD', git('rev-parse', 'HEAD')); execute(pending, false)
  assert.equal(git('rev-parse', 'HEAD').trim(), pending.plan.head)
})

test('a required clean filter (LFS-style) neither breaks reading nor the Agent\'s whole-file check', async t => {
  const { git, root, write, run, preview, execute } = await fixture(t)
  git('config', 'filter.up.clean', 'tr a-z A-Z'); git('config', 'filter.up.smudge', 'cat'); git('config', 'filter.up.required', 'true')
  await write('.gitattributes', '*.t filter=up\n'); await write('f.t', 'one\n'); git('add', '.'); git('commit', '-qm', 'filtered')
  await write('f.t', 'one\ntwo\n')
  const { repository } = await readRepository(run, join(root, 'sub'))
  assert.equal(repository.uncommitted.files, 1)
  const value = await preview('files', ['f.t'])
  assert.ok(value.plan, JSON.stringify(value))
  // The check the Agent runs carries the same overrides, so its hash matches what the preview read.
  assert.match(value.plan.checks[0].command, /filter\.up\.clean=.*filter\.up\.required=false/)
  execute(value)
  assert.equal(git('log', '-1', '--format=%s').trim(), 'approved fixture')
  // The commit stores the filtered blob, not the raw bytes the preview showed (running the repository's program
  // to compare would break the no-repository-programs rule), so it stays a receipt to check, never a false match.
  assert.equal((await verifyCommit(run, value.plan)).state, 'unknown')
  assert.ok(await codeSnapshot(run))
})

test('preflight checks a separate local target, divergence and dirty worktree without changing refs or files', async t => {
  const { git, write, run, root } = await fixture(t)
  const check = () => localPreflight(run, 'refs/heads/main', root)
  git('commit', '--allow-empty', '-qm', 'ahead'); assert.equal((await check()).ahead, 1)
  git('switch', '-q', 'main'); git('commit', '--allow-empty', '-qm', 'behind'); git('switch', '-q', 'topic')
  await write('a', 'dirty\n')
  const refs = git('show-ref'), diff = git('diff')
  const result = await check(); assert.equal(result.behind, 1); assert.equal(result.dirty, 1)
  assert.equal((await localPreflight(run, 'refs/remotes/origin/main', root)).refused, 'changed')
  assert.equal(git('show-ref'), refs); assert.equal(git('diff'), diff)
})
