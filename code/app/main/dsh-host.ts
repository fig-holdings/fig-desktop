import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { writeRecord } from '../../harness/shared/atomic-json'
import type { ProfileState } from '../../harness/shared/profile-contract.ts'

// A DSH that outlives the Fig window (multi-device sessions plan, phase 1). Fig still starts it, in its own
// process group, but its output goes to a log file instead of pipes and a record beside it tells the next Fig
// how to reach it again. The record holds the launch credential, so it is owner-only (writeRecord, 0600), lives in
// the DSH home and is never sent over IPC. DSH prints the same launch URL at start, so the log beside it (openHostLog,
// also 0600) holds the credential too.

/**
 * The version of what Fig's preload and main process offer DSH's pages. Raise it only when that interface
 * changes: a Fig with another contract never shows an older DSH's pages and waits until that DSH is idle.
 */
export const shellContract = 1

export interface HostRecord {
  schema: 1
  pid: number
  /** The DSH process's start time as ps reports it (processIdentity): a PID reused by another process differs. A record
   * without it (an earlier Fig) is never trusted for a signal. */
  identity?: string
  url: string
  attention?: { capability: string, generation: string }
  contract: number
  /** What the DSH was started from (hostFingerprint); another value means it should be renewed when idle. */
  fingerprint: string
  startedAt: string
  profile?: ProfileState
  updates: Record<string, string>
}

export const hostFolder = (dshHome: string) => join(dshHome, 'fig', 'host')
const recordPath = (dshHome: string) => join(hostFolder(dshHome), 'dsh.json')
export const hostLogPath = (dshHome: string) => join(hostFolder(dshHome), 'dsh.log')

const text = (value: unknown, max = 4096) => typeof value === 'string' && value.length > 0 && value.length <= max

/** Whether `value` is a record Fig wrote (also used for one read from another Mac over SSH, devices.ts). */
export function validHostRecord(value: any): value is HostRecord {
  return value?.schema === 1 && Number.isSafeInteger(value.pid) && value.pid > 1 && text(value.url) && Number.isSafeInteger(value.contract)
    && text(value.fingerprint, 128) && text(value.startedAt, 64)
    && (value.identity === undefined || text(value.identity, 128))
    && (value.attention === undefined || text(value.attention.capability, 256) && text(value.attention.generation, 256))
    && value.updates !== null && typeof value.updates === 'object' && !Array.isArray(value.updates)
    && /^http:\/\/127\.0\.0\.1:\d+\//.test(value.url)
}

/** The record of a DSH a previous Fig left running, or undefined (missing or not one Fig wrote: then it is removed). */
export async function readHostRecord(dshHome: string): Promise<HostRecord | undefined> {
  let value
  try { value = JSON.parse(await readFile(recordPath(dshHome), 'utf8')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    await removeHostRecord(dshHome)
    return undefined
  }
  if (validHostRecord(value)) return value
  await removeHostRecord(dshHome)
  return undefined
}

export const writeHostRecord = (dshHome: string, record: HostRecord) => writeRecord(recordPath(dshHome), record)
export const removeHostRecord = (dshHome: string) => rm(recordPath(dshHome), { force: true })

/** Whether the process group still has a member. EPERM means it exists under another owner: not ours, so false. */
export function groupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true } catch { return false }
}

const execFileText = promisify(execFile)

/** When process `pid` started, as ps prints it in the C locale and UTC (a time zone change must not change it); undefined
 * when there is no such process (or no ps). */
export async function processIdentity(pid: number): Promise<string | undefined> {
  if (process.platform === 'win32' || !Number.isSafeInteger(pid) || pid <= 1) return undefined
  try {
    const { stdout } = await execFileText('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' }, timeout: 5000 })
    return stdout.trim().replace(/\s+/g, ' ') || undefined
  } catch { return undefined }
}

/** Whether `pid` still leads a live process group and is the process `identity` names. No identity: never ours. */
export async function sameProcess(pid: number, identity: string | undefined): Promise<boolean> {
  return Boolean(identity) && groupAlive(pid) && await processIdentity(pid) === identity
}

/**
 * The launch URL's exchange: DSH answers its own token with a redirect that sets the page's session cookie.
 * Undefined when it does not answer, or answers anything but a redirect.
 */
export async function exchangeLaunchUrl(url: string, timeoutMs: number): Promise<{ setCookie: string | null } | undefined> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
    await response.body?.cancel().catch(() => {})
    return response.status >= 300 && response.status < 400 ? { setCookie: response.headers.get('set-cookie') } : undefined
  } catch { return undefined }
}

