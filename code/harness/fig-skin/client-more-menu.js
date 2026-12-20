import { t } from './client-locale.js'
import { languageIconMarkup } from './account-language-icons.js'
import { figLocales } from './client-languages.js'
import { watchPage } from '../shared/page-observer.js'

// 主题外观 and 界面语言 in the sidebar's account menu, as in Codex. DSH's account plugin builds that
// menu from a fixed item list with no extension slot, and the shared Menu component cannot be
// wrapped (its module is frozen), so this is a local DOM adaptation of DSH 0.2.2: when the
// account menu opens (identified by its expanded launcher and first row's settings glyph), two rows styled with the menu's
// own classes go in after 设置, each with a flyout of choices. Choices call DSH's theme and locale
// services, the same calls as 通用设置. The flyout acts on pointerdown, since DSH closes the menu on
// any pointerdown outside it. Covered by tests/more-menu-smoke.mjs.
const accountTrigger = '[data-slot="sidebar"] [data-slot="settings.launcher"] button[data-signed-out]'
const moreIcon = '#dsw-icon-ellipsis-outline-medium'
const signInIcon = '#dsw-icon-user-outline-regular'
/**
 * Whether a glyph's href is DSH's `name` icon in either weight: DSH 0.3 draws the account menu's rows in `-regular` but
 * the sidebar's More button in `-medium`, and both are found by these glyphs (code review 16: not a 0.2 leftover).
 * @param {string | null | undefined} href @param {string} name
 */
const glyphIs = (href, name) => typeof href === 'string' && new RegExp(`^#dsw-icon-${name}-(?:regular|medium)$`).test(href)

/** Where 了解协作版 goes: Fig Cowork's main site, opened in the system browser (user 2026-12-20). */
export const teamSiteUrl = 'https://figcloud.io/'

/** @type {{ label: () => string, run: () => void } | undefined} */
let teamEntry
/**
 * The 登录协作版／切换到协作版 row: a personal Profile in a build with Cowork sets it (client-edition.js, user decision
 * 2026-12-02: DSH's own account area stays, with DeepSeek sign-in; the way into the team edition is this row, above
 * 意见反馈). Returns the disposer.
 * @param {{ label: () => string, run: () => void }} entry
 */
export function setTeamEntry(entry) {
  teamEntry = entry
  return () => { if (teamEntry === entry) teamEntry = undefined }
}

/** The signed-out account trigger reads 登录 with a person icon; `restore` puts DSH's own label back. */
function signInTrigger(ctx) {
  const accountText = ctx.locale.bind('settings.account')
  // Keep DSH's button and menu handlers. Only change the signed-out trigger's presentation.
  function labelAccountTrigger() {
    const trigger = document.querySelector(accountTrigger)
    if (!trigger) return
    if (trigger.getAttribute('data-signed-out') === 'true') {
      const label = accountText('signIn')
      if (trigger.getAttribute('data-fig-sign-in') !== label) trigger.setAttribute('data-fig-sign-in', label)
      if (trigger.getAttribute('aria-label') !== label) trigger.setAttribute('aria-label', label)
      const icon = trigger.querySelector(':scope > svg > use')
      if (icon && glyphIs(icon.getAttribute('href'), 'ellipsis-outline')) icon.setAttribute('href', signInIcon)
    } else {
      restoreAccountLabel(trigger)
    }
  }

  function restoreAccountLabel(trigger = document.querySelector(accountTrigger)) {
    if (!trigger?.hasAttribute('data-fig-sign-in')) return
    trigger.removeAttribute('data-fig-sign-in')
    trigger.setAttribute('aria-label', accountText('menu'))
    const icon = trigger.querySelector(':scope > svg > use')
    if (icon?.getAttribute('href') === signInIcon) icon.setAttribute('href', moreIcon)
  }

  return { labelAccountTrigger, restoreAccountLabel }
}

