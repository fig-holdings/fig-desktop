import { discoverCheckouts, checkoutAt, checkoutContext } from './discovery.js'
import { checkoutReads, forCheckout } from './checkout-reads.js'
import { lstat, realpath } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { registerPageRoute } from '../shared/http.js'
import { fromDsh } from '../shared/dsh-plugin.js'
import { actionTarget, aheadBehind, pushDestination, readDiff, readRepository, repoContext, repoRoot } from './git.js'
import { commitInstruction } from './commit.js'
import { validationLedger } from './validation.js'
import { changedFiles, commitPreview, localPreflight, verifyCommit } from './commit-plan.js'
import { mergePulls, readPullsByUrl, sortPulls, verifyMerge } from './pulls.js'
import { readOutputs, SESSION_PULL_LIMIT } from './outputs.js'
import { fetchInstruction, fixInstruction, fixKinds, mergeInstruction, pullRequestInstruction, pushInstruction,
  isSha, parseMergeUrl, reviewByAgentInstruction, safeBranch } from './actions.js'
import { addWorktree, inspectTrees, parseWorktrees, preparePool, registryPath, treeIdentity, treeSource, updateRegistry, worktreeName } from './worktree.js'
import { dshHome } from '../shared/dsh-plugin.js'
import { autofixWatches } from './autofix.js'
import { deliverAutofix, homePath, openSessionIn, send as sendTo, withSession as inSession } from './session.js'
import { prefix, route } from './route.js'
import { githubFor } from './github.js'
import { failedCheck } from './ci.js'
import { extensionCall, targetRepo, unavailable, workbenchExtension } from './extension.js'
import { extensionInstruction, workbenchCoAuthor } from './extension-instructions.js'

export { homePath, route, changedFiles }

// The 研发工作台's Host half: per Session, repository facts, the changed files of one scope, and the user's pull
// requests, plus the few writes the card makes itself (worktree add/remove, deleting a merged worktree's branch, and
// a review the user confirmed); everything else is an instruction to the Session's Agent. git runs under the
// Session's working directory and sandbox policy; gh runs on the host.

export const name = 'fig-development-workbench'
/** A pull request list is reused this long unless the user presses 刷新; focus and turn ends do not hit GitHub each time. */
const PULLS_FRESH_MS = 60_000
/** While checks run the page asks for those pull requests only; the whole list is re-read at least this often. */
const PULLS_FULL_MS = 120_000

