import { isZh } from '../shared/page-locale.js'
import { diffAddress } from './client-diff.js'
import { pullDetailAddress } from './client-pull-detail.js'

// The 研发工作台 page's state, shared by every section, dialog and tab of the page: which dialogs are open, and per
// Session the repository status, pull requests and outputs the Host last returned.

/** Logs a page failure the user cannot act on. @param {unknown} error */
export const logError = error => console.error('[fig-development-workbench]', error)

/** The page language for the Host's instructions. */
export const language = () => isZh() ? 'zh' : 'en'

/**
 * @param {(endpoint: string, payload: any) => Promise<any>} call
 * @param {() => any} pageCtx - the plugin's page context when mounted
 */
export function workbenchStore(call, pageCtx) {
  // Page-wide state: the open dialogs.
  /** `commitFor`: the Session whose 提交 dialog is open, rendered by its header host so it outlives the panel's overlay. */
  /** `action`: the Session and kind of the open push / pull request / fix / merge / auto-fix dialog, rendered the same way. */
  let state = { commitFor: /** @type {string | undefined} */ (undefined),
    action: /** @type {{ sessionId: string, kind: string, data: any } | undefined} */ (undefined) }
  /** Per Session, the Session panel's dismissOverlay while its 研发工作台 section is mounted. */
  const overlays = new Map()
  const listeners = new Set()
  /** @param {typeof state} next */
  const setState = next => { state = next; for (const listener of listeners) listener() }
  const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener) }

  /** Everything read from the Host, by Session: one listener set for all of it. */
  const dataListeners = new Set()
  let epoch = 0
  const subscribeData = listener => { dataListeners.add(listener); return () => dataListeners.delete(listener) }
  const changed = () => { for (const listener of dataListeners) listener() }
  /**
   * Session id → { value, error, loading } of one endpoint, read once at a time per Session. A load asked for while a
   * read is under way (a change noticed during one, say) runs once more when it ends, with the latest arguments: the read
   * under way may predate what the load was asked for.
   * @param {(sessionId: string, ...rest: any[]) => Promise<any>} read
   * @param {(value: any, previous: any) => any} [accept] - the entry for a reply
   */
  const keyedLoader = (read, accept = value => ({ value, loading: false })) => {
    const entries = new Map()
    /** Session id → the arguments of the load asked for during a read. */
    const again = new Map()
    /** @param {string} sessionId @param {...any} rest */
    const load = (sessionId, ...rest) => {
      const current = entries.get(sessionId)
      if (current?.loading) { again.set(sessionId, rest); return }
      const pending = { ...current, loading: true }
      entries.set(sessionId, pending)
      changed()
      read(sessionId, ...rest).then(
        value => { if (entries.get(sessionId) === pending) entries.set(sessionId, accept(value, current)) },
        error => { if (entries.get(sessionId) === pending) entries.set(sessionId, { ...current, error: String(error?.message ?? error), loading: false }) }
      ).finally(() => {
        changed()
        const next = again.get(sessionId)
        if (!next) return
        again.delete(sessionId)
        if (entries.get(sessionId)?.loading === false) load(sessionId, ...next)
      })
    }
    return { get: (/** @type {string} */ sessionId) => entries.get(sessionId), load, forget: id => { again.delete(id); entries.delete(id) }, clear: () => { again.clear(); entries.clear() }, keys: () => [...entries.keys()] }
  }

  // Comparison refs are derived from the visible PRs. They never become push/PR targets.
  const selections = new Map()
  const selectionKey = (session, target) => JSON.stringify([session, target || ''])
  const selection = (session, target) => selections.get(selectionKey(session, target))
  const statuses = keyedLoader(session => call('status', { session }))
  /** Session id → when its pull requests were last asked for, so two pollers (card and PR 详情) do not both hit gh. */
  const pullsAskedAt = new Map()
  /**
   * Session id → its pull requests, read with gh; `force` skips the Host's one-minute reuse; `checks` re-reads only
   * those pull requests (their checks are running) into the Host's list. A gh problem keeps the last lists.
   */
  const pulls = keyedLoader((sessionId, force = false, checks = []) => {
    pullsAskedAt.set(sessionId, Date.now())
    return call('pulls', { session: sessionId, force, checks })
  }, (value, current) => value.problem ? { ...(!value.clear ? current : {}), loading: false, error: value.problem, failedAt: Date.now() } : { value, loading: false })
  const outputs = keyedLoader(sessionId => call('outputs', { session: sessionId }))
  /** @param {string} sessionId */
  const refreshAll = (sessionId, force = false) => { statuses.load(sessionId); pulls.load(sessionId, force); outputs.load(sessionId) }

  /**
   * Closes the Session panel's overlay (the sidebar or a dialog now holds what it opened; no effect while the panel is
   * docked), with `patch` applied to the state.
   * @param {string} sessionId @param {Partial<typeof state>} [patch]
   */
  const closeOverlay = (sessionId, patch) => {
    overlays.get(sessionId)?.()
    if (patch) setState({ ...state, ...patch })
  }
  /** The section's dismissOverlay, while it is mounted. @param {string} sessionId @param {() => void} dismiss */
  const holdOverlay = (sessionId, dismiss) => {
    overlays.set(sessionId, dismiss)
    return () => { if (overlays.get(sessionId) === dismiss) overlays.delete(sessionId) }
  }
  /** Opens a resource in the right sidebar; the panel's overlay closes. @param {string} sessionId @param {string} address */
  const openInSidebar = (sessionId, address) => {
    closeOverlay(sessionId)
    void pageCtx()?.sidebarRight?.openResource(address)?.catch?.(logError)
  }

  function watchExtension() {
    let active = true, timer
    const refresh = async () => {
      if (!active) return
      const value = await call('extension-state', {}).catch(() => undefined)
      if (!active || value?.mode === 'local') return
      const next = Number.isSafeInteger(value?.epoch) ? value.epoch : -1
      if (next !== epoch) {
        epoch = next
        const sessions = pulls.keys()
        pulls.clear(); pullsAskedAt.clear()
        setState({ ...state, action: undefined })
        changed()
        if (value) for (const session of sessions) pulls.load(session, true)
      }
      timer = setTimeout(refresh, 1000)
    }
    void refresh()
    return () => { active = false; clearTimeout(timer) }
  }

  return {
    get state() { return state }, setState, subscribe, snapshot: () => state,
    subscribeData, statuses, pulls, outputs, pullsAskedAt, refreshAll, closeOverlay, holdOverlay, watchExtension, extensionEpoch: () => epoch,
    selection,
    rememberBase(session, target, root, ref) {
      const key = selectionKey(session, target)
      const current = selections.get(key)
      if (current?.ref === ref && (!ref || current.root === root)) return
      if (ref) selections.set(key, { root, ref }); else selections.delete(key)
      changed()
    },
    openCheckoutDiff: (session, scope, target) => openInSidebar(session, diffAddress(session, scope) + '&checkout=' + encodeURIComponent(target)),
    async openComparison(sessionId, grant) {
      const result = await call('open-comparison', { session: sessionId, grant })
      if (!result?.handle) return false
      openInSidebar(sessionId, diffAddress(sessionId, 'compare', result.handle))
      return true
    },
    /** 代码变更 of one scope, or a pull request's diff for review (`url`). */
    openDiff: (/** @type {string} */ sessionId, /** @type {any} */ scope, /** @type {string} */ url, projectId = undefined) => openInSidebar(sessionId, diffAddress(sessionId, scope, url) + (projectId ? '&project=' + projectId : '')),
    /** One pull request's details. */
    openPullDetail: (/** @type {string} */ sessionId, /** @type {string} */ url, projectId = undefined) => openInSidebar(sessionId, pullDetailAddress(sessionId, url) + (projectId ? '&project=' + projectId : '')),
    /** The 提交 dialog. */
    openCommit: (/** @type {string} */ sessionId) => closeOverlay(sessionId, { commitFor: sessionId }),
    /** One action dialog. */
    openAction: (/** @type {string} */ sessionId, /** @type {string} */ kind, /** @type {any} */ data) => closeOverlay(sessionId, { action: { sessionId, kind,
      data: kind === 'worktree' ? { ...data, branchFor: pulls.get(sessionId)?.value?.sessionPolicy?.branchFor } : data } }),
    /** Puts a quote in the Session's input through DSH's public input facade (as its own message quotes do); never sends. */
    quote: (/** @type {string} */ sessionId, /** @type {string} */ value) => {
      try {
        const scope = pageCtx()?.sessions?.scope?.(sessionId)
        const conversation = scope?.get?.('conversation')
        if (!scope || !conversation?.input?.for) return false
        const input = conversation.input.for(scope)
        if (!input.insertQuote(value)) return false
        input.focus?.()
        return true
      } catch (error) { logError(error); return false }
    }
  }
}
