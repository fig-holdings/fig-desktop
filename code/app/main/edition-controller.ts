import type { MessageBoxOptions } from 'electron'
import { existsSync } from 'node:fs'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { readJsonFile, writeRecord } from '../../harness/shared/atomic-json.ts'
import { errorText } from '../../harness/shared/log'
import { teamShell } from '../../harness/shared/profile-contract.ts'
import { validId } from '../../harness/shared/team-models.ts'
import type { EditionState } from '../shared/protocol'
import { coworkLogin, type CoworkConnection } from './cowork-login'
import { CoworkApiError, CoworkAuthorizationExpired, deviceGone, shownForbidden, type CoworkIdentity, type CoworkSession, type TeamRequestProof } from './cowork-session'
import { tr, uiLanguage } from './language'
import { descriptorPath, type ProfileDescriptor } from './profile'
import type { CoworkPluginStatus } from './cowork-plugin-status'

/** What the edition switch needs from the app: the DSH service, the window and the user. */
export interface EditionHost {
  userData: string
  personalHome(): string
  /** The Edition of the running DSH Profile. */
  profileEdition(): EditionState['edition'] | undefined
  quitting(): boolean
  /** A retry or the first-run folder choice is under way; edition actions wait for it. */
  blocked(): boolean
  attached(): boolean
  /** Asks before stopping sessions that may be running; true to go ahead. */
  confirmChange(): Promise<boolean>
  ask(options: MessageBoxOptions): Promise<number>
  errorBox(title: string, text: string): void
  openExternal(url: string): Promise<void>
  trash(path: string): Promise<void>
  /** Stops DSH and the workbench for a switch. */
  stop(): Promise<void>
  /** Starts DSH from `home`. */
  launch(home: string): Promise<void>
  changed(): void
  /** Tells the workbench page that the signed-in account changed. */
  pageChanged(): void
  /** Cowork edition events on this Mac (cowork-events.ts): codes only, never tokens. */
  log(line: string): void
}

/**
 * What the dialog shows under the question: the plugin's display-only target (contract v1), cleaned. Optional: a missing
 * or empty one shows the question alone (L4-3 round two: rd's recheck sent none, and Fig refused without asking). Only
 * a target of another type is refused.
 */
export function confirmationTarget(target: unknown): string | undefined | false {
  if (target === undefined) return undefined
  if (typeof target !== 'string') return false
  const clean = target.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()
  return clean ? (clean.length > 160 ? clean.slice(0, 159) + '…' : clean) : undefined
}

/** How long a periodic check waits before it believes an unexplained 401: Cowork briefly answers 401 while it restarts. */
export const expiryRecheck = 15_000

/** The dialog question for a Cowork action the person must confirm; undefined for any other action. */
export function confirmationMessage(action: unknown): string | undefined {
  return action === 'deliver' ? tr('提交协作交付？', 'Submit the Cowork delivery?') :
    action === 'abandon' ? tr('放弃这项协作任务？', 'Abandon this Cowork task?') :
    action === 'approve' ? tr('批准这项协作请求？', 'Approve this Cowork request?') :
    action === 'review' ? tr('提交协作评审？', 'Submit the Cowork review?') :
    action === 'publish' ? tr('发布这项协作任务？', 'Publish this Cowork task?') :
    action === 'retier' ? tr('修改这项协作任务的档位？', 'Change the tier of this Cowork task?') :
    action === 'split_activate' ? tr('让这个拆分方案生效？', 'Put this split plan into effect?') :
    action === 'claim' ? tr('认领这项协作任务？', 'Claim this Cowork task?') :
    action === 'merge' ? tr('合入这项改动？', 'Merge this change?') :
    action === 'repo_bind' ? tr('修改这个项目的仓库绑定？', "Change this project's repository binding?") :
    action === 'decide' ? tr('提交这项裁定？', 'Submit this ruling?') :
    // Cowork NOTICE 2026-12-03: writes to 我的 API, and revoking the device credential.
    action === 'model_api' ? tr('修改你的个人模型 API？', 'Change your personal model API?') :
    action === 'credential_revoke' ? tr('吊销你的设备凭据？', 'Revoke your device credential?') :
    // Cowork code review 1 (IMP-141 D1, D6): Cowork's wording, person-confirm.ts, word for word.
    action === 'recall' ? tr('收回这项协作任务的认领？', 'Recall the claim on this Cowork task?') :
    action === 'remind' ? tr('提醒这项协作任务的认领人？', 'Remind the claimant of this Cowork task?') :
    action === 'reassign_reviewer' ? tr('改派这项协作任务的审核人？', 'Reassign the reviewer of this Cowork task?') :
    action === 'assign' ? tr('指派这项协作任务？', 'Assign this Cowork task?') :
    action === 'extend_due' ? tr('延期这项协作任务？', 'Extend the due date of this Cowork task?') :
    action === 'cancel' ? tr('取消这项协作任务？', 'Cancel this Cowork task?') :
    action === 'mobile_approval' ? tr('修改这台设备的手机审批开关？', 'Change mobile approval on this device?') : undefined
}

