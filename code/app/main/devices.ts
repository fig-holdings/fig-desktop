import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { rmSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { connect as connectSocket, createServer, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readJsonFile, writeRecord } from '../../harness/shared/atomic-json'
import { exchangeLaunchUrl, launchUrlAccepted, validHostRecord, type HostRecord } from './dsh-host'
import { tr } from './language'
import type { DeviceLinkState as DeviceStatus, DeviceView } from '../../harness/shared/page-contract'

// The user's other Macs (multi-device sessions plan, phase 2). Each device is an SSH host the user can reach
// without a prompt; Fig reads the background DSH record there over SSH and forwards a local loopback port to that
// DSH. Nothing listens on the network: ssh is the system client, and the remote launch URL (a credential) stays in
// this process. The forward has two halves (code review 14, C14 and C15): ssh binds a Unix socket in a new folder
// only this user can open, and Fig itself listens on [::1] and pipes each connection to that socket. The page's port
// is held by Fig from the start, so no other process can take it between a port check and ssh's bind and receive the
// launch token; and [::1] is another host and another site than this Mac's own DSH at 127.0.0.1, so neither DSH's
// cookies reach the other (devices-ipc.ts).

export interface Device { id: string, name: string, host: string }
/** A link's state and what the page sees of a device (never the remote URL or port): shared/page-contract.ts. */
export type { DeviceStatus, DeviceView }
/** Main-process only: how phases 3 and 4 reach a device's DSH. */
export interface DeviceConnection { origin: string, url: string, record: HostRecord }
export interface PageLogin { origin: string, name: string, value: string, maxAge: number }

/** Where a Fig on the other Mac says its personal DSH home is (written by index.ts at every start). */
export const homePointerName = 'dsh-home'
/**
 * Reads the background DSH record on the other Mac: the home from Fig's pointer there, else the default ~/.fig. A record
 * whose process is gone there (a crashed Fig's) prints nothing, which reads as offline (Fig writes the record on one line,
 * `pid` right after `schema`).
 */
export const remoteRecordCommand = `h=$(cat "$HOME/Library/Application Support/Fig Desktop/${homePointerName}" 2>/dev/null || printf %s "$HOME/.fig"); `
  + `r=$(cat "$h/fig/host/dsh.json") || exit 1; p=$(printf %s "$r" | grep -o '"pid":[0-9]*' | head -n 1 | tr -cd 0-9); `
  + `[ -n "$p" ] && kill -0 "$p" 2>/dev/null && printf '%s\\n' "$r"`

/** An SSH destination as typed or listed in ~/.ssh/config: never an option, a space or a shell character. */
export const validHost = (host: unknown): host is string => typeof host === 'string' && /^[A-Za-z0-9_.@:-]{1,255}$/.test(host) && !host.startsWith('-')
const validName = (name: unknown): name is string => typeof name === 'string' && name.trim().length > 0 && name.length <= 64

/** The named hosts in an ssh config (no patterns), in file order, without duplicates. */
export function sshConfigHosts(text: string): string[] {
  const hosts = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*Host\s+(.+?)\s*$/i.exec(line)
    if (!match) continue
    for (const host of match[1].split(/\s+/)) if (validHost(host) && !/[*?!]/.test(host)) hosts.add(host)
  }
  return [...hosts]
}

export async function readSshHosts(path = join(homedir(), '.ssh', 'config')): Promise<string[]> {
  return sshConfigHosts(await readFile(path, 'utf8').catch(() => ''))
}

/** A short, user-facing reason for an ssh failure (stderr is never shown as is: it can name paths and users). */
export function sshFailure(stderr: string, code: number | null): string {
  if (/Permission denied|Too many authentication failures/i.test(stderr)) return tr('SSH 需要免密钥登录：请先把本机的公钥加到对方的 authorized_keys。', 'SSH needs key sign-in without a prompt: add this Mac\'s public key to the other Mac\'s authorized_keys.')
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) return tr('对方的主机指纹还没有确认：请先在终端里 ssh 连一次。', 'The other Mac\'s host key is not confirmed yet: connect once with ssh in Terminal first.')
  if (/Could not resolve hostname|Name or service not known/i.test(stderr)) return tr('找不到这个主机名。', 'This host name cannot be found.')
  if (/timed out|Connection refused|No route to host|Network is unreachable|Operation timed out/i.test(stderr)) return tr('连不上这台主机：确认它已开机、联网，并打开了「远程登录」。', 'Cannot reach this host: check that it is on, online and has Remote Login turned on.')
  return tr(`SSH 连接失败（退出码 ${code ?? '无'}）。`, `The SSH connection failed (exit code ${code ?? 'none'}).`)
}