/** Whether a DSH answers its launch URL: the root exchange redirects (and sets a cookie) only for its own token. */
export async function launchUrlAccepted(url: string, timeoutMs = 3000): Promise<boolean> {
  return Boolean(await exchangeLaunchUrl(url, timeoutMs))
}

/** A background DSH may be busy: it counts as unreachable only after `attempts` tries of `timeoutMs` each. */
export async function hostAnswers(url: string, { attempts = 3, timeoutMs = 5000, pauseMs = 500 } = {}): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await delay(pauseMs)
    if (await launchUrlAccepted(url, timeoutMs)) return true
  }
  return false
}

/** A fresh owner-only log for one DSH start; the previous start's log is kept once beside it. */
export async function openHostLog(dshHome: string): Promise<FileHandle> {
  const path = hostLogPath(dshHome)
  await rename(path, path + '.previous').catch(() => {})
  await mkdir(hostFolder(dshHome), { recursive: true })
  return open(path, 'w', 0o600)
}

/** Reads what is appended to a file, from `offset`, in chunks; stops on stop(). */
export class LogFollower {
  private timer?: NodeJS.Timeout
  private reading = false
  /** Reads run one after another, so stop() still reads to the end while a polled read is under way. */
  private queue: Promise<void> = Promise.resolve()
  constructor(private path: string, private onChunk: (chunk: Buffer) => void, private offset = 0, private intervalMs = 200) {}

  static async fromEnd(path: string, onChunk: (chunk: Buffer) => void, intervalMs?: number): Promise<LogFollower> {
    const size = await stat(path).then(value => value.size, () => 0)
    return new LogFollower(path, onChunk, size, intervalMs)
  }

  start(): this {
    this.timer ??= setInterval(() => { if (!this.reading) void this.read() }, this.intervalMs)
    void this.read()
    return this
  }

  /** Reads everything written so far (after any read under way), then stops following. */
  async stop(): Promise<void> {
    clearInterval(this.timer)
    this.timer = undefined
    await this.read()
  }

  private read(): Promise<void> {
    const next = this.queue.then(() => this.readToEnd()).catch(() => {})
    this.queue = next
    return next
  }

  private async readToEnd(): Promise<void> {
    this.reading = true
    try {
      const handle = await open(this.path, 'r').catch(() => undefined)
      if (!handle) return
      try {
        const buffer = Buffer.alloc(65536)
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset)
          if (!bytesRead) break
          this.offset += bytesRead
          this.onChunk(Buffer.from(buffer.subarray(0, bytesRead)))
        }
      } finally { await handle.close() }
    } finally { this.reading = false }
  }
}

/** A short stable hash of what a DSH start depends on (parts are JSON values). */
export function hostFingerprint(parts: Record<string, unknown>): string {
  const stable = (value: unknown): unknown => Array.isArray(value) ? value.map(stable)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable((value as any)[key])])) : value
  return createHash('sha256').update(JSON.stringify(stable(parts))).digest('hex').slice(0, 32)
}

/** What a background DSH start depends on besides its DSH home's Profile descriptor and plugin updates (startFingerprint). */
export interface StartInputs {
  app: string
  /** The content hash of Fig's built plugin folders. */
  build: () => Promise<string>
  dsh: string
  startup: string
  skills: () => Promise<string | undefined>
  previous: () => Promise<string | undefined>
  brand: boolean
  overrides: unknown
  verification: boolean
}

/** The fingerprint of a DSH start from `dshHome` (HostOptions.fingerprint): another value renews the DSH when idle. */
export async function startFingerprint(dshHome: string, inputs: StartInputs): Promise<string> {
  return hostFingerprint({ app: inputs.app, build: await inputs.build(), dsh: inputs.dsh, startup: inputs.startup,
    skills: await inputs.skills() ?? null, previous: await inputs.previous() ?? null,
    profile: await readFile(join(dshHome, 'fig', 'profile.json'), 'utf8').catch(() => ''), updates: await updateFiles(dshHome),
    brand: inputs.brand, overrides: inputs.overrides ?? null, verification: inputs.verification })
}

/** The plugin update files present in a DSH home (plugin-updates.ts keeps them under fig/updates). */
export async function updateFiles(dshHome: string): Promise<string[]> {
  return (await readdir(join(dshHome, 'fig', 'updates')).catch(() => [] as string[])).sort()
}
