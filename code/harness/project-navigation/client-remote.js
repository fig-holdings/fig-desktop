import { deviceStateText, sessionsBridge } from './client-devices.js'
import { t } from './client-locale.js'
import { deviceMenuMessage, embedControlsMessage, embedLayoutMessage, embedParams, embedThemeMessage } from '../shared/page-contract.ts'

// A device's Session opened in place (multi-device sessions, phase 4): that Mac's page framed over this page's
// conversation area (fig-skin client-embed.js there shows only the Session), the device menu its device mark asks for,
// and which Session stays open until the user goes back to this Mac's work. The sidebar rows are client-devices.js.

/** @typedef {import('./client-devices.js').RemoteView} RemoteView */
/** @typedef {import('./client-devices.js').RemoteTarget} RemoteTarget */

const opener = () => { const api = sessionsBridge(); return api && typeof api.open === 'function' ? api : undefined }

export function remoteConversationView(react, createPortal) {
  const h = react.createElement

  /**
   * The opened device Session over this page's conversation area: that Mac's page in a frame (fig-skin client-embed.js
   * there), or why it cannot show (offline, older Fig). Its device mark asks this page for the device menu.
   * @param {{target: RemoteTarget, view: RemoteView, openDevices: () => void, theme: 'light' | 'dark'}} props
   */
  function RemoteConversation({ target, view, openDevices, theme }) {
    const { useState, useEffect, useRef } = react
    // The frame starts in this page's theme (a URL parameter) and follows later changes by message, without reloading.
    const startTheme = useRef(theme)
    const device = view.devices.find(item => item.id === target.device)
    const host = useMainPanelHost(useState, useEffect)
    const [origin, setOrigin] = useState(/** @type {string | null} */ (null))
    const [failed, setFailed] = useState(false)
    const [menu, setMenu] = useState(/** @type {{left:number,top:number} | null} */ (null))
    const frame = useRef(/** @type {HTMLIFrameElement | null} */ (null))
    const online = device?.state === 'online'
    const ready = online && device?.seenAt !== undefined && device.embed === true
    useEffect(() => {
      setOrigin(null); setFailed(false)
      if (!ready) return
      let live = true
      Promise.resolve(opener()?.open(target.device)).then(value => { if (live) { if (typeof value?.origin === 'string') setOrigin(value.origin); else setFailed(true) } }, () => { if (live) setFailed(true) })
      return () => { live = false }
    }, [target.device, target.session, ready])
    useEffect(() => {
      const listen = event => {
        if (!origin || event.origin !== origin || event.source !== frame.current?.contentWindow || event.data?.type !== deviceMenuMessage) return
        const box = frame.current.getBoundingClientRect(), rect = event.data.rect ?? {}
        if (![rect.left, rect.bottom, rect.right].every(Number.isFinite)) return
        setMenu({ left: Math.max(8, Math.min(box.left + rect.right - 280, innerWidth - 288)), top: box.top + rect.bottom + 6 })
      }
      addEventListener('message', listen)
      return () => removeEventListener('message', listen)
    }, [origin])
    useEffect(() => {
      if (origin) frame.current?.contentWindow?.postMessage({ type: embedThemeMessage, theme }, origin)
    }, [theme, origin])
    // This page's controls that float over the frame's header (product title, back/forward, the folded sidebar's
    // toggle): the frame starts its header after them. Measured twice a second while open, sent when it changes.
    useEffect(() => {
      if (!origin) return
      let sent = -1
      const measure = () => {
        const box = frame.current?.getBoundingClientRect()
        if (!box) return
        let right = box.left
        for (const node of document.querySelectorAll('[data-fig-product-title], [data-fig-page-navigation], [data-fig-rail-toggle]')) {
          const r = node.getBoundingClientRect()
          if (r.width > 0 && r.height > 0 && r.top < box.top + 44 && r.bottom > box.top && r.right > box.left && getComputedStyle(node).visibility !== 'hidden') right = Math.max(right, r.right)
        }
        const inset = right > box.left ? Math.ceil(right - box.left + 12) : 0
        if (inset === sent) return
        sent = inset
        frame.current?.contentWindow?.postMessage({ type: embedLayoutMessage, inset }, origin)
      }
      const timer = setInterval(measure, 500)
      const onLoad = () => { sent = -1; measure() }
      const node = frame.current
      node?.addEventListener('load', onLoad)
      measure()
      return () => { clearInterval(timer); node?.removeEventListener('load', onLoad) }
    }, [origin])
    // No-drag holes over the frame's header controls (the window's top strip would take their clicks), from its report.
    const [holes, setHoles] = useState(/** @type {{left:number,top:number,right:number,bottom:number}[]} */ ([]))
    useEffect(() => {
      setHoles([])
      const listen = event => {
        if (!origin || event.origin !== origin || event.source !== frame.current?.contentWindow || event.data?.type !== embedControlsMessage) return
        const boxes = Array.isArray(event.data.boxes) ? event.data.boxes.slice(0, 40) : []
        setHoles(boxes.filter(item => ['left', 'top', 'right', 'bottom'].every(key => Number.isFinite(item?.[key]))))
      }
      addEventListener('message', listen)
      return () => removeEventListener('message', listen)
    }, [origin])
    const reconnect = () => { setMenu(null); setFailed(false); sessionsBridge()?.reconnect(target.device) }
    const name = device?.name ?? ''
    let body
    if (device && (device.state === 'incompatible' || (online && device.seenAt !== undefined && !device.embed)))
      body = h(Notice, { text: t('devices.olderFig', { device: name }) })
    else if (!device || (!online && device.state !== 'connecting'))
      body = h(Notice, { text: t('devices.deviceOffline', { device: name }), action: t('devices.reconnect'), onAction: reconnect })
    else if (failed) body = h(Notice, { text: t('devices.couldNotOpen', { device: name }), action: t('devices.reconnect'), onAction: reconnect })
    else if (!origin) body = h(Notice, { text: t('devices.status.connecting') + '…' })
    else {
      const url = new URL('/', origin)
      url.searchParams.set(embedParams.session, target.session)
      url.searchParams.set(embedParams.device, name)
      url.searchParams.set(embedParams.parent, location.origin)
      url.searchParams.set(embedParams.theme, startTheme.current)
      body = h('iframe', { ref: frame, key: origin + target.session, onLoad: () => frame.current?.contentWindow?.postMessage({ type: embedThemeMessage, theme }, origin), className: 'fig-remote-frame', src: url.href, title: name, 'data-fig-remote-frame': target.device })
    }
    return h(react.Fragment, null, h('style', null, css), host && createPortal(h('div', { className: 'fig-remote', 'data-fig-remote-session': target.session },
      body,
      menu && h(DeviceMenu, { position: menu, device, close: () => setMenu(null), reconnect, manage: () => { setMenu(null); openDevices() } }),
      origin && holes.length > 0 && h(Holes, { holes, frame })), host))
  }

  /** Transparent no-drag boxes over the frame's header controls; clicks pass through them to the frame. */
  function Holes({ holes, frame }) {
    const box = frame.current?.getBoundingClientRect()
    if (!box) return null
    return createPortal(h('div', { 'data-fig-remote-holes': '' }, holes.map((hole, index) => h('div', { key: index, className: 'fig-remote-hole',
      style: { left: box.left + hole.left, top: box.top + hole.top, width: hole.right - hole.left, height: hole.bottom - hole.top } }))), document.body)
  }

  function Notice({ text, action, onAction }) {
    return h('div', { className: 'fig-remote-notice', role: 'status' }, h('p', null, text), action && h('button', { type: 'button', className: 'fig-remote-button', onClick: onAction }, action))
  }

  function DeviceMenu({ position, device, close, reconnect, manage }) {
    const { useEffect, useRef } = react
    const ref = useRef(/** @type {HTMLDivElement | null} */ (null))
    useEffect(() => {
      ref.current?.querySelector('button')?.focus()
      const away = event => { if (!ref.current?.contains(event.target)) close() }
      const key = event => { if (event.key === 'Escape') close() }
      addEventListener('pointerdown', away, true); addEventListener('keydown', key, true); addEventListener('blur', close)
      return () => { removeEventListener('pointerdown', away, true); removeEventListener('keydown', key, true); removeEventListener('blur', close) }
    }, [])
    return createPortal(h('div', { ref, role: 'menu', className: 'fig-remote-menu', style: position, 'data-fig-device-menu': device?.id ?? '' },
      h('div', { className: 'fig-remote-menu-head' }, h('div', { className: 'fig-remote-menu-name' }, device?.name ?? ''),
        h('div', { className: 'fig-remote-menu-state', 'data-state': device?.state ?? 'offline' }, h('span', { className: 'fig-remote-menu-dot', 'aria-hidden': true }), device ? deviceStateText(device) : t('devices.status.offline'))),
      h('button', { type: 'button', role: 'menuitem', className: 'fig-remote-menu-item', onClick: reconnect }, t('devices.reconnect')),
      h('button', { type: 'button', role: 'menuitem', className: 'fig-remote-menu-item', onClick: manage }, t('devices.manage'))), document.body)
  }

  return { RemoteConversation }
}

