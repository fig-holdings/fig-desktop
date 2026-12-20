import { t } from './client-locale.js'
import { slotEntries } from '../shared/dsh-internals.js'
import { colors, divider, ellipsis, heading, mono, muted, rowStyle, section } from './client-theme.js'
import { SHOWN_ROWS } from './client-pulls.js'

// The 研发工作台 section: the repository (worktrees, remote, changes, sync and the actions they offer), pull requests,
// outputs and the Session's todo list. The working folder and background jobs are DSH's own sections of the same panel
// (环境, 后台任务); the section does not repeat them (user 2026-12-15).

const worktreeReasons = () => ({ main: t('card.mainCheckout'), foreign: t('card.notCreatedByFig'), current: t('card.thisSession'),
  open: t('card.anOpenSessionUsesIt'), locked: t('card.locked'), dirty: t('card.uncommittedChanges'),
  hidden: t('trees.hidden'), ignored: t('trees.ignored'), unknown: t('trees.unknown'), busy: t('trees.busy') })

const outputIcon = name => /\.(png|jpe?g|webp|gif|svg)$/i.test(name) ? 'image' : /\.(zip|tar|gz|7z)$/i.test(name) ? 'archive'
  : /\.(html?|js|ts|css|json|py|rs|go|tsx|jsx)$/i.test(name) ? 'code' : 'document'

/** Only a single unambiguous open PR against this repository can override the automatic comparison. */
export function comparisonRef(repository, pulls) {
  const current = (pulls?.session ?? []).filter(p => p.current && p.open && p.branch === repository.branch &&
    (pulls.project ? p.projectId === pulls.project.projectId && p.repo === pulls.project.repo : p.repo && p.repo === pulls.repo))
  if (current.length !== 1) return undefined
  const { base } = current[0]
  if (!base || base === repository.branch) return undefined
  const ref = ['refs/remotes/origin/' + base, 'refs/heads/' + base].find(id => repository.choices.includes(id))
  return ref !== repository.selected ? ref : undefined
}

/**
 * Rows of a refresh, each falling back to the same checkout's previous row until its own read lands: a row not read
 * yet shows the old one, and a re-read checkout at the same root, branch and head keeps its PRs until new ones arrive.
 * A failed read is shown as failed. @param {any[]} next @param {any[]} previous
 */
export function carryRows(next, previous) {
  return next.map(row => {
    const before = previous.find(old => old.target === row.target)
    if (!before?.repository) return row
    if (!row.repository) return row.failed ? row : before
    const same = before.repository.root === row.repository.root && before.repository.branch === row.repository.branch && before.repository.head === row.repository.head
    return row.pending && !row.pulls && same && before.pulls ? { ...row, pulls: before.pulls, pending: false } : row
  })
}

// Independent lanes: a slow platform call must not hold up local checkout status.
export async function loadCheckouts(status, read, publish, live) {
  const rows = status.related.map(target => ({ target, pending: true }))
  let next = 0, active = 0
  const queue = []
  const pump = () => {
    while (live() && active < 3 && queue.length) {
      const row = queue.shift()
      active++
      read('checkout-pulls', { target: row.target, batch: status.batch }).catch(() => ({ problem: 'failed' })).then(data => {
        if (!live()) return
        const repo = row.repository
        const same = data?.root === repo.root && data.branch === repo.branch && data.head === repo.head
        rows[row.index] = { ...row, pending: false, pulls: data?.problem || same ? data : { problem: 'failed' } }
        publish([...rows])
      }).finally(() => { active--; pump() })
    }
  }
  const worker = async () => {
    while (live() && next < rows.length) {
      const index = next++, target = rows[index].target
      const info = target === status.target ? status : await read('status', { target }).catch(() => null)
      if (!live()) return
      const repository = info?.repository
      const row = { index, target, repository, failed: !repository, pending: Boolean(repository?.remote) }
      rows[index] = row
      publish([...rows])
      if (row.pending) { queue.push(row); pump() }
    }
  }
  await Promise.all(Array.from({ length: Math.min(rows.length, 3) }, worker))
}

