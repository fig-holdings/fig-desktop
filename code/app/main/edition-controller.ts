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
import { ConfirmPreviewRefused, CoworkApiError, CoworkAuthorizationExpired, deviceGone, shownForbidden, type ConfirmPreview, type CoworkIdentity, type CoworkSession, type SignedConfirmation, type TeamRequestProof } from './cowork-session'
import { tr, uiLanguage } from './language'
import { descriptorPath, type ProfileDescriptor } from './profile'
import type { CoworkPluginStatus } from './cowork-plugin-status'

/** Where this Mac keeps its 开发版插件 switch: `{ test: true }` when on (written by switchDevPlugins, read at start). */
export const pluginChannelPreference = (userData: string) => join(userData, 'cowork', 'plugin-channel.json')
/** The saved 开发版插件 switch; undefined when never set. */
export const savedPluginChannel = async (userData: string): Promise<boolean | undefined> => {
  const test = (await readJsonFile(pluginChannelPreference(userData)))?.test
  return typeof test === 'boolean' ? test : undefined
}

/** What the edition switch needs from the app: the DSH service, the window and the user. */
export interface EditionHost {
  userData: string
  /** The DSH home of a team Profile (team-profiles.ts). */
  profileHome(profile: string): string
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

/**
 * The dialog for a request main will sign (audit F-4): Cowork's own title and lines for that very method, path and body
 * (confirmPreview), and the plugin's target only as a note under them. The plugin cannot change the title or the lines.
 */
export function previewDialog(preview: Pick<ConfirmPreview, 'title' | 'lines'>, target: string | undefined): { message: string, detail: string } {
  const lines = preview.lines.map(item => item.label + tr('：', ': ') + item.value)
  // A note that only repeats what Cowork already shows (a repository or task name) is left out (Cowork, 12-17 check).
  const repeated = target !== undefined && [preview.title, ...preview.lines.map(item => item.value)].some(text => text.includes(target))
  return { message: preview.title, detail: [...lines, ...target && !repeated ? [tr('插件附注：', 'Plugin note: ') + target] : []].join('\n') }
}

/**
 * Why a preview cannot back the dialog, or undefined when it can: Cowork must have read the action main maps the path to
 * and the very body digest main signs (`-` without a body). Anything else is refused, never shown with the plugin's text.
 */
export function previewMismatch(preview: ConfirmPreview, action: string, signed: Pick<SignedConfirmation, 'bodySha256'>): string | undefined {
  if (preview.action !== action) return 'action'
  if (preview.bodySha256 !== (signed.bodySha256 ?? '-')) return 'bodySha256'
  return undefined
}

/** How long a periodic check waits before it believes an unexplained 401: Cowork briefly answers 401 while it restarts. */
export const expiryRecheck = 15_000

/** The dialog question for a Cowork action the person must confirm; undefined for any other action. */
export function confirmationMessage(action: unknown): string | undefined {
  // Fig NOTICE 2026-12-16 (Cowork contract §10.1): Cowork's wording; 「Cowork 任务」 replaces the old task names. A signed
  // request shows Cowork preview's own title instead (previewDialog), so this question serves a plain /confirm and tells
  // which actions are known (code review 16, M3: the per-route questions for signed requests were never shown).
  return action === 'deliver' ? tr('提交 Cowork 任务的交付？', 'Submit the Cowork task delivery?') :
    action === 'abandon' ? tr('放弃这项任务？', 'Abandon this task?') :
    action === 'approve' ? tr('批准这项 Cowork 请求？', 'Approve this Cowork request?') :
    action === 'review' ? tr('确认交付，或退回？', 'Confirm the delivery, or return it?') :
    action === 'publish' ? tr('发布 Cowork 任务，或确认拆分方案？', 'Publish the Cowork task, or confirm the split plan?') :
    action === 'retier' ? tr('确认档位？', 'Confirm tier?') :
    action === 'claim' ? tr('认领这项任务？', 'Claim this task?') :
    action === 'repo_bind' ? tr('修改这个项目的仓库绑定？', "Change this project's repository binding?") :
    action === 'decide' ? tr('提交这项裁定？', 'Submit this ruling?') :
    // Cowork NOTICE 2026-12-03: writes to 我的 API, and revoking the device credential.
    action === 'model_api' ? tr('修改你的个人模型 API？', 'Change your personal model API?') :
    action === 'credential_revoke' ? tr('吊销你的设备凭据？', 'Revoke your device credential?') :
    // Cowork code review 1 (IMP-141 D1, D6): Cowork's wording, person-confirm.ts, word for word.
    action === 'recall' ? tr('收回这项 Cowork 任务的认领？', 'Recall the claim on this Cowork task?') :
    action === 'remind' ? tr('提醒这项 Cowork 任务的认领人？', 'Remind the claimant of this Cowork task?') :
    action === 'assign' ? tr('指派这项 Cowork 任务？', 'Assign this Cowork task?') :
    action === 'extend_due' ? tr('延期这项 Cowork 任务？', 'Extend the due date of this Cowork task?') :
    action === 'cancel' ? tr('取消这项 Cowork 任务？', 'Cancel this Cowork task?') :
    action === 'mobile_approval' ? tr('修改这台设备的手机审批开关？', 'Change mobile approval on this device?') :
    action === 'score_mark' ? tr('把这个 issue 计分，或取消计分？', 'Mark this issue for points, or stop scoring it?') :
    action === 'change_claimant' ? tr('更改认领人？', 'Change the claimant?') :
    action === 'verify_resolve' ? tr('处理待核实？', 'Resolve verification?') :
    action === 'reissue' ? tr('冲正后重发积分？', 'Reissue points after reversal?') : undefined
}

/** What an action does beyond Cowork, shown first under the question (Fig NOTICE 2026-12-16); undefined for most. */
export function confirmationEffect(action: unknown): string | undefined {
  return action === 'score_mark' ? tr('私有仓会给 issue 加 cowork 标签，公开仓不写标签。',
    'Private repositories get a cowork label on the issue; public ones get no label.') :
    action === 'change_claimant' ? tr('会在代码平台上改指派。', 'This changes the assignee on the code platform.') :
    action === 'claim' ? tr('计分 issue：会在代码平台上把你指派到这个 issue。', 'A scored issue: this assigns you to it on the code platform.') :
    action === 'abandon' ? tr('计分 issue：会在代码平台上取消对你的指派。', 'A scored issue: this removes you as its assignee on the code platform.') :
    undefined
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
    if (!this.active(profile) || !this.session) return
    // In events.log: a snapshot Cowork refused is dropped, one that failed waits in the queue for the next check.
    const result = await this.session.reportPlugins(profile, snapshot).catch(error => {
      this.host.log(`plugin status not sent: ${errorText(error)}${error instanceof CoworkApiError ? ` (${error.code})` : ''}`)
      throw error
    })
    for (const refusal of result.refused) this.host.log(`plugin status refused: ${refusal}`)
  }

