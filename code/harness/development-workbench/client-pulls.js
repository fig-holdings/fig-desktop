import { t } from './client-locale.js'
import { AUTOFIX_LIMIT, fixKinds, mergeCandidate } from './actions.js'
import { activeCheck, checkCoverage, ciSummary, failedCheck, pollDelay } from './ci.js'
import { fixLabels } from './client-dialogs.js'
import { colors, ellipsis, mono, muted } from './client-theme.js'
import { elapsed } from './client-ui.js'

// 合并请求 on the card, and the parts PR 详情 shares: compact rows with their ⋯ menu, CI checks, review state and
// threads, the actions the Agent can be asked, and polling while something shows them.

/** Rows a list shows before 显示更多. */
export const SHOWN_ROWS = 5

/**
 * The short phrase a compact pull request row shows after "repo #n": what needs handling, else checks running, draft,
 * merged or closed; nothing when all is well.
 * @param {any} pull
 */
export function pullHint(pull) {
  if (pull.closed === 'merged') return t('pulls.hint.merged')
  if (pull.closed === 'closed') return t('pulls.hint.closed')
  const kinds = fixKinds(pull)
  if (kinds.length) return kinds.map(kind => t(`pulls.hint.${kind}`)).join(t('shared.listSeparator'))
  if (pull.checks?.some(c => c.state === 'unknown')) return t('platform.unknown')
  if ((pull.checks ?? []).some(activeCheck)) return t('pulls.hint.checksRunning')
  if (pull.checks?.some(c => c.state === 'cancelled')) return t('platform.cancelled')
  if (pull.draft) return t('pulls.hint.draft')
  const coverage = checkCoverage(pull)
  return coverage === 'complete' ? '' : t(`platform.${coverage}`)
}

/** A pull request's icon color: merged purple, closed red, draft grey, open green. @param {any} pull */
export const pullTone = pull => pull.closed === 'merged' ? colors.merged : pull.closed ? colors.deleted : pull.draft ? colors.secondary : colors.added
/** The icon that goes with {@link pullTone}, in the list and in PR 详情 alike. @param {any} pull */
export const pullIcon = pull => pull.closed === 'merged' ? 'merge' : pull.closed ? 'closed' : pull.draft ? 'draft' : 'pull'

/** Whether an element is really on screen: laid out with a size, and not hidden by display or visibility. @param {HTMLElement} element */
const shown = element => {
  const box = element.getBoundingClientRect()
  if (!element.isConnected || box.width === 0 || box.height === 0) return false
  return element.checkVisibility ? element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : element.offsetParent !== null
}

const pullLabels = {
  attention: () => t('pulls.needsAttention'), pending: () => t('pulls.checksRunning'),
  passed: () => t('pulls.checksPassed'), none: () => t('pulls.noChecks'), draft: () => t('pulls.draft'),
  merged: () => t('pulls.merged'), closed: () => t('pulls.closed')
}
const problems = {
  'signed-out': () => t('pulls.ghIsNotSignedIn'),
  'not-github': () => t('pulls.thisRepositoryHasNoGithub'),
  'no-gh': () => t('pulls.installAndSignInTo'),
  'not-repository': () => t('pulls.thisFolderIsNotA'),
  'extension-unavailable': () => t('pulls.extensionUnavailable'),
  failed: () => t('pulls.couldNotReadPullRequests')
}
const ciLabels = () => ({ running: t('pulls.running'), queued: t('pulls.queued'), passed: t('pulls.passed'), failed: t('pulls.failed'),
  'timed-out': t('pulls.timedOut'), cancelled: t('pulls.cancelled'), skipped: t('pulls.skipped'), neutral: t('pulls.neutral'),
  'action-required': t('pulls.actionRequired'), stale: t('pulls.stale'), unknown: t('pulls.unknown') })
const autofixLabels = () => ({
  watching: t('pulls.autoFixOn'), sent: t('pulls.autoFixOn'),
  disconnected: t('pulls.disconnected'), unavailable: t('pulls.unavailable'),
  waiting: t('pulls.autoFixWaitingForThe'),
  'off-branch': t('pulls.autoFixTheSessionIs'),
  limit: t('pulls.autoFixStoppedAfter', { AUTOFIX_LIMIT }),
  error: t('pulls.autoFixCouldNotRead'), ended: t('pulls.autoFixEnded')
})

