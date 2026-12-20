import { deviceStatusKey, t } from './client-locale.js'
import { devicesBridge } from '../shared/page-contract.ts'

// Multi-device sessions (personal Profile only): the user's other Macs' Sessions in the sidebar, from Fig's main process
// (app/main/device-sessions.ts through window.__FIG_DEVICES__). A device's Session of a Workspace this Mac also has is
// shown at the end of that Workspace's group; the rest are grouped by device below the list. Opening one frames that
// Mac's page over the conversation area (client-remote.js). Same compatibility adapter as client.js: DSH 0.3.0-rc.2 row keys.

/** @typedef {{id:string,title?:string,updatedAt:number,running:boolean}} RemoteSession */
/** @typedef {{device:string,workspaceId?:string,label?:string,sessions:RemoteSession[]}} RemoteGroup */
/** @typedef {{id:string,name:string,state:string,seenAt?:number,embed?:boolean}} RemoteDevice */
/** @typedef {{device:string,session:string}} RemoteTarget */
/** @typedef {{devices:RemoteDevice[],groups:RemoteGroup[]}} RemoteView */

/** The bridge with the Sessions view, or undefined when this Fig has none (Web, or an older shell). */
export const sessionsBridge = () => {
  const value = devicesBridge()
  return value && typeof value.sessions === 'function' && typeof value.subscribeSessions === 'function' ? value : undefined
}

/** A device's state in the sidebar and the device menu: an `error` link reads as offline there. */
export const deviceStateText = device => t(deviceStatusKey[device.state === 'online' || device.state === 'incompatible' || device.state === 'connecting' ? device.state : 'offline'])

/** The main process's view, kept current; null when this Fig has no such bridge (Web, or an older shell). */
export function useRemoteSessions(useState, useEffect) {
  const [view, setView] = useState(/** @type {RemoteView | null} */ (null))
  useEffect(() => {
    const api = sessionsBridge()
    if (!api) return
    let live = true
    const accept = value => { if (live && value && Array.isArray(value.devices) && Array.isArray(value.groups)) setView(value) }
    const off = api.subscribeSessions(accept)
    api.sessions().then(accept, () => {})
    return () => { live = false; off() }
  }, [])
  return view
}

/**
 * One host element at the end of each Workspace group the view joins (`workspace:<id>` rows), and one below the session
 * tree for the rest. Moves a host back to the end of its group when DSH appends rows after it.
 */