/** @param {any} wb - the workbench's shared parts (client-workbench.js) */
export function card(wb) {
  const { h, call, store } = wb
  const { useEffect, useMemo, useRef, useState, useSyncExternalStore } = wb.react
  const { lead, useSessionRunning, Counts, chevron } = wb.ui
  const { Pulls } = wb.pulls


  const { useDismiss, MenuList } = wb.ui

  function Checkout({ sessionId, target, repository, name }) {
    const [opening, setOpening] = useState('')
    const [menu, setMenu] = useState(false)
    const holder = useRef(null)
    useDismiss(menu, () => setMenu(false), holder)
    const start = async () => {
      setOpening('busy')
      try {
        const result = await call('open-checkout', { session: sessionId, target, root: repository.root })
        if (!result.sessionId || !wb.workspace()?.openSession) throw new Error('Missing session')
        store.closeOverlay(sessionId)
        await wb.workspace().openSession(result.sessionId)
        setOpening('')
      } catch { setOpening('failed') }
    }
    return h('div', { ref: holder, 'data-fig-checkout-details': target, style: { position: 'relative' } },
      h('button', { type: 'button', className: 'fig-wb-row', title: target, 'data-fig-checkout-menu': target,
        'aria-haspopup': 'menu', 'aria-expanded': menu, onClick: () => setMenu(!menu) }, lead('folder'),
        h('span', { style: { ...ellipsis, flex: 1 } }, name), h('span', { style: muted }, '⋯')),
      menu && h(MenuList, { close: () => setMenu(false), style: { right: 0 }, items: [
        { key: 'open', attributes: { 'data-fig-open-checkout': target }, label: t('card.startCheckout'), icon: 'folder', disabled: opening === 'busy', run: start },
        ...(repository.remote?.web ? [{ key: 'web', label: t('pulls.openOnGithub'), icon: 'open', run: () => window.open(repository.remote.web, '_blank', 'noopener') }] : [])
      ] }),
      h('div', { className: 'fig-wb-fact', title: repository.branch || repository.commit }, lead('branch'), h('span', { style: ellipsis }, repository.branch || 'HEAD')),
      opening === 'failed' && h('span', { role: 'alert', style: muted }, t('card.startFailed')))
  }

  // The first discovered repository comes with status. The parent never gains an action context.
  // A focus or turn-end refresh re-reads every checkout: keep each row's last result until its new one arrives,
  // so the list, the branch comparison and the PR rows do not collapse to the first checkout and back.
  function useCheckouts(sessionId, status) {
    const epoch = useSyncExternalStore(store.subscribeData, store.extensionEpoch)
    const [result, setResult] = useState(null)
    useEffect(() => {
      let live = true
      if (!status?.candidates || !status.target) return
      void loadCheckouts(status, (endpoint, payload) => call(endpoint, { session: sessionId, ...payload }),
        rows => setResult(previous => ({ sessionId, status, epoch, rows: carryRows(rows, previous?.sessionId === sessionId && previous.epoch === epoch ? previous.rows : []) })), () => live)
      return () => { live = false }
    }, [sessionId, status, epoch])
    // Memoized so the groups and pins downstream are not recomputed on every render.
    return useMemo(() => {
      if (!status?.candidates) return []
      if (result?.sessionId === sessionId && result.epoch === epoch) return result.status === status ? result.rows
        : carryRows(status.related.map(target => ({ target, pending: true })), result.rows)
      return status.repository ? [{ target: status.target, repository: status.repository, pending: true }] : []
    }, [sessionId, status, epoch, result])
  }

  function Changes({ sessionId, repository, target, name, pulls, pending, actions = [] }) {
    const { uncommitted, stagedOnly, root, branch, head } = repository
    const ref = comparisonRef(repository, pulls)
    const [comparison, setComparison] = useState(null)
    const identity = JSON.stringify([root, branch, head])
    useEffect(() => {
      let live = true
      // A focus refresh (e.g. opening the diff sidebar) can unmount this card while the
      // checkout's PRs are still in flight. Don't replace a known base with a transient default.
      if (pending) return
      if (!ref) { store.rememberBase(sessionId, target, root, undefined); return }
      const selection = { root, ref }
      call('status', { session: sessionId, target, selection }).then(value => {
        const repo = value.repository
        if (!live || repo?.root !== root || repo.branch !== branch || repo.head !== head) return
        store.rememberBase(sessionId, target, root, ref)
        setComparison({ identity, ref, value: repo.branchCompare })
      }, () => { if (live) store.rememberBase(sessionId, target, root, undefined) })
      return () => { live = false }
      // Re-read on each refresh (the base ref may have moved without HEAD), but keep showing the last
      // comparison for this checkout and ref meanwhile: see `compare`.
    }, [sessionId, target, repository, ref, pending])
    const compare = pending ? null : !ref ? repository.branchCompare : comparison?.identity === identity && comparison.ref === ref ? comparison.value : null
    const dirty = uncommitted.files > 0 || stagedOnly
    const committed = compare?.files > 0
    if (!dirty && !committed && !actions.length) return null
    const line = (scope, label, counts, controls) => {
      const partial = scope === 'uncommitted' && repository.untrackedTruncated
      const title = [target || root, scope === 'branch' ? t('diff.vs', { base: compare.base }) : t('card.uncommitted'),
        partial && t('card.someLargeOrNumerousNew')].filter(Boolean).join(' · ')
      return h('div', { className: 'fig-wb-change' },
        h('button', { type: 'button', className: 'fig-wb-row', 'data-fig-workbench-open-diff': scope, title,
          onClick: () => target ? store.openCheckoutDiff(sessionId, scope, target) : store.openDiff(sessionId, scope) },
          lead(scope === 'branch' ? 'commit' : 'uncommitted'), h('span', { style: ellipsis }, label),
          h(Counts, { value: counts, atLeast: partial, compact: true })), controls)
    }
    return h('div', { 'data-fig-change-repo': target || root },
      dirty && (stagedOnly ? h('div', { className: 'fig-wb-change' }, h('span', { style: muted }, t('commit.stagedOnly')), actions)
        : line('uncommitted', name, uncommitted, actions)),
      committed && line('branch', dirty ? t('card.branch') : name, compare, dirty ? null : actions),
      !dirty && !committed && actions.length > 0 && h('div', { className: 'fig-wb-change' }, lead('branch'), h('span', { style: ellipsis }, name), actions))
  }

  function Preflight({ sessionId, repository }) {
    const choices = repository.choices.filter(ref => ref.startsWith('refs/heads/'))
    const [open, setOpen] = useState(false), [ref, setRef] = useState('')
    const [result, setResult] = useState(null), [nonce, refresh] = useState(0)
    const target = ref || ['refs/heads/main', 'refs/heads/master'].find(name => choices.includes(name)) || ''
    useEffect(() => {
      let live = true
      // The last result stays while a refresh re-reads it; a different target shows 读取中 (see below).
      if (open && target) call('local-preflight', { session: sessionId, selection: { root: repository.root, ref: target } })
        .then(reply => { if (live) setResult(reply) }, () => { if (live) setResult({ failed: true }) })
      return () => { live = false }
    }, [open, sessionId, repository, target, nonce])
    if (!choices.length || !repository.branch || !repository.head) return null
    return h('div', null, h('button', { type: 'button', 'data-fig-preflight': '', className: 'fig-wb-row', 'aria-expanded': open, onClick: () => setOpen(!open) },
      lead('compare'), h('span', { style: { flex: 1 } }, t('commit.preflight')), chevron(open, colors.secondary)),
    open && h('div', { style: { ...muted, margin: '5px 0 0 22px', display: 'grid', gap: 6, overflowWrap: 'anywhere' } },
      h('label', { style: { ...rowStyle, ...muted } }, t('commit.target'), h('select', { value: target, style: { minWidth: 0, flex: 1, color: colors.primary, background: colors.layer },
        onChange: e => setRef(e.target.value) }, h('option', { value: '', disabled: true }, t('commit.choose')), ...choices.map(name => h('option', { key: name, value: name }, name.slice(11))))),
      target && h('div', { role: 'status', 'data-fig-preflight-result': '' }, !result || (result.target && result.target !== target.slice(11)) ? t('card.reading') : result.failed ? t('commit.preflightFailed') : result.refused ? t('commit.preflightChanged') : [
        h('div', { key: 'refs' }, `${result.branch} → ${result.target}`),
        h('div', { key: 'counts' }, t('commit.counts', result)),
        h('div', { key: 'note', style: { color: colors.primary } }, t(result.blocked ? 'commit.blocked' : !result.related ? 'commit.unrelated' : result.dirty ? 'commit.dirty'
          : !result.ahead ? 'commit.included' : result.behind ? 'commit.diverged' : 'commit.fastForward'))]),
      h('div', null, t('commit.readOnly'), ' ', h('button', { type: 'button', className: 'fig-wb-link', onClick: () => refresh(nonce + 1) }, t('diff.refresh')))))
  }

  function Validation({ sessionId, checks }) {
    const [open, setOpen] = useState(false)
    const latest = checks?.[0]
    if (!latest) return null
    const label = state => t(({ passed: 'checks.passed', failed: 'checks.failed', running: 'card.running', stale: 'checks.stale' })[state] ?? 'checks.unknown')
    return h('div', null, h('button', { type: 'button', className: 'fig-wb-row', 'data-fig-validation': latest.state, 'aria-expanded': open, onClick: () => setOpen(!open) },
      lead('checks'), h('span', { style: { flex: 1 } }, t('checks.title')),
      h('span', { style: { ...muted, color: latest.state === 'passed' ? colors.added : latest.state === 'failed' ? colors.deleted : colors.secondary } }, t('checks.latest'), label(latest.state)), chevron(open, colors.secondary)),
    open && h('div', { style: { marginLeft: 22, display: 'grid', gridTemplateColumns: 'minmax(0,1fr)', gap: 6, overflowWrap: 'anywhere' } },
      checks.map((entry, i) => h('div', { key: i, 'data-fig-check': entry.state, title: entry.cwd },
        h('div', { style: { fontFamily: mono, fontSize: 12.5 } }, entry.command),
        h('div', { style: muted }, [label(entry.state), entry.exit != null && t('checks.exit', { code: entry.exit }), entry.head.slice(0, 8),
          new Date(entry.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })].filter(Boolean).join(' · ')))),
      h('div', { style: muted }, t('checks.note'), ' ', h('button', { className: 'fig-wb-link', type: 'button', 'data-fig-refresh-checks': '', onClick: () => store.statuses.load(sessionId) }, t('diff.refresh')))))
  }

  function Environment({ sessionId, status, rows, pulls, failed }) {
    const [more, toggle] = useState(false)
    if (status?.error) return h('button', { type: 'button', className: 'fig-wb-link', title: status.error,
      onClick: () => store.statuses.load(sessionId) }, t('card.couldNotReadTheRepository'), ' · ', t('card.retry'))
    if (!status?.value) return h('div', { style: muted }, t('card.reading'))
    const { repository, candidates, partial, readAt } = status.value
    if (candidates) {
      if (!candidates.length && !partial) return null
      const other = candidates.filter(c => !status.value.related.includes(c.path))
      return h('div', { 'data-fig-checkout-context': candidates.length || undefined },
        rows.map(row => h(Checkout, { key: row.target, sessionId, ...row })),
        other.length > 0 && h('button', { type: 'button', className: 'fig-wb-link', 'aria-expanded': more, onClick: () => toggle(!more) },
          t('panel.other'), ' · ', other.length, ' ', chevron(more, colors.secondary)),
        more && other.map(c => h(Checkout, { key: c.path, target: c.path, sessionId, name: c.path,
          repository: { branch: c.branch, root: c.root } })),
        (partial || failed) && h('button', { type: 'button', className: 'fig-wb-link fig-wb-partial',
          title: t('card.partialSearch'), 'aria-label': t('panel.partial'), onClick: () => store.statuses.load(sessionId) }, 'ⓘ'))
    }
    if (!repository) return null
    const branch = repository.branch ?? t('card.detachedHead', { commit: repository.commit ?? '' })
    return h('div', { 'data-fig-workbench-repository': '' },
      ...repositoryRows(repository, pulls), h(Worktrees, { sessionId, repository, branch, readAt, local: status.value.githubSource === 'local' }))
  }

  function LocalChanges({ sessionId, status, running, pulls, pullsLoading }) {
    const { repository, commitResult: receipt } = status
    const actions = syncRows(sessionId, repository, running, pulls, status.githubSource)
    if (repository.uncommitted.files || repository.stagedOnly) actions.unshift({ key: 'commit', icon: 'commit', label: t('panel.commit'), run: () => store.openCommit(sessionId) })
    return h(wb.react.Fragment, null,
      h(Changes, { sessionId, repository, name: repository.name, pulls, pending: pullsLoading && !pulls, actions: actions.length ? [h(ActionGroup, { key: 'actions', actions, running })] : [] }),
      receipt && h('div', { style: { ...muted, paddingLeft: 26 }, 'data-fig-commit-result': receipt.state, role: 'status' },
        receipt.state === 'matched' ? t('commit.matched', { head: receipt.head.slice(0, 8) }) : t(receipt.state === 'sent' ? 'commit.sent' : 'commit.unknown'),
        receipt.state === 'sent' && h('button', { type: 'button', className: 'fig-wb-link', onClick: () => store.statuses.load(sessionId) }, t('diff.refresh'))),
      h(Validation, { sessionId, checks: status.checks }), h(Pulls, { sessionId, repository, running }))
  }

  function ActionGroup({ actions, running }) {
    const [open, toggle] = useState(false), holder = useRef(null)
    useDismiss(open, () => toggle(false), holder)
    const [first, ...rest] = actions
    return h('div', { ref: holder, className: 'fig-wb-actions' },
      h('button', { type: 'button', disabled: running, title: running ? t('card.theSessionIsRunningTry') : first.label,
        ['data-fig-workbench-' + first.key]: '', onClick: first.run }, first.label),
      rest.length > 0 && h('button', { type: 'button', disabled: running, 'aria-haspopup': 'menu', 'aria-expanded': open,
        'aria-label': t('pulls.more'), 'data-fig-change-menu': '', onClick: () => toggle(!open) }, chevron(true, colors.primary)),
      !running && open && rest.length > 0 && h(MenuList, { close: () => toggle(false), style: { right: 0 },
        items: rest.map(item => ({ ...item, attributes: { ['data-fig-workbench-' + item.key]: '' } })) }))
  }

  /**
   * 同步、推送、创建 PR…: the branch against its upstream as recorded locally, then the two actions when they apply.
   * @param {string} sessionId @param {any} repository @param {boolean} running @param {any} pullValue
   */
  function syncRows(sessionId, repository, running, pullValue, mode) {
    const sync = repository.sync
    if (!sync || !repository.remote) return []
    const policy = pullValue?.sessionPolicy
    const base = policy?.targetBranch ?? (repository.actionBase?.startsWith('origin/') ? repository.actionBase.slice('origin/'.length) : null)
    const branchPull = [...(pullValue?.session ?? []), ...(pullValue?.pulls ?? [])].find(pull => pull.current && pull.open !== false)
    const rows = []
    const local = mode === 'local' || pullValue?.sessionPolicy?.source === 'local'
    const pushed = sync.upstream === 'origin/' + repository.branch && sync.ahead === 0 && sync.behind === 0
    const destination = { target: repository.actionTarget, remote: repository.remote.host + '/' + repository.remote.path }
    const canCreate = local ? Boolean(repository.remote.web) : pullValue?.sessionPolicy?.source === 'extension' &&
      pullValue.sessionPolicy.allowCreatePull && (policy.allowPush || pushed) &&
      !pullValue.extensionUnavailable && pullValue.head === repository.head && pullValue.branch === repository.branch
    const deliver = policy?.deliver
    if (deliver) rows.push({ key: 'deliver', icon: 'pull', label: deliver.label, run: () => store.openAction(sessionId, 'extension', { action: deliver }) })
    if (sync.upstream && sync.upstream !== 'origin/' + repository.branch) return rows
    if (!deliver && canCreate && base && repository.branch !== base && (repository.canPropose || policy?.targetBranch) && !branchPull) {
      rows.push({ key: 'create-pull', icon: 'pull', label: t('panel.create'), run: () => store.openAction(sessionId, 'pull',
        { ...destination, head: repository.head, branch: repository.branch, base, managed: !local, targetBranch: policy?.targetBranch,
          draftDefault: policy?.draftDefault, repo: pullValue?.repo, pushed }) })
    }
    if ((sync.upstream === null || sync.ahead > 0) && (local || policy?.allowPush)) {
      rows.push({ key: 'push', icon: 'push', label: t('card.push'), run: () => store.openAction(sessionId, 'push',
        { ...destination, head: repository.head, branch: repository.branch, upstream: sync.upstream, ahead: sync.ahead, behind: sync.behind }) })
    }
    return rows
  }

  /**
   * The repositories, as Claude lists them: this checkout's remote, then other GitHub repositories this Session's pull
   * requests are in (e.g. a sibling checkout it also pushed to). Each opens on GitHub.
   */
  function repositoryRows(repository, pullValue) {
    const project = pullValue?.project
    const own = pullValue?.repo ?? (repository.remote?.web ? repository.remote.path.toLowerCase() : '')
    const others = [...new Set((pullValue?.session ?? []).map(pull => pull.repo).filter(repo => repo && repo !== own))]
    const row = (key, path, web, title) => web
      ? h('a', { key, href: web, target: '_blank', rel: 'noreferrer', className: 'fig-wb-row', title, ...(key === 'remote' ? { 'data-fig-workbench-remote': '' } : { 'data-fig-workbench-session-repo': path }) },
        lead('repository'), h('span', { style: { ...ellipsis, flex: 1 } }, path))
      : h('div', { key, style: rowStyle, title, 'data-fig-workbench-remote': '' }, lead('repository'), h('span', { style: { ...ellipsis, flex: 1 } }, path))
    if (project?.platform === 'gitlab') {
      const web = project.instance + '/' + project.repo
      return [row('remote', project.repo, web, web)]
    }
    return [
      repository.remote && (own && !repository.remote.web ? row('remote', own, 'https://github.com/' + own, 'https://github.com/' + own)
        : repository.remote.web ? row('remote', repository.remote.path, repository.remote.web, repository.remote.web)
        : row('remote', repository.remote.host + '/' + repository.remote.path, null, repository.remote.host + ':' + repository.remote.path)),
      ...others.map(repo => row(repo, repo, 'https://github.com/' + repo, t('card.aRepositoryOfThisSessions')))
    ].filter(Boolean)
  }

  /**
   * 工作树: the branch row, which is also the worktree entry: the branch, "工作树" when the Session works in a linked
   * worktree, and the repository's worktree count; a click lists them (on demand), with 移除… for clean ones Fig
   * created and 在新工作树中开新会话… last.
   */
  function Worktrees({ sessionId, repository, branch, readAt, local }) {
    const reasons = worktreeReasons()
    const [open, setOpen] = useState(false)
    const [list, setList] = useState(/** @type {any} */ (undefined))
    const [revision, refresh] = useState(0)
    useEffect(() => {
      if (!open) return
      let live = true
      setList(undefined)
      call('worktrees', { session: sessionId }).then(value => { if (live) setList(value) }, () => { if (live) setList({ failed: true }) })
      return () => { live = false }
    }, [open, sessionId, readAt, revision])
    const resume = async (path, id) => {
      try {
        const fresh = await call('worktrees', { session: sessionId })
        setList(fresh)
        if (!fresh.worktrees.some(tree => tree.path === path && tree.users.some(user => user.id === id))) return
        store.closeOverlay(sessionId)
        await wb.workspace().openSession(id)
      } catch { setList({ failed: true }) }
    }
    const count = repository.worktreeCount ?? 1
    const note = count > 1 ? t('card.worktrees', { count }) : repository.worktree && t('card.worktree')
    return h('div', { 'data-fig-workbench-worktrees': count, style: { display: 'flex', flexDirection: 'column', gap: 2 } },
      h('button', { type: 'button', className: 'fig-wb-row', 'aria-expanded': open, 'data-fig-workbench-worktrees-toggle': '', title: branch, onClick: () => setOpen(!open) },
        lead('branch'), h('span', { style: { ...ellipsis, flex: 1 } }, branch),
        note && h('span', { style: { ...muted, whiteSpace: 'nowrap' } }, note),
        chevron(open, colors.secondary)),
      open && repository.remote && repository.sync && h('div', { 'data-fig-workbench-sync': '', style: { ...muted, paddingLeft: 26 }, title: t('card.asRecordedLocallyNotFetched') },
        repository.sync.upstream ? `${repository.sync.upstream}  ↑${repository.sync.ahead} ↓${repository.sync.behind}` : t('card.notPushed')),
      open && local && h(Preflight, { key: repository.root + branch, sessionId, repository }),
      open && (list?.failed ? h('div', { style: { ...muted, paddingLeft: 22 } }, t('card.couldNotReadWorktrees'))
        : !list ? h('div', { style: { ...muted, paddingLeft: 22 } }, t('card.reading'))
          : (list.worktrees ?? []).map(entry => h('div', { key: entry.path, 'data-fig-worktree': entry.path, title: entry.path,
            style: { marginLeft: 22, paddingBlock: 4, minWidth: 0, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 2 } },
            h('div', { style: rowStyle }, h('span', { style: { ...ellipsis, flex: 1 } }, entry.branch ?? t('card.detachedHeadLabel')),
              entry.removable.ok && h('button', { type: 'button', className: 'fig-wb-link', 'data-fig-worktree-remove': entry.path,
                onClick: () => store.openAction(sessionId, 'remove-worktree', { entry }) }, t('card.remove'))),
            h('span', { style: { ...muted, overflowWrap: 'anywhere' } }, [entry.main && t('card.main'), entry.current && t('card.thisSessionInline'),
              entry.dirty && t('card.changed'), entry.fig && t('card.byFig'), entry.fig && !entry.current && !entry.dirty && reasons[entry.removable.reason]].filter(Boolean).join(' · ') || entry.display),
            entry.users.filter(user => user.id !== sessionId).map(user => h('button', { key: user.id, className: 'fig-wb-link', type: 'button', 'data-fig-tree-session': user.id,
              style: { ...ellipsis, textAlign: 'left' }, onClick: () => resume(entry.path, user.id) }, t('trees.resume'), user.title || user.id.slice(0, 8)))))),
      open && h('div', { style: { ...rowStyle, paddingLeft: 16 } }, list?.source && h('button', { type: 'button', className: 'fig-wb-row', 'data-fig-workbench-new-worktree': '',
        onClick: () => store.openAction(sessionId, 'worktree', { ...list.source, head: list.source.head.slice(0, 8) }) },
        lead('branch'), h('span', { style: { flex: 1 } }, t('card.newSessionInANew'))),
      h('button', { type: 'button', style: { flex: 'none' }, className: 'fig-wb-link', 'data-fig-tree-refresh': '', onClick: () => refresh(revision + 1) }, t('diff.refresh'))))
  }

  function Outputs({ sessionId }) {
    const entry = useSyncExternalStore(store.subscribeData, () => store.outputs.get(sessionId))
    const [all, setAll] = useState(false)
    const [error, setError] = useState('')
    const files = entry?.value?.files ?? []
    const open = async file => {
      setError('')
      try {
        const address = 'dsh-resource://file/session/' + encodeURIComponent(sessionId) + '/' + file.path.split('/').map(encodeURIComponent).join('/')
        await wb.ctx().sidebarRight.openResource(address)
        store.closeOverlay(sessionId)
      } catch { setError(t('card.couldNotOpenTheFile')) }
    }
    if (!entry?.error && !files.length && !entry?.value?.truncated) return null
    return h('div', { style: section, 'data-fig-workbench-outputs': '' },
      h('div', { style: heading }, h('span', null, t('card.outputs')), h('span', null, entry?.value ? String(files.length) : '')),
      entry?.error ? h('button', { type: 'button', className: 'fig-wb-link', onClick: () => store.outputs.load(sessionId) }, t('card.couldNotReadOutputsRetry'))
        : null,
      (all ? files : files.slice(0, SHOWN_ROWS)).map(file => h('button', { key: file.path, type: 'button', className: 'fig-wb-row',
        'data-fig-workbench-output': file.path, title: file.path + (file.description ? '\n' + file.description : ''), onClick: () => open(file) },
      lead(outputIcon(file.name)), h('span', { className: 'fig-wb-name' }, h('span', { style: ellipsis }, file.name.replace(/\.[^.]{1,10}$/, '')),
        h('span', null, file.name.match(/\.[^.]{1,10}$/)?.[0])),
      file.explicit && h('span', { style: muted, 'data-fig-output-kind': file.updatedAfterDelivery ? 'updated' : 'presented' },
        t(file.updatedAfterDelivery ? 'checks.updatedAfterDelivery' : 'checks.presented')))),
      files.length > SHOWN_ROWS && h('button', { type: 'button', className: 'fig-wb-link', style: { alignSelf: 'flex-start', padding: '2px 0' },
        onClick: () => setAll(!all) }, all ? t('card.showFewer') : t('panel.more')),
      entry?.value?.truncated && h('div', { style: muted }, t('card.outputsFromLoadedHistoryOnly')),
      error && h('div', { role: 'alert', style: muted }, error))
  }


  // Reuse DSH's own todo dock: same projection, component, locale, markers and disclosure.
  // Only its composer-specific width constraint is overridden inside this narrow card.
  function Tasks(props) {
    const entry = slotEntries(wb.ctx(), 'conversation.input.dock').find(item => item.id === 'todo' || item.options?.id === 'todo')
    return h('div', { style: section, 'data-fig-workbench-tasks': '' },
      entry?.component ? h(entry.component, { ...props, t: wb.ctx().locale.bind(entry.locale ?? 'conversation') })
        : h('div', { style: muted, 'data-fig-workbench-tasks-unavailable': '' }, t('card.theTaskListIsUnavailable')))
  }

  /** The 研发工作台 rows in the Session panel's 环境 section; `mode`: docked or overlay (the panel's presentation). */
  function Card({ sessionId, mode, useProjection }) {
    const status = useSyncExternalStore(store.subscribeData, () => store.statuses.get(sessionId))
    // Repository and outputs refresh on open/turn/focus; Pulls owns visible-only CI polling.
    const running = useSessionRunning(sessionId)
    useEffect(() => { store.refreshAll(sessionId, true) }, [sessionId])
    const wasRunning = useRef(running)
    useEffect(() => {
      if (wasRunning.current && !running) store.refreshAll(sessionId)
      wasRunning.current = running
    }, [running, sessionId])
    useEffect(() => {
      const focus = () => store.refreshAll(sessionId)
      window.addEventListener('focus', focus)
      return () => window.removeEventListener('focus', focus)
    }, [sessionId])
    const entry = useSyncExternalStore(store.subscribeData, () => store.pulls.get(sessionId))
    const value = !status?.error && status?.value
    const repo = value?.repository
    const pulls = !entry?.error && entry?.value?.root === repo?.root && entry?.value?.branch === repo?.branch && entry?.value?.head === repo?.head ? entry?.value : undefined
    const checkouts = useCheckouts(sessionId, value)
    const rows = checkouts.filter(row => row.repository).map(row => ({ ...row, name: checkouts.some(other => other !== row && other.repository?.name === row.repository.name) ? row.target : row.repository.name }))
    return h('div', { 'data-fig-workbench': mode, role: 'region', 'aria-label': t('card.developmentWorkbench'),
      style: { boxSizing: 'border-box', color: colors.primary, fontSize: 14 } },
    h(Environment, { key: sessionId, sessionId, status, rows, pulls, failed: checkouts.some(row => row.failed) }),
    repo && h('div', { style: section, 'data-fig-workbench-changes': '' },
      h('div', { style: heading }, t('panel.changes')),
      value.candidates ? [rows.map(row => h(Changes, { key: row.target, sessionId, ...row })),
        h(wb.pulls.CheckoutPulls, { key: sessionId, sessionId, rows: checkouts })]
        : h(LocalChanges, { key: sessionId + repo.root, sessionId, status: value, running, pulls, pullsLoading: Boolean(entry?.loading) })),
    h(Outputs, { key: 'outputs:' + sessionId, sessionId }),
    h('div', { 'data-fig-workbench-todo': '' }, h('div', { style: divider }), h(Tasks, { useProjection })))
  }

  return { Card, Tasks }
}