  /**
   * Asks the person in main's own dialog. A request to be signed (`signed`) is first sent to Cowork's confirm preview and
   * shown in Cowork's words; a preview that fails or does not match throws ConfirmPreviewRefused (or the sign-in's own
   * error) and nothing is asked or signed (audit F-4). Without `signed` (a plain /confirm) the question is Fig's own.
   */
  async confirmTeamAction(profile: string, action: unknown, target: unknown, signal?: AbortSignal, signed?: SignedConfirmation) {
    const note = confirmationTarget(target)
    if (!this.active(profile) || this.confirming || signal?.aborted || note === false) return false
    // The person sees Fig's own effect line first for an action that also changes the code platform (Cowork 12-16).
    const effect = confirmationEffect(action)
    const withEffect = (shown: string | undefined) => effect && shown ? effect + '\n' + shown : effect ?? shown
    let message = confirmationMessage(action), detail = withEffect(note)
    if (!message) return false
    this.confirming = true
    try {
      if (signed) {
        const preview = await this.previewFor(profile, action as string, signed)
        if (signal?.aborted || !this.active(profile)) return false
        ;({ message, detail } = previewDialog(preview, note))
        detail = withEffect(detail || undefined)
      }
      const result = await this.host.ask({ type: 'question', message, ...detail ? { detail } : {},
        buttons: [tr('取消', 'Cancel'), tr('确认', 'Confirm')], cancelId: 0, defaultId: 0, signal })
      return result === 1 && !signal?.aborted && this.active(profile)
    } finally { this.confirming = false }
  }