/** The 主题外观 and 界面语言 rows with their flyouts, added once to each account menu `extend` is given. */
function preferenceRows(ctx) {
  // Icons come from DSH's sprite.
  const svg = name => document.getElementById('dsw-icon-' + name)
    ? `<svg width="16" height="16" aria-hidden="true"><use href="#dsw-icon-${name}"></use></svg>`
    : ''
  // DSH's sprite has no check icon (0.2.2-rc.5), so the selected choice's mark is drawn here (QA03).
  const checkMark = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>'
  const groups = () => [
    { id: 'theme', label: t('more-menu.appearance'), icon: 'light-outline-medium', current: ctx.theme.getTheme().preference,
      choose: id => ctx.theme.setTheme(id),
      choices: [['light', t('more-menu.light'), 'light-outline-medium'], ['dark', t('more-menu.dark'), 'dark-outline-medium'],
        ['system', t('more-menu.system'), 'followsystem-outline-medium']] },
    { id: 'locale', label: t('more-menu.language'), icon: 'globe-outline-medium', current: ctx.locale.getSnapshot().active,
      choose: id => ctx.locale.setLocale(id), choices: figLocales.filter(id => ctx.locale.getSnapshot().locales.some(item => item.id === id))
         .map(id => [id, t(id === 'zh' ? 'more-menu.chinese' : 'more-menu.english')]) }
  ]
  let flyout
  const closeFlyout = () => { flyout?.remove(); flyout = undefined }

  function row(template, group, menu) {
    const wrap = template.parentElement.cloneNode(false)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = template.className
    button.setAttribute('role', 'menuitem')
    button.setAttribute('aria-haspopup', 'menu')
    button.dataset.figMore = group.id
    const [iconClass, labelClass] = [...template.children].map(child => child.className)
    button.innerHTML = `<span aria-hidden="true" class="${iconClass}">${svg(group.icon)}</span><span class="${labelClass}"></span>`
      + `<span aria-hidden="true" style="margin-left:auto;display:flex">${svg('chevron-right-outline-medium')}</span>`
    button.children[1].textContent = group.label
    const open = () => openFlyout(button, group, menu, iconClass, labelClass)
    button.addEventListener('mouseenter', open)
    button.addEventListener('focus', open)
    button.addEventListener('click', open)
    wrap.append(button)
    return wrap
  }

  function openFlyout(anchor, group, menu, iconClass, labelClass) {
    if (flyout?.dataset.figMore === group.id) return
    closeFlyout()
    flyout = menu.cloneNode(false)
    flyout.removeAttribute('style')
    flyout.dataset.figMore = group.id
    const material = menu.firstElementChild?.cloneNode(false)
    const list = menu.querySelector('[role="presentation"]')?.cloneNode(false) ?? document.createElement('div')
    if (material) flyout.append(material)
    flyout.append(list)
    for (const [id, label, icon] of group.choices) {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = anchor.className
      button.setAttribute('role', 'menuitemradio')
      button.setAttribute('aria-checked', String(id === group.current))
      const glyph = group.id === 'locale' ? languageIconMarkup(id) : icon ? svg(icon) : ''
      button.innerHTML = (glyph ? `<span aria-hidden="true" class="${iconClass}">${glyph}</span>` : '') + `<span class="${labelClass}"></span>`
        + `<span aria-hidden="true" style="margin-left:auto;display:flex;padding-left:16px;color:var(--dsw-alias-state-business-primary);visibility:${id === group.current ? 'visible' : 'hidden'}">${checkMark}</span>`
      button.children[glyph ? 1 : 0].textContent = label
      button.addEventListener('pointerdown', event => { event.preventDefault(); group.choose(id); closeFlyout() })
      button.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); group.choose(id); closeFlyout() } })
      const wrap = anchor.parentElement.cloneNode(false)
      wrap.append(button)
      list.append(wrap)
    }
    const menuBox = menu.getBoundingClientRect()
    const rowBox = anchor.getBoundingClientRect()
    Object.assign(flyout.style, { position: 'fixed', left: '8px', top: '0px', zIndex: 2147483000, minWidth: '180px',
      maxWidth: 'calc(100vw - 16px)', maxHeight: innerHeight - 16 + 'px' })
    document.body.append(flyout)
    // Prefer the side of the account menu, but clamp the flyout at narrow widths.
    const right = menuBox.right + 6
    const left = right + flyout.offsetWidth <= innerWidth - 8 ? right : menuBox.left - 6 - flyout.offsetWidth
    flyout.style.left = Math.max(8, Math.min(left, innerWidth - 8 - flyout.offsetWidth)) + 'px'
    flyout.style.top = Math.max(8, Math.min(rowBox.top - 6, innerHeight - 8 - flyout.offsetHeight)) + 'px'
  }

  /** A plain row in the menu's own classes; it closes the menu through its trigger, as DSH's rows close it. */
  function teamRow(template, entry) {
    const wrap = template.parentElement.cloneNode(false)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = template.className
    button.setAttribute('role', 'menuitem')
    button.dataset.figTeam = ''
    const [iconClass, labelClass] = [...template.children].map(child => child.className)
    button.innerHTML = `<span aria-hidden="true" class="${iconClass}">${svg('users-outline-medium')}</span><span class="${labelClass}"></span>`
    button.children[1].textContent = entry.label()
    button.addEventListener('click', () => {
      /** @type {HTMLElement | null} */ (document.querySelector(accountTrigger))?.click()
      entry.run()
    })
    wrap.append(button)
    return wrap
  }

  function extend(menu) {
    if (menu.dataset.figMore !== undefined) return
    const settings = menu.querySelector('button[role="menuitem"]')
    const glyph = settings?.querySelector('svg use')?.getAttribute('href')
    if (!settings || !glyphIs(glyph, 'settings-outline') ||
      settings.parentElement?.parentElement?.firstElementChild !== settings.parentElement) return
    menu.dataset.figMore = ''
    const separator = document.createElement('div')
    separator.setAttribute('role', 'separator')
    separator.style.cssText = 'height:.5px;margin:4px 10px;background:var(--dsw-alias-border-l3)'
    settings.parentElement.after(...groups().map(group => row(settings, group, menu)), separator)
    // DSH's rows are found by their own glyphs (paper plane: contact; person: sign-in, shown only while signed out).
    const ownRows = () => [...menu.querySelectorAll('button[role="menuitem"]:not([data-fig-more], [data-fig-team])')]
    const feedback = ownRows().find(item => glyphIs(item.querySelector('svg use')?.getAttribute('href'), 'paper-plane-outline'))
    if (teamEntry) {
      separator.after(teamRow(settings, teamEntry))
      // Same build, user 2026-12-02: no 意见反馈 here, and DSH's DeepSeek 登录 reads 登录个人版 beside 登录协作版.
      for (const item of ownRows()) {
        if (glyphIs(item.querySelector('svg use')?.getAttribute('href'), 'user-outline') && item.children[1]) item.children[1].textContent = t('more-menu.signInPersonal')
      }
    } else if (feedback) {
      // A build without Cowork (the open-source personal edition, NOTICE 2026-12-02): 了解协作版 takes 意见反馈's place
      // and opens Fig Cowork's main site in the system browser (user 2026-12-20; DSH's window-open handler sends it there).
      feedback.parentElement.after(teamRow(settings, {
        label: () => t('more-menu.learnTeam'),
        run: () => { window.open(teamSiteUrl, '_blank', 'noopener,noreferrer') }
      }))
    }
    if (feedback) /** @type {HTMLElement} */ (feedback.parentElement).style.display = 'none'
    // Other rows close the flyout, as a submenu would.
    for (const other of menu.querySelectorAll('button[role="menuitem"]:not([data-fig-more])')) other.addEventListener('mouseenter', closeFlyout)
  }

  return { extend, closeFlyout, hasFlyout: () => flyout !== undefined }
}

