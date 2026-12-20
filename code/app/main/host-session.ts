import { setTimeout as delay } from 'node:timers/promises'
import { errorText, sanitizeLog } from '../../harness/shared/log'
import type { ServiceState } from '../shared/protocol'
import type { ProfileState } from '../../harness/shared/profile-contract.ts'
import { tr } from './language'
import { groupAlive, hostAnswers, hostLogPath, LogFollower, processIdentity, readHostRecord, removeHostRecord, sameProcess, shellContract, writeHostRecord, type HostRecord } from './dsh-host'

// The background DSH side of DshService (multi-device sessions plan, phase 1): adopting the DSH a previous Fig left
// running, waiting for one on another shell contract to go idle, following its log, checking it is still alive, and
// the record that lets the next Fig find this one. DshService owns the processes it starts; this keeps what outlives it.

export interface HostOptions {
  /** What the next start would be built from (dsh-host.ts hostFingerprint); computed after plugins are installed. */
  fingerprint: () => Promise<string>
  /** Whether a DSH has no running Session or job (attention.ts readIdle). */
  idle: (connection: { capability: string, generation: string, origin: string }) => Promise<boolean>
  idlePollMs?: number
  livenessMs?: number
  /** How a recorded DSH's launch URL is tried before it counts as unreachable (dsh-host.ts hostAnswers). */
  probe?: { attempts?: number, timeoutMs?: number, pauseMs?: number }
}

/** What DshService lends its host session: the DSH home, its stop timeout, its log and state, and how a group stops. */
export interface HostSessionContext {
  home: string
  log: (line: string) => void
  update: (patch: Partial<ServiceState>) => void
  stopGroup: (pid: number) => Promise<void>
}

/** What this Fig's start records beside its DSH, besides the process and the fingerprint. */
interface Recorded { url: string, attention?: { capability: string, generation: string }, profile?: ProfileState, updates: Record<string, string> }

export class HostSession {
  /** Host mode for the current start (DshService.start); undefined: DSH stops with Fig. */
  mode?: HostOptions
  private adoptedPid?: number
  /** The adopted DSH's process identity (dsh-host.ts processIdentity), checked before it is signalled. */
  private adoptedIdentity?: string
  private waitingFor?: number
  private recordedHere = false
  private releasedHere = false
  private renewDue = false
  private follower?: LogFollower
  private liveness?: NodeJS.Timeout
  /** The removal of this Fig's record under way (lost()), awaited by a later lost() too. */
  private forgetting?: Promise<void>

  constructor(private readonly context: HostSessionContext) {}

  /** The PID of a DSH another Fig left running and this one adopted. */
  get adopted(): number | undefined { return this.adoptedPid }
  /** Whether the current DSH has a record a later Fig can find (adopted, or written after this start). */
  get recorded(): boolean { return this.recordedHere }
  /** Whether Fig quit keeping the DSH (release()): it is not stopped any more. */
  get released(): boolean { return this.releasedHere }
  /** Whether the current DSH outlives this Fig: host mode and a record. */
  get persistent(): boolean { return Boolean(this.mode && this.recordedHere) }
  /** An adopted DSH started from other plugins, folders or release. */
  get stale(): boolean { return this.renewDue }

  /**
   * The record of a DSH a previous Fig left running when it is reachable and speaks this shell's contract, to adopt;
   * undefined to start one (or when `signal` aborted). An unreachable one is stopped, one on another contract waited for.
   */
  async check(signal: AbortSignal): Promise<HostRecord | undefined> {
    const host = this.mode!
    const home = this.context.home
    const read = await readHostRecord(home).catch(() => undefined)
    if (!read) return undefined
    let record: HostRecord | undefined = read
    const reachable = groupAlive(record.pid) && await hostAnswers(record.url, host.probe)
    if (signal.aborted) return undefined
    if (reachable) {
      // Answering its launch URL with its own token proves the record's DSH is alive, so its PID is not reused: the
      // identity is (re)read and written now, for a record from an earlier Fig or one written in another time zone.
      // Dropping the record here would leave that DSH running unrecorded beside a second one on the same home.
      const identity = await processIdentity(record.pid)
      if (identity && identity !== record.identity) {
        record = { ...record, identity }
        await writeHostRecord(home, record).catch(() => {})
      }
    }
    if (signal.aborted) return undefined
    if (reachable && record && record.contract === shellContract) return record
    if (reachable && record) {
      if (!await this.waitUntilIdle(record, host, signal)) return undefined
    } else if (!reachable && groupAlive(read.pid)) {
      // Only the DSH the record names is stopped: a PID now leading another process group, or a record without
      // an identity, is left alone and only the record goes.
      if (await sameProcess(read.pid, read.identity)) {
        await this.context.stopGroup(read.pid).catch(error => this.context.log(sanitizeLog('A previous DSH did not stop: ' + errorText(error))))
      } else this.context.log('A background DSH record names a process that cannot be confirmed as that DSH; the record is removed and nothing is stopped')
    }
    await removeHostRecord(home).catch(() => {})
    return undefined
  }