export function apply(ctx, config) {
  /** key → the request in flight, so repeated refreshes share one run. */
  const running = new Map()
  const once = (key, start) => {
    const existing = running.get(key)
    if (existing) return existing
    const started = start().finally(() => { if (running.get(key) === started) running.delete(key) })
    running.set(key, started)
    return started
  }
  /** key → which action holds it. One action per Session at a time: a different one is refused, the same one shares the run. */
  const holders = new Map()
  const exclusive = (key, action, start) => {
    if (running.has(key) && holders.get(key) !== action) return Promise.resolve({ refused: 'running' })
    holders.set(key, action)
    return once(key, start)
  }
  /** Session id → { at, value }: its pull request lists and when they were last read in full. */
  const pullCache = new Map()
  const siblings = checkoutReads(), histories = new Map()
  const confirmations = new Map(), comparisons = new Map(), reviewResults = new Map()
  // One token per action and target: re-reading the list (each refresh, owns(), listed()) must not mint new ones
  // and push an open confirmation's token out of the bounded map.
  const tokenFor = new Map()
  const previews = new Map(), receipts = new Map()
  const validations = validationLedger(ctx)
  const windows = new Map()
  // Serialize removal with Host directory publication, including changes from other Sessions.
  let removal, moving = 0
  ctx.on?.('working-directory/access', async ({ signal }, next) => {
    while (removal) await removal
    signal.throwIfAborted()
    moving++
    try { return await next() } finally { moving-- }
  })
  ctx.on?.('workspace/session-unarchiving', async () => { while (removal) await removal })
  const extension = workbenchExtension(ctx, config, () => { pullCache.clear(); siblings.clear(); confirmations.clear(); tokenFor.clear(); comparisons.clear(); autofix.dispose() })
  /** @param {string} sessionId @param {(tools: { git: any, services: any, directory: string, agent: any }) => Promise<any>} read */
  const withSession = (sessionId, read) => inSession(ctx, sessionId, read)
  const send = (sessionId, text, /** @type {(() => boolean | Promise<boolean>) | undefined} */ allowed = undefined) => sendTo(ctx, sessionId, text, allowed)
  const binding = (sessionId, services, snapshot = extension.snapshot(), /** @type {{ memo?: boolean } | undefined} */ options = undefined) => githubFor(snapshot, sessionId, services, options)
  const freshPull = (sessionId, git, services, url, snapshot = extension.snapshot()) => pullContext(git, services, url, binding(sessionId, services, snapshot))
  async function confirmCowork(action, target, snapshot) {
    if (!config?.nativeCoworkConfirmation) return true
    const team = ctx.get('shellCapabilities')?.coworkTeam
    return !snapshot.signal.aborted && await team?.confirmAction?.({ action, target }).catch(() => false) === true && !snapshot.signal.aborted
  }
  const autofix = autofixWatches({ ctx, running, withSession, pullContext: (git, services, url, sessionId) => freshPull(sessionId, git, services, url),
    deliver: (sessionId, text, allowed, admit) => deliverAutofix(ctx, sessionId, text, allowed, admit),
    externalInstruction: (agent, pull, kind, chinese) => extensionPrompt(extension.snapshot(), agent, 'fix', { url: pull.url, head: pull.head, kind }, chinese) })
  ctx.effect(() => extension.dispose)
  ctx.effect(() => () => { autofix.dispose(); for (const window of windows.values()) window.abort(); windows.clear() })
  ctx.on?.('workspace/session-archived', ({ sessionId }) => autofix.archive(sessionId))
  ctx.provide('figDevelopment', extension.service)

  // Do not build instructions for a name supplied by the page. Match the exact admitted definition of a signed extension tool.
  async function extensionPrompt(snapshot, agent, action, target, chinese, data) {
    const definition = snapshot.extension?.tools?.[action]
    const tools = ctx.get('tools')
    if (!definition || !/^[a-zA-Z][\w-]{0,79}$/.test(definition.name ?? '') || !tools || !agent || snapshot.signal.aborted) return undefined
    // DSH 0.3 removed tools.resolve(): the entries the Agent's next step would declare are ToolStep.capture's.
    const { ToolStep } = await fromDsh('@deepseek-ai/dsh-tools/pipeline')
    let declared = false
    try { declared = ToolStep.capture(tools, agent).declares(definition) } catch { return undefined }
    if (!declared || snapshot.signal.aborted) return undefined
    return extensionInstruction({ action, tool: definition.name, target, chinese, data })
  }

  function remember(map, value) {
    while (map.size >= 256) map.delete(map.keys().next().value)
    const id = randomUUID()
    map.set(id, { ...value, expires: Date.now() + 15 * 60_000 })
    return id
  }
  function decorateAction(action, target) {
    if (!action) return undefined
    const key = JSON.stringify([target, action.id, action.version, action.label])
    const known = tokenFor.get(key), entry = known && confirmations.get(known)
    if (entry && !entry.result && entry.expires - Date.now() > 60_000) return { ...action, token: known }
    const token = remember(confirmations, { ...target, action })
    while (tokenFor.size >= 256) tokenFor.delete(tokenFor.keys().next().value)
    tokenFor.set(key, token)
    return { ...action, token }
  }

  async function mayUsePull(snapshot, sessionId, git, services, original, action) {
    if (snapshot.signal.aborted) return false
    const current = await freshPull(sessionId, git, services, original.url, snapshot)
    if (current.refused || current.pull.head !== original.head || current.pull.source !== original.source || current.pull.branch !== original.branch ||
      current.pull.base !== original.base || current.pull.headRepository !== original.headRepository || current.pull.pushHash !== original.pushHash) return false
    if (action === 'fix' && (!current.pull.open || !current.pull.current || !current.aligned)) return false
    if (action === 'merge' && !current.pull.open) return false
    if (current.pull.source !== 'extension') return true
    return !snapshot.signal.aborted && current.pull.policy?.allowed.includes(action) === true
  }
  const handlers = {
    status: (sessionId, target, selection) => once(JSON.stringify(['status', sessionId, target, selection]), async () => {
      const status = await readStatus(ctx, sessionId, target, () => handlers.outputs(sessionId), selection)
      const receipt = receipts.get(sessionId)
      let commitResult
      if (receipt && receipt.root === status.repository?.root && receipt.branch === status.repository?.branch && !target) {
        if (!receipt.result && Date.now() - receipt.at < 30 * 60_000) {
          const result = await withSession(sessionId, ({ git }) => verifyCommit(git, receipt)).catch(() => ({ state: 'unknown' }))
          if (result.state !== 'unchanged') receipt.result = result
        }
        if (!receipt.result?.head || receipt.result.head === status.repository.head) {
          commitResult = receipt.result ?? { state: Date.now() - receipt.at < 30 * 60_000 ? 'sent' : 'unknown' }
        }
      }
      const checks = status.repository && !status.candidates && !target ? await validations(sessionId, status.repository.root, withSession) : []
      const batch = status.candidates && !target ? randomUUID() : undefined
      if (batch) siblings.begin(batch, sessionId, extension.snapshot().epoch)
      return { ...status, batch, checks, commitResult, githubSource: extension.snapshot().mode }
    }),
    'extension-state': () => { const { epoch, mode } = extension.snapshot(); return { epoch, mode } },
    outputs: sessionId => once('outputs:' + sessionId, () => readOutputs(ctx.get('sessionController'), sessionId, AbortSignal.timeout(30_000), histories)),
    'checkout-pulls': (sessionId, target, batch) => withSession(sessionId, async ({ git, directory, services }) => {
      const checkout = await checkoutAt(directory, target, git)
      if (!checkout) return { problem: 'not-repository' }
      const context = await repoContext(checkout.git, { root: checkout.root, branch: true, origin: true, head: true })
      if (!context?.remote) return { problem: 'no-remote' }
      const { branch, remote } = context
      const snapshot = extension.snapshot(), github = binding(sessionId, services, snapshot, { memo: true }), repo = await github.findRepo(remote)
      const signal = AbortSignal.any([snapshot.signal, AbortSignal.timeout(30_000)])
      if (!repo) return snapshot.mode === 'local' ? { problem: 'not-github' } : unavailable()
      const source = github.project ? 'gitlab' : await github.source(repo)
      if (!source || signal.aborted) return unavailable()
      const shared = (kind, load) => siblings.read(batch, sessionId, snapshot.epoch, JSON.stringify([source, repo, kind]), load)
      const list = await shared('list', () => github.list(checkout.root, null, repo, signal))
      if (!list.pulls || signal.aborted) return list.problem ? list : unavailable()
      // Only resolve history for this repository. This read never enters the action cache.
      const [history, policy, requested] = await Promise.all([handlers.outputs(sessionId).catch(() => ({ pullUrls: [] })),
        github.sessionPolicy(repo, branch, context.head),
        shared('requests', () => github.project ? github.project.requests() : github.requests(checkout.root, repo, signal)).catch(() => ({ problem: 'failed' }))])
      const urls = [...new Set([...(policy?.linkedPulls ?? []), ...history.pullUrls])]
        .filter(url => repo && targetRepo(url) === repo).slice(0, SESSION_PULL_LIMIT)
      const missing = urls.filter(url => !list.pulls.some(row => row.url === url))
      const extra = missing.length ? await shared(missing, () => github.byUrl(checkout.root, null, repo, missing, signal)) : undefined
      if (signal.aborted) return unavailable()
      const rows = forCheckout([...list.pulls, ...(extra?.fresh ?? [])], repo, branch)
      return { root: checkout.root, branch, head: context.head, repo, project: github.project?.project, epoch: snapshot.epoch,
        requests: requested.requests ?? [], requestsUnavailable: Boolean(requested.problem),
        session: rows.filter(p => p.current || urls.includes(p.url)), pulls: rows.filter(p => !p.current && !urls.includes(p.url)) }
    }),
    openCheckout: (sessionId, target, root) => exclusive('act:' + sessionId, 'openCheckout:' + root, () => withSession(sessionId, async ({ git, directory }) => {
      if (await repoRoot(git, { strict: true })) return { refused: 'changed' }
      const { candidates } = await discoverCheckouts(directory, git)
      if (!candidates.some(candidate => candidate.path === target)) return { refused: 'changed' }
      const checkout = await checkoutAt(directory, target, git)
      if (!checkout || checkout.root !== root) return { refused: 'changed' }
      return openSessionIn(ctx, sessionId, checkout.root)
    })),
    diff: (sessionId, scope, target, options) => once(JSON.stringify(['diff', sessionId, scope, target, options]), () => withSession(sessionId, async ({ git, directory }) => {
      const checkout = target ? await checkoutAt(directory, target, git) : { git }
      if (!checkout) return { repository: false, scope, files: [] }
      const diff = await readDiff(checkout.git, scope, options)
      if (!('manifest' in diff) || !diff.manifest) return diff
      const { files, partial } = await markTouched(sessionId, diff.root, diff.files, 'oldPath')
      return { ...diff, historyPartial: partial, files }
    })),
    /**
     * 关联 PR: this Session's pull requests (links in its `gh pr …` results, and its branch's), from any repository and
     * in any state, then the user's other open ones in this repository. `checks`: re-read only these addresses.
     */
    pulls: (sessionId, force, checks) => {
      const snapshot = extension.snapshot()
      return once(`pulls:${snapshot.epoch}:${sessionId}:${force ? 'full' : ''}:${checks.join(' ')}`, () => withSession(sessionId, async ({ git, services }) => autofix.withAutofix(sessionId, await (async () => {
      const root = await repoRoot(git)
      if (root === null) return { problem: 'not-repository' }
      const github = binding(sessionId, services, snapshot, { memo: true })
      const { branch, remote, head } = /** @type {any} */ (await repoContext(git, { root, branch: true, origin: true, head: true }))
      const repo = await github.findRepo(remote)
      const signal = AbortSignal.any([snapshot.signal, AbortSignal.timeout(60_000)])
      if (github.project) {
        const project = github.project
        const [list, requested] = await Promise.all([project.list(branch), project.requests()])
        if (!list.pulls || snapshot.signal.aborted) return unavailable()
        const current = list.pulls.filter(p => p.current && p.open).slice(0, SESSION_PULL_LIMIT)
        const session = await Promise.all(current.map(async p => {
          const review = await project.reviews(p.url)
          return { ...p, review: review?.problem ? undefined : review, reviewUnavailable: Boolean(review?.problem) }
        }))
        if (snapshot.signal.aborted) return unavailable()
        return { root, session: sortPulls([...session, ...list.pulls.filter(p => !p.open && p.current)]), pulls: sortPulls(list.pulls.filter(p => !p.current)), requests: requested.requests ?? [],
          requestsUnavailable: Boolean(requested.problem), project: project.project, branch, head, epoch: snapshot.epoch, readAt: Date.now() }
      }
      if (!repo && snapshot.mode !== 'local') return { ...unavailable(), extensionUnavailable: true }
      const stored = pullCache.get(sessionId)
      const cached = stored?.root === root && stored?.branch === branch && stored?.repo === repo && stored?.head === head ? stored : undefined
      if (!force && !checks.length && cached && Date.now() - cached.at < PULLS_FRESH_MS) return cached.value
      // Checks running: re-read just those pull requests into the cached lists; the lists keep their full-read time.
      if (snapshot.mode === 'local' && checks.length && cached?.value?.pulls && Date.now() - cached.at < PULLS_FULL_MS) {
        const update = await github.byUrl(root, branch, repo, checks, signal)
        if (update.problem || update.missing?.length || !update.fresh || checks.some(url => !update.fresh.some(row => row.url === url))) {
          pullCache.delete(sessionId)
          return { problem: update.problem ?? 'failed', clear: true }
        }
        const closed = update.fresh.filter(pull => !pull.open).map(pull => pull.url)
        // A checks poll does not re-read reviews: each re-read row keeps the review it had.
        const fresh = update.fresh.map(pull => ({ ...pull, review: cached.value.session.find(row => row.url === pull.url && row.head === pull.head)?.review }))
        const value = { ...cached.value, session: mergePulls(cached.value.session, fresh), pulls: mergePulls(cached.value.pulls, update.fresh, closed) }
        pullCache.set(sessionId, { at: cached.at, root, branch, repo, head, value })
        return value
      }
      const [list, history, policy] = await Promise.all([github.list(root, branch, repo, signal),
        handlers.outputs(sessionId).catch(() => ({ pullUrls: [] })), github.sessionPolicy(repo, branch, head)])
      if (list.problem) return snapshot.mode === 'local' ? list : { ...unavailable(), extensionUnavailable: true }
      if (snapshot.signal.aborted) return unavailable()
      const rows = list.pulls ?? []
      const listed = new Map(rows.map(pull => [pull.url, pull]))
      const wanted = [...new Set([...rows.filter(pull => pull.current).map(pull => pull.url), ...(policy?.linkedPulls ?? []), ...history.pullUrls])].slice(0, SESSION_PULL_LIMIT)
      const read = await github.byUrl(root, branch, repo, wanted.filter(url => !listed.has(url)), signal)
      if (read.problem) return read
      const byUrl = new Map([...rows, ...read.fresh].map(pull => [pull.url, pull]))
      const found = sortPulls(wanted.map(url => byUrl.get(url)).filter(Boolean))
      // Reviews of this Session's open pull requests, and pull requests waiting for the user's review, on full reads only.
      const [session, requests] = await Promise.all([
        Promise.all(found.map(async pull => {
          if (!pull.open) return pull
          const review = await github.reviews(root, pull.url, signal).catch(() => undefined)
          return { ...pull, review: review?.problem ? undefined : review, reviewUnavailable: !review || Boolean(review.problem) }
        })),
        github.requests(root, repo, signal).catch(() => ({ problem: 'failed' }))])
      if (snapshot.signal.aborted) return unavailable()
      const mine = new Set(session.map(pull => pull.url))
      const decorate = pull => pull.source !== 'extension' ? pull : { ...pull, linked: policy?.linkedPulls.includes(pull.url), policy: pull.policy && { ...pull.policy,
        actions: pull.policy.actions.map(action => decorateAction(action, { sessionId, root, repo: pull.repo, head: pull.head, url: pull.url, epoch: snapshot.epoch })) } }
      const value = { root, branch, head, repo, session: session.map(decorate), pulls: rows.filter(pull => !mine.has(pull.url)).map(decorate), requests: /** @type {any} */ (requests).requests ?? [],
        requestsUnavailable: Boolean(requests.problem), readAt: Date.now(),
        ...snapshot.mode !== 'local' ? { epoch: snapshot.epoch, sessionPolicy: policy && {
          ...policy, deliver: decorateAction(policy.deliver, { sessionId, root, repo, branch, head, epoch: snapshot.epoch }) } } : {} }
      if (snapshot.mode === 'local') pullCache.set(sessionId, { at: Date.now(), root, branch, head, repo, value })
      return value
      })())))
    },
    /** 修复 CI／解决冲突／处理评审意见: one of this Session's open pull requests, with the Session on its branch. */
    fix: (sessionId, payload) => exclusive('act:' + sessionId, 'fix', () => withSession(sessionId, async ({ git, services, agent }) => {
      if (!await owns(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot(), github = binding(sessionId, services, snapshot)
      const context = await freshPull(sessionId, git, services, payload.url, snapshot)
      if (context.refused) return context
      if (!context.pull.open || !(fixKinds(context.pull).includes(payload.kind) || (payload.kind === 'review' && payload.threads))) return { refused: 'changed' }
      if (payload.head !== context.pull.head || !context.aligned) return { refused: 'changed' }
      if (!context.pull.current) return { refused: 'off-branch' }
      let threads
      if (payload.kind === 'review' && payload.threads) {
        // The threads' text is read again here, from GitHub, never taken from the page.
        const review = await github.reviews(context.root, payload.url, AbortSignal.timeout(20_000))
        if (review.problem) return review
        threads = payload.threads === 'all' ? review.threads : review.threads.filter(thread => payload.threads.includes(thread.id))
        if (!threads.length) return { refused: 'changed' }
      }
      if (context.pull.source === 'extension') {
        if (!context.pull.policy?.allowed.includes('fix')) return { refused: 'not-authorized' }
        const failed = context.pull.checks.filter(check => check.id && failedCheck(check)).slice(0, 4)
        const logs = payload.kind === 'ci' ? await Promise.all(failed.map(async check => ({ check: check.id, log: await github.checkLog(context.pull, check.id) }))) : undefined
        const instruction = await extensionPrompt(snapshot, agent, 'fix', { url: payload.url, head: context.pull.head, kind: payload.kind }, payload.chinese, { threads, logs })
        return instruction ? send(sessionId, instruction, () => mayUsePull(snapshot, sessionId, git, services, context.pull, 'fix')) : { refused: 'not-authorized' }
      }
      return send(sessionId, fixInstruction({ pull: context.pull, kind: payload.kind, root: context.root, chinese: payload.chinese, threads }), () => mayUsePull(snapshot, sessionId, git, services, context.pull, 'fix'))
    })),
    /** The head to lock and the methods the repository allows, read when 合并… opens. Local repositories only: an extension's are merged on their platform. */
    mergeOptions: (sessionId, url) => withSession(sessionId, async ({ git, services }) => {
      if (!await owns(sessionId, url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      const context = await freshPull(sessionId, git, services, url, snapshot)
      if (context.refused) return context
      if (context.pull.source === 'extension') return { refused: 'not-authorized' }
      if (!safeBranch(context.pull.branch) || !safeBranch(context.pull.base) || !await verifyMerge(services, context.root, context.pull, snapshot.signal)) return { refused: 'check-platform' }
      const allowed = await binding(sessionId, services, snapshot).mergeMethods(context.root, context.pull.repo, AbortSignal.any([snapshot.signal, AbortSignal.timeout(20_000)]))
      if (snapshot.signal.aborted) return unavailable()
      if (allowed.problem) return allowed
      const { head, branch, base } = context.pull
      if (!allowed.methods?.length) return { refused: 'check-platform' }
      return { head, branch, base, methods: allowed.methods, canDelete: context.sameRepo && Boolean(context.pull.pushHash) }
    }),
    /** 合并…: at exactly the head the dialog showed, by a method the repository allows. */
    merge: (sessionId, payload) => exclusive('act:' + sessionId, 'merge', () => withSession(sessionId, async ({ git, services }) => {
      if (!await owns(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      const context = await freshPull(sessionId, git, services, payload.url, snapshot)
      if (context.refused) return context
      if (context.pull.source === 'extension') return { refused: 'not-authorized' }
      if (context.pull.head !== payload.head || context.pull.branch !== payload.branch || context.pull.base !== payload.base) return { refused: 'changed' }
      const allowed = await binding(sessionId, services, snapshot).mergeMethods(context.root, context.pull.repo, AbortSignal.timeout(20_000))
      if (allowed.problem) return allowed
      if (!allowed.methods.includes(payload.method)) return { refused: 'changed' }
      if (!safeBranch(context.pull.branch) || !safeBranch(context.pull.base) || payload.deleteBranch && (!context.sameRepo || !context.pull.pushHash)) return { refused: 'branch-name' }
      if (!await verifyMerge(services, context.root, context.pull, snapshot.signal)) return { refused: 'check-platform' }
      return send(sessionId, mergeInstruction({ pull: context.pull, root: context.root, method: payload.method, head: payload.head, deleteBranch: payload.deleteBranch, chinese: payload.chinese }),
        () => mayUsePull(snapshot, sessionId, git, services, context.pull, 'merge'))
    })),
    /** 工作树: the repository's worktrees, which the Session is in, and which Fig may remove. */
    worktrees: sessionId => withSession(sessionId, ({ git }) => inspectTrees(ctx, sessionId, git, registryPath(dshHome()), homePath)),
    /** 在新工作树中开新会话…: a new branch from HEAD or the comparison base, in the pool, with a new Session in it. */
    createWorktree: (sessionId, payload) => exclusive('worktree:' + sessionId, 'createWorktree', () => withSession(sessionId, async ({ git }) => {
      const state = await treeSource(git)
      if (!state) return { refused: 'detached' }
      if (!safeBranch(payload.branch)) return { refused: 'branch-name' }
      if ((await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + payload.branch], [0, 1, 128])).exitCode === 0) return { refused: 'exists' }
      if (state.token !== payload.token) return { refused: 'changed' }
      const from = payload.from === 'base' ? state.baseHead : state.head
      if (!from) return { refused: 'base' }
      return makeWorktree(sessionId, git, state.root, { branch: payload.branch, from }, payload.message || undefined)
    })),
    /** 在工作树中处理: this Session's pull request on its own branch, in a new worktree and Session, its fix as the first message. */
    pullWorktree: (sessionId, payload) => exclusive('worktree:' + sessionId, 'pullWorktree', () => withSession(sessionId, async ({ git, services }) => {
      if (!await owns(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      const context = await freshPull(sessionId, git, services, payload.url, snapshot)
      if (context.refused) return context
      const pull = context.pull
      if (!pull.open) return { refused: 'changed' }
      if (pull.source === 'extension' && !pull.policy?.allowed.includes('pull-worktree')) return { refused: 'not-authorized' }
      if (pull.current) return { refused: 'on-branch' }
      if (!isSha(pull.head) || payload.head !== pull.head || payload.branch !== pull.branch || (payload.fix && !pull.pushHash)) return { refused: 'changed' }
      if (!context.sameRepo) return { refused: 'other-repo' }
      if (!safeBranch(pull.branch)) return { refused: 'branch-name' }
      const taken = parseWorktrees((await git(['worktree', 'list', '--porcelain', '-z'])).stdout).find(entry => entry.branch === pull.branch)
      if (taken) return { refused: 'checked-out', path: homePath(taken.path) }
      const local = (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + pull.branch], [0, 1, 128])).stdout.trim()
      const tracked = (await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + pull.branch], [0, 1, 128])).stdout.trim()
      if (!local && !tracked) return { refused: 'not-fetched' }
      if ((local || tracked) !== pull.head) return { refused: 'changed' }
      // The new Session starts without a message until it receives its own authorization from the extension.
      const kind = payload.fix && pull.source !== 'extension' ? fixKinds(pull)[0] : undefined
      const opened = await makeWorktree(sessionId, git, context.root, local ? { branch: pull.branch, existing: true } : { branch: pull.branch, track: 'origin/' + pull.branch },
        path => kind ? fixInstruction({ pull, kind, root: path, chinese: payload.chinese }) : undefined, pull.head)
      const child = 'sessionId' in opened ? opened.sessionId : undefined
      if (child && pull.source === 'extension' && payload.fix && fixKinds(pull)[0]) {
        await withSession(child, async ({ git: childGit, services: childServices, agent }) => {
          if (!await mayUsePull(snapshot, child, childGit, childServices, pull, 'fix')) return
          const instruction = await extensionPrompt(snapshot, agent, 'fix', { url: pull.url, head: pull.head, kind: fixKinds(pull)[0] }, payload.chinese)
          if (instruction) await send(child, instruction, () => mayUsePull(snapshot, child, childGit, childServices, pull, 'fix'))
        })
      }
      return opened
    })),
    /** 获取分支: asks this Session's Agent to fetch a pull request's branch first. */
    fetchBranch: (sessionId, payload) => exclusive('act:' + sessionId, 'fetchBranch', () => withSession(sessionId, async ({ git, services }) => {
      if (!await owns(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      const context = await freshPull(sessionId, git, services, payload.url, snapshot)
      if (context.refused) return context
      if (context.pull.source === 'extension' && !context.pull.policy?.allowed.includes('fetch-branch')) return { refused: 'not-authorized' }
      if (payload.head !== context.pull.head || payload.branch !== context.pull.branch) return { refused: 'changed' }
      if (!context.sameRepo || !safeBranch(context.pull.branch)) return { refused: 'branch-name' }
      return send(sessionId, fetchInstruction({ root: context.root, branch: context.pull.branch, url: payload.url, chinese: payload.chinese }),
        () => mayUsePull(snapshot, sessionId, git, services, context.pull, 'fetch-branch'))
    })),
    /** 移除…: a worktree Fig created, clean, not this or another open Session's; never --force. */
    removeWorktree: (sessionId, payload) => exclusive('worktree:' + sessionId, 'remove:' + payload.path, () => withSession(sessionId, async ({ git }) => {
      if (moving || removal) return { refused: 'running' }
      const barrier = Promise.withResolvers()
      removal = barrier.promise
      try {
        const file = registryPath(dshHome())
        const listed = await inspectTrees(ctx, sessionId, git, file, homePath)
        const entry = listed.worktrees.find(each => each.path === payload.path)
        if (!entry) return { refused: 'changed' }
        if (!entry.removable.ok) return { refused: 'worktree-' + entry.removable.reason }
        if (!entry.token || entry.token !== payload.token || (payload.deleteBranch && !entry.merged)) return { refused: 'changed' }
        await git(['worktree', 'remove', '--', entry.path])
        let branchDeleted = false
        if (payload.deleteBranch && entry.merged && safeBranch(entry.branch) &&
          (await git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + entry.branch], [0, 1])).stdout.trim() === entry.head)
          branchDeleted = (await git(['branch', '-d', entry.branch], [0, 1])).exitCode === 0
        await updateRegistry(file, worktrees => worktrees.filter(each => each.path !== entry.path))
        return { removed: true, branchDeleted }
      } finally { removal = undefined; barrier.resolve(undefined) }
    })),
    /** A pull request's diff for reviewing it in Fig: one this Session lists (its own, the user's other ones, or a review request). */
    pullDiff: (sessionId, url, projectId) => withSession(sessionId, async ({ git, services }) => {
      const snapshot = extension.snapshot()
      if (!await listed(sessionId, url, projectId) || snapshot.signal.aborted) return { refused: 'unknown-pull' }
      if (parseMergeUrl(url)) {
        const github = binding(sessionId, services, snapshot)
        const context = await repoContext(git, { origin: true })
        await github.findRepo(context?.remote)
        return github.project ? github.project.diff(url, projectId) : unavailable()
      }
      const result = await binding(sessionId, services, snapshot).diff(await repoRoot(git) ?? process.cwd(), url, AbortSignal.any([snapshot.signal, AbortSignal.timeout(30_000)]))
      return snapshot.signal.aborted ? unavailable() : result
    }),
    /** 提交评审: the user's own review, pinned to the head the diff was read at. The Host's one write to GitHub. */
    submitReview: (sessionId, payload, { chinese = true } = {}) => {
      const key = createHash('sha256').update(JSON.stringify([sessionId, payload])).digest('hex')
      return once(`review:${key}`, () => withSession(sessionId, async ({ git, services }) => {
      if (!await listed(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      const context = await freshPull(sessionId, git, services, payload.url, snapshot)
      if (context.refused) return context
      if (!context.pull.open) return { refused: 'changed' }
      if (context.pull.head !== payload.head) return { refused: 'changed' }
      if (context.pull.source === 'extension' && !context.pull.policy?.allowed.includes('submit-review')) return { refused: 'not-authorized' }
      if (context.pull.source === 'extension' && reviewResults.has(key)) return reviewResults.get(key)
      if (context.pull.source === 'extension' && config?.nativeCoworkConfirmation) {
        // The dialog names the decision the extension receives (and how many line comments go with it), not only the pull request.
        if (!await confirmCowork('review', reviewTarget(payload, chinese), snapshot)) return { refused: 'not-authorized' }
        if (!await mayUsePull(snapshot, sessionId, git, services, context.pull, 'submit-review')) return { refused: 'changed' }
      }
      const result = await binding(sessionId, services, snapshot).submit(context.root,
        context.pull.source === 'extension' ? { ...payload, idempotencyKey: key } : payload, AbortSignal.any([snapshot.signal, AbortSignal.timeout(30_000)]))
      if (context.pull.source === 'extension' && result?.submitted) {
        if (reviewResults.size >= 256) reviewResults.delete(reviewResults.keys().next().value)
        reviewResults.set(key, result)
      }
      return result
      }))
    },
    /** 让 Agent 先审一遍: the Agent reads the pull request and reports in the conversation only. */
    agentReview: (sessionId, payload) => exclusive('act:' + sessionId, 'agentReview', () => withSession(sessionId, async ({ git, services, agent }) => {
      if (!await listed(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      if (snapshot.mode !== 'local') {
        const context = await freshPull(sessionId, git, services, payload.url, snapshot)
        if (context.refused) return context
        if (context.pull.source === 'extension') {
          if (!context.pull.policy?.allowed.includes('agent-review')) return { refused: 'not-authorized' }
          const instruction = await extensionPrompt(snapshot, agent, 'agent-review', { url: payload.url, head: context.pull.head }, payload.chinese)
          return instruction ? send(sessionId, instruction, () => mayUsePull(snapshot, sessionId, git, services, context.pull, 'agent-review')) : { refused: 'not-authorized' }
        }
      }
      return send(sessionId, reviewByAgentInstruction({ url: payload.url, chinese: payload.chinese }), () => !snapshot.signal.aborted)
    })),
    /** 自动修复 on or off for one of this Session's pull requests. */
    autofix: async (sessionId, payload) => {
      if (!payload.on) { autofix.stop(payload.url, sessionId); return { autofix: { on: false } } }
      if (!await owns(sessionId, payload.url)) return { refused: 'unknown-pull' }
      const snapshot = extension.snapshot()
      if (snapshot.mode !== 'local') {
        const context = await withSession(sessionId, async ({ git, services }) => freshPull(sessionId, git, services, payload.url, snapshot))
        if (context?.refused || !context?.pull || context.pull.source === 'extension' && !context.pull.policy?.allowed.includes('autofix') ||
          snapshot.signal.aborted) return { refused: 'not-authorized' }
      }
      const window = windows.get(payload.window)
      if (!window || window.signal.aborted || ctx.get('workspaceRegistry')?.archivedSessionIds.includes(sessionId)) return { refused: 'changed' }
      autofix.start(sessionId, payload.url, payload.chinese, window.signal)
      return { autofix: { on: true } }
    },
    preflight: (sessionId, selection) => withSession(sessionId, ({ git }) => localPreflight(git, selection.ref, selection.root)),
    commitFiles: sessionId => withSession(sessionId, async ({ git }) => {
      const list = await changedFiles(git)
      if (!list.root) return list
      return { ...list, files: (await markTouched(sessionId, list.root, list.files, 'from')).files }
    }),
    commitPreview: (sessionId, request) => withSession(sessionId, async ({ git }) => {
      const preview = await commitPreview(git, request)
      if (!preview.plan) return preview
      return { token: remember(previews, { sessionId, request, proof: preview.proof }), text: preview.text,
        partial: preview.partial, count: preview.picked.length }
    }),
    commit: (sessionId, payload) => exclusive('act:' + sessionId, 'commit:' + payload.token, () => withSession(sessionId, async ({ git }) => {
      const intent = previews.get(payload.token)
      if (!intent || intent.sessionId !== sessionId || intent.expires < Date.now()) return { refused: 'changed' }
      previews.delete(payload.token)
      const preview = await commitPreview(git, intent.request)
      if (!preview.plan || intent.proof !== preview.proof || (preview.partial && !payload.whole)) return { refused: 'changed' }
      const { picked, plan } = preview
      const text = commitInstruction(picked, { ...plan, chinese: payload.chinese,
        coAuthor: extension.snapshot().mode === 'local' ? undefined : workbenchCoAuthor })
      const sent = await send(sessionId, text)
      if (sent.sent) {
        if (receipts.size >= 256) receipts.delete(receipts.keys().next().value)
        receipts.set(sessionId, { root: plan.root, branch: plan.branch, head: plan.head, signature: plan.signature, at: Date.now() })
      }
      return sent.sent ? { sent: picked.length } : sent
    })),
    /** 推送: the Session's branch, at the head the card showed. */
    push: (sessionId, payload) => exclusive('act:' + sessionId, 'push', () => withSession(sessionId, async ({ git, services }) => {
      const state = await branchState(git)
      if (state.refused) return state
      if (state.upstream && state.ahead === 0) return { refused: 'nothing' }
      const snapshot = extension.snapshot()
      const github = binding(sessionId, services, snapshot)
      const repo = await github.findRepo(state.remote)
      if (github.project || !await github.source(repo)) return { refused: 'not-authorized' }
      if (!confirmedBranch(state, payload)) return { refused: 'changed' }
      return send(sessionId, pushInstruction({ ...state, chinese: payload.chinese }), async () => {
        const source = await github.source(repo)
        const current = await branchState(git)
        return !snapshot.signal.aborted && confirmedBranch(current, payload) &&
          await github.findRepo(current.remote) === repo && (source === 'local' || source === 'extension' && (await github.sessionPolicy(repo, state.branch, state.head))?.allowPush === true)
      })
    })),
    /** 创建 PR…: from the Session's branch into `base`, a branch the origin remote has as recorded locally. */
    createPull: (sessionId, payload) => exclusive('act:' + sessionId, 'createPull', () => withSession(sessionId, async ({ git, services, agent }) => {
      const state = await branchState(git)
      if (state.refused) return state
      if (state.head !== payload.head) return { refused: 'changed' }
      const snapshot = extension.snapshot(), github = binding(sessionId, services, snapshot)
      const repo = await github.findRepo(state.remote), source = await github.source(repo)
      if (!repo || !source || snapshot.signal.aborted) return { refused: 'not-authorized' }
      if (!confirmedBranch(state, payload)) return { refused: 'changed' }
      if (!safeBranch(payload.base) || payload.base === state.branch) return { refused: 'base' }
      const known = await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/' + payload.base], [0, 1, 128])
      if (payload.repo !== undefined && (source !== 'extension' || payload.repo !== repo || payload.branch !== state.branch)) return { refused: 'changed' }
      if (known.exitCode !== 0 && !(source === 'extension' && payload.targetBranch === payload.base)) return { refused: 'base' }
      const pushed = state.upstream === 'origin/' + state.branch && state.ahead === 0 && state.behind === 0
      if (source === 'extension') {
        const allowed = async () => {
          const current = await branchState(git)
          if (!confirmedBranch(current, payload) || current.root !== state.root || current.branch !== state.branch || current.head !== state.head ||
              current.upstream !== state.upstream || current.ahead !== state.ahead || await github.findRepo(current.remote) !== repo)
            return false
          const policy = await github.sessionPolicy(repo, state.branch, state.head)
          return !snapshot.signal.aborted && policy?.source === 'extension' && policy.allowCreatePull === true && !policy.deliver &&
            payload.repo === repo && payload.branch === state.branch && (pushed || policy.allowPush) && policy.targetBranch === payload.targetBranch &&
            (!policy.targetBranch || policy.targetBranch === payload.base)
        }
        if (!await allowed()) return { refused: 'not-authorized' }
        const instruction = await extensionPrompt(snapshot, agent, 'create-pull', { repo, branch: state.branch, base: payload.base, head: state.head, draft: payload.draft, pushed }, payload.chinese)
        return instruction ? send(sessionId, instruction, allowed) : { refused: 'not-authorized' }
      }
      return send(sessionId, pullRequestInstruction({ ...state, repo, base: payload.base, draft: payload.draft, pushed, chinese: payload.chinese }),
        async () => confirmedBranch(await branchState(git), payload) && !snapshot.signal.aborted && await github.source(repo) === 'local')
    })),
    runAction: (sessionId, token) => exclusive(`act:${sessionId}`, `runAction:${token}`, () => withSession(sessionId, async ({ git, services }) => {
      const intent = confirmations.get(token), snapshot = extension.snapshot(), github = binding(sessionId, services, snapshot)
      if (!intent || intent.sessionId !== sessionId || intent.expires < Date.now() || intent.epoch !== snapshot.epoch) return { refused: 'changed' }
      const state = await branchState(git)
      if (state.refused || state.root !== intent.root) return { refused: 'changed' }
      // The action as the extension describes it now, for the pull request or the Session's branch the token names.
      const describe = async current => {
        if (intent.url) {
          const context = await freshPull(sessionId, git, services, intent.url, snapshot)
          if (context.refused || context.pull.source !== 'extension' || context.pull.repo !== intent.repo || context.pull.head !== intent.head) return undefined
          return context.pull.policy?.actions.find(action => action.id === intent.action.id)
        }
        if (current.branch !== intent.branch || current.head !== intent.head || await github.findRepo(current.remote) !== intent.repo) return undefined
        return (await github.sessionPolicy(intent.repo, intent.branch, intent.head))?.deliver
      }
      const same = (a, b) => Boolean(a) && a.id === b.id && a.version === b.version && a.label === b.label
      const descriptor = await describe(state)
      if (!same(descriptor, intent.action)) return { refused: 'changed' }
      if (intent.result) return intent.result
      if (config?.nativeCoworkConfirmation) {
        if (!await confirmCowork(intent.url ? 'approve' : 'deliver', intent.url ?? intent.repo, snapshot)) return { refused: 'not-authorized' }
        const current = await branchState(git)
        if (current.refused || current.root !== intent.root || snapshot.signal.aborted) return { refused: 'changed' }
        if (!same(await describe(current), descriptor)) return { refused: 'changed' }
      }
      const result = await extensionCall(snapshot, snapshot.extension, 'runAction', [{ sessionId, repo: intent.repo, branch: intent.branch, head: intent.head,
        url: intent.url, action: descriptor.id, version: descriptor.version, idempotencyKey: token }], { maxBytes: 4096, ms: 30_000 })
      if (result?.completed !== true) return unavailable()
      return intent.result = { completed: true }
    })),
    openComparison: (sessionId, grant) => withSession(sessionId, async ({ git, services }) => {
      const snapshot = extension.snapshot(), root = await repoRoot(git)
      if (!root) return unavailable()
      const comparison = await binding(sessionId, services, snapshot).compare(grant, undefined)
      if (!comparison.repo || snapshot.signal.aborted) return unavailable()
      return { handle: remember(comparisons, { sessionId, root, grant, epoch: snapshot.epoch, expected: {
        repo: comparison.repo, round: comparison.round, base: comparison.base, head: comparison.head } }) }
    }),
    comparison: (sessionId, handle) => withSession(sessionId, async ({ git, services }) => {
      const intent = comparisons.get(handle), snapshot = extension.snapshot()
      if (!intent || intent.sessionId !== sessionId || intent.epoch !== snapshot.epoch || intent.expires < Date.now() || await repoRoot(git) !== intent.root) return unavailable()
      const result = await binding(sessionId, services, snapshot).compare(intent.grant, intent.expected)
      return snapshot.signal.aborted ? unavailable() : result
    })
  }
  /** Whether `url` is one of this Session's pull requests (read now when the card has not loaded them yet). */
  async function owns(sessionId, url) {
    // Through the handler, so a list cached for the Session's previous folder is never used.
    const session = (await handlers.pulls(sessionId, false, []))?.session
    return Boolean(session?.some(pull => pull.url === url))
  }

  /** Whether `url` is any pull request this Session's card lists: its own, the user's other ones, or a review request. */
  /** `touched`: the Session wrote the file (either path of a rename), per its tool results. A filter, never a grant. */
  async function markTouched(sessionId, root, files, previous) {
    const history = await handlers.outputs(sessionId).catch(() => undefined)
    const writes = new Set(history?.writes)
    return { partial: !history || history.truncated, files: files.map(file => ({ ...file,
      touched: [file.path, file[previous]].some(path => path && writes.has(resolve(root, path))) })) }
  }

  async function listed(sessionId, url, projectId = undefined) {
    const value = await handlers.pulls(sessionId, false, [])
    return [...(value?.session ?? []), ...(value?.pulls ?? []), ...(value?.requests ?? [])].some(pull => pull.url === url && pull.projectId === projectId)
  }

  /**
   * Creates a worktree in the pool of `root`, records it, and opens a new Session in it (same Workspace, preset and
   * model as the source Session), with an optional first message (a string, or made from the worktree's path).
   * @param {string} sessionId @param {any} git @param {string} root
   * @param {{ branch: string, from?: string, existing?: boolean, track?: string }} spec
   * @param {string | ((path: string) => string | undefined) | undefined} message
   */
  async function makeWorktree(sessionId, git, root, spec, message, expectedHead = '') {
    let pool
    try { pool = await preparePool(root) } catch (error) { if (/** @type {any} */ (error)?.refused) return { refused: 'pool' }; throw error }
    const path = join(pool, worktreeName(spec.branch))
    if (await lstat(path).then(() => true, () => false)) return { refused: 'path-exists', path: homePath(path) }
    await addWorktree(git, { path, ...spec })
    const real = await realpath(path)
    const identity = await treeIdentity(real)
    const file = registryPath(dshHome())
    // Recorded before the Session opens, so a worktree whose Session could not be opened can still be removed from the card.
    const record = (/** @type {string} */ opened) => updateRegistry(file, worktrees => [...worktrees.filter(each => each.path !== real),
      { path: real, identity, branch: spec.branch, root, sessionId: opened, createdAt: Date.now() }])
    await record('')
    if (expectedHead && ((await git(['-C', real, 'rev-parse', '--verify', 'HEAD'])).stdout.trim() !== expectedHead ||
      (await git(['-C', real, 'symbolic-ref', 'HEAD'])).stdout.trim() !== 'refs/heads/' + spec.branch)) return { refused: 'changed' }
    const opened = await openSessionIn(ctx, sessionId, real, typeof message === 'function' ? message(real) : message)
    if (opened.sessionId) await record(opened.sessionId)
    return { ...opened, path: homePath(real) }
  }

  registerPageRoute(ctx, prefix, 'fig-development-workbench: route', (connection, req, res) => {
    if (req.method !== 'POST' || req.url !== prefix + '/window') return route(connection, req, res, handlers)
    // One authenticated response per enabling window. A page reload/close tears down its socket even
    // when Electron keeps the Host running. The random handle is never accepted after disconnect.
    if (windows.size >= 16) { res.writeHead(429); res.end(); return }
    const key = randomUUID(), controller = new AbortController()
    windows.set(key, controller)
    res.on('close', () => { windows.delete(key); controller.abort() })
    controller.signal.addEventListener('abort', () => res.end(), { once: true })
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-fig-watch': key })
    res.write(': connected\n\n')
  })
}

/** The review decisions a native confirmation names, decision first so it survives the dialog's length limit. */
const REVIEW_DECISIONS = { APPROVE: ['批准', 'Approve'], COMMENT: ['评论', 'Comment'], REQUEST_CHANGES: ['要求修改', 'Request changes'] }

/**
 * The native confirmation's detail for one review: 「决定 · PR 地址」, plus 「· N 条行评论」 when it carries line comments.
 * @param {{ event: string, url: string, comments?: unknown[] }} review @param {boolean} chinese
 */
export function reviewTarget({ event, url, comments }, chinese) {
  const decision = Object.hasOwn(REVIEW_DECISIONS, event) ? REVIEW_DECISIONS[/** @type {keyof typeof REVIEW_DECISIONS} */ (event)][chinese ? 0 : 1] : undefined
  if (!decision) throw new Error('Unknown review decision.')
  const lines = comments?.length ?? 0
  return [decision, url, ...lines ? [chinese ? `${lines} 条行评论` : `${lines} line comment${lines === 1 ? '' : 's'}`] : []].join(' · ')
}

/**
 * One pull request, read fresh, with the Session's checkout: whether the Session is on its branch is `pull.current`.
 * @param {any} git @param {any} services @param {string} url
 * @returns {Promise<any>}
 */
export async function pullContext(git, services, url, github) {
  const context = await repoContext(git, { branch: true, origin: true, head: true })
  if (!context) return { refused: 'not-repository' }
  const { root, branch, remote } = context
  const repo = github ? await github.findRepo(remote) : remote?.web ? remote.path : undefined
  const signal = AbortSignal.timeout(30_000)
  const read = github ? await github.byUrl(root, branch, repo ?? '\0', [url], signal) : await readPullsByUrl(services, root, branch, repo ?? '\0', [url], signal)
  if (read.problem) return { refused: read.problem }
  const pull = read.fresh[0]
  if (!pull || pull.url.toLowerCase() !== url.toLowerCase()) return { refused: 'failed' }
  const pushHash = await pushDestination(git, context.origin)
  const aligned = Boolean(pushHash && repo && pull.headRepository === repo.toLowerCase() && safeBranch(branch) && branch === pull.branch && context.head && context.head === pull.head)
  return { root, branch, aligned, pull: { ...pull, pushHash }, sameRepo: Boolean(repo) && targetRepo(url) === repo?.toLowerCase() && pull.headRepository === repo?.toLowerCase() }
}

function confirmedBranch(state, payload) {
  return !state.refused && state.head === payload.head && state.branch === payload.branch && state.target === payload.target &&
    Boolean(state.pushHash) && (!state.upstream || state.upstream === 'origin/' + state.branch)
}

/**
 * The Session's checkout for push and pull request actions: root, branch, head and position against the upstream.
 * @param {any} git
 * @returns {Promise<any>}
 */
export async function branchState(git) {
  const context = await repoContext(git, { branch: true, head: true, upstream: true, origin: true })
  if (!context) return { refused: 'not-repository' }
  const { root, branch, head, upstream, origin, remote } = context
  if (!branch || !head) return { refused: 'detached' }
  if (!safeBranch(branch)) return { refused: 'branch-name' }
  // Any origin counts, a local path too: the push and pull request instructions name it, they do not parse it.
  if (origin === null) return { refused: 'no-remote' }
  // Counts git cannot read (the upstream ref is gone) stay unknown, so push is offered rather than refused as nothing.
  const counts = upstream ? await aheadBehind(git, upstream) : null
  return { root, branch, head, upstream, remote, ahead: counts?.ahead ?? null, behind: counts?.behind ?? null,
    target: actionTarget(context, counts?.ahead, counts?.behind), pushHash: await pushDestination(git, origin) }
}

/** @param {any} ctx @param {string} sessionId @param {string | undefined} target @param {() => Promise<any>} history @param {any} selection */
const readStatus = (ctx, sessionId, target, history, selection) => inSession(ctx, sessionId, async ({ git, directory }) => {
  if (target) {
    const checkout = await checkoutAt(directory, target, git)
    const repository = checkout ? (await readRepository(checkout.git, checkout.root, selection)).repository : null
    return { directory, target, repository, missing: !repository, readAt: Date.now() }
  }
  let { repository } = await readRepository(git, directory, selection)
  if (!repository) {
    const { candidates, partial } = await discoverCheckouts(directory, git)
    const writes = candidates.length > 1 ? (await history().catch(() => null))?.writes ?? [] : []
    const { selected, main, related } = checkoutContext(directory, candidates, writes, target)
    const checkout = selected && await checkoutAt(directory, selected.path, git)
    if (checkout) repository = (await readRepository(checkout.git, checkout.root, selection)).repository
    return { directory, candidates, partial: partial || Boolean(selected && !checkout), main, related: related.map(c => c.path), target: checkout && selected.path, repository, readAt: Date.now() }
  }
  const worktreeCount = repository ? parseWorktrees((await git(['worktree', 'list', '--porcelain', '-z'], [0, 128])).stdout).length : 0
  return { directory, repository: repository ? { ...repository, display: homePath(repository.root), worktreeCount } : null, readAt: Date.now() }
})