/** How long a browser sign-in may take, second factor included. */
export const loginWait = 600_000

/**
 * Personal and team (Fig Cowork) editions. Every Cowork lookup — at startup, from an action, and the periodic check —
 * runs as the one edition task, so two lookups never race on the stored grant and a switch never meets a launch.
 */
export class EditionController {
  screen: EditionState['screen']
  private reason?: string
  /** Cowork's page for fixing what the screen says (two-step setup, code review 1); opened only from the screen. */
  private actionUrl?: string
  selected = false
  private identity: CoworkIdentity | undefined
  private activeProfile: string | undefined
  private task: Promise<void> | undefined
  private checking = false
  private loginAbort: AbortController | undefined
  private confirming = false

  constructor(private readonly host: EditionHost, private readonly session?: CoworkSession, private readonly config?: CoworkConnection) {}

  /** An edition task is running. */
  get busy(): boolean { return Boolean(this.task) }

  async authorizeTeamRequest(profile: string, request: TeamRequestProof, confirmed = false) {
    const active = () => this.active(profile)
    if (!this.session || !active()) throw new CoworkAuthorizationExpired()
    const authorization = await this.session.authorizeTeamRequest(profile, request, confirmed)
    if (!active()) throw new CoworkAuthorizationExpired()
    return authorization
  }

  async authorizeModelRequest(profile: string, method: string, path: string, bodySha256: string, renew = false) {
    const active = () => this.active(profile)
    if (!this.session || !active()) throw new CoworkAuthorizationExpired()
    const authorization = await this.session.authorizeModelRequest(profile, method, path, bodySha256, renew)
    if (!active()) throw new CoworkAuthorizationExpired()
    return authorization
  }

  private active(profile: string) {
    return this.selected && this.activeProfile === profile && !this.screen && !this.host.quitting()
  }

  async pluginProfile(home: string, descriptor: ProfileDescriptor): Promise<ProfileDescriptor> {
    if (!this.selected) return descriptor
    if (!this.session || !this.identity || !this.active(descriptor.id) || descriptor.edition !== 'team') throw new CoworkAuthorizationExpired()
    const managed = await this.session.pluginsForStart(descriptor.id, home, this.identity)
    // The isolated loopback fixture can still exercise the pre-manifest descriptor. A hosted account requires a grant.
    if (!managed) {
      if (this.config?.origin.startsWith('http://127.0.0.1:')) return { ...descriptor, allowMemberMarketPlugins: this.identity.allowMemberMarketPlugins }
      throw new Error('COWORK_PLUGIN_GRANT_REQUIRED')
    }
    this.identity = managed.identity
    return { ...descriptor, managedCowork: true, plugins: managed.entries, trustedKeys: managed.keys,
      teamPlugins: managed.identity.plugins, teamModels: managed.identity.models, allowMemberMarketPlugins: managed.identity.allowMemberMarketPlugins }
  }

  async authorizeLocalJob(profile: string, plugin: string, action: string) {
    if (!this.session || !this.active(profile)) throw new CoworkAuthorizationExpired()
    const ticket = await this.session.authorizeLocalJob(profile, plugin, action)
    if (!this.active(profile)) throw new CoworkAuthorizationExpired()
    return ticket
  }

  async reportPlugins(profile: string, snapshot?: CoworkPluginStatus) {
    if (this.active(profile)) await this.session?.reportPlugins(profile, snapshot)
  }