export function extendMoreMenu(ctx) {
  if (!ctx.theme || !ctx.locale) return () => {}
  const { labelAccountTrigger, restoreAccountLabel } = signInTrigger(ctx)
  const { extend, closeFlyout, hasFlyout } = preferenceRows(ctx)
  // Both before paint: the trigger never shows DSH's own look, and rows go in as the menu opens or closes with it.
  const stopTrigger = watchPage({ name: 'account trigger', timing: 'sync', childList: true, attributes: ['data-signed-out', 'aria-label'],
    within: '[data-slot="sidebar"]', run: labelAccountTrigger })
  const stopMenus = watchPage({ name: 'account menu rows', timing: 'sync', childList: true, within: '[role="menu"]', ignore: null, run: () => {
    const opened = document.querySelector(`${accountTrigger}[aria-expanded="true"]`)
    if (opened) for (const menu of document.querySelectorAll('[role="menu"][data-menu-material]:not([data-fig-more], .fig-cowork-menu)')) extend(menu)
    if (hasFlyout() && (!opened || !document.querySelector('[role="menu"][data-fig-more=""]'))) closeFlyout()
  } })
  const unsubscribe = ctx.locale.subscribe(labelAccountTrigger)
  labelAccountTrigger()
  return () => { stopTrigger(); stopMenus(); unsubscribe(); restoreAccountLabel(); closeFlyout() }
}
