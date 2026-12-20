import { t } from './client-locale.js'

// The same addressed descendants as the DSH Session panel. Never activate a child to count it.
export function subagentRows(sessionId, list, statuses) {
  const rows = [], seen = new Set([sessionId])
  const visit = (parentSessionId, depth) => {
    for (const entry of list.projectionsBySession[parentSessionId]?.values?.subagentCatalog ?? []) {
      const id = entry.id
      if (seen.has(id)) continue
      seen.add(id)
      const summary = list.byId[id]
      const external = entry.mode === 'external'
      const running = !external && (statuses.get(id)?.running ?? summary?.running) === true
      const done = !external && summary?.projectionValues?.subagentTiming?.lastTurnCompleted === true
      rows.push({ id, depth, name: entry.label || summary?.title || entry.name || id,
        state: external ? 'external' : running ? 'running' : done ? 'done' : 'idle',
        address: external ? undefined : { parentSessionId, childSessionId: id, mode: entry.mode } })
      if (!external && summary?.formatStatus !== 'migration-required' && list.projectionsBySession[id]?.state !== 'migration-required') visit(id, depth + 1)
    }
  }
  visit(sessionId, 0)
  return rows
}

export function subagentHeader(ctx, react) {
  const { createElement: h, useId, useRef } = react
  return function SubagentHeader({ sessionId, useSessions, useSessionStatus }) {
    const list = useSessions(state => state)
    const statuses = useSessionStatus(state => state)
    const rows = react.useMemo(() => subagentRows(sessionId, list, statuses), [sessionId, list, statuses])
    const menu = useRef(null), trigger = useRef(null), id = useId()
    if (!rows.length) return null
    const running = rows.filter(row => row.state === 'running').length
    const label = t('agents.title') + ' · ' + rows.length + (running ? ' · ' + t('agents.active', { count: running }) : '')
    const open = (address, aside = false) => {
      menu.current.hidePopover()
      if (!aside) return ctx.uiWorkspace.openSession(address)
      const query = new URLSearchParams({ parent: address.parentSessionId, mode: address.mode })
      return ctx.sidebarRight.openResource('dsh-resource://subagentchat/session/' + encodeURIComponent(address.childSessionId) + '?' + query,
        { kind: 'subagentchat', preferNewPane: true })
    }
    return h(react.Fragment, null,
      h('button', { type: 'button', ref: trigger, 'data-fig-subagents': '', 'data-active': running || undefined,
        'aria-label': label, title: label, 'aria-haspopup': 'dialog', popoverTarget: id },
        h('svg', { width: 16, height: 16, viewBox: '0 0 24 24', stroke: 'currentColor', fill: 'none', strokeWidth: 1.7, strokeLinecap: 'round', 'aria-hidden': true },
          h('circle', { cx: 9, cy: 8, r: 3.5 }), h('path', { d: 'M2 20a7 6 0 0 1 14 0M16 5a3.5 3.5 0 0 1 0 6.5M18 14.5q4 1 4 5' })), String(rows.length)),
      h('div', { key: sessionId, ref: menu, id, popover: 'auto', role: 'dialog', 'aria-label': label, 'data-fig-agent-list': '',
        onBeforeToggle: event => {
          if (event.nativeEvent.newState !== 'open') return
          const rect = trigger.current.getBoundingClientRect()
          event.currentTarget.style.top = `${rect.bottom + 6}px`
          event.currentTarget.style.left = `clamp(8px, ${rect.left}px, 100vw - 308px)`
        },
        onToggle: event => { if (event.currentTarget.matches(':popover-open')) event.currentTarget.querySelector('button:enabled')?.focus() } },
        h('strong', null, label),
        rows.map(row => h('div', { key: row.id, 'data-fig-agent-state': row.state, style: { paddingLeft: Math.min(row.depth, 4) * 12 } },
          h('button', { type: 'button', title: row.name, disabled: !row.address, onClick: () => open(row.address) },
            h('span', null, row.name), h('small', null, t(row.state === 'external' ? 'agents.external' : row.state === 'running' ? 'agents.running' : row.state === 'done' ? 'agents.done' : 'agents.idle'))),
          row.address && ctx.get('sidebarRight') && h('button', { type: 'button', 'aria-label': t('agents.aside'), title: t('agents.aside'),
            onClick: () => open(row.address, true) }, '↗')))))
  }
}