  async confirmTeamAction(profile: string, action: unknown, target: unknown, signal?: AbortSignal) {
    const detail = confirmationTarget(target)
    if (!this.active(profile) || this.confirming || signal?.aborted || detail === false) return false
    const message = confirmationMessage(action)
    if (!message) return false
    this.confirming = true
    try {
      const result = await this.host.ask({ type: 'question', message, ...detail ? { detail } : {},
        buttons: [tr('取消', 'Cancel'), tr('确认', 'Confirm')], cancelId: 0, defaultId: 0, signal })
      return result === 1 && !signal?.aborted && this.active(profile)
    } finally { this.confirming = false }
  }

  state(): EditionState {
    return {
      edition: this.selected ? 'team' : this.host.profileEdition() ?? 'personal',
      available: Boolean(this.session), ...this.session ? { signedIn: existsSync(join(this.host.userData, 'cowork', 'session.json')) } : {},
      screen: this.screen, ...this.screen && this.reason ? { reason: this.reason } : {},
      ...this.screen && this.actionUrl ? { webAction: true } : {},
      name: this.identity?.name, organization: this.identity?.organization?.name,
      adminConsoleUrl: this.identity?.organization?.adminConsoleUrl, allowPersonal: this.identity?.models.allowPersonal
    }
  }

  private get preference() { return join(this.host.userData, 'cowork', 'edition.json') }

  /** Starts the saved edition; false when it is personal and the caller starts DSH. */
  async start(): Promise<boolean> {
    let team = false
    await this.run(async () => {
      team = this.selected = Boolean(this.session && (await readJsonFile(this.preference))?.edition === 'team')
      if (team) await this.useSession(false)
    })
    return team
  }

  /** Cancels a browser sign-in in progress (quitting). */
  abortLogin(): void { this.loginAbort?.abort() }

  private run(work: () => Promise<void>, checking = false): Promise<void> {
    this.checking = checking
    const task = work().finally(() => {
      if (this.task !== task) return
      this.task = undefined
      this.checking = false
    })
    this.task = task
    return task
  }