  /**
   * A DSH speaking another shell contract runs on until it is idle; then it stops and this Fig starts its own.
   * Quitting or stopping meanwhile leaves it running with its record, like a background DSH. One whose record has no
   * attention capability cannot be asked: it runs on until it ends by itself.
   */
  private async waitUntilIdle(record: HostRecord, host: HostOptions, signal: AbortSignal): Promise<boolean> {
    this.waitingFor = record.pid
    this.context.update({ phase: 'waiting', pid: record.pid, message: tr('后台有会话在用旧版运行，空闲后自动切换到新版',
      'Sessions are still running on the previous version in the background. Fig switches to the new version once they finish.') })
    const connection = record.attention && { ...record.attention, origin: new URL(record.url).origin }
    if (!connection) this.context.log('The background DSH on the previous version cannot tell whether it is idle; Fig waits until it ends')
    try {
      while (!signal.aborted && groupAlive(record.pid)) {
        if (connection && await host.idle(connection).catch(() => false)) break
        await delay(host.idlePollMs ?? 10_000, undefined, { signal }).catch(() => {})
      }
      if (signal.aborted) return false
      this.context.update({ phase: 'stopping', message: tr('正在切换到新版', 'Switching to the new version') })
      if (await sameProcess(record.pid, record.identity)) await this.context.stopGroup(record.pid)
      return true
    } finally { this.waitingFor = undefined }
  }

  /**
   * Takes over `record`'s DSH: whether it is stale, its log from the end into `line`, and a liveness check that calls
   * `gone` once its process group has ended.
   */
  async adopt(record: HostRecord, line: (text: string) => void, gone: () => void): Promise<void> {
    const host = this.mode!
    this.adoptedPid = record.pid
    this.adoptedIdentity = record.identity
    this.recordedHere = true
    this.renewDue = await host.fingerprint().then(value => value !== record.fingerprint, () => true)
    let rest = ''
    this.follower = (await LogFollower.fromEnd(hostLogPath(this.context.home), chunk => {
      const lines = (rest + chunk.toString()).split(/\r?\n|\r/)
      rest = lines.pop() ?? ''
      for (const text of lines) line(text)
    })).start()
    this.liveness = setInterval(() => {
      if (this.adoptedPid !== record.pid || groupAlive(record.pid)) return
      gone()
    }, host.livenessMs ?? 2000)
  }

  /** Follows the log file a DSH this Fig starts in host mode writes to (dsh-host.ts openHostLog), from its start. */
  follow(onChunk: (chunk: Buffer) => void): LogFollower {
    const follower = new LogFollower(hostLogPath(this.context.home), onChunk, 0, 100).start()
    this.follower = follower
    return follower
  }

  /** Stops following the log without waiting (a start that failed). */
  stopFollowing(): void {
    void this.follower?.stop()
    this.follower = undefined
  }

  /** Records the DSH this Fig started (`pid`), so a later Fig adopts it; on failure it stops with Fig, as before. */
  async record(pid: number, fields: Recorded): Promise<void> {
    try {
      // Without its identity a later Fig could not tell this DSH from a process that reuses its PID.
      const identity = await processIdentity(pid)
      if (!identity) throw new Error('The DSH process start time could not be read')
      await writeHostRecord(this.context.home, { schema: 1, pid, identity, url: fields.url, attention: fields.attention, contract: shellContract,
        fingerprint: await this.mode!.fingerprint(), startedAt: new Date().toISOString(), profile: fields.profile, updates: fields.updates })
      this.recordedHere = true
    } catch (error) {
      this.context.log(sanitizeLog('The background DSH record was not written; DSH stops with Fig: ' + errorText(error)))
    }
  }

  /** Forgets a host-mode DSH that is gone or stopped: its record, log follower and liveness check. */
  lost(): Promise<void> {
    // Only this Fig's own record goes: while waiting for an older DSH (waitUntilIdle), the record is that DSH's.
    const recorded = this.recordedHere
    clearInterval(this.liveness)
    this.liveness = undefined
    void this.follower?.stop()
    this.follower = undefined
    this.adoptedPid = undefined
    this.adoptedIdentity = undefined
    this.recordedHere = false
    this.renewDue = false
    if (this.mode && recorded) this.forgetting = removeHostRecord(this.context.home).catch(() => {})
    return this.forgetting ?? Promise.resolve()
  }

  /** Stops the adopted DSH, only if it is still that DSH; an older DSH being waited for (waitUntilIdle) keeps running. */
  async stopAdopted(): Promise<void> {
    const adopted = this.adoptedPid
    if (adopted && process.platform !== 'win32') {
      if (await sameProcess(adopted, this.adoptedIdentity)) await this.context.stopGroup(adopted)
      else if (groupAlive(adopted)) this.context.log('The adopted DSH cannot be confirmed as the same process; it is not stopped')
    }
  }

  /** After a stop: no DSH is waited for any more. */
  stopWaiting(): void { this.waitingFor = undefined }

  /** Quitting while keeping DSH: no more liveness checks, and the log is read to the end. */
  async release(): Promise<void> {
    this.releasedHere = true
    clearInterval(this.liveness)
    this.liveness = undefined
    await this.follower?.stop()
    this.follower = undefined
  }
}
