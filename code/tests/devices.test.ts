import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'
import { existsSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { Devices, openRelay, relabelSameSite, sshConfigHosts, sshFailure, systemSsh, validHost, type SshRunner } from '../app/main/devices'
import { launchUrlAccepted, shellContract } from '../app/main/dsh-host'
import { tempDir } from './helpers/temp-dir.mjs'
import { fakeSshExecutable as writeFakeSsh, hostRecord } from './helpers/devices.mjs'

const directory = dirname(fileURLToPath(import.meta.url))
const fixture = join(directory, 'fixtures/dsh-server.mjs')
const scratch = join(directory, '../../work/verification/unit')
await mkdir(scratch, { recursive: true })
const posix = process.platform !== 'win32'

async function waitFor(check: () => boolean | Promise<boolean>, timeout = 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) { if (await check()) return; await delay(30) }
  throw new Error('Timed out waiting for condition')
}

/** A fixture DSH; resolves with its launch URL. */
async function fixtureDsh(t: TestContext): Promise<{ url: string, child: ChildProcess }> {
  const child = spawn(process.execPath, [fixture], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, FIG_FIXTURE_MODE: '' } })
  t.after(() => { child.kill() })
  const url = await new Promise<string>((resolve, reject) => {
    let text = ''
    child.stdout!.on('data', chunk => { text += chunk; const match = /dsh web: (\S+)/.exec(text); if (match) resolve(match[1]) })
    child.once('exit', () => reject(new Error('fixture exited')))
  })
  return { url, child }
}

/** A fake "other Mac": its HOME holds Fig's pointer and the background DSH record. */
async function remoteHome(t: TestContext, url?: string) {
  const home = await tempDir(t, 'devices-home-', scratch)
  const dshHome = join(home, 'custom-dsh')
  await mkdir(join(home, 'Library/Application Support/Fig Desktop'), { recursive: true })
  await writeFile(join(home, 'Library/Application Support/Fig Desktop/dsh-home'), dshHome)
  const write = async (value?: string, pid = process.pid) => {
    await mkdir(join(dshHome, 'fig/host'), { recursive: true })
    await writeFile(join(dshHome, 'fig/host/dsh.json'), value ? JSON.stringify(hostRecord(value, { pid, contract: shellContract })) : '')
  }
  if (url) await write(url)
  return { home, write }
}

async function fakeSshExecutable(t: TestContext, home: string, fail = '') {
  return writeFakeSsh(await tempDir(t, 'devices-bin-', scratch), home, { fail })
}

test('ssh config hosts, host validation and failure messages', () => {
  assert.deepEqual(sshConfigHosts('Host studio\n  HostName 192.0.2.10\nHost laptop desk *.lab\nhost  studio\nHost !bad\nMatch all\n'), ['studio', 'laptop', 'desk'])
  for (const good of ['studio', 'me@mac.local', 'host-1.example:22']) assert.ok(validHost(good), good)
  for (const bad of ['-oProxyCommand=x', 'a b', 'a;b', '', 'x'.repeat(256), '$(id)']) assert.ok(!validHost(bad), bad)
  assert.match(sshFailure('Permission denied (publickey).', 255), /免密钥|without a prompt/)
  assert.match(sshFailure('Host key verification failed.', 255), /指纹|host key/)
  assert.match(sshFailure('ssh: connect to host x port 22: Operation timed out', 255), /连不上|Cannot reach/)
})

test('a device connects through ssh to the DSH its Fig pointer names, and follows a restart', { skip: !posix }, async t => {
  const first = await fixtureDsh(t)
  const remote = await remoteHome(t, first.url)
  const userData = await tempDir(t, 'devices-data-', scratch)
  const devices = new Devices(userData, systemSsh(await fakeSshExecutable(t, remote.home)), { checkMs: 100, retryMs: 100, timeoutMs: 5000 })
  t.after(() => devices.stop())
  await devices.start()
  const [added] = await devices.add('Studio', 'studio')
  assert.equal(added.name, 'Studio')
  await waitFor(() => devices.list()[0].status === 'online')
  const connection = devices.connection(added.id)!
  assert.ok(connection.url.startsWith(connection.origin + '/?token='))
  assert.notEqual(new URL(connection.url).port, new URL(first.url).port, 'the page reaches the DSH through a local forward')
  assert.ok(await launchUrlAccepted(connection.url))
  assert.ok(!JSON.stringify(devices.list()).includes('token'), 'the page view carries no credential')
  assert.equal((await stat(join(userData, 'devices.json'))).mode & 0o777, 0o600)

  // The other Mac's DSH restarts on another port: the link reads the record again and forwards to the new one.
  const second = await fixtureDsh(t)
  await remote.write(second.url)
  first.child.kill()
  await waitFor(() => devices.connection(added.id)?.record.url === second.url, 20_000)
  assert.ok(await launchUrlAccepted(devices.connection(added.id)!.url))

  // Saved devices come back in a new session.
  devices.stop()
  const again = new Devices(userData, systemSsh(await fakeSshExecutable(t, remote.home)), { checkMs: 100, retryMs: 100 })
  t.after(() => again.stop())
  await again.start()
  assert.deepEqual(again.list().map(item => [item.name, item.host]), [['Studio', 'studio']])
})