  /** Cowork's preview for a request about to be signed, checked against what main signs; refusals go to events.log. */
  private async previewFor(profile: string, action: string, signed: SignedConfirmation): Promise<ConfirmPreview> {
    if (!this.session) throw new CoworkAuthorizationExpired()
    let preview: ConfirmPreview
    try { preview = await this.session.confirmPreview(profile, signed) } catch (error) {
      // Cowork's own refusal (400, 404, 422) or an answer of another shape: refused, never the plugin's text. An expired
      // sign-in, the network or a 5xx/429 goes on as it is (the bridge answers 401 or 503).
      const status = error instanceof CoworkApiError ? error.status : undefined
      const refused = status !== undefined && status >= 400 && status < 500 && status !== 429 ? `${status} ${(error as CoworkApiError).code}` :
        (error as Error)?.message === 'COWORK_CONFIRM_PREVIEW' ? 'malformed answer' : undefined
      this.host.log(`confirm preview failed for ${action}: ${refused ?? (error instanceof CoworkApiError ? `${status ?? ''} ${error.code}` : errorText(error))}`)
      if (refused) throw new ConfirmPreviewRefused(refused)
      throw error
    }
    const mismatch = previewMismatch(preview, action, signed)
    if (mismatch) {
      this.host.log(`confirm preview refused for ${action}: ${mismatch} differs`)
      throw new ConfirmPreviewRefused(mismatch)
    }
    return preview
  }

  state(): EditionState {
    return {
      edition: this.selected ? 'team' : this.host.profileEdition() ?? 'personal',
      available: Boolean(this.session), ...this.session ? { signedIn: existsSync(join(this.host.userData, 'cowork', 'session.json')) } : {},
      screen: this.screen, ...this.screen && this.reason ? { reason: this.reason } : {},
      ...this.screen && this.actionUrl ? { webAction: true } : {},
      name: this.identity?.name,
      // No `?v=` here: Fig has no picture digest; the route answers no-cache with an ETag, so a new picture still shows.
      ...this.identity?.member ? { avatarUrl: `/fig-cowork/team/v1/members/${encodeURIComponent(this.identity.member)}/avatar` } : {},
      organization: this.identity?.organization?.name,
      adminConsoleUrl: this.identity?.organization?.adminConsoleUrl, allowPersonal: this.identity?.models.allowPersonal,
      ...this.session && this.config?.testChannelOffered ? { devPlugins: this.session.pluginTestChannel ? 'on' as const : 'off' as const } : {}
    }
  }

  private get preference() { return join(this.host.userData, 'cowork', 'edition.json') }

  /** This Mac's 开发版插件 switch (Cowork's Lab test channel, NOTICE 2026-12-13); index.ts reads it at start. */
  private get pluginChannelPath() { return pluginChannelPreference(this.host.userData) }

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
      const home = this.host.profileHome(profile)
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
    if (typeof action !== 'string' || !['team', 'personal', 'check', 'signOut', 'removeDevice', 'devPluginsOn', 'devPluginsOff'].includes(action)) return Promise.resolve()
    return this.run(async () => {
      if (action === 'devPluginsOn' || action === 'devPluginsOff') return this.switchDevPlugins(action === 'devPluginsOn')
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
        if (removing) await this.host.trash(this.host.profileHome(removing)).catch(() => {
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

  /**
   * The 开发版插件 switch: Fig trusts Cowork's test signing keys (Lab plugins for test accounts) only while it is on, and
   * only where the connection file offers the test channel. Saved for this Mac; a running team Profile restarts with it.
   */
  private async switchDevPlugins(on: boolean) {
    const session = this.session
    if (!session || !this.config?.testChannelOffered || session.pluginTestChannel === on) return
    const running = Boolean(this.selected && this.activeProfile && !this.screen)
    if (on) {
      const answer = await this.host.ask({ type: 'warning', message: tr('开启开发版插件？', 'Turn on development plugins?'),
        detail: tr('Fig 将信任 Cowork 的测试签名，加载 Cowork 发给测试账号的开发版插件。只在 Lab 测试时开启。', 'Fig will trust Cowork\'s test signing keys and load the development plugins Cowork gives test accounts. Turn this on only for Lab testing.')
          + (running ? '\n' + tr('协作版会重新启动，正在运行的会话会停止。', 'The team edition restarts; running sessions stop.') : ''),
        buttons: [tr('取消', 'Cancel'), tr('开启', 'Turn On')], cancelId: 0, defaultId: 0 })
      if (answer !== 1) return
    } else if (running && !await this.host.confirmChange()) return
    await writeRecord(this.pluginChannelPath, { test: on })
    session.setPluginTestChannel(on)
    this.host.log(`development plugins ${on ? 'on' : 'off'}`)
    this.host.changed()
    if (!running) return
    await this.host.stop()
    if (!this.host.quitting()) await this.useSession(false)
  }

  /** Writes the organization's business plugin switches into the running Profile's descriptor, for its next start. */
  private async keepPlugins(profile: string, plugins: CoworkIdentity['plugins']) {
    const path = descriptorPath(this.host.profileHome(profile))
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