export interface SshRunner {
  /** Runs a command on `host` and returns its output; never prompts. `signal` ends the ssh client early. */
  run(host: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number | null, stdout: string, stderr: string }>
  /** Starts a forward from the Unix socket `socket` (a path in a folder only this user can open) to the host's 127.0.0.1:`remote`. */
  forward(host: string, socket: string, remote: number): ChildProcess
}

const batch = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2']

export function systemSsh(executable = 'ssh'): SshRunner {
  return {
    run: (host, command, timeoutMs, signal) => new Promise(resolve => {
      const child = spawn(executable, [...batch, '-T', '--', host, command], { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = '', stderr = ''
      child.stdout.on('data', chunk => { if (stdout.length < 65536) stdout += chunk })
      child.stderr.on('data', chunk => { if (stderr.length < 8192) stderr += chunk })
      const timer = setTimeout(() => { child.kill('SIGKILL'); stderr += '\nConnection timed out' }, timeoutMs)
      const cancel = () => child.kill('SIGKILL')
      if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true })
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel) }
      child.once('error', error => { done(); resolve({ code: null, stdout, stderr: stderr + '\n' + error.message }) })
      child.once('close', code => { done(); resolve({ code, stdout, stderr }) })
    }),
    forward: (host, socket, remote) => spawn(executable, [...batch, '-N', '-o', 'ExitOnForwardFailure=yes',
      '-L', `${socket}:127.0.0.1:${remote}`, '--', host], { stdio: ['ignore', 'ignore', 'pipe'] })
  }
}

export interface Relay { port: number, close(): void }

/**
 * The page's half of a forward: a [::1] port this process holds from the start, each connection piped to `socket`
 * (ssh's half). Until ssh has bound the socket, a connection is simply closed.
 */
export async function openRelay(socket: string): Promise<Relay> {
  const open = new Set<Socket>()
  const server = createServer(client => {
    const upstream = connectSocket(socket)
    open.add(client)
    const end = () => { open.delete(client); client.destroy(); upstream.destroy() }
    client.on('error', end).on('close', end)
    upstream.on('error', end).on('close', end)
    client.pipe(upstream).pipe(client)
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '::1', () => resolve()) })
  const address = server.address()
  return { port: typeof address === 'object' && address ? address.port : 0, close: () => { server.close(); for (const client of open) client.destroy() } }
}

/** `reading`: ends the ssh client of a record read under way (close()). `relay` and `folder`: the forward's two halves. */
interface Link { device: Device, view: DeviceView, connection?: DeviceConnection, tunnel?: ChildProcess, relay?: Relay, folder?: string,
  reading?: AbortController, timer?: NodeJS.Timeout, generation: number }

/**
 * The saved devices and one live link each: reconnects when the other Mac's DSH restarts or the link drops. stop() ends
 * every link and ssh client (the team edition, quitting); start() opens the saved devices again.
 */