test('no background DSH reads as offline; a refused key reads as an error with a reason', { skip: !posix }, async t => {
  const remote = await remoteHome(t)
  const userData = await tempDir(t, 'devices-data-', scratch)
  const offline = new Devices(userData, systemSsh(await fakeSshExecutable(t, remote.home)), { retryMs: 60_000 })
  t.after(() => offline.stop())
  await offline.add('', 'laptop')
  await waitFor(() => offline.list()[0].status === 'offline')
  assert.equal(offline.list()[0].name, 'laptop')
  await assert.rejects(offline.add('x', 'laptop'), /DUPLICATE_HOST/)
  await assert.rejects(offline.add('x', '-oProxyCommand=touch'), /INVALID_HOST/)

  const refused = new Devices(await tempDir(t, 'devices-data-', scratch), systemSsh(await fakeSshExecutable(t, remote.home, 'permission')), { retryMs: 60_000 })
  t.after(() => refused.stop())
  await refused.add('', 'studio')
  await waitFor(() => refused.list()[0].status === 'error')
  assert.match(refused.list()[0].message ?? '', /免密钥|without a prompt/)
})

test('removing a device stops its forward and forgets it', { skip: !posix }, async t => {
  const dsh = await fixtureDsh(t)
  const remote = await remoteHome(t, dsh.url)
  const userData = await tempDir(t, 'devices-data-', scratch)
  const devices = new Devices(userData, systemSsh(await fakeSshExecutable(t, remote.home)), { checkMs: 100 })
  t.after(() => devices.stop())
  const [added] = await devices.add('', 'studio')
  await waitFor(() => devices.list()[0].status === 'online')
  const url = devices.connection(added.id)!.url
  await devices.remove(added.id)
  assert.deepEqual(devices.list(), [])
  await waitFor(async () => !await launchUrlAccepted(url, 500))
  assert.deepEqual(JSON.parse(await readFile(join(userData, 'devices.json'), 'utf8')).devices, [])
})

test('a record whose process is gone on the other Mac reads as offline at once', { skip: !posix }, async t => {
  const dsh = await fixtureDsh(t)
  const remote = await remoteHome(t)
  const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  await new Promise(resolve => gone.once('exit', resolve))
  await remote.write(dsh.url, gone.pid)
  const devices = new Devices(await tempDir(t, 'devices-data-', scratch), systemSsh(await fakeSshExecutable(t, remote.home)), { retryMs: 60_000 })
  t.after(() => devices.stop())
  const started = Date.now()
  await devices.add('', 'studio')
  await waitFor(() => devices.list()[0].status === 'offline', 5000)
  assert.ok(Date.now() - started < 5000, 'no forward is tried')
  assert.equal(devices.connection(devices.list()[0].id), undefined)
})

