import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkoutAt, discoverCheckouts } from '../harness/development-workbench/discovery.js'
import { readDiff } from '../harness/development-workbench/git.js'

test('discover nested checkouts and linked worktrees; bind diff to exact checkout, never a sibling or symlink', async t => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'fig-discovery-test-')))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const base = join(tmp, 'project'), main = join(base, 'src', 'app'), tree = join(base, '.worktrees', 'topic')
  await mkdir(main, { recursive: true })
  const runner = async (args, allowed = [0]) => {
    const r = spawnSync('git', args, { cwd: base, encoding: 'utf8' }); assert.ok(allowed.includes(r.status), r.stderr)
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status }
  }
  assert.deepEqual((await discoverCheckouts(base, runner)).candidates, [])
  const git = (...args) => execFileSync('git', ['-C', main, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args])
  git('init', '-b', 'main'); git('commit', '--allow-empty', '-m', 'fixture')
  assert.equal((await discoverCheckouts(base, runner)).candidates.length, 1)
  git('worktree', 'add', '-b', 'topic', tree)
  await symlink(main, join(base, 'alias')); await writeFile(join(main, 'main.txt'), 'main'); await writeFile(join(tree, 'topic.txt'), 'topic')
  const { candidates, partial } = await discoverCheckouts(base, runner)
  assert.equal(partial, false); assert.deepEqual(candidates.map(c => [c.path, c.branch, c.linked]).sort(), [['.worktrees/topic', 'topic', true], ['src/app', 'main', false]])
  for (const c of candidates) {
    const check = await checkoutAt(base, c.path, runner)
    assert.deepEqual((await readDiff(check.git, 'uncommitted')).files.map(f => f.path), [c.branch + '.txt'])
  }
  for (const path of ['alias', '../project/src/app', main, '.', 'unknown']) assert.equal(await checkoutAt(base, path, runner), null)
})
