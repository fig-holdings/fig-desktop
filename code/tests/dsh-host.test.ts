import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { DshService, stopProcessGroup, type HostOptions } from '../app/main/service'
import { groupAlive, hostAnswers, hostFingerprint, LogFollower, processIdentity, readHostRecord, shellContract, writeHostRecord, type HostRecord } from '../app/main/dsh-host'
import { tempDir } from './helpers/temp-dir.mjs'

const directory = dirname(fileURLToPath(import.meta.url))
const fixture = join(directory, 'fixtures/dsh-server.mjs')
const scratch = join(directory, '../../work/verification/unit')
await mkdir(scratch, { recursive: true })
const posix = process.platform !== 'win32'

async function waitFor(check: () => boolean | Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await check()) return; await delay(30) }
  throw new Error('Timed out waiting for condition')
}

function make(home: string, folder: string, host: Partial<HostOptions> = {}, record = join(folder, 'fixture.json')) {
  return new DshService({
    homeDirectory: home, workingDirectory: folder, startupTimeoutMs: 3000, stopTimeoutMs: 250,
    resolveCommand: async () => ({ executable: process.execPath, args: [fixture], env: { ...process.env, FIG_FIXTURE_MODE: '', FIG_FIXTURE_RECORD: record } }),
    host: () => ({ fingerprint: async () => 'build-a', idle: async () => true, idlePollMs: 20, livenessMs: 50, ...host })
  })
}

async function setup(t: TestContext) {
  const folder = await tempDir(t, 'dsh-host-', scratch)
  const home = join(folder, 'home')
  t.after(async () => {
    const value = await readHostRecord(home).catch(() => undefined)
    if (value && groupAlive(value.pid)) await stopProcessGroup(value.pid, 250).catch(() => {})
  })
  return { folder, home }
}

test('a host-mode DSH writes an owner-only record and keeps running after release()', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  assert.equal(first.state.phase, 'ready')
  const record = await readHostRecord(home)
  assert.ok(record)
  assert.equal(record.contract, shellContract)
  assert.equal(record.fingerprint, 'build-a')
  assert.equal((await stat(join(home, 'fig/host/dsh.json'))).mode & 0o777, 0o600)
  assert.ok(first.persistent)
  await first.release()
  first.killOnExit()
  assert.ok(groupAlive(record.pid), 'release() and killOnExit() leave the background DSH running')
  assert.ok(await readHostRecord(home))
  await stopProcessGroup(record.pid, 250)
})

test('the next Fig adopts a running DSH instead of starting another, and stop() ends it', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  const pid = (await readHostRecord(home))!.pid
  await first.release()
  const second = make(home, folder, {}, join(folder, 'second.json'))
  await second.start()
  assert.equal(second.state.phase, 'ready')
  assert.equal(second.state.pid, pid)
  assert.equal(second.stale, false)
  assert.match(second.launchUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/\?token=fixture-token$/)
  await assert.rejects(readFile(join(folder, 'second.json')), 'no second DSH was started')
  await second.stop()
  await waitFor(() => !groupAlive(pid))
  assert.equal(await readHostRecord(home), undefined)
})

test('an adopted DSH built from other plugins is marked stale for renewal when idle', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  await first.release()
  const second = make(home, folder, { fingerprint: async () => 'build-b' })
  await second.start()
  assert.equal(second.stale, true)
  await second.retry()
  assert.equal(second.stale, false)
  assert.equal((await readHostRecord(home))?.fingerprint, 'build-b')
  await second.stop()
})

test('a DSH speaking another shell contract runs on until idle, then Fig starts its own', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  const old = (await readHostRecord(home))!
  await first.release()
  await writeHostRecord(home, { ...old, contract: shellContract + 1, attention: { capability: 'c', generation: 'g' } })
  let idle = false
  const second = make(home, folder, { idle: async () => idle }, join(folder, 'second.json'))
  const started = second.start()
  await waitFor(() => second.state.phase === 'waiting')
  await delay(100)
  assert.ok(groupAlive(old.pid), 'a busy older DSH is never stopped')
  idle = true
  await started
  assert.equal(second.state.phase, 'ready')
  assert.equal(groupAlive(old.pid), false)
  assert.notEqual((await readHostRecord(home))!.pid, old.pid)
  await second.stop()
})

