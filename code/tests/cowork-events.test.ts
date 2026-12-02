import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { coworkEventLog } from '../app/main/cowork-events'

const settle = () => new Promise(resolve => setTimeout(resolve, 50))

test('Cowork events are kept on disk one line each, and the older half goes once the file passes 256 KB', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'fig-cowork-events-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'cowork', 'events.log')
  const log = coworkEventLog(path, () => new Date('2026-12-01T02:06:13.000Z'))
  log('check: sign-in expired (device_revoked)\nsecond line')
  await settle()
  assert.equal(await readFile(path, 'utf8'), '2026-12-01T02:06:13.000Z check: sign-in expired (device_revoked) second line\n')
  await writeFile(path, 'old line\n'.repeat(40_000))
  log('after trim')
  await settle()
  const text = await readFile(path, 'utf8')
  assert.ok(text.length <= 128 * 1024 + 100, 'trimmed to about half')
  assert.ok(text.startsWith('old line\n'), 'starts on a whole line')
  assert.ok(text.endsWith('after trim\n'))
})