/** @param {any} wb - the workbench's shared parts (client-workbench.js) */
export function pullsKit(wb) {
  const { h, Icon, store } = wb
  const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = wb.react
  const { useDismiss, MenuList, chevron, Fold } = wb.ui

  function CheckIcon({ check }) {
    const active = check.state === 'running'
    return h('span', { 'aria-hidden': true, className: active ? 'fig-ci-spinning' : undefined,
      style: { display: 'inline-flex', flex: 'none', width: 14, height: 14, alignItems: 'center', justifyContent: 'center',
        color: failedCheck(check) ? colors.deleted : check.state === 'passed' ? colors.added : colors.secondary } },
    active ? '◌' : ({ passed: '✓', failed: '×', 'timed-out': '×', cancelled: '⊘', skipped: '−', neutral: '−', queued: '○' })[check.state] ?? '?')
  }
  function PullChecks({ pull, initiallyOpen = false }) {
    const [expanded, setExpanded] = useState(initiallyOpen)
    const [now, setNow] = useState(Date.now())
    const checks = pull.checks ?? []
    useEffect(() => {
      if (!expanded || !checks.some(c => c.state === 'running')) return
      const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1000)
      return () => clearInterval(timer)
    }, [expanded, checks])
    const coverage = checkCoverage(pull)
    if (!checks.length) return h('div', { 'data-fig-coverage': coverage, style: muted }, t(`platform.${coverage}`))
    const labels = ciLabels()
    const ci = ciSummary(checks)
    return h('div', { 'data-fig-ci': '', style: { paddingLeft: 22 } },
      h('button', { className: 'fig-wb-row', type: 'button', 'aria-expanded': expanded, 'data-fig-ci-toggle': pull.number,
        onClick: () => setExpanded(!expanded), style: { fontSize: 12, color: colors.secondary, flexWrap: 'wrap' } },
      h(CheckIcon, { check: checks.find(c => failedCheck(c)) ?? checks.find(c => c.state === 'running') ?? checks[0] }),
      t('pulls.ciLoadedChecksDone', { completed: ci.completed, total: ci.total }),
      ci.running > 0 && t('pulls.runningCount', { running: ci.running }), ci.queued > 0 && t('pulls.queuedCount', { queued: ci.queued })),
      expanded && h('div', { 'data-fig-ci-details': '', style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '4px 0' } },
        ...checks.map((check, i) => {
          const start = Date.parse(check.startedAt), end = Date.parse(check.completedAt)
          const duration = Number.isFinite(start) && (Number.isFinite(end) || check.state === 'running') ? elapsed(Math.max(0, (Number.isFinite(end) ? end : now) - start)) : ''
          return h(check.url ? 'a' : 'div', { key: i, href: check.url, target: check.url ? '_blank' : undefined, rel: check.url ? 'noreferrer' : undefined,
            className: 'fig-wb-row', style: { fontSize: 12 }, title: check.name, 'data-fig-ci-state': check.state },
          h(CheckIcon, { check }), h('span', { style: { ...ellipsis, flex: 1 } }, check.name),
          h('span', { style: { ...muted, whiteSpace: 'nowrap' } }, labels[check.state], duration ? ' · ' + duration : ''))
        }), h('div', { 'data-fig-coverage': coverage, style: muted }, t(`platform.${coverage}`))))
  }

  /**
   * What can be done with one pull request, for its ⋯ menu and the PR 详情 tab alike: the Agent's fixes, merge,
   * auto-fix and a worktree for this Session's open ones; review in Fig for a review request.
   * @param {string} sessionId @param {any} pull @param {{ own?: boolean, running?: boolean, sameRepo?: boolean, request?: boolean }} options
   * @returns {{ key: string, icon: string, label: string, disabled?: string, run: () => void }[]}
   */
  function pullItems(sessionId, pull, { own, running, sameRepo, request }) {
    if (request || pull.platform === 'gitlab') return [{ key: 'review-in-fig', icon: 'compare', label: t(pull.projectId ? 'platform.readDiff' : 'pulls.reviewInFig'), run: () => store.openDiff(sessionId, 'pull', pull.url, pull.projectId) }]
    if (!own || pull.open === false) return []
    const external = pull.source === 'extension'
    const policy = pull.policy
    const allowed = kind => !external || policy?.allowed?.includes(kind)
    const kinds = allowed('fix') ? fixKinds(pull) : []
    const auto = pull.autofix
    const busy = running ? t('pulls.theSessionIsRunning') : ''
    const offBranch = !pull.current
    return [
      ...kinds.map(kind => ({ key: 'fix-' + kind, icon: 'agent', label: fixLabels()[kind], run: () => store.openAction(sessionId, 'fix', { pull, kind }),
        disabled: busy || (offBranch ? t('pulls.theSessionIsNotOn', { branch: pull.branch }) : '') })),
      ...(!external && mergeCandidate(pull).ok ? [{ key: 'merge', icon: 'merge', label: t('platform.verify'), run: () => store.openAction(sessionId, 'merge', { pull }), disabled: busy }] : []),
      ...(offBranch && sameRepo && allowed('pull-worktree') ? [{ key: 'worktree', icon: 'branch', label: t('pulls.handleInAWorktree'), run: () => store.openAction(sessionId, 'pull-worktree', { pull, kinds }) }] : []),
      ...(policy?.actions ?? []).map(action => ({ key: `extension-${action.id}`, icon: 'pull', label: action.label, run: () => store.openAction(sessionId, 'extension', { action }) })),
      ...(allowed('autofix') && (kinds.length > 0 || auto || pull.checks?.some(activeCheck)) ? [{ key: 'autofix', icon: 'auto', label: auto && !auto.stopped ? t('pulls.turnOffAutoFix') : t('pulls.autoFix'),
        run: () => store.openAction(sessionId, 'autofix', { pull, on: !auto || auto.stopped }) }] : [])
    ]
  }

  /**
   * One pull request in two lines, as Claude lists changes: title; "repo #n" with a short phrase only when it matters.
   * The icon and color show state, the trailing label reports failures. A click opens PR 详情 (a review request
   * opens its diff for review); actions sit in ⋯.
   * @param {{ sessionId: string, pull: any, own?: boolean, repo?: string, running?: boolean, request?: boolean, readOnly?: boolean, pin?: Function, pinned?: boolean }} props
   */
  function CompactPull({ sessionId, pull, own, repo, running, request, readOnly, pin, pinned }) {
    const [menu, setMenu] = useState(false)
    const holder = useRef(/** @type {HTMLElement | null} */ (null))
    useDismiss(menu, () => setMenu(false), holder)
    const repoName = String(request ? pull.repo : pull.repo || repo || '').split('/').pop()
    const attention = !request && pull.open !== false && fixKinds(pull).length > 0
    const hint = request ? '@' + pull.author + (pull.draft ? t('pulls.draftSuffix') : '') : pullHint(pull)
    const mr = pull.platform === 'gitlab'
    const relation = pinned ? t('platform.pinned') : request || pull.open === false ? '' : pull.current ? t('platform.current') : own ? t(pull.linked ? 'platform.linked' : 'platform.mentioned') : ''
    /** @type {{ key: string, icon: string, label: string, disabled?: string, run: () => void }[]} */
    const items = [...(readOnly ? [] : pullItems(sessionId, pull, { own, running, sameRepo: pull.repo === repo && pull.headRepository === repo, request })),
      ...(pin ? [{ key: 'pin', icon: 'pull', label: t(pinned ? 'platform.unpin' : 'platform.pin'), run: () => pin(pull) }] : []),
      ...(request || readOnly ? [] : [{ key: 'detail', icon: 'output', label: t('pulls.details'), run: () => store.openPullDetail(sessionId, pull.url, pull.projectId) }]),
      { key: 'github', icon: 'open', label: t(mr ? 'platform.openGitlab' : 'pulls.openOnGithub'), run: () => window.open(pull.url, '_blank', 'noopener') }]
    const icon = pullIcon(pull)
    const failures = !pull.closed && pull.checks?.filter(failedCheck).length
    const passed = !pull.closed && checkCoverage(pull) === 'complete' && pull.checks.every(c => c.state === 'passed')
    const badge = failures ? t('panel.failed', { count: failures }) : attention || request || pull.checks?.some(activeCheck) ? hint : ''
    const auto = pull.autofix && !pull.autofix.stopped && t('pulls.autoFixOn')
    const title = [pull.title, hint, relation, pull.policy?.merge?.label, auto].filter(Boolean).join(' · ')
    const open = () => readOnly ? window.open(pull.url, '_blank', 'noopener') : request ? store.openDiff(sessionId, 'pull', pull.url, pull.projectId) : store.openPullDetail(sessionId, pull.url, pull.projectId)
    return h('div', { ref: holder, 'data-fig-workbench-pull-row': pull.url, ...(request ? { 'data-fig-review-request': pull.url } : {}) },
      h('button', { type: 'button', className: 'fig-wb-row', 'data-fig-workbench-pull': pull.number, title, 'aria-label': `${repoName} ${mr ? '!' : '#'}${pull.number} · ${title}`, onClick: open },
        h(Icon, { name: icon, color: pullTone(pull), size: 16, style: { marginTop: 2 } }),
        h('span', { className: 'fig-wb-pull-text' },
          h('span', { style: { ...ellipsis, paddingRight: 26 } }, pull.title),
          h('span', { className: 'fig-wb-pull-meta', title: pull.url },
            h('span', { style: ellipsis }, repoName), h('span', null, `${mr ? '!' : '#'}${pull.number}`),
            pull.added != null && h(wb.ui.Counts, { value: pull, compact: true }),
            auto && h('span', { style: ellipsis }, auto),
            pinned && h('span', { style: ellipsis }, relation),
            badge && h('span', { 'data-fig-pull-attention': attention ? '' : undefined, style: { ...ellipsis, marginLeft: 'auto', color: attention ? colors.deleted : colors.secondary } }, badge),
            passed && !badge && h('span', { className: 'fig-wb-pass', 'aria-label': t('pulls.checksPassed'), role: 'img' })))),
      h('button', { type: 'button', className: 'fig-wb-link', 'aria-label': t('pulls.more'), 'aria-haspopup': 'menu', 'aria-expanded': menu, 'data-fig-pull-menu': pull.number,
        onClick: () => setMenu(!menu) }, '⋯'),
      menu && h(MenuList, { attributes: { 'data-fig-pull-menu-list': pull.number }, style: { right: 0, minWidth: 180 }, close: () => setMenu(false),
        items: items.map(item => ({ ...item, title: item.disabled || (item.key === 'pin' ? t('platform.pinHint') : undefined),
          attributes: { [item.key === 'review-in-fig' ? 'data-fig-review-in-fig' : `data-fig-pull-${item.key}`]: item.key === 'review-in-fig' ? pull.url : pull.number } })) }))
  }

  /**
   * 评审: who approved, asked for changes or is asked, and the unresolved threads, each of which (or all) can go to
   * the Agent. Threads open only for the Session on the pull request's branch, like 处理评审意见.
   */
  function ReviewSummary({ sessionId, pull, running, initiallyOpen = false }) {
    const [open, setOpen] = useState(initiallyOpen)
    const review = pull.review
    const parts = [review.approved.length > 0 && t('pulls.approvedBy', { names: review.approved.join(t('shared.listSeparator')) }),
      review.changes.length > 0 && t('pulls.changesRequestedBy', { names: review.changes.join(t('shared.listSeparator')) }),
      review.pending.length > 0 && t('pulls.waitingFor', { names: review.pending.join(t('shared.listSeparator')) })].filter(Boolean)
    const count = review.threads.length
    if (!parts.length && !count) return null
    const blocked = running ? t('pulls.theSessionIsRunning')
      : !pull.current ? t('pulls.theSessionIsNotOnHint', { branch: pull.branch }) : ''
    const agent = (key, label, threads) => pull.source === 'extension' && !pull.policy?.allowed.includes('fix') ? null : h('button', { key, type: 'button', className: 'fig-wb-link', disabled: Boolean(blocked), title: blocked || undefined,
      'data-fig-thread-agent': key, style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 6px' },
      onClick: () => store.openAction(sessionId, 'threads', { pull, threads }) }, h(Icon, { name: 'agent', size: 12 }), label)
    return h('div', { 'data-fig-pull-review': pull.number, style: { paddingLeft: 22, display: 'flex', flexDirection: 'column', gap: 2 } },
      parts.length > 0 && h('div', { style: { ...muted, overflowWrap: 'anywhere' } }, parts.join(' · ')),
      count > 0 && h('button', { type: 'button', className: 'fig-wb-row', 'aria-expanded': open, 'data-fig-review-threads': count, onClick: () => setOpen(!open),
        style: { fontSize: 12, color: colors.secondary } },
      chevron(open),
      t(count === 1 ? 'pulls.unresolvedThreads.one' : 'pulls.unresolvedThreads.other', { count }) + (review.resolved ? t('pulls.resolved', { resolved: review.resolved }) : '')),
      open && h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '2px 0 4px' } },
        ...review.threads.map(thread => h('div', { key: thread.id, 'data-fig-review-thread': thread.id, style: { display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12 } },
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', minWidth: 0 } },
            h('a', { href: thread.url, target: '_blank', rel: 'noreferrer', title: thread.path, style: { ...ellipsis, flex: 1, color: colors.primary,
              fontFamily: mono, textDecoration: 'none' } }, thread.path + (thread.line ? ':' + thread.line : '')),
            thread.outdated && h('span', { style: muted }, t('pulls.outdated')),
            thread.author && h('span', { style: { ...muted, ...ellipsis, maxWidth: '45%' } }, '@' + thread.author)),
          h('div', { style: { color: colors.secondary, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden', overflowWrap: 'anywhere' } }, thread.body),
          h('div', null, agent(thread.id, t('pulls.askTheAgent'), [thread])))),
        count > 1 && h('div', null, agent('all', t('pulls.addressAll', { count }), 'all')),
        review.more && h('div', { style: muted }, t('pulls.onlyTheFirst100Threads'))))
  }

  /** 交给 Agent (修复 CI／解决冲突／处理评审意见), 合并…, 自动修复 for one of this Session's open pull requests. */
  function PullActions({ sessionId, pull, running, sameRepo }) {
    const items = pullItems(sessionId, pull, { own: true, running, sameRepo })
    const auto = pull.autofix
    if (!items.length && !auto && !pull.policy?.merge?.label) return null
    return h('div', { 'data-fig-pull-actions': pull.number, style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2 } },
      ...items.map(item => h('button', { key: item.key, type: 'button', className: 'fig-wb-link', [`data-fig-pull-${item.key}`]: pull.number,
        disabled: Boolean(item.disabled), title: item.disabled || undefined, onClick: item.run,
        style: { display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 6px' } }, h(Icon, { name: item.icon, size: 12 }), item.label)),
      pull.policy?.merge?.label && h('span', { role: 'status', style: { ...muted, flexBasis: '100%' } }, pull.policy.merge.label),
      auto && h('span', { 'data-fig-pull-autofix-status': auto.status, style: { ...muted, flexBasis: '100%', paddingLeft: 6 } },
        (autofixLabels()[auto.status] ?? autofixLabels().watching) + (auto.attempts ? t('pulls.sent', { attempts: auto.attempts }) : '') + t('pulls.watchScope')))
  }

  /**
   * Keeps one Session's pull requests fresh while something shows them (the card's list or PR 详情): only the pull
   * requests whose checks run every 15 s, else the lists every 120 s; none while the page is hidden, or while `view`
   * (PR 详情, which a collapsed right sidebar keeps mounted) is not shown. With both views open, a poll right after
   * another is skipped.
   * @param {string} sessionId @param {any} entry @param {{ current: HTMLElement | null }} [view]
   */
  function usePullPolling(sessionId, entry, view) {
    const value = entry?.value
    useEffect(() => {
      if (!sessionId || entry?.loading) return
      let timer
      const delay = pollDelay(value, entry?.error)
      const poll = () => {
        const element = view?.current
        if (element && !shown(element)) { timer = setTimeout(poll, delay); return }
        if (Date.now() - (store.pullsAskedAt.get(sessionId) ?? 0) < delay - 2000) return
        // Checks running: poll only those pull requests; otherwise re-read the lists.
        const active = [...(value?.session ?? []), ...(value?.pulls ?? [])].filter(pull => pull.open !== false && pull.checks?.some(activeCheck)).map(pull => pull.url)
        if (active.length) store.pulls.load(sessionId, false, [...new Set(active)]); else store.pulls.load(sessionId, true)
      }
      const visible = () => { clearTimeout(timer); if (!document.hidden) store.pulls.load(sessionId, true) }
      document.addEventListener('visibilitychange', visible)
      if (!document.hidden) timer = setTimeout(poll, delay)
      return () => { clearTimeout(timer); document.removeEventListener('visibilitychange', visible) }
    }, [sessionId, entry])
  }

  function Related({ rows, render }) {
    const [all, toggle] = useState(false)
    return h(wb.react.Fragment, null, (all ? rows : rows.slice(0, SHOWN_ROWS)).map(render),
      rows.length > SHOWN_ROWS && h('button', { type: 'button', className: 'fig-wb-link', 'aria-expanded': all,
        onClick: () => toggle(!all) }, t(all ? 'card.showFewer' : 'panel.more')))
  }

  /**
   * Related first (five shown), then 待我评审 and the other ones each folded: one layout for the Session's own repository
   * and for its checkouts. `render(pull, group)`; group is related, requests or other.
   */
  function PullGroups({ related, requests, other, otherLabel, render }) {
    const [expanded, setExpanded] = useState(() => new Set())
    const fold = (name, label, rows, group) => {
      if (!rows.length) return null
      const open = expanded.has(name)
      const onToggle = () => { const next = new Set(expanded); if (open) next.delete(name); else next.add(name); setExpanded(next) }
      return [h(Fold, { key: name, name, open, onToggle, label, count: rows.length }), ...(open ? rows.map(p => render(p, group)) : [])]
    }
    return [h(Related, { key: 'related', rows: related, render: p => render(p, 'related') }),
      fold('requests-toggle', t('pulls.waitingForMyReviewHere'), requests, 'requests'), fold('other-pulls', otherLabel, other, 'other')]
  }

  function CheckoutPulls({ sessionId, rows }) {
    const { related, other, requests } = useMemo(() => checkoutGroups(rows), [rows])
    const { pin, pinned, rest } = usePins(sessionId, other, store.extensionEpoch(), rows.some(r => r.pending))
    const failed = rows.some(r => r.pulls?.problem && !['not-github', 'no-remote'].includes(r.pulls.problem))
    const requestsFailed = rows.some(r => r.pulls?.requestsUnavailable)
    if (!related.length && !other.length && !requests.length && !failed && !requestsFailed) return null
    const render = (pull, group) => h(CompactPull, { key: pullKey(pull), sessionId, pull, readOnly: true, request: group === 'requests',
      pinned: pinned.includes(pull), pin: other.includes(pull) ? pin : undefined })
    const label = other.every(p => p.projectId) ? 'platform.otherMR' : other.every(p => !p.projectId) ? 'pulls.myOtherPullRequests' : 'panel.otherPulls'
    return h('div', { 'data-fig-workbench-pulls': '' },
      h(PullGroups, { related: [...pinned, ...related], requests, other: rest, otherLabel: t(label), render }),
      (failed || requestsFailed) && h('button', { type: 'button', className: 'fig-wb-link', onClick: () => store.statuses.load(sessionId) }, t(failed ? 'pulls.couldNotReadPullRequests' : 'platform.requestsFailed'), ' · ', t('card.retry')))
  }

  // Window-only placement. Never pass pins to the Host's ownership or review checks.
  const pins = new Map()
  function usePins(sessionId, list, epoch, pending) {
    const [, redraw] = useState(0)
    const id = p => JSON.stringify([epoch, pullKey(p)])
    const linked = pins.get(sessionId) ?? new Set()
    useEffect(() => {
      if (pending) return
      const visible = new Set(list.map(id))
      for (const key of linked) if (!visible.has(key)) linked.delete(key)
      if (!linked.size) pins.delete(sessionId)
    }, [list, sessionId, pending, epoch])
    const pin = p => {
      if (!linked.delete(id(p))) linked.add(id(p))
      pins.set(sessionId, linked); redraw(n => n + 1)
    }
    return { pin, pinned: list.filter(p => linked.has(id(p))), rest: list.filter(p => !linked.has(id(p))) }
  }
  function Pulls({ sessionId, repository, running }) {
    const entry = useSyncExternalStore(store.subscribeData, () => store.pulls.get(sessionId))
    const value = entry?.error ? undefined : entry?.value
    usePullPolling(sessionId, entry)
    const own = value?.session ?? []
    const list = value?.pulls ?? []
    const requests = value?.requests ?? []
    const repo = value?.repo
    // The same epoch source as CheckoutPulls, so a pin and a row key mean the same thing in both.
    const { pin, pinned, rest: other } = usePins(sessionId, list, store.extensionEpoch(), !value || entry.loading)
    const row = (pull, props) => h(CompactPull, { key: pullKey(pull), sessionId, pull, repo, running, ...props })
    const mr = value?.project?.platform === 'gitlab'
    if (!repository.remote && !own.length && !requests.length && !list.length) return null
    if (!own.length && !list.length && !requests.length && !value?.extensionUnavailable && !value?.requestsUnavailable && !value?.problem &&
        (!entry?.error || entry.error === 'not-github' || entry.error === 'not-repository')) return null
    let body
    if (!value) body = null
    else if (value.problem) body = h('div', { style: muted, title: value.message }, (problems[value.problem] ?? problems.failed)())
    else body = h(PullGroups, { key: 'groups', related: [...pinned, ...own], requests, other, otherLabel: t(mr ? 'platform.otherMR' : 'pulls.myOtherPullRequests'),
      render: (p, group) => row(p, group === 'requests' ? { request: true } : group === 'other' ? { pin } : own.includes(p) ? { own: true } : { pinned: true, pin }) })
    return h('div', { 'data-fig-workbench-pulls': '', title: value?.readAt ? t('pulls.updated') + new Date(value.readAt).toLocaleTimeString() : undefined },
      entry?.error && h('div', { role: 'status', style: muted }, value ? t('pulls.updateFailedShowingPreviousResults') : (problems[entry.error] ?? problems.failed)()),
      value?.extensionUnavailable && h('div', { role: 'status', style: muted }, t('pulls.extensionUnavailable')),
      value?.requestsUnavailable && h('div', { role: 'status', style: muted }, t('platform.requestsFailed')),
      (entry?.error || value?.extensionUnavailable || value?.problem || value?.requestsUnavailable) && h('button', { type: 'button', disabled: entry.loading, className: 'fig-wb-link', onClick: () => store.pulls.load(sessionId, true) }, t('card.retry')),
      body)
  }

  return { Pulls, CheckoutPulls, PullChecks, PullActions, ReviewSummary, usePullPolling, pullLabels, pullTone, pullIcon }
}

// Two checkouts can share a remote. A session match in either wins over an unrelated listing.
const pullKey = p => JSON.stringify([p.projectId, p.url])
export function checkoutGroups(rows) {
  const related = new Map(), other = new Map(), requests = new Map()
  for (const { pulls } of rows) {
    for (const p of pulls?.session ?? []) if (p.current || !related.has(pullKey(p))) related.set(pullKey(p), p)
    for (const p of pulls?.pulls ?? []) other.set(pullKey(p), p)
    for (const p of pulls?.requests ?? []) requests.set(pullKey(p), p)
  }
  for (const key of related.keys()) { other.delete(key); requests.delete(key) }
  for (const key of requests.keys()) other.delete(key)
  return { related: [...related.values()], other: [...other.values()], requests: [...requests.values()] }
}