  private async useSession(login: boolean): Promise<void> {
    const client = this.session, config = this.config
    if (!client || !config) return
    this.screen = 'signing-in'
    this.reason = undefined
    this.actionUrl = undefined
    this.host.changed()
    const abort = new AbortController()
    // Long enough for a passkey that fails and a second factor (L4-3: the 120-second wait closed the loopback first).
    const loginTimeout = AbortSignal.timeout(loginWait)
    this.loginAbort = abort
    try {
      const { identity, profile } = await client.current(undefined, { offline: !login }).catch(async error => {
        // A clock off by more than Cowork allows is not fixed by signing in again.
        if (!login || !(error instanceof CoworkAuthorizationExpired) || error.message === 'clock_skew') throw error
        const grant = await coworkLogin(config, url => this.host.openExternal(url), AbortSignal.any([abort.signal, loginTimeout]), { language: uiLanguage() })
        return client.current(grant)
      })
      if (this.host.quitting() || abort.signal.aborted) return
      this.identity = identity
      if (!profile) {
        await writeRecord(this.preference, { edition: 'team' })
        this.screen = 'waiting'
        return
      }
      if (!validId(profile) || profile === '.' || profile === '..') throw new Error('COWORK_PROFILE')
      const home = join(this.host.userData, 'cowork', 'profiles', profile)
      const path = descriptorPath(home)
      const stored = await readFile(path, 'utf8').then(JSON.parse).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        if (!(error instanceof SyntaxError)) throw error
        // An unreadable descriptor is kept aside and written again from the account.
        await rename(path, path + '.unreadable')
        return undefined
      })
      // The shell is Fig's team look, written on every start so an earlier descriptor gets it too (QA16).
      await writeRecord(path, { ...stored, schema: 1, id: profile, edition: 'team', coworkOrigin: config.origin, shell: teamShell(),
        teamModels: identity.models, teamPlugins: identity.plugins })
      await writeRecord(this.preference, { edition: 'team' })
      this.activeProfile = profile
      this.screen = undefined
      await this.host.launch(home)
    } catch (error) {
      // Cowork desktop contract v1 error handling: not wired is not a fault, a skewed clock
      // asks for the time to be set, and Cowork's reason (a restricted session, two-step setup due) is shown as given.
      this.host.log(`sign-in ${login ? 'with browser' : 'from stored session'} failed: ${errorText(error)}${error instanceof CoworkApiError ? ` (${error.code})` : ''}`)
      // A sign-in Cowork ended (password reset, two-step cleared) carries its reason too (code review 1).
      this.reason = error instanceof CoworkApiError || error instanceof CoworkAuthorizationExpired ? error.reason
        : loginTimeout.aborted && !abort.signal.aborted ? tr('登录等待超过 10 分钟，已停止。请重新登录。', 'Sign-in waited more than 10 minutes and stopped. Sign in again.') : undefined
      this.screen = error instanceof CoworkApiError && error.code === 'not_wired' ? 'not-wired'
        : error instanceof CoworkAuthorizationExpired && error.message === 'clock_skew' ? 'clock'
        : error instanceof CoworkAuthorizationExpired || /^COWORK_AUTH|^COWORK_CANCELLED/.test(errorText(error)) ? 'expired' : 'unavailable'
      this.actionUrl = error instanceof CoworkApiError ? error.actionUrl : undefined
    } finally {
      if (this.loginAbort === abort) this.loginAbort = undefined
      this.host.changed()
    }
  }

  action(action: unknown): Promise<void> {
    if (this.host.quitting() || this.host.blocked()) return Promise.resolve()
    // 「去网页完成」: the page Cowork named for the screen shown now, in the system browser; no edition task.
    if (action === 'web') return this.screen && this.actionUrl ? this.host.openExternal(this.actionUrl) : Promise.resolve()
    if (this.task) {
      if (this.checking) return this.task.then(() => this.action(action))
      if (action !== 'personal' || !this.loginAbort) return this.task
      this.loginAbort.abort()
      return this.task.then(() => this.action('personal'))
    }
    if (typeof action !== 'string' || !['team', 'personal', 'check', 'signOut', 'removeDevice'].includes(action)) return Promise.resolve()
    return this.run(async () => {
      if (action === 'team' && (!this.session || (this.activeProfile && !this.screen))) return
      if (action === 'check' && (!this.selected || !this.screen)) return
      if ((action === 'personal' || action === 'signOut' || action === 'removeDevice') && !this.selected) return
      const removing = action === 'removeDevice' ? this.activeProfile : undefined
      if (action === 'removeDevice' && (!removing || !this.session || this.screen)) return
      if (!this.screen && !await this.host.confirmChange()) return
      if (removing) {
        const response = await this.host.ask({ type: 'warning', message: tr('移除这台 Cowork 设备？', 'Remove this Cowork device?'),
          detail: tr('设备将在 Cowork 注销，这份协作版的本地数据会移到废纸篓。', 'Cowork will revoke this device and Fig will move its local team data to the Trash.'),
          buttons: [tr('取消', 'Cancel'), tr('移除设备', 'Remove Device')], cancelId: 0, defaultId: 0 })
        if (response !== 1) return
        await this.session?.revokeDevice(removing)
      }
      await this.host.stop()
      if (this.host.quitting()) return
      if (action === 'personal' || action === 'signOut' || removing) {
        if (action === 'signOut') await this.session?.signOut()
        this.selected = false
        this.identity = undefined
        this.activeProfile = undefined
        await writeRecord(this.preference, { edition: 'personal' })
        if (removing) await this.host.trash(join(this.host.userData, 'cowork', 'profiles', removing)).catch(() => {
          this.host.errorBox(tr('设备已注销', 'Device revoked'), tr('无法将协作版数据移到废纸篓。数据仍保留在本机。', 'The team data could not be moved to the Trash and remains on this Mac.'))
        })
        this.screen = undefined
        await this.host.launch(this.host.personalHome())
        return
      }
      this.selected = true
      await this.useSession(action === 'team' && this.screen !== 'waiting')
    })
  }

  /** Writes the organization's business plugin switches into the running Profile's descriptor, for its next start. */
  private async keepPlugins(profile: string, plugins: CoworkIdentity['plugins']) {
    const path = descriptorPath(join(this.host.userData, 'cowork', 'profiles', profile))
    const stored = await readFile(path, 'utf8').then(JSON.parse)
    if (stored && typeof stored === 'object') await writeRecord(path, { ...stored, teamPlugins: plugins })
  }

  /** A Cowork plugin's "Sign in again" (its banner goes to the web gateway's /auth/login, which the local workbench does not
   * have; U6 12-06): stop the team workbench and show the "Sign in to Cowork again" screen. */
  async signInAgain(): Promise<void> {
    if (!this.selected || !this.session || this.screen || this.host.quitting()) return
    if (this.task) {
      const profile = this.activeProfile
      if (this.checking && profile) {
        await this.task.catch(() => undefined)
        if (this.active(profile)) return this.signInAgain()
      }
      return
    }
    await this.run(async () => {
      this.host.log('plugin asked to sign in again; team edition stopped')
      await this.host.stop()
      if (this.host.quitting()) return
      this.identity = undefined
      this.reason = undefined
      this.actionUrl = undefined
      this.screen = 'expired'
      this.host.changed()
    }, true).catch(() => undefined)
  }

  /** Confirms the running team Profile still belongs to a signed-in, registered device (window focus and every minute). */
  check(touch: boolean, refusedProfile?: string): void {
    const client = this.session
    if (!this.selected || !client || this.screen || this.host.quitting()) return
    if (refusedProfile ? !this.active(refusedProfile) : !this.host.attached()) return
    if (this.task) {
      // An in-flight account check already covers the refusal. A model can also be queried
      // during startup, before the view is attached: recheck the same Profile once startup settles.
      if (refusedProfile && !this.checking) void this.task.then(() => this.check(false, refusedProfile)).catch(() => undefined)
      return
    }
    void this.run(async () => {
      try {
        const read = (tentative: boolean) => client.current(undefined, { touch, registeredOnly: true, tentative })
        const { identity, profile } = await read(true).catch(async error => {
          // A revoked device is final; any other 401 is checked once more, since Cowork answers 401 for a few seconds
          // while it restarts (L4-3 round two, 02:28) and the stored sign-in was still good.
          if (!(error instanceof CoworkAuthorizationExpired) || deviceGone.has(error.message)) throw error
          this.host.log(`check: sign-in refused (${error.message || 'unauthenticated'}); checking again in ${expiryRecheck / 1000} s`)
          await new Promise(resolve => setTimeout(resolve, expiryRecheck))
          return read(false)
        })
        if (profile && profile === this.activeProfile) {
          const before = this.identity
          // Business plugins load at start: a changed switch is kept for the next one. Until the
          // descriptor is written, the identity keeps the earlier switches so the next check tries again.
          const kept = JSON.stringify(before?.plugins ?? {}) === JSON.stringify(identity.plugins)
            || await this.keepPlugins(profile, identity.plugins).then(() => true, () => false)
          this.identity = kept ? identity : { ...identity, plugins: before?.plugins ?? {} }
          if (before?.name !== identity.name || before?.organization?.name !== identity.organization?.name
            || before?.organization?.adminConsoleUrl !== identity.organization?.adminConsoleUrl
            || before?.models.allowPersonal !== identity.models.allowPersonal) this.host.pageChanged()
          void this.reportPlugins(profile).catch(() => undefined)
          return
        }
        await this.host.stop()
        this.identity = identity
        this.reason = undefined
        this.actionUrl = undefined
        this.screen = profile ? 'expired' : 'waiting'
      } catch (error) {
        // Cowork refuses this member for a reason a new sign-in does not fix (organization disabled or closed, two-step
        // setup due): stop and show its reason, as at sign-in (code review 1). Other failures are retried on the next check.
        if (error instanceof CoworkApiError && error.status === 403 && shownForbidden.has(error.code)) {
          this.host.log(`check: refused (${error.code}); team edition stopped`)
          await this.host.stop()
          this.identity = undefined
          this.reason = error.reason
          this.actionUrl = error.actionUrl
          this.screen = 'unavailable'
          this.host.changed()
          return
        }
        if (!(error instanceof CoworkAuthorizationExpired)) return
        this.host.log(`check: sign-in expired (${error.message || 'unauthenticated'}); team edition stopped`)
        await this.host.stop()
        this.identity = undefined
        this.reason = error.reason
        this.actionUrl = undefined
        this.screen = 'expired'
      }
      this.host.changed()
    }, true).catch(() => undefined)
  }
}