export function useRemoteHosts(useState, useEffect, workspaceIds) {
  const [hosts, setHosts] = useState(/** @type {{groups: Map<string, {host: Element, expanded: boolean}>, rest: Element | null}} */ ({ groups: new Map(), rest: null }))
  const key = workspaceIds.join('\n')
  useEffect(() => {
    const owned = new Set()
    let frame = 0
    const make = () => { const host = document.createElement('div'); host.setAttribute('data-fig-device-host', ''); owned.add(host); return host }
    function scan() {
      frame = 0
      const groups = new Map()
      const section = document.querySelector('[data-slot="sidebar.workspaces"]')
      for (const id of workspaceIds) {
        const row = section?.querySelector(`[data-row-key="workspace:${CSS.escape(id)}"]`)
        const group = row?.closest('[class*="_groupSection"]')
        if (!row || !group) continue
        let host = group.querySelector(':scope > [data-fig-device-host]') ?? make()
        if (group.lastElementChild !== host) group.append(host)
        groups.set(id, { host, expanded: row.getAttribute('aria-expanded') !== 'false' })
      }
      const tree = section?.querySelector('[role="tree"][class*="_list"]')
      let rest = tree?.parentElement?.querySelector(':scope > [data-fig-device-rest]') ?? null
      if (tree && !rest) { rest = make(); rest.setAttribute('data-fig-device-rest', '') }
      if (tree && rest && tree.nextElementSibling !== rest) tree.after(rest)
      for (const host of owned) if (!host.isConnected || (![...groups.values()].some(item => item.host === host) && host !== rest)) { host.remove(); owned.delete(host) }
      setHosts(previous => previous.rest === rest && previous.groups.size === groups.size
        && [...groups].every(([id, item]) => previous.groups.get(id)?.host === item.host && previous.groups.get(id)?.expanded === item.expanded) ? previous : { groups, rest })
    }
    const ours = record => record.target instanceof Element && record.target.closest('[data-fig-device-host]')
    const observer = new MutationObserver(records => { if (!records.every(ours) && !frame) frame = requestAnimationFrame(scan) })
    observer.observe(document.querySelector('[data-slot="sidebar"]') ?? document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
    scan()
    return () => { observer.disconnect(); cancelAnimationFrame(frame); for (const host of owned) host.remove() }
  }, [key])
  return hosts
}

/**
 * Each of a device's unjoined groups with a key of its own: the folder name, and its place among the device's groups of
 * the same name (two Workspaces in folders of one name; a folder name has no `/`). Main's groups carry no Workspace id of
 * the device's own.
 * @param {RemoteGroup[]} groups @returns {[string, RemoteGroup][]}
 */
export function groupKeys(groups) {
  const seen = new Map()
  return groups.map(group => {
    const label = group.label ?? ''
    const count = seen.get(label) ?? 0
    seen.set(label, count + 1)
    return [count ? label + '/' + count : label, group]
  })
}

/** "3 分钟前" style, from DSH's locale through Intl. */
function ago(time) {
  const seconds = Math.round((time - Date.now()) / 1000)
  const format = new Intl.RelativeTimeFormat(document.documentElement.lang || undefined, { numeric: 'auto' })
  for (const [unit, size] of /** @type {const} */ ([['day', 86400], ['hour', 3600], ['minute', 60]])) if (Math.abs(seconds) >= size) return format.format(Math.round(seconds / size), unit)
  return format.format(0, 'minute')
}

export function deviceSessionsView(react, createPortal) {
  const h = react.createElement

  /** @param {{session: RemoteSession, device: RemoteDevice | undefined, opened: RemoteTarget | null, open: (target: RemoteTarget) => void}} props */
  function Row({ session, device, opened, open }) {
    const online = device?.state === 'online'
    const title = session.title || t('main.untitledSession')
    const where = device ? device.name : ''
    const status = online ? (session.running ? t('main.running') : ago(session.updatedAt)) : t('devices.lastActive') + ' ' + ago(session.updatedAt)
    const target = device && { device: device.id, session: session.id }
    const current = !!opened && !!device && opened.device === device.id && opened.session === session.id
    return h('div', { className: 'fig-device-row', role: 'button', tabIndex: 0, 'aria-current': current ? 'true' : undefined,
      'data-fig-device-session': session.id, 'data-online': online ? '' : undefined, title: `${title}\n${t('devices.onDevice')} ${where} · ${status}`,
      onClick: () => { if (target) open(target) }, onKeyDown: event => { if (target && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open(target) } } },
      h('span', { className: 'fig-device-title' }, title),
      online && session.running ? h('span', { className: 'fig-device-running', 'aria-label': t('main.running') }) : h('span', { className: 'fig-device-meta' }, status))
  }

  /**
   * A group's rows as DSH shows a Workspace's (dsh-client-ui-workspace, SESSION_WATERMARK_BASE): the first 5, then
   * 「展开其余 N 个会话」 adds 5 at a time (all of them when 5 or fewer are left), and 收起 when all show. The opened
   * Session always shows. Per group, for this page's lifetime.
   * @param {{group: string, rows: {key: string, session: RemoteSession, device: RemoteDevice | undefined}[], shown: Map<string, number>, setShown: (next: Map<string, number>) => void, opened: RemoteTarget | null, open: (target: RemoteTarget) => void}} props
   */
  function Rows({ group, rows, shown, setShown, opened, open }) {
    const step = 5, limit = shown.get(group) ?? step
    const all = limit >= rows.length
    const isOpened = item => !!opened && !!item.device && opened.device === item.device.id && opened.session === item.session.id
    const visible = all ? rows : rows.filter((item, index) => index < limit || isOpened(item))
    const hidden = rows.length - visible.length
    const next = new Map(shown)
    if (all) next.delete(group); else next.set(group, hidden <= step ? Infinity : limit + step)
    return h(react.Fragment, null, visible.map(item => h(Row, { key: item.key, session: item.session, device: item.device, opened, open })),
      rows.length > step && h('button', { type: 'button', className: 'fig-device-more', 'data-fig-device-more': group, onClick: () => setShown(next) },
        all ? t('devices.showLess') : t(hidden === 1 ? 'devices.showRest.one' : 'devices.showRest.other', { count: hidden })))
  }

  /** @param {{view: RemoteView, hosts: ReturnType<typeof useRemoteHosts>, opened: RemoteTarget | null, open: (target: RemoteTarget) => void}} props */
  function RemoteSessions({ view, hosts, opened, open }) {
    const [limits, setLimits] = react.useState(() => /** @type {Map<string, number>} */ (new Map()))
    const devices = new Map(view.devices.map(device => [device.id, device]))
    const joined = new Map(), rest = []
    for (const group of view.groups) {
      const target = group.workspaceId && hosts.groups.get(group.workspaceId)
      if (target) joined.set(target, [...joined.get(target) ?? [], group])
      else rest.push(group)
    }
    const portals = [...joined].map(([target, groups]) => target.expanded && createPortal(h('div', { className: 'fig-device-joined' },
      h(Rows, { group: 'joined:' + groups[0].workspaceId, shown: limits, setShown: setLimits, opened, open,
        rows: groups.flatMap(group => group.sessions.map(session => ({ key: group.device + session.id, session, device: devices.get(group.device) })))
          .sort((a, b) => b.session.updatedAt - a.session.updatedAt) })), target.host, 'joined:' + groups[0].workspaceId))
    const shown = view.devices.filter(device => device.state === 'incompatible' || rest.some(group => group.device === device.id))
    if (hosts.rest && shown.length) portals.push(createPortal(h('div', { className: 'fig-device-rest', 'aria-label': t('devices.otherDevices') },
      shown.map(device => h('section', { key: device.id, 'data-fig-device-block': device.id, 'data-state': device.state },
        h('div', { className: 'fig-device-heading' }, h('span', null, device.name), h('span', { className: 'fig-device-meta' }, deviceStateText(device))),
        groupKeys(rest.filter(group => group.device === device.id)).map(([key, group]) => h(react.Fragment, { key },
          h('div', { className: 'fig-device-folder' }, group.label ?? t('main.ungrouped')),
          h(Rows, { group: device.id + ':' + key, shown: limits, setShown: setLimits, opened, open,
            rows: group.sessions.map(session => ({ key: session.id, session, device })) })))))), hosts.rest, 'rest'))
    return h(react.Fragment, null, h('style', null, css), portals)
  }

  return { RemoteSessions }
}

const css = `
[data-fig-device-host]{display:block}
.fig-device-joined{display:flex;flex-direction:column}
.fig-device-row{display:flex;align-items:center;gap:6px;height:28px;padding-inline:calc(var(--dsh-workspace-indent,0px) + 28px) 10px;font-size:13px;color:var(--dsw-alias-label-secondary,inherit);min-width:0;opacity:.62}
.fig-device-row[data-online]{opacity:1}
.fig-device-more{display:block;width:100%;height:26px;padding-inline:calc(var(--dsh-workspace-indent,0px) + 28px) 10px;border:0;border-radius:8px;background:transparent;text-align:start;font:inherit;font-size:12px;color:var(--dsw-alias-label-caption);cursor:pointer}
.fig-device-more:hover{background:color-mix(in srgb,currentColor 5%,transparent);color:var(--dsw-alias-label-secondary,inherit)}
.fig-device-rest .fig-device-more{padding-inline-start:28px}
.fig-device-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fig-device-meta{flex:none;font-size:11px;color:var(--dsw-alias-label-caption)}
.fig-device-running{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-accent-default,#3b82f6)}
.fig-device-rest{display:flex;flex-direction:column;gap:4px;margin-top:12px;padding-top:8px;border-top:1px solid color-mix(in srgb,currentColor 10%,transparent)}
.fig-device-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;height:24px;padding-inline:12px 10px;font-size:12px;font-weight:500}
.fig-device-folder{height:24px;line-height:24px;padding-inline:20px 10px;font-size:12px;color:var(--dsw-alias-label-caption);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.fig-device-rest .fig-device-row{padding-inline-start:28px}
.fig-device-row{cursor:pointer;border-radius:8px}
.fig-device-row:hover{background:color-mix(in srgb,currentColor 5%,transparent)}
.fig-device-row[aria-current=true]{background:color-mix(in srgb,currentColor 8%,transparent);opacity:1}
.fig-device-row:focus-visible{outline:2px solid var(--dsw-alias-accent-default,#3b82f6);outline-offset:-2px}
`
