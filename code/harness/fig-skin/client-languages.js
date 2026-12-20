// Fig offers Chinese and English only (the main process, the startup page and Fig's own page text follow DSH's
// language in those two). DSH 0.2.2 registers six more languages with no switch to leave them out, and its
// Language row renders choices as plain menu items labelled by language name. This local DOM adaptation hides
// those six in any open menu that also lists 中文 and English, which only the Language row's menu does.
// Removal condition: DSH lets a deployment choose its languages. Covered by tests/language-smoke.mjs.

import { watchPage } from '../shared/page-observer.js'

/** The locales Fig offers. */
export const figLocales = ['zh', 'en']

/** Hides the other languages' rows while their menu is open. */
export function limitLanguageMenu(ctx) {
  if (!ctx.locale) return () => {}
  const labels = () => {
    const locales = ctx.locale.getSnapshot().locales
    return {
      kept: locales.filter(item => figLocales.includes(item.id)).map(item => item.label),
      hidden: new Set(locales.filter(item => !figLocales.includes(item.id)).map(item => item.label))
    }
  }
  const limit = () => {
    const { kept, hidden } = labels()
    for (const menu of document.querySelectorAll('[role="menu"]')) {
      const items = [...menu.querySelectorAll('[role="menuitem"]')]
      const names = items.map(item => item.textContent.trim())
      if (!kept.every(label => names.includes(label))) continue
      for (const item of items) if (hidden.has(item.textContent.trim())) /** @type {HTMLElement} */ (item.parentElement ?? item).hidden = true
    }
  }
  // Before paint, so the hidden rows never show; menus may open anywhere, conversations included.
  return watchPage({ name: 'language menu', timing: 'sync', childList: true, within: '[role="menu"]', ignore: null, run: limit })
}

// Cowork #128 (user 2026-12-15): the cloud workbench takes the language the person signed in to Fig Cowork with. Cowork
// writes it to the workbench host as the readable cookie `__Host-cowork-lang` (zh / en) at each sign-in. It applies when
// it differs from the one applied last, so a later sign-in from the English site switches to English, while a choice
// made in the workbench afterwards (DSH keeps it) stays until the sign-in language changes. The desktop does not use it.
export const loginLanguageCookie = '__Host-cowork-lang'
const appliedKey = 'fig.cowork-login-language'

/** The sign-in language in `cookie` (document.cookie), when it is one Fig offers. */
export function loginLanguage(cookie) {
  for (const part of String(cookie ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at < 0 || part.slice(0, at).trim() !== loginLanguageCookie) continue
    const value = decodeURIComponent(part.slice(at + 1).trim())
    return figLocales.includes(value) ? value : undefined
  }
  return undefined
}

/** The language to switch to now, or undefined: the cookie's, when it is new since the last one applied. */
export const loginLanguageToApply = (cookie, applied) => {
  const language = loginLanguage(cookie)
  return language && language !== applied ? language : undefined
}

/** In the cloud workbench, switches to the sign-in language once per new sign-in language. */
export function followLoginLanguage(ctx, profile) {
  let active = true
  void profile.ready.then(value => {
    if (!active || value?.host !== 'cloud' || !ctx.locale) return
    let applied
    try { applied = localStorage.getItem(appliedKey) ?? undefined } catch {}
    const language = loginLanguageToApply(document.cookie, applied)
    if (!language) return
    const snapshot = ctx.locale.getSnapshot()
    // Recorded as applied only once it is, or is already, the language: one not yet offered is tried again next time
    // (code review 16, P9).
    if (snapshot.active !== language) {
      if (!snapshot.locales.some(item => item.id === language)) return
      ctx.locale.setLocale(language)
    }
    try { localStorage.setItem(appliedKey, language) } catch {}
  })
  return () => { active = false }
}