test('removing a device ends its ssh client under way; killOnExit() ends every forward at once', { skip: !posix }, async t => {
  const folder = await tempDir(t, 'devices-bin-', scratch)
  const pidFile = join(folder, 'ssh.pid')
  const slow = join(folder, 'ssh')
  await writeFile(slow, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 30\n`, { mode: 0o755 })
  const devices = new Devices(await tempDir(t, 'devices-data-', scratch), systemSsh(slow), { retryMs: 60_000, timeoutMs: 60_000 })
  t.after(() => devices.stop())
  const [added] = await devices.add('', 'studio')
  await waitFor(async () => Boolean(await readFile(pidFile, 'utf8').catch(() => '')))
  const pid = Number(await readFile(pidFile, 'utf8'))
  const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
  assert.ok(alive())
  await devices.remove(added.id)
  await waitFor(() => !alive(), 5000)

  const dsh = await fixtureDsh(t)
  const remote = await remoteHome(t, dsh.url)
  const linked = new Devices(await tempDir(t, 'devices-data-', scratch), systemSsh(await fakeSshExecutable(t, remote.home)), { checkMs: 60_000 })
  t.after(() => linked.stop())
  const [laptop] = await linked.add('', 'laptop')
  await waitFor(() => linked.list()[0].status === 'online')
  const url = linked.connection(laptop.id)!.url
  linked.killOnExit()
  await waitFor(async () => !await launchUrlAccepted(url, 500))
})

test('stop() forgets the list and refuses changes until start() opens the saved devices again', { skip: !posix }, async t => {
  const remote = await remoteHome(t)
  const userData = await tempDir(t, 'devices-data-', scratch)
  const devices = new Devices(userData, systemSsh(await fakeSshExecutable(t, remote.home)), { retryMs: 60_000 })
  t.after(() => devices.stop())
  await devices.start()
  await devices.add('Studio', 'studio')
  devices.stop()
  assert.deepEqual(devices.list(), [])
  await assert.rejects(devices.add('', 'laptop'), /DEVICES_STOPPED/)
  await assert.rejects(devices.remove('x'), /DEVICES_STOPPED/)
  await devices.start()
  assert.deepEqual(devices.list().map(item => item.name), ['Studio'])
  await waitFor(() => devices.list()[0].status === 'offline')
})

test('the forward: Fig holds the page\'s [::1] port before ssh starts, and ssh binds a socket in a folder of its own (code review 14, C15)', { skip: !posix }, async t => {
  const dsh = await fixtureDsh(t)
  const remote = await remoteHome(t, dsh.url)
  const inner = systemSsh(await fakeSshExecutable(t, remote.home))
  const forwards: { socket: string, mode: number, bound: boolean }[] = []
  const runner: SshRunner = {
    run: inner.run,
    forward: (host, socket, remoteDsh) => {
      forwards.push({ socket, mode: statSync(dirname(socket)).mode & 0o777, bound: existsSync(socket) })
      return inner.forward(host, socket, remoteDsh)
    }
  }
  const devices = new Devices(await tempDir(t, 'devices-data-', scratch), runner, { checkMs: 60_000 })
  t.after(() => devices.stop())
  const [added] = await devices.add('', 'studio')
  await waitFor(() => devices.list()[0].status === 'online')
  const connection = devices.connection(added.id)!
  const origin = new URL(connection.origin)
  assert.equal(origin.hostname, '[::1]', 'the page reaches the other DSH at another host than this Mac\'s own 127.0.0.1')
  assert.equal(forwards.length, 1)
  assert.equal(forwards[0].mode, 0o700, 'only this user can reach ssh\'s socket')
  assert.equal(forwards[0].bound, false, 'ssh binds a socket nobody had taken')
  // The page's port is this process's own listener: nothing else can bind it while the link lives.
  const taken = await new Promise<string>(resolve => { const squatter = createServer().once('error', (error: any) => resolve(error.code))
    squatter.listen(Number(origin.port), '::1', () => { squatter.close(); resolve('bound') }) })
  assert.equal(taken, 'EADDRINUSE')
  await devices.remove(added.id)
  assert.equal(existsSync(dirname(forwards[0].socket)), false, 'removing the device removes the socket\'s folder')
})

test('a relay whose ssh socket is not there yet passes nothing on; the launch token has nowhere to go until ssh binds it', { skip: !posix }, async t => {
  const folder = await mkdtemp(join(tmpdir(), 'fig-relay-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const socket = join(folder, 'dsh.sock')
  const relay = await openRelay(socket)
  t.after(() => relay.close())
  const url = `http://[::1]:${relay.port}/?token=secret`
  assert.equal(await launchUrlAccepted(url, 1000), false)
  const dsh = await fixtureDsh(t)
  const seen: string[] = []
  const upstream = createServer(client => {
    client.once('data', chunk => seen.push(String(chunk).split('\r\n')[0]))
    const target = connect(Number(new URL(dsh.url).port), '127.0.0.1')
    client.pipe(target).pipe(client)
    client.on('error', () => target.destroy()); target.on('error', () => client.destroy())
  })
  await new Promise<void>(resolve => upstream.listen(socket, resolve))
  t.after(() => { upstream.close() })
  assert.equal(await launchUrlAccepted(`http://[::1]:${relay.port}/${new URL(dsh.url).search}`), true)
  assert.deepEqual(seen.length, 1, 'once the socket is there, the request goes through it')
})

test('review 16 M1: only the navigation of a frame Fig opened, from the top frame of this Mac\'s DSH page, is relabelled same-site', () => {
  const local = 'http://127.0.0.1:4100', forward = 'http://[::1]:5200', forwards = new Set([forward])
  const base = { resourceType: 'subFrame', url: forward + '/', fetchSite: 'cross-site', parent: { url: local + '/session/x', top: true } }
  assert.equal(relabelSameSite(base, forwards, local), true)
  for (const [why, request] of Object.entries({
    'not a subframe': { ...base, resourceType: 'xhr' },
    'not the root': { ...base, url: forward + '/api/x' },
    'a forward Fig did not open': { ...base, url: 'http://[::1]:5201/' },
    'not labelled cross-site': { ...base, fetchSite: 'same-origin' },
    'a parent on another 127.0.0.1 port': { ...base, parent: { url: 'http://127.0.0.1:9999/', top: true } },
    'a nested parent frame': { ...base, parent: { url: local + '/', top: false } },
    'no parent': { ...base, parent: undefined },
  })) assert.equal(relabelSameSite(request, forwards, local), false, why)
  assert.equal(relabelSameSite(base, forwards, undefined), false, 'no DSH running')
})
