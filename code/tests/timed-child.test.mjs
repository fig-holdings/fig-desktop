import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { spawnTimed } from '../scripts/lib/timed-child.mjs'

// Code review 16 T11: a hung smoke is ended with what it started, and the run is told it timed out.
test('a child past its limit is ended with its whole process group; one that finishes keeps its status', async () => {
  // `sleep` in the background and `wait`: the shell stays the group leader and the sleep is its child, found by its
  // own argument (a plain `sh -c 'sleep …'` execs into sleep, which a kill of the child alone would also end).
  const marker = `3${process.pid % 1000}.137`
  const hung = spawnTimed('sh', ['-c', `sleep ${marker} & wait`], { stdio: 'ignore' }, { timeoutMs: 300, graceMs: 300 })
  assert.deepEqual(await hung.done, { status: null, timedOut: true })
  let left = ''
  try { left = execFileSync('pgrep', ['-f', `sleep ${marker}`], { encoding: 'utf8' }) } catch {}
  assert.equal(left.trim(), '', 'nothing of the group is left')
  assert.deepEqual(await spawnTimed('sh', ['-c', 'exit 3'], { stdio: 'ignore' }, { timeoutMs: 5000 }).done, { status: 3, timedOut: false })
})

test('review 16 follow-up: a process outside the group that keeps the pipes open does not hold up the run', async () => {
  // The child starts a detached grandchild (its own group) that inherits stdout, then hangs.
  const script = "const c = require('node:child_process').spawn('sleep', ['30'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); process.stdout.write(c.pid + '\\n'); c.unref(); setInterval(() => {}, 1000)"
  const run = spawnTimed(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 300, graceMs: 200 })
  let out = ''
  run.child.stdout.on('data', chunk => { out += chunk })
  const started = Date.now()
  const result = await run.done
  const grandchild = Number(out.trim())
  try { process.kill(grandchild, 'SIGKILL') } catch {}
  assert.equal(result.timedOut, true)
  assert.ok(Date.now() - started < 5000, 'settled after the grace periods, not when the grandchild ends')
  assert.ok(grandchild > 0)
})
