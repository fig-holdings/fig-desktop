import { useStore } from '../shared/page-client.js'
import { pageAttributes } from '../shared/page-contract.ts'
import { t } from './client-locale.js'
import { languageIcon } from './account-language-icons.js'
import { figLocales } from './client-languages.js'
import { editionCapabilities } from './client-edition-source.js'
import { setTeamEntry } from './client-more-menu.js'

const { coworkTrigger } = pageAttributes

// The upstream AccountMenu is bound to DeepSeek, and is disabled in team Profiles.
// Use its settings.launcher slot and the same native Menu, including native nested navigation.
// Identity and account actions come from the `figEditionSource` service (client-edition-source.js); the menu offers
// only what that source carries out (the cloud workbench has no edition switch and no device).
export function installEdition(ctx, react, primitives, profile, openSettings, source) {
  const { createElement: h, useEffect, useRef, useState } = react
  const { Menu, IconUserOutlineMedium, IconSettingsOutlineMedium,
    IconLightOutlineMedium, IconDarkOutlineMedium, IconFollowsystemOutlineMedium, IconGlobeOutlineMedium,
    IconShieldOutlineMedium } = primitives
  if (!source) return () => {}
  const can = editionCapabilities(source)
  if (can.removeDevice) ctx.provide('figTeamAccount', Object.freeze({ version: 1,
    removeDevice: () => source.action('removeDevice')
  }))
  const icon = component => h(component, { size: 16, 'aria-hidden': true })
  const themeIcons = { light: IconLightOutlineMedium, dark: IconDarkOutlineMedium, system: IconFollowsystemOutlineMedium }
  function Launcher({ wide, settingsShortcut }) {
    const [state, setState] = useState(/** @type {import('../../app/shared/protocol').EditionState | undefined} */ (undefined))
    const [open, setOpen] = useState(false)
    const [status, setStatus] = useState(/** @type {'edition.unavailable' | 'edition.failed' | undefined} */ (undefined))
    const trigger = useRef(/** @type {HTMLButtonElement | null} */ (null))
    const locale = useStore(react, ctx.locale, ctx.locale.getSnapshot())
    useEffect(() => {
      let active = true
      const update = next => { if (active) setState(next) }
      const unsubscribe = source.subscribe(update)
      void source.read().then(update).catch(() => {})
      return () => { active = false; unsubscribe() }
    }, [])
    const name = state?.name?.trim()
    const label = name || t('edition.login')
    const chinese = locale.locales.find(item => item.id === figLocales[0])?.id
    const theme = ctx.theme.getTheme().preference, language = locale.active === chinese ? 'zh' : locale.active
    // DSH's Menu draws no selection inside a submenu (0.2.2-rc.5 passes selectedIds to the top level only), so the
    // chosen theme and language carry their own check mark (QA03 2026-12-02).
    const choice = (id, label, current) => id !== current ? label : h('span', { style: { display: 'flex', alignItems: 'center', gap: '16px' } },
      h('span', null, label), h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, 'data-fig-selected': '',
        style: { marginLeft: 'auto', color: 'var(--dsw-alias-state-business-primary)' } },
      h('path', { d: 'M3.5 8.5l3 3 6-7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' })))
    const items = [
      { id: 'settings', label: t('edition.settings'), icon: icon(IconSettingsOutlineMedium), shortcut: settingsShortcut },
      { id: 'appearance', label: t('more-menu.appearance'), icon: icon(IconLightOutlineMedium), submenu: [
        { id: 'light', label: choice('light', t('more-menu.light'), theme), icon: icon(themeIcons.light) },
        { id: 'dark', label: choice('dark', t('more-menu.dark'), theme), icon: icon(themeIcons.dark) },
        { id: 'system', label: choice('system', t('more-menu.system'), theme), icon: icon(themeIcons.system) }
      ] },
      { id: 'language', label: t('more-menu.language'), icon: icon(IconGlobeOutlineMedium), submenu: [
        { id: 'zh', label: choice('zh', t('more-menu.chinese'), language), icon: languageIcon(h, 'zh'), disabled: !chinese },
        { id: 'en', label: choice('en', t('more-menu.english'), language), icon: languageIcon(h, 'en'), disabled: !locale.locales.some(item => item.id === 'en') }
      ] },
      { type: 'separator', id: 'account-divider' },
      ...name && state?.adminConsoleUrl ? [{ id: 'admin', label: t('edition.admin'), icon: icon(IconShieldOutlineMedium) }] : [],
      // User 2026-12-02: the way back is one row, second to last, as 登录协作版 is in the personal menu; no 意见反馈.
      ...can.switchEdition && state?.available ? [{ id: 'personal', label: t('edition.switchToPersonal'), icon: icon(IconUserOutlineMedium) }] : [],
      ...name ? can.signOut ? [{ id: 'signOut', label: t('edition.signOut'), icon: h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M7 2H3v12h4m2-9 3 3-3 3M6 8h6', stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' })) }] : []
        : can.signIn ? [{ id: 'login', label: t('edition.login'), icon: icon(IconUserOutlineMedium) }] : []
    ]
    return h('div', { 'data-fig-edition': 'team', title: state?.organization ? `${label} · ${state.organization}` : undefined },
      h(Menu, {
        open, side: 'top', portal: true, autoFocus: true, items, anchorRef: trigger,
        className: 'fig-cowork-anchor',
        listClassName: 'fig-cowork-menu',
        submenuBackLabel: t('edition.back'), onClose: () => setOpen(false),
        selectedIds: [theme, language],
        anchor: h('button', { type: 'button', ref: trigger,
          [coworkTrigger]: name ? 'signed-in' : 'signed-out',
          'data-collapsed': !wide, 'aria-label': name ? t('edition.account') : label,
          'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => { setStatus(undefined); setOpen(value => !value) } },
        name ? h('span', { className: 'fig-cowork-avatar', 'aria-hidden': true }, Array.from(name)[0]?.toUpperCase()) : icon(IconUserOutlineMedium),
        wide && h('span', { className: 'fig-cowork-name' }, h('span', null, label), state?.organization && h('small', null, state.organization))),
        onSelect(id) {
          setOpen(false)
          if (id === 'settings') { trigger.current?.focus(); openSettings(ctx); return }
          if (id === 'light' || id === 'dark' || id === 'system') { ctx.theme.setTheme(id); return }
          if (id === 'zh' || id === 'en') { if (id === 'en' || chinese) ctx.locale.setLocale(id === 'en' ? id : chinese); return }
          if (id === 'admin') {
            if (state?.adminConsoleUrl) window.open(state.adminConsoleUrl, '_blank', 'noopener,noreferrer')
            return
          }
          if (id !== 'personal' && id !== 'login' && id !== 'signOut') return
          if (!state?.available) { setStatus('edition.unavailable'); return }
          void source.action(id === 'login' ? 'team' : id).catch(() => setStatus('edition.failed'))
        }
      }),
      status && h('span', { role: 'status', className: 'fig-cowork-status' }, t(status)))
  }
  let active = true
  let disposeTeam, disposeEntry
  void profile.ready.then(value => {
    if (!active) return
    if (value?.edition !== 'team') {
      // A personal Profile keeps DSH's own account area and its DeepSeek sign-in (user decision 2026-12-02); a build
      // with Cowork adds 登录协作版／切换到协作版 to that menu (client-more-menu.js).
      if (!can.switchEdition) return
      let state
      const unsubscribe = source.subscribe(next => { state = next })
      void source.read().then(next => {
        state = next
        if (!active || !next?.available) { unsubscribe(); return }
        const remove = setTeamEntry({
          label: () => t(state?.signedIn ? 'edition.switchToTeam' : 'edition.signInTeam'),
          run: () => { void source.action('team').catch(() => {}) }
        })
        disposeEntry = () => { remove(); unsubscribe() }
      }).catch(() => unsubscribe())
      return
    }
    disposeTeam = ctx.slots.inject('settings.launcher', () => ctx.slots.register({
      name: 'settings.launcher', id: 'fig-cowork-account'
    }, ({ wide, settingsShortcut }) => h(Launcher, { wide, settingsShortcut })))
  })
  const style = document.createElement('style')
  style.textContent = `
    [data-fig-edition]{min-width:0;color:var(--dsw-alias-label-primary)}
    [data-fig-edition="team"] .fig-cowork-anchor{display:block;width:100%;min-width:0}
    [data-fig-edition] button[aria-haspopup="menu"]{max-width:100%;display:flex;align-items:center;gap:8px;border:0;background:transparent;color:inherit;font:inherit;border-radius:var(--dsw-radius-md);padding:4px 7px;min-height:32px;cursor:pointer}
    [data-fig-edition] button[${coworkTrigger}]{width:100%;height:44px;padding:6px 8px;font-size:14px;text-align:start}
    [data-fig-edition] button[${coworkTrigger}="signed-out"]{height:32px}
    [data-fig-edition] button[${coworkTrigger}][data-collapsed="true"]{width:36px;height:36px;padding:0;justify-content:center}
    [data-fig-edition] button[${coworkTrigger}] > svg{flex:none}
    .fig-cowork-avatar{width:24px;height:24px;display:grid;place-items:center;border-radius:50%;background:var(--dsw-alias-bg-skeleton);flex:none}
    .fig-cowork-name{display:grid;min-width:0;line-height:18px}
    .fig-cowork-name > *{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .fig-cowork-name small,.fig-cowork-status{color:var(--dsw-alias-label-secondary);font-size:11px;line-height:14px}
    .fig-cowork-status{display:block;overflow-wrap:anywhere;padding-inline:8px}
  `
  document.head.append(style)
  return () => { active = false; disposeEntry?.(); disposeTeam?.(); style.remove() }
}