/** One host element over the conversation area (DSH's main panel) while a device Session is open. */
function useMainPanelHost(useState, useEffect) {
  const [host, setHost] = useState(/** @type {Element | null} */ (null))
  useEffect(() => {
    const element = document.createElement('div')
    element.setAttribute('data-fig-remote-host', '')
    let frame = 0
    const place = () => {
      frame = 0
      const panel = document.querySelector('[class*="_frame"] [class*="_mainPanel"]')
      if (panel && element.parentElement !== panel) panel.append(element)
      setHost(element.isConnected ? element : null)
    }
    const observer = new MutationObserver(() => { if (!element.isConnected && !frame) frame = requestAnimationFrame(place) })
    observer.observe(document.body, { childList: true, subtree: true })
    place()
    return () => { observer.disconnect(); cancelAnimationFrame(frame); element.remove() }
  }, [])
  return host
}

/**
 * Which device Session is open over the conversation area, until the user goes back to this Mac's work: a Session row,
 * New Session or a panel in the sidebar, or another conversation shown here.
 */
export function useOpenedRemote(useState, useEffect) {
  const [opened, setOpened] = useState(/** @type {RemoteTarget | null} */ (null))
  useEffect(() => {
    if (!opened) return
    const leave = event => {
      const target = event.target instanceof Element ? event.target : null
      if (!target?.closest('[data-slot="sidebar"]') || target.closest('[data-fig-device-host]')) return
      if (target.closest('[data-row-key^="session:"],[data-slot="sidebar.session.action"],[data-slot="sidebar.panellist"]')) setOpened(null)
    }
    const shown = () => document.querySelector('[data-slot="main.conversation"] [data-conversation-session]')?.getAttribute('data-conversation-session') ?? ''
    let before = shown()
    // DSH fills an empty conversation area with a blank Session of its own; only a change from one Session to another is the user's.
    const observer = new MutationObserver(() => { const now = shown(); if (now === before) return; const was = before; before = now; if (was && now) setOpened(null) })
    observer.observe(document.querySelector('[data-slot="main"]') ?? document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-conversation-session'] })
    addEventListener('click', leave, true)
    return () => { removeEventListener('click', leave, true); observer.disconnect() }
  }, [opened])
  return [opened, setOpened]
}

const css = `
[class*="_mainPanel"]:has(>[data-fig-remote-host]>.fig-remote){position:relative}
[data-fig-remote-host]{display:contents}
.fig-remote{position:absolute;inset:0;z-index:20;display:flex;background:var(--dsw-alias-background-default,Canvas);border-radius:inherit;overflow:hidden}
.fig-remote-hole{position:fixed;z-index:2147483647;pointer-events:none;-webkit-app-region:no-drag}
.fig-remote-frame{flex:1;width:100%;height:100%;border:0;background:transparent}
.fig-remote-notice{margin:auto;display:flex;flex-direction:column;align-items:center;gap:12px;max-width:360px;text-align:center;font-size:14px;color:var(--dsw-alias-label-secondary,inherit)}
.fig-remote-notice p{margin:0}
.fig-remote-button{height:30px;padding:0 14px;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:transparent;color:inherit;font:inherit;cursor:pointer}
.fig-remote-menu{position:fixed;z-index:1000;width:280px;padding:6px;border-radius:12px;background:var(--dsw-alias-background-elevated,Canvas);color:var(--dsw-alias-label-default,CanvasText);box-shadow:0 8px 28px rgba(0,0,0,.18),0 0 0 1px color-mix(in srgb,currentColor 10%,transparent)}
.fig-remote-menu-head{padding:8px 10px 10px;margin-bottom:4px;border-bottom:1px solid color-mix(in srgb,currentColor 10%,transparent)}
.fig-remote-menu-name{font-size:14px;font-weight:500}
.fig-remote-menu-state{display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12px;color:var(--dsw-alias-label-caption)}
.fig-remote-menu-dot{width:7px;height:7px;border-radius:50%;background:#e5a50a}
.fig-remote-menu-state[data-state=online] .fig-remote-menu-dot{background:#22a06b}
.fig-remote-menu-item{display:block;width:100%;height:32px;padding:0 10px;border:0;border-radius:8px;background:transparent;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer}
.fig-remote-menu-item:hover,.fig-remote-menu-item:focus-visible{background:color-mix(in srgb,currentColor 8%,transparent);outline:none}
`
