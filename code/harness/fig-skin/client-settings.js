import { t } from './client-locale.js'
import { settingsActions, slotEntries } from '../shared/dsh-internals.js'
import { watchPage } from '../shared/page-observer.js'
import { accountPieces, button, colors, label, note, row } from '../shared/page-ui.js'
import { pageRpc } from '../shared/page-rpc.js'
import { directoryActionUrl, directoryNonceGlobal, directoryStatusEvent, pageAttributes } from '../shared/page-contract.ts'

const call = pageRpc('/fig-skin')
// The parent-rules switch belongs to the instructions package.
const instructions = pageRpc('/fig-instructions')

/** @param {typeof import('react')} react */
export function settingsSections({ createElement: h, useEffect, useState }, { Switch }) {
  // Runtime details keep their own page; composer preferences join DSH General through its item slot.
  // Shared with the account sections: the heading keeps 8px below it and rows 16px padding (were 4px and 14px).
  const { heading, Field } = accountPieces(h)
  const subheading = title => h('h3', { style: { color: colors.primary, margin: '24px 0 8px', fontSize: 14, fontWeight: 500, lineHeight: '22px' } }, title)
  const intro = { ...note, margin: '0 0 16px' }
  const card = { border: '.5px solid ' + colors.border, borderRadius: 12, background: colors.layer, padding: '0 16px', marginBottom: 16 }

  // `hint` is a warning in orange; `quiet` a plain note in the row's grey.
  function Row({ title, value, hint, quiet, action, last }) {
    return h('div', { style: { ...row, ...(last ? { borderBottom: 'none' } : {}) } },
      h('div', { style: { flex: 1, minWidth: 0 } },
        h('div', { style: label }, title),
        h('div', { style: { ...note, overflowWrap: 'anywhere' } }, value),
        hint && h('div', { style: { ...note, marginTop: 4, color: 'var(--dsw-alias-label-warning, #c27a00)' } }, hint),
        quiet && h('div', { style: { ...note, marginTop: 4 } }, quiet)),
      action)
  }

  // A team Profile's folders (main's team-directories.ts): its own, or the personal edition's until set.
  const startupHint = team => !team ? undefined : team.overlap
    ? t(team.startupInherited ? 'settings.team.startupInheritedSync' : 'settings.team.startupOverlapSync') : undefined
  const skillsHint = (team, directory) => team?.skillsInherited && directory ? t('settings.team.skillsInherited') : undefined

  function useSettingsInfo() {
    const [state, setState] = useState(/** @type {{value?: any, error?: string, busy?: boolean}} */ ({}))
    useEffect(() => {
      let active = true
      call('settings/info', {}).then(value => { if (active) setState({ value }) },
        () => { if (active) setState({ error: t('settings.couldNotReadTheFolders') }) })
      const status = event => setState(current => ({...current, busy: event.detail?.busy === true}))
      window.addEventListener(directoryStatusEvent, status)
      return () => { active = false; window.removeEventListener(directoryStatusEvent, status) }
    }, [])
    return state
  }

  function DirectoryActions({ directory, label, disabled, busy, previous, onError, clear = false, openable = true, follow = false }) {
    const configure = kind => window.open(directoryActionUrl(kind, window[directoryNonceGlobal]), '_blank', 'noopener')
    return h('div', {style: {display: 'flex', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end', flexShrink: 0}},
      h('button', {type: 'button', style: button, disabled: disabled || busy, 'aria-label': t('settings.set') + label,
        onClick: () => configure(directory)}, t('settings.setFolder')),
      h('button', {
      type: 'button', style: button, disabled: disabled || !openable, 'aria-label': t('settings.open') + label,
      onClick: () => call('settings/open', { directory }).catch(() => onError(t('settings.couldNotOpenThisFolder')))
      }, t('settings.openButton')),
      previous && h('button', {type: 'button', style: button, disabled: busy, onClick: () => configure('restoreDshHome')}, t('settings.restorePrevious')),
      clear && h('button', {type: 'button', style: button, disabled: disabled || busy, 'aria-label': t('settings.clear') + label,
        onClick: () => configure('clearSkillDirectory')}, t('settings.clearMenu')),
      follow && h('button', {type: 'button', style: button, disabled: disabled || busy, onClick: () => configure('followStartup')}, t('settings.followStartup')))
  }

  // Ancestor AGENTS.md files between the startup folder and the project's Git root; takes effect on the next turn.
  // The switch belongs to the instructions package; `initial` is its setting, read by WorkspaceSection.
  function InstructionsSwitch({ initial, onError }) {
    const [enabled, setEnabled] = useState(initial)
    const [busy, setBusy] = useState(false)
    const toggle = checked => {
      setBusy(true); onError('')
      return instructions('enable', { enabled: checked }).then(value => setEnabled(value.enabled),
        () => onError(t('settings.couldNotSaveThisSetting'))).finally(() => setBusy(false))
    }
    return h(Switch, { label: t('settings.parentFolderRules'), checked: enabled === true, disabled: busy, onChange: toggle })
  }

  /** The instructions package's switch: undefined while reading, null when that package is not loaded (switched off on the Plugins page). */
  function useInstructionsSetting() {
    const [setting, setSetting] = useState(/** @type {{ enabled: boolean } | null | undefined} */ (undefined))
    useEffect(() => {
      let active = true
      instructions('settings', {}).then(value => { if (active) setSetting(value) }, () => { if (active) setSetting(null) })
      return () => { active = false }
    }, [])
    return setting
  }

  function SectionBody({ title, description = '', rows, state }) {
    const { value, error, busy } = state
    const [actionError, setActionError] = useState('')
    const loading = t('settings.loading')
    return h('div', null, subheading(title), description && h('p', { style: intro }, description),
      h('div', { style: card }, rows(value, loading, setActionError, busy).map((row, index, all) => h(Row, { key: row.title, ...row, last: index === all.length - 1 }))),
      (error || actionError) && h('p', { role: 'alert', style: { ...intro, color: 'var(--dsw-alias-label-danger, #d33)' } }, error || actionError))
  }

  function WorkspaceSection({ state }) {
    const rules = useInstructionsSetting()
    return h(SectionBody, {
      state,
      title: t('settings.workspace'),
      description: t('settings.setTheFigStartupFolder') + (state.value?.teamDirectories ? t('settings.team.keepApart') : ''),
      rows: (value, loading, onError, busy) => [
        { title: t('settings.startupFolder'), value: value?.startup ?? loading, hint: startupHint(value?.teamDirectories),
          action: h(DirectoryActions, { directory: 'startup', label: t('settings.startupFolderInline'), disabled: !value, busy, previous: false, onError }) },
        // Follows the startup folder until set apart from it (Cowork #62); 「跟随启动目录」 changes it back.
        { title: t('settings.dshDefaultWorkspace'), value: value ? value.defaultWorkspace ?? t('settings.noDefaultWorkspaceFound') : loading,
          quiet: value?.defaultWorkspaceFollows ? t('settings.followsStartup') : undefined,
          action: h(DirectoryActions, { directory: 'defaultWorkspace', label: t('settings.defaultWorkspaceFolder'), disabled: !value, busy, previous: false, onError,
            follow: value ? value.defaultWorkspaceFollows === false : false }) },
        { title: t('settings.extraSkillFolder'), value: value ? value.skillDirectory ?? t('settings.notSetDshsOwnSkill') : loading, hint: skillsHint(value?.teamDirectories, value?.skillDirectory),
          action: h(DirectoryActions, { directory: 'skillDirectory', label: t('settings.extraSkillFolderInline'), disabled: !value, busy, previous: false, onError,
            clear: Boolean(value?.skillDirectory), openable: Boolean(value?.skillDirectory) }) },
        // Shown only while the instructions package is loaded.
        ...rules === null ? [] : [{ title: t('settings.parentFolderRules'),
          value: t('settings.readsAgentsMdInEach'),
          action: rules === undefined ? null : h(InstructionsSwitch, { initial: rules.enabled, onError }) }]
      ]
    })
  }

  // Fig starts the newest DSH release it has verified; a newer npm latest waits for verification.
  function dshStatus(dsh) {
    if (!dsh?.running) return t('settings.dshVersionUnavailable')
    const running = dsh.running + (dsh.verified ? t('settings.verified') : t('settings.notVerifiedVerificationRun'))
    if (!dsh.latest || dsh.latest === dsh.running) return running
    return running + t(dsh.latestVerified ? 'settings.latestVerified' : 'settings.latestNotSupported', { latest: dsh.latest })
  }

  function RuntimeInfo({ state }) {
    return h(SectionBody, {
      state,
      title: t('settings.runtimeInformation'),
      rows: (value, loading, onError, busy) => [
        { title: t('settings.dshVersion'), value: value ? dshStatus(value.dsh) : loading },
        { title: 'Node.js', value: value?.nodeVersion ?? loading },
        // A team Profile's data folder is Fig's: it goes with the Profile when the member leaves the organization.
        { title: t('settings.dshDataFolder'), value: value?.dshHome ?? loading, hint: value?.teamDirectories ? t('settings.team.dataManaged') : undefined,
          action: value?.teamDirectories ? null : h(DirectoryActions, { directory: 'dshHome', label: t('settings.dshDataFolderInline'), disabled: !value, busy, previous: Boolean(value?.previousDshHome), onError }) }
      ]
    })
  }

  function RuntimeSection() {
    const state = useSettingsInfo()
    return h('div', { 'data-fig-runtime-settings': '' },
      heading(t('settings.runtime')),
      h('p', { style: intro }, t('settings.configureWorkspaceAndDataFolders')),
      h(WorkspaceSection, { state }), h(RuntimeInfo, { state }))
  }

  // The app menu's Settings… asks the page to open Fig's unified Runtime section.
  // DSH 0.3 registers its settings shell once the Host grants settings/describe, a moment after the workbench shows:
  // a request before that waits for the registration (10 s at most) instead of being lost.
  function openSettings(ctx) {
    settingsAskedAt = Date.now()
    const open = () => {
      const actions = settingsActions(ctx)
      if (typeof actions?.openSection !== 'function') return false
      actions.openSection('fig-runtime')
      return true
    }
    if (open()) return
    if (typeof ctx.slots?.subscribe !== 'function') { console.warn('[fig-skin] DSH settings could not be opened from the menu'); return }
    let done = false, off = () => {}
    const finish = () => { done = true; clearTimeout(timer); off() }
    const timer = setTimeout(() => { finish(); console.warn('[fig-skin] DSH settings could not be opened from the menu') }, 10_000)
    off = ctx.slots.subscribe('sidebar.settings', () => { if (!done && open()) finish() }) ?? (() => {})
    // A store may call back during subscribe, before off holds the unsubscribe.
    if (done) off()
  }

  // The dialog's title row: 设置 on the left, DSH's own close button on the right (client-page-css.js).
  function SettingsHeader() { return t('settings.settings') }

  return { RuntimeSection, SettingsHeader, openSettings }
}

/**
 * Team plugins' settings sections go last in the dialog's list, under a 协作版 label.
 * DSH 0.3.0-rc.2 renders the list without ids, in its registrations' order, and its
 * registrations do not say which plugin made them (the registrant is a minified name), so the rule is by id: in a team
 * Profile, a section whose id starts with `cowork-` is a team plugin's (a naming rule team plugins follow). A cell
 * is matched to its registration by position and marked; client-page-css.js moves marked cells last and draws the
 * label. When the cells and registrations do not line up, nothing is marked. Re-check on each
 * DSH upgrade (npm run dsh:verify).
 */
export const teamSection = id => typeof id === 'string' && id.startsWith('cowork-')

/**
 * Sections the cloud team workbench (Profile `host: cloud`, `edition: team`) does not list: 联网搜索 (Fig's, set by
 * the product), 模型 (DSH's; the organization provides the models, in the product's own 模型与 API) and Agent 预设
 * (DSH's; members do not switch presets there). Fig Cowork NOTICE 2026-12-07. DSH has no way to take another
 * plugin's section out, and the presets package also runs new sessions' presets, so the cells are hidden rather than
 * the packages switched off. The desktop team edition keeps 模型 and Agent 预设 (members sign in to subscriptions and add
 * their own APIs) but not 联网搜索 either: there it only says the team edition sets the search (user 2026-12-14).
 */
export const cloudTeamHiddenSections = Object.freeze(['fig-web-search', 'models', 'agent-presets'])
/** The section the dialog shows instead when it would open on a hidden one (DSH opens its first row by default). */
const fallbackSection = 'general'
/** Hidden in every team Profile, desktop and cloud: Fig web search (user 2026-12-14) and Agent presets (Cowork #132, user 2026-12-15). */
export const teamHiddenSections = Object.freeze(['fig-web-search', 'agent-presets'])
export const hiddenSection = (id, state) => state?.edition === 'team' && (teamHiddenSections.includes(id) || state?.host === 'cloud' && cloudTeamHiddenSections.includes(id))

export function installSettingsGroups(ctx, profile) {
  const marked = new Set()
  function mark() {
    const list = document.querySelector('[data-shortcut-modal="settings"] > nav > div')
    const cells = list ? [...list.children].filter(node => node.tagName === 'BUTTON') : []
    const entries = [...slotEntries(ctx, 'settings.section')].filter(entry => entry?.options?.id)
      .map((entry, index) => ({ id: entry.options.id, order: entry.options.order ?? 0, index }))
      .sort((a, b) => a.order - b.order || a.index - b.index)
    const state = profile.getSnapshot()
    const aligned = cells.length === entries.length
    const team = state?.edition === 'team' && aligned
    let first = true, activeHidden = false
    for (const [index, cell] of cells.entries()) {
      const grouped = team && teamSection(entries[index].id)
      const hidden = aligned && hiddenSection(entries[index].id, state)
      cell.toggleAttribute(pageAttributes.settingsGroup, grouped)
      cell.toggleAttribute(pageAttributes.settingsHidden, hidden)
      if (grouped && first) { cell.setAttribute(pageAttributes.settingsGroupFirst, t('settings.teamEdition')); first = false }
      else cell.removeAttribute(pageAttributes.settingsGroupFirst)
      if (grouped || hidden) marked.add(cell)
      if (hidden && cell.getAttribute('aria-current') === 'true') activeHidden = true
    }
    if (activeHidden) {
      const fallback = /** @type {HTMLElement | undefined} */ (cells[entries.findIndex(entry => entry.id === fallbackSection)])
      const actions = settingsActions(ctx)
      if (typeof actions?.select === 'function') actions.select(fallbackSection)
      else fallback?.click()
    }
  }
  const stop = watchPage({ name: 'settings groups', childList: true, within: '[data-shortcut-modal="settings"]', run: mark })
  const unsubscribe = profile.subscribe(mark)
  mark()
  return () => {
    stop(); unsubscribe()
    for (const cell of marked) for (const name of [pageAttributes.settingsGroup, pageAttributes.settingsGroupFirst, pageAttributes.settingsHidden]) cell.removeAttribute(name)
  }
}

/**
 * 通用设置's rows that Fig leaves out: 语言 and 外观, which the sidebar's 更多 menu already offers (user 2026-12-09).
 * DSH 0.2.2-rc.5 renders the section's rows without ids, and some registrations render nothing (the update channel
 * outside its host), so rows cannot be matched to registrations by position. A row is found by its title, read from
 * DSH's own dictionaries in the page's language (namespace and key per row): the title element whose text is exactly
 * that, and the row is its ancestor that is a direct child of the section's column. Nothing is hidden when a title
 * cannot be read or is not found once. Re-check on each DSH upgrade (npm run dsh:verify).
 */
export const hiddenGeneralRows = Object.freeze([
  { id: 'language', namespace: 'settings.locale', key: 'language.title' },
  { id: 'appearance', namespace: 'settings.theme', key: 'appearance.title' }])

/** The row holding `title` among `column`'s children, or undefined. */
export function rowOf(title, column) {
  let node = title
  while (node && node.parentElement !== column) node = node.parentElement
  return node ?? undefined
}

export function installGeneralRows(ctx) {
  const marked = new Set()
  const titleOf = row => { try { const text = ctx.locale?.bind?.(row.namespace)?.(row.key); return typeof text === 'string' && text !== row.key ? text : undefined } catch { return undefined } }
  function mark() {
    const modal = document.querySelector('[data-shortcut-modal="settings"]')
    const want = new Set()
    if (modal) for (const row of hiddenGeneralRows) {
      const title = titleOf(row)
      if (!title) continue
      const found = [...modal.querySelectorAll('div')].filter(node => node.childElementCount === 0 && node.textContent.trim() === title && !node.closest('nav'))
      if (found.length !== 1) continue
      // The column: the nearest ancestor holding several rows.
      let column = found[0].parentElement
      while (column && column !== modal && column.childElementCount < 4) column = column.parentElement
      const cell = column && column !== modal ? rowOf(found[0], column) : undefined
      if (cell) want.add(cell)
    }
    for (const cell of marked) if (!want.has(cell)) { cell.removeAttribute(pageAttributes.settingsRowHidden); marked.delete(cell) }
    for (const cell of want) { cell.setAttribute(pageAttributes.settingsRowHidden, ''); marked.add(cell) }
  }
  const stop = watchPage({ name: 'general settings rows', childList: true, within: '[data-shortcut-modal="settings"]', run: mark })
  mark()
  return () => { stop(); for (const cell of marked) cell.removeAttribute(pageAttributes.settingsRowHidden); marked.clear() }
}

/** When Fig last asked for Settings (the app menu's Settings…, openSettings), for keepSettingsOpen. */
let settingsAskedAt = 0

/**
 * DSH 0.3 closes Settings whenever an onboarding step appears (SettingsRoot), and its steps appear again each time the
 * connection becomes ready: at start, a moment after the workbench shows, and after a reconnect (a Grok sign-in, say).
 * A step that completes at once shows nothing, so Settings just vanishes. Settings that close with no closing input from
 * the person in the last second and no step on screen (#root not inert) are opened again at the section they showed.
 * Closing input, while Settings are open: Escape, a press outside the panel, or a press on a button in it (the close
 * button, or one that closes them, such as Agent 预设's 让 Agent 帮我创建预设模式) other than the section list's, which
 * people press right after opening, when DSH's own close is most likely. Only Settings the person or Fig opened are kept:
 * opened within 2 s of the person's input anywhere, or 15 s of Fig's request. Settings DSH opens by itself for an
 * onboarding step close as DSH means them to.
 * @param {any} ctx
 */
export function keepSettingsOpen(ctx) {
  const root = document.getElementById('root')
  const modal = () => document.querySelector('[data-shortcut-modal="settings"]')
  let lastInput = 0, anyInput = 0, open = false, wanted = false, reopening = false, section
  // Only input while Settings are open can close them (the press that opens them does not count).
  const input = event => {
    anyInput = Date.now()
    const panel = modal(), target = event.target instanceof Element ? event.target : null
    if (!panel) return
    const closing = event.type === 'keydown' ? event.key === 'Escape' : !target || !panel.contains(target)
      || Boolean(target.closest('button') && !target.closest('nav'))
    if (closing) lastInput = Date.now()
  }
  const reopen = at => {
    if (modal() || root?.inert) return
    const actions = settingsActions(ctx)
    if (typeof actions?.open !== 'function') return
    reopening = true
    actions.open()
    requestAnimationFrame(() => {
      const cell = [...modal()?.querySelectorAll('button') ?? []].find(button => button.textContent === at && !button.matches('[aria-current="true"]'))
      cell?.click()
    })
  }
  const observer = new MutationObserver(records => {
    if (records.every(record => root?.contains(record.target))) return
    const shown = modal()
    if (shown) {
      if (!open) { const now = Date.now(); wanted = reopening || now - anyInput < 2000 || now - settingsAskedAt < 15_000; reopening = false }
      open = true; section = shown.querySelector('[aria-current="true"]')?.textContent ?? section; return
    }
    if (!open) return
    open = false
    if (!wanted || Date.now() - lastInput < 1000) return
    const at = section
    setTimeout(() => reopen(at), 50)
  })
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current'] })
  for (const type of ['pointerdown', 'keydown']) addEventListener(type, input, { capture: true })
  return () => {
    observer.disconnect()
    for (const type of ['pointerdown', 'keydown']) removeEventListener(type, input, { capture: true })
  }
}
