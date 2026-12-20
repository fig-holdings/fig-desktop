import { slotEntries } from '../shared/dsh-internals.js'

/**
 * Notices floating over the sidebar's foot, for other plugins: Fig Cowork's 「有更新，重启后生效」 (Fig Cowork NOTICE
 * 2026-12-13, #36). DSH 0.2.2-rc.5 has no seat there and lays the foot out itself (Fig's footer CSS turns it into one
 * row in the team edition), so fig-skin declares this list slot on a hidden footer action and draws it through a portal
 * into a stack it puts before the foot. Desktop and cloud alike.
 *
 * Wide sidebar: the stack floats over the page (it takes no height), its bottom edge on the account row's top, so it
 * covers the footer actions (subscription rings, settings) and grows upward (user 2026-12-13). Collapsed rail: the stack
 * sits in the flow above the foot, as a row, for a notice's small mark.
 *
 * Register: `ctx.slots.inject('fig.sidebar.notice', () => ctx.slots.register({ name: 'fig.sidebar.notice', id, order }, Notice))`.
 * Notices go by `order`, top to bottom, each the sidebar's full width; the component draws its own card (background,
 * shadow, text, button, close) and receives `{ wide }` (false in the rail, where it shows a mark only or nothing).
 * With no registration nothing is there.
 */
export const sidebarNoticeSlot = 'fig.sidebar.notice'
export const sidebarNoticeRow = 'data-fig-sidebar-notices'
const anchor = 'data-fig-sidebar-notice-host'
const stack = 'data-fig-sidebar-notice-stack'
/** How far the stack's bottom sits below the foot's top: down to 4px above the account row. */
const drop = '--fig-sidebar-notice-drop'

// DSH 0.3 wraps each list-slot item in [data-slot-item]: the anchor's wrapper hides, and the slot with it when that is
// its only item.
export const sidebarNoticeCss = `
[data-slot="sidebar.footer.action"]:has(> [data-slot-item]:only-child > [${anchor}]:only-child){display:none!important}
[data-slot="sidebar.footer.action"] > [data-slot-item]:has(> [${anchor}]:only-child){display:none!important}
[${anchor}]{display:none!important}
[${sidebarNoticeRow}]{flex:none;position:relative;height:0;min-width:0;width:100%;z-index:30}
[${sidebarNoticeRow}] > [${stack}]{position:absolute;left:0;right:0;bottom:var(${drop},0px);display:flex;flex-direction:column;gap:6px;min-width:0;box-sizing:border-box}
[data-sidebar-collapsed] [${sidebarNoticeRow}]{height:auto;margin-top:4px}
[data-sidebar-collapsed] [${sidebarNoticeRow}] > [${stack}]{position:static;align-items:center;gap:4px}
`

/** @param {typeof import('react')} react @param {(node: any, container: Element) => any} createPortal @param {any} ctx */
export function sidebarNoticeHost(react, createPortal, ctx) {
  const { createElement: h, useEffect, useRef, useState } = react
  const count = () => [...slotEntries(ctx, sidebarNoticeSlot)].length

  return function SidebarNoticeHost({ renderSlot, wide }) {
    const marker = useRef(/** @type {HTMLElement | null} */ (null))
    const [row, setRow] = useState(/** @type {HTMLElement | null} */ (null))
    const [registered, setRegistered] = useState(count)
    useEffect(() => {
      const off = ctx.on?.('slots/changed', key => { if (key === sidebarNoticeSlot) setRegistered(count()) })
      setRegistered(count())
      return () => { if (typeof off === 'function') off() }
    }, [])
    useEffect(() => {
      if (!registered) return
      /** @type {(() => void) | undefined} */
      let detach
      // Puts the stack before the foot; false while the marker is not inside DSH's foot yet.
      const attach = () => {
        const foot = marker.current?.closest('[class*="_footArea"]')
        if (!foot?.parentElement) return false
        const element = document.createElement('div')
        element.setAttribute(sidebarNoticeRow, '')
        const inner = document.createElement('div')
        inner.setAttribute(stack, '')
        element.append(inner)
        foot.before(element)
        // The account row (DSH's settings area) may move as the foot reflows; keep the stack's bottom on its top.
        const place = () => {
          const account = foot.querySelector('[class*="_settingsArea"]')
          const offset = account ? Math.max(0, account.getBoundingClientRect().top - element.getBoundingClientRect().top) : 0
          element.style.setProperty(drop, `${4 - offset}px`)
        }
        const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
        observer?.observe(foot)
        place()
        setRow(inner)
        detach = () => { observer?.disconnect(); element.remove(); setRow(null) }
        return true
      }
      // The foot may not be laid out yet when the first notice registers: try again as the page changes, instead of
      // leaving the notices out until the registrations drop to none and come back (review 15, B2).
      const waiting = attach() || typeof MutationObserver !== 'function' ? undefined
        : new MutationObserver(() => { if (attach()) waiting?.disconnect() })
      waiting?.observe(document.body, { childList: true, subtree: true })
      return () => { waiting?.disconnect(); detach?.() }
    }, [registered > 0])
    return h('span', { ref: marker, [anchor]: '', hidden: true },
      row && registered > 0 && typeof renderSlot === 'function' ? createPortal(renderSlot(sidebarNoticeSlot, { wide }), row) : null)
  }
}