test('a record whose DSH is gone is discarded and a new DSH starts', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  const old = (await readHostRecord(home))!
  await first.release()
  await stopProcessGroup(old.pid, 250)
  const second = make(home, folder, {}, join(folder, 'second.json'))
  await second.start()
  assert.equal(second.state.phase, 'ready')
  assert.notEqual(second.state.pid, old.pid)
  await second.stop()
})

test('an adopted DSH that exits is reported as stopped and its record removed', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  const old = (await readHostRecord(home))!
  await first.release()
  const second = make(home, folder)
  await second.start()
  await stopProcessGroup(old.pid, 250)
  await waitFor(() => second.state.phase === 'failed')
  await waitFor(async () => await readHostRecord(home) === undefined)
})

test('records Fig did not write are removed, fingerprints are order-independent, the follower reads appends', async t => {
  const folder = await tempDir(t, 'dsh-host-unit-', scratch)
  await mkdir(join(folder, 'fig/host'), { recursive: true })
  await writeFile(join(folder, 'fig/host/dsh.json'), JSON.stringify({ schema: 1, pid: 1, url: 'http://example.com/' }))
  assert.equal(await readHostRecord(folder), undefined)
  await assert.rejects(stat(join(folder, 'fig/host/dsh.json')))
  assert.equal(hostFingerprint({ a: 1, b: [1, { c: 2, d: 3 }] }), hostFingerprint({ b: [1, { d: 3, c: 2 }], a: 1 }))
  const log = join(folder, 'log.txt')
  await writeFile(log, 'old\n')
  const seen: string[] = []
  const follower = (await LogFollower.fromEnd(log, chunk => seen.push(chunk.toString()), 20)).start()
  await writeFile(log, 'old\nnew line\n')
  await waitFor(() => seen.join('') === 'new line\n')
  await follower.stop()
})

/** A process group of this test's own that is not a DSH (or, with `answerAfterMs`, a DSH stand-in answering its launch URL that late). */
async function otherGroup(t: TestContext, answerAfterMs?: number): Promise<{ pid: number, url?: string }> {
  const script = answerAfterMs === undefined ? 'setInterval(() => {}, 1000)'
    : `const s = require('http').createServer((q, r) => setTimeout(() => { r.writeHead(303, { location: '/' }); r.end() }, ${answerAfterMs}));`
      + `s.listen(0, '127.0.0.1', () => console.log(s.address().port))`
  const child = spawn(process.execPath, ['-e', script], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
  t.after(async () => { if (groupAlive(child.pid!)) await stopProcessGroup(child.pid!, 250).catch(() => {}) })
  if (answerAfterMs === undefined) { child.stdout!.resume(); await waitFor(async () => Boolean(await processIdentity(child.pid!))); return { pid: child.pid! } }
  const port = await new Promise<string>(resolve => child.stdout!.once('data', chunk => resolve(String(chunk).trim())))
  return { pid: child.pid!, url: `http://127.0.0.1:${port}/?token=t` }
}

const staleRecord = (pid: number, extra: Partial<HostRecord> = {}): HostRecord => ({ schema: 1, pid, url: 'http://127.0.0.1:9/?token=gone', contract: shellContract,
  fingerprint: 'build-a', startedAt: new Date().toISOString(), updates: {}, ...extra })

test('a record whose PID now leads another process group is removed without signalling that group', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const other = await otherGroup(t)
  for (const extra of [{ identity: 'Mon Jan  1 00:00:00 2001' }, {}]) {
    // A wrong identity, and a record from an earlier Fig without one: neither is trusted for a signal.
    await writeHostRecord(home, staleRecord(other.pid, extra))
    const second = make(home, folder, { probe: { attempts: 1, timeoutMs: 200 } }, join(folder, 'second.json'))
    const logs: string[] = []
    second.on('state', state => logs.push(...state.logs))
    await second.start()
    assert.equal(second.state.phase, 'ready')
    assert.notEqual(second.state.pid, other.pid)
    assert.ok(groupAlive(other.pid), 'the unrelated process group is not signalled')
    assert.ok(logs.some(line => /cannot be confirmed/.test(line)))
    const record = await readHostRecord(home)
    assert.notEqual(record?.pid, other.pid)
    assert.ok(record?.identity, 'the new record carries its process identity')
    await second.stop()
  }
})

