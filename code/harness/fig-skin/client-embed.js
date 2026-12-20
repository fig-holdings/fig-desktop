import { deviceMenuMessage, embedControlsMessage, embedLayoutMessage, embedParams, embedThemeMessage } from '../shared/page-contract.ts'
import { t } from './client-locale.js'

// Multi-device sessions plan, phase 4, on the Mac that runs the Session: Fig on another of the user's Macs frames this
// page (project-navigation client-remote.js) with ?fig-embed=<Session>&fig-device=<name>&fig-parent=<its origin>.
// This page then shows only that Session's conversation, and a device mark beside its title whose menu the framing
// page draws (it knows the connection). DSH 0.2.2-rc.5 layout classes, like the rest of fig-skin's page CSS.

/** The framing request, or undefined when this page is not framed for one Session by a loopback Fig page. */
export function embedRequest() {
  const query = new URLSearchParams(location.search)
  const session = query.get(embedParams.session), parent = query.get(embedParams.parent)
  if (!session || !parent || window.top === window || session.length > 200) return undefined
  let origin
  try { origin = new URL(parent).origin } catch { return undefined }
  if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) return undefined
  const theme = query.get(embedParams.theme)
  return { session, device: (query.get(embedParams.device) ?? '').slice(0, 80), parent: origin, theme: theme === 'dark' || theme === 'light' ? theme : undefined }
}

const css = `
html[data-fig-embed] [class*="_frame"]>[class*="_sidebarCol"],html[data-fig-embed] [class*="_frame"]>[class*="_handle"]{display:none!important}
html[data-fig-embed] [class*="_frame"]>[class*="_centerCol"]{grid-column:1/-1!important;width:100%!important;max-width:none!important}
html[data-fig-embed] [data-conversation-header-leading]{display:none!important}
html[data-fig-embed] [data-sidebar-opener]{display:none!important}
html[data-fig-embed] :is([data-fig-product-title],[data-fig-page-navigation],[data-fig-rail-toggle]){display:none!important}
html[data-fig-embed] *,html[data-fig-embed] *::before{-webkit-app-region:no-drag!important}
html[data-fig-embed][data-fig-embed-inset] [data-slot="conversation.header"]>header{padding-left:var(--fig-embed-inset)!important}
html[data-fig-embed] [class*="_mainPanel"]{margin:0!important;border-radius:0!important;border:0!important;box-shadow:none!important}
.fig-embed-device{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:0;border-radius:6px;background:transparent;color:inherit;cursor:pointer}
.fig-embed-device:hover{background:color-mix(in srgb,currentColor 8%,transparent)}
.fig-embed-device-dot{position:absolute;top:5px;right:4px;width:7px;height:7px;border-radius:50%;background:#22a06b;box-shadow:0 0 0 1.5px var(--dsw-alias-background-default,#fff)}
`

/** Lays this page out as one conversation, opens the Session, and adds the device mark to its title row. */
export function installEmbed(ctx, react, request) {
  const h = react.createElement
  document.documentElement.setAttribute('data-fig-embed', '')
  const style = document.createElement('style')
  style.textContent = css
  document.head.append(style)
  let tries = 0
  const timer = setInterval(() => {
    const shown = document.querySelector(`[data-conversation-session="${CSS.escape(request.session)}"]`)
    if (shown || ++tries > 60) { clearInterval(timer); return }
    if (tries % 4 === 1) Promise.resolve().then(() => ctx.uiWorkspace.openSession(request.session)).catch(() => {})
  }, 500)
  ctx.effect(() => () => { clearInterval(timer); style.remove(); document.documentElement.removeAttribute('data-fig-embed') })

  // The framing page's light or dark theme, on this page only: ThemeRuntime's own preference and publish (DSH 0.2.2-rc.5)
  // without its setTheme, which would write the Host settings, i.e. change this Mac's own choice. When this Mac's settings
  // are adopted again (theme/change), the framing page's theme is put back.
  let wanted = request.theme
  const follow = () => {
    const runtime = /** @type {any} */ (ctx.theme)
    if (!wanted || !runtime || typeof runtime.publish !== 'function' || runtime.preference === wanted) return
    runtime.preference = wanted
    runtime.publish()
  }
  follow()
  ctx.effect(() => ctx.on('theme/change', follow))
  const message = event => {
    if (event.source !== window.parent || event.origin !== request.parent) return
    if (event.data?.type === embedThemeMessage && (event.data.theme === 'light' || event.data.theme === 'dark')) { wanted = event.data.theme; follow() }
    // The framing page's own controls float over this header's left end when its sidebar is folded: start the header after them.
    if (event.data?.type === embedLayoutMessage && Number.isFinite(event.data.inset)) {
      const inset = Math.max(0, Math.min(400, Math.round(event.data.inset)))
      document.documentElement.toggleAttribute('data-fig-embed-inset', inset > 0)
      document.documentElement.style.setProperty('--fig-embed-inset', inset + 'px')
    }
  }
  addEventListener('message', message)
  ctx.effect(() => () => removeEventListener('message', message))

  // The framing window's top strip drags the window, which takes clicks before they reach this frame: report this
  // header's controls so the framing page opens no-drag holes over them (project-navigation client-remote.js).
  let reported = '', frame = 0
  const report = () => {
    frame = 0
    const boxes = [...document.querySelectorAll('[data-slot="conversation.header"] :is(button, a[href], input, [role=tab], [role=button])')]
      .map(node => node.getBoundingClientRect()).filter(box => box.width > 0 && box.height > 0 && box.top < 80)
      .slice(0, 40).map(box => ({ left: Math.floor(box.left), top: Math.floor(box.top), right: Math.ceil(box.right), bottom: Math.ceil(box.bottom) }))
    const text = JSON.stringify(boxes)
    if (text === reported) return
    reported = text
    window.parent.postMessage({ type: embedControlsMessage, boxes }, request.parent)
  }
  const later = () => { if (!frame) frame = requestAnimationFrame(report) }
  const observer = new MutationObserver(later)
  observer.observe(document.body, { childList: true, subtree: true, attributes: true })
  addEventListener('resize', later)
  const again = setInterval(() => { reported = ''; later() }, 5000)
  later()
  ctx.effect(() => () => { observer.disconnect(); removeEventListener('resize', later); clearInterval(again); cancelAnimationFrame(frame) })

  function DeviceMark() {
    const label = t('embed.onDevice', { device: request.device })
    return h('button', { type: 'button', className: 'fig-embed-device', 'data-fig-embed-device': '', 'aria-label': label, title: label,
      onClick: event => {
        const rect = event.currentTarget.getBoundingClientRect()
        window.parent.postMessage({ type: deviceMenuMessage, rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom } }, request.parent)
      } },
      h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 4, y: 5, width: 16, height: 11, rx: 1.5 }), h('path', { d: 'M2 19h20' })),
      h('span', { className: 'fig-embed-device-dot', 'aria-hidden': true }))
  }
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({ name: 'conversation.session.header.actions', id: 'fig-embed-device', order: -100 }, DeviceMark))
}
