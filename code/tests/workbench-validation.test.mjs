import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { symlink, writeFile } from 'node:fs/promises'
import { fixtureRepo, FIXTURE_GIT_ENV } from './helpers/git-fixture.mjs'
import { codeSnapshot, validationCommand } from '../harness/development-workbench/validation.js'

test('recognize only standalone foreground validators, never a generic process, piped result or secret option', () => {
  for (const command of ['node --test', 'npm run check', 'pnpm typecheck', 'pytest', 'go test', 'cargo test', 'make test'])
    assert.equal(validationCommand({ command }), command)
  for (const command of ['npm test | tee run.log', 'echo npm test', 'node --test || true', 'npm test --token=X', 'pytest\nexit 0', 'npm install'])
    assert.equal(validationCommand({ command }), null)
  assert.equal(validationCommand({ command: 'npm test', run_in_background: true }), null)
})

test('snapshots distinguish HEAD, branch, staged content, worktree and same-size untracked edits; never follow links', async t => {
  const { root, git } = await fixtureRepo(t)
  const read = async (args, allowed = [0]) => {
    const result = spawnSync('git', args, { cwd: root, env: FIXTURE_GIT_ENV, encoding: 'utf8' })
    assert.ok(allowed.includes(result.status), result.stderr)
    return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr }
  }
  const seen = new Set()
  const distinct = async () => {
    const snapshot = await codeSnapshot(read)
    assert.ok(snapshot?.id && !seen.has(snapshot.id)); seen.add(snapshot.id)
  }
  const file = join(root, 'app.js')
  await writeFile(file, 'one'); git('add', '.'); git('commit', '-qm', 'initial'); await distinct()
  git('switch', '-qc', 'topic'); await distinct(); git('commit', '--allow-empty', '-qm', 'empty'); await distinct()
  await writeFile(file, 'two'); await distinct(); await writeFile(file, 'six'); await distinct()
  git('add', 'app.js'); await distinct(); await writeFile(file, 'one'); await distinct()
  const extra = join(root, 'new.js'); await writeFile(extra, 'abc'); await distinct(); await writeFile(extra, 'def'); await distinct()
  await symlink(file, join(root, 'link')); assert.equal(await codeSnapshot(read), null)
})