test('a busy background DSH that answers its launch URL late is still adopted', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const busy = await otherGroup(t, 4000)
  assert.ok(await hostAnswers(busy.url!), 'a 4-second answer is within one try')
  await writeHostRecord(home, staleRecord(busy.pid, { url: busy.url!, identity: await processIdentity(busy.pid) }))
  const second = make(home, folder, {}, join(folder, 'second.json'))
  await second.start()
  assert.equal(second.state.phase, 'ready')
  assert.equal(second.state.pid, busy.pid)
  await assert.rejects(readFile(join(folder, 'second.json')), 'no second DSH was started')
  await second.release()
})

test('review 14: a DSH that answers keeps its record even when the recorded identity differs (another time zone)', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const running = await otherGroup(t, 0)
  const identity = await processIdentity(running.pid)
  assert.ok(identity)
  for (const zone of ['Asia/Tokyo', 'America/New_York']) {
    const previous = process.env.TZ
    process.env.TZ = zone
    try { assert.equal(await processIdentity(running.pid), identity, 'the identity does not follow the time zone') }
    finally { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous }
  }
  await writeHostRecord(home, staleRecord(running.pid, { url: running.url!, identity: 'Mon Jan  1 00:00:00 2001' }))
  const second = make(home, folder, {}, join(folder, 'second.json'))
  await second.start()
  assert.equal(second.state.pid, running.pid, 'the answering DSH is adopted, not left running unrecorded')
  await assert.rejects(readFile(join(folder, 'second.json')), 'no second DSH was started')
  assert.equal((await readHostRecord(home))?.identity, identity, 'the record now carries the current identity')
  await second.release()
})

test('a host-mode DSH that prints npm\'s network failure and exits gets the npm message', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const service = new DshService({
    homeDirectory: home, workingDirectory: folder, startupTimeoutMs: 5000, stopTimeoutMs: 250,
    resolveCommand: async () => ({ executable: process.execPath, args: ['-e', "console.log('npm error code ENOTFOUND'); process.exit(1)"], env: { ...process.env } }),
    host: () => ({ fingerprint: async () => 'build-a', idle: async () => true })
  })
  await service.start()
  assert.equal(service.state.phase, 'failed')
  assert.match(service.state.error ?? '', /npm/)
})

test('an older-contract DSH that cannot tell whether it is idle is waited for, and stopping Fig leaves it running', { skip: !posix }, async t => {
  const { folder, home } = await setup(t)
  const first = make(home, folder)
  await first.start()
  const old = (await readHostRecord(home))!
  await first.release()
  const { attention: _, ...withoutAttention } = old
  await writeHostRecord(home, { ...withoutAttention, contract: shellContract + 1 })
  const second = make(home, folder, {}, join(folder, 'second.json'))
  const started = second.start()
  await waitFor(() => second.state.phase === 'waiting')
  await delay(150)
  assert.ok(groupAlive(old.pid), 'without attention the older DSH is not stopped')
  assert.ok(second.state.logs.some(line => /cannot tell whether it is idle/.test(line)))
  await second.stop()
  await started
  assert.ok(groupAlive(old.pid), 'quitting while waiting keeps the older DSH, like a background one')
  assert.equal((await readHostRecord(home))?.pid, old.pid, 'and its record')

  // Once it ends by itself, the next Fig starts its own.
  const third = make(home, folder, {}, join(folder, 'third.json'))
  const thirdStarted = third.start()
  await waitFor(() => third.state.phase === 'waiting')
  await stopProcessGroup(old.pid, 250)
  await thirdStarted
  assert.equal(third.state.phase, 'ready')
  assert.notEqual(third.state.pid, old.pid)
  await third.stop()
})