export class Devices extends EventEmitter {
  private links = new Map<string, Link>()
  private stopped = false
  private started = false
  /** Raised by stop(), so a start() still reading the saved list opens nothing after it. */
  private epoch = 0
  private readonly path: string
  constructor(userData: string, private ssh: SshRunner = systemSsh(), private options: { checkMs?: number, retryMs?: number, timeoutMs?: number } = {}) {
    super()
    this.path = join(userData, 'devices.json')
  }

  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false
    const epoch = ++this.epoch
    const value = await readJsonFile(this.path)
    if (epoch !== this.epoch) return
    const saved: Device[] = value?.schema === 1 && Array.isArray(value.devices) ? value.devices.filter((item: any) =>
      typeof item?.id === 'string' && validName(item.name) && validHost(item.host)) : []
    for (const device of saved) this.open(device)
  }

  list(): DeviceView[] { return [...this.links.values()].map(link => ({ ...link.view })) }
  /** Main-process only. */
  connection(id: string): DeviceConnection | undefined { return this.links.get(id)?.connection }

  async add(name: unknown, host: unknown): Promise<DeviceView[]> {
    if (this.stopped) throw new Error('DEVICES_STOPPED')
    if (!validHost(host)) throw new Error('INVALID_HOST')
    const label = validName(name) ? name.trim() : host
    if ([...this.links.values()].some(link => link.device.host === host)) throw new Error('DUPLICATE_HOST')
    this.open({ id: randomUUID(), name: label, host })
    await this.save()
    return this.list()
  }

  async remove(id: unknown): Promise<DeviceView[]> {
    if (this.stopped) throw new Error('DEVICES_STOPPED')
    const link = typeof id === 'string' ? this.links.get(id) : undefined
    if (link) { this.close(link); this.links.delete(link.device.id); await this.save(); this.changed() }
    return this.list()
  }

  /**
   * The other Mac's page sign-in for this Mac's page (multi-device sessions, phase 4): its launch URL's session cookie,
   * which main sets on this Mac's page session for the forwarded origin. The page gets the origin, never the token.
   */
  async pageLogin(id: unknown): Promise<PageLogin | undefined> {
    const connection = typeof id === 'string' ? this.links.get(id)?.connection : undefined
    if (!connection) return undefined
    const cookie = (await exchangeLaunchUrl(connection.url, this.options.timeoutMs ?? 8000))?.setCookie
    const match = cookie && /^([A-Za-z0-9_-]{1,200})=([A-Za-z0-9._~+/=-]{1,4096});/.exec(cookie)
    if (!match) return undefined
    const maxAge = Number(/;\s*Max-Age=(\d+)/i.exec(cookie!)?.[1] ?? 0)
    return { origin: connection.origin, name: match[1], value: match[2], maxAge: maxAge > 0 ? maxAge : 3600 }
  }

  /** Connects again now (the page's 重新连接). */
  reconnect(id: unknown): void {
    const link = typeof id === 'string' ? this.links.get(id) : undefined
    if (link && !this.stopped) void this.connect(link)
  }

  /** Ends every link and forgets the list until start(); the saved devices stay on disk. */
  stop(): void {
    this.killOnExit()
    this.started = false
    const had = this.links.size > 0
    this.links.clear()
    if (had) this.changed()
  }

  /** Synchronous last resort on process exit (and stop()): ends every forward and ssh client, without telling the page. */
  killOnExit(): void {
    this.stopped = true
    this.epoch++
    for (const link of this.links.values()) this.close(link)
  }

  private open(device: Device): void {
    const link: Link = { device, view: { ...device, status: 'connecting' }, generation: 0 }
    this.links.set(device.id, link)
    this.changed()
    void this.connect(link)
  }

  private close(link: Link): void {
    link.generation++
    clearTimeout(link.timer)
    link.timer = undefined
    link.reading?.abort()
    link.reading = undefined
    link.tunnel?.kill()
    link.tunnel = undefined
    link.relay?.close()
    link.relay = undefined
    if (link.folder) rmSync(link.folder, { recursive: true, force: true })
    link.folder = undefined
    link.connection = undefined
  }

  private save(): Promise<void> {
    return writeRecord(this.path, { schema: 1, devices: [...this.links.values()].map(link => link.device) })
  }

  private changed(): void { this.emit('changed', this.list()) }

  private set(link: Link, status: DeviceStatus, message?: string): void {
    link.view = { ...link.device, status, ...message ? { message } : {}, checkedAt: new Date().toISOString() }
    this.changed()
  }

  private schedule(link: Link, ms: number): void {
    clearTimeout(link.timer)
    if (!this.stopped && this.links.get(link.device.id) === link) link.timer = setTimeout(() => void this.check(link), ms)
  }

  /** A live link is checked through its forward; a failed check connects again from the record. */
  private async check(link: Link): Promise<void> {
    const generation = link.generation
    const connection = link.connection
    if (connection && link.tunnel?.exitCode === null && await launchUrlAccepted(connection.url, 4000)) {
      if (generation === link.generation) this.schedule(link, this.options.checkMs ?? 15_000)
      return
    }
    if (generation === link.generation) await this.connect(link)
  }

  private async connect(link: Link): Promise<void> {
    this.close(link)
    const generation = link.generation
    const current = () => !this.stopped && generation === link.generation && this.links.get(link.device.id) === link
    if (link.view.status !== 'online') this.set(link, 'connecting')
    const reading = link.reading = new AbortController()
    const result = await this.ssh.run(link.device.host, remoteRecordCommand, this.options.timeoutMs ?? 15_000, reading.signal)
    if (link.reading === reading) link.reading = undefined
    if (!current()) return
    if (result.code === 255 || result.code === null) {
      this.set(link, 'error', sshFailure(result.stderr, result.code))
      return this.schedule(link, this.options.retryMs ?? 60_000)
    }
    let record: HostRecord | undefined
    try { const value = JSON.parse(result.stdout); if (validHostRecord(value)) record = value } catch {}
    if (!record) {
      this.set(link, 'offline', tr('对方没有在后台运行的 DSH：在那台 Mac 上打开 Fig，或用「退出（保持 DSH 后台）」退出。',
        'No DSH runs in the background there: open Fig on that Mac, or quit it with "Quit, Keeping DSH in the Background".'))
      return this.schedule(link, this.options.retryMs ?? 60_000)
    }
    const remote = Number(new URL(record.url).port)
    // The folder and the relay first: the launch token goes only through Fig's own port to ssh's socket.
    const folder = await mkdtemp(join(tmpdir(), 'fig-forward-'))
    if (!current()) { rmSync(folder, { recursive: true, force: true }); return }
    link.folder = folder
    const socket = join(folder, 'dsh.sock')
    const relay = await openRelay(socket).catch(() => undefined)
    if (!current()) { relay?.close(); return }
    if (!relay) {
      this.set(link, 'error', tr('无法在本机打开转发端口。', 'Could not open the forward\'s port on this Mac.'))
      return this.schedule(link, this.options.retryMs ?? 60_000)
    }
    link.relay = relay
    const tunnel = this.ssh.forward(link.device.host, socket, remote)
    let stderr = ''
    tunnel.stderr?.on('data', chunk => { if (stderr.length < 8192) stderr += chunk })
    tunnel.once('error', () => {})
    link.tunnel = tunnel
    const origin = `http://[::1]:${relay.port}`
    const url = `${origin}/${new URL(record.url).search}`
    for (let attempt = 0; attempt < 40 && current() && tunnel.exitCode === null; attempt++) {
      if (await launchUrlAccepted(url, 2000)) {
        if (!current()) return
        link.connection = { origin, url, record }
        this.set(link, 'online')
        tunnel.once('exit', () => { if (current()) void this.check(link) })
        return this.schedule(link, this.options.checkMs ?? 15_000)
      }
      await delay(250)
    }
    if (!current()) return
    tunnel.kill()
    this.set(link, 'error', tunnel.exitCode !== null ? sshFailure(stderr, tunnel.exitCode) : tr('连上了这台主机，但它的 DSH 没有响应。', 'Reached the host, but its DSH did not answer.'))
    this.schedule(link, this.options.retryMs ?? 60_000)
  }
}

/** What the relabelling looks at in a request (Electron's OnBeforeSendHeadersListenerDetails, narrowed for tests). */
export interface FrameRequest {
  resourceType: string
  url: string
  fetchSite: string | undefined
  /** The parent frame's URL, and whether that parent is the page's top frame; undefined without a parent. */
  parent: { url: string, top: boolean } | undefined
}

/**
 * Whether a request is the one navigation relabelled same-site (C14): a subframe's document load at the root of a
 * forward devicesOpen opened, labelled cross-site, whose parent is the top frame of this Mac's own DSH page.
 */
export function relabelSameSite(request: FrameRequest, forwards: ReadonlySet<string>, localOrigin: string | undefined): boolean {
  if (request.resourceType !== 'subFrame' || request.fetchSite !== 'cross-site' || !localOrigin || !request.parent?.top) return false
  let url: URL, parent: URL
  try { url = new URL(request.url); parent = new URL(request.parent.url) } catch { return false }
  return url.pathname === '/' && forwards.has(url.origin) && parent.origin === localOrigin
}
