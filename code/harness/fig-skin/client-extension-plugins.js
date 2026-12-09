import { useStore } from '../shared/page-client.js'
import { slotFace } from '../shared/dsh-internals.js'
import { t } from './client-locale.js'
import { localReason, teamUnits, unitState } from './client-team-plugins.js'

// 插件页「扩展插件」页签 (personal Profiles; user decision 2026-12-08). Every plugin group installed into the Profile
// from outside Fig's build (external-plugins.ts) gets a section here, named by its packages' `fig.groupTitle`: its base
// layer as one card and each business plugin as one card, the same parts as 「协作版插件」. Here the switches are the
// user's: they go through DSH's own plugin manager, as the 已安装 list's do, so switching the base layer off stops the
// whole group from the next start (external-plugins.ts). A card opens its packages, each with version, signature and
// status. The group's packages leave the 已安装 list, as Fig's own plugins do for 个人版插件.

/** The Profile's external plugin groups, each split into its base layer and business plugins. */
export function extensionGroups(plugins = []) {
  const groups = new Map()
  for (const item of plugins) if (item.group) {
    const members = groups.get(item.group) ?? []
    members.push(item)
    groups.set(item.group, members)
  }
  return [...groups].map(([id, members]) => {
    const { base, business } = teamUnits(members)
    return { id, title: members.find(item => item.groupTitle)?.groupTitle ?? id, base, business }
  })
}

/** The packages these groups take out of the 已安装 list. */
export const extensionPackageNames = groups => groups.flatMap(group => [...group.base, ...group.business.flatMap(unit => unit.packages)])
  .map(item => item.name).filter(Boolean)

export const extensionPluginsCss = `
[data-fig-extension-plugins] h2{margin:24px 0 4px;font-size:13px;font-weight:500;color:var(--dsw-alias-label-secondary)}
[data-fig-extension-plugins] h2:first-child{margin-top:0}
[data-fig-extension-plugins] h3{margin:16px 0 0;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
`

const bundleGlyph = 'M9 3H4v6h2a3 3 0 0 1 0 6H4v5h5v-2a3 3 0 0 1 6 0v2h5v-5h-2a3 3 0 0 1 0-6h2V3h-5v2a3 3 0 0 1-6 0Z'
const shortName = name => name?.replace(/^@[^/]+\//, '') ?? ''

/** @param {typeof import('react')} react */
export function extensionPluginsTab(react, { Switch }, profile) {
  const { createElement: h, useState, useSyncExternalStore } = react
  const icon = small => h('span', { className: 'fig-team-icon' + (small ? ' is-small' : ''), 'aria-hidden': true },
    h('svg', { width: small ? 16 : 24, height: small ? 16 : 24, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 }, h('path', { d: bundleGlyph })))
  const statusKey = /** @type {const} */ ({ ready: 'team-plugins.status.ready', failed: 'team-plugins.status.failed', suspended: 'team-plugins.status.failed',
    off: 'team-plugins.status.off', disabled: 'team-plugins.status.disabled' })
  const noStore = { subscribe: () => () => {}, getSnapshot: () => undefined }

  /** The unit's switch: on while DSH has every one of its packages enabled; the launch state when DSH's list is unavailable. */
  function UnitSwitch({ unit, face, manager }) {
    const names = unit.packages.map(item => item.name).filter(Boolean)
    const listed = names.map(name => manager?.packages?.find(pkg => pkg.name === name))
    const known = manager?.status === 'ready' && names.length > 0 && listed.every(Boolean)
    const checked = known ? listed.every(pkg => pkg.enabled) : unitState(unit.packages).on
    const locked = !known || unit.packages.some(item => item.required) || names.some(name => manager.busy?.includes(name))
    return h('span', { className: 'fig-team-lock' }, h(Switch, { label: t('custom-plugins.enable') + unit.title, checked, disabled: locked,
      onChange: enabled => { for (const name of names) face.setEnabled(name, enabled) } }))
  }

  function Bundle({ unit, face, manager, onOpen }) {
    const state = unitState(unit.packages)
    return h('div', { 'data-fig-team-bundle': unit.key, 'data-fig-team-bundle-on': String(state.on) },
      icon(false),
      h('button', { type: 'button', onClick: () => onOpen(unit.key) },
        h('span', { className: 'fig-team-name' }, unit.title, !unit.base && h('span', { className: 'fig-team-tag' }, t('team-plugins.business'))),
        h('p', { className: 'fig-team-line' }, t(unit.base ? 'extension-plugins.baseLine' : 'extension-plugins.businessLine', { count: unit.packages.length })),
        !state.on && state.reason && h('p', { className: 'fig-team-reason', role: 'alert' }, localReason(state.reason))),
      h(UnitSwitch, { unit, face, manager }))
  }

  function Detail({ unit, face, manager, onBack }) {
    const state = unitState(unit.packages)
    const ready = unit.packages.filter(item => item.status === 'ready').length
    return h('div', { 'data-fig-team-detail': unit.key },
      h('button', { type: 'button', className: 'fig-team-back', onClick: onBack }, '‹ ' + t('main.extensionPlugins')),
      h('header', null, icon(false), h(UnitSwitch, { unit, face, manager })),
      h('div', { className: 'fig-team-name', style: { marginTop: 12 } }, unit.title),
      h('code', null, `${unit.group} · ${unit.base ? 'base' : unit.id}`),
      !state.on && state.reason && h('p', { className: 'fig-team-reason', role: 'alert' }, localReason(state.reason)),
      h('hr'),
      h('h2', null, t('team-plugins.components', { count: unit.packages.length, ready })),
      unit.packages.map(item => h('div', { key: item.name ?? item.origin, 'data-fig-team-component': item.name ?? item.origin },
        icon(true),
        h('div', null,
          h('strong', { style: { display: 'block' } }, shortName(item.name) || item.origin),
          item.description && h('p', null, item.description),
          h('code', { style: { display: 'block' } }, [item.name ?? item.origin, item.version, item.source === 'directory' ? t('team-plugins.unsigned') :
            item.version && !['key_untrusted', 'package_missing', 'signature_invalid'].includes(item.failure) ? t('team-plugins.signed') : t('team-plugins.notVerified')].filter(Boolean).join(' · ')),
          item.status !== 'ready' && item.reason && item.reason !== state.reason && h('p', { className: 'fig-team-reason' }, localReason(item.reason))),
        h('span', { className: 'fig-team-dot', 'data-status': item.status }, t(statusKey[item.status] ?? statusKey.failed)))))
  }

  return function ExtensionPlugins({ ctx }) {
    const state = useStore(react, profile, undefined)
    const face = slotFace(ctx, 'main', entry => entry.options?.key === 'plugins')
    const store = face?.hooks?.pluginManager ?? noStore
    const manager = useSyncExternalStore(listener => store.subscribe(listener), () => store.getSnapshot())
    const [open, setOpen] = useState(/** @type {string | null} */ (null))
    if (!state) return h('p', { role: 'status' }, t('extension-plugins.loading'))
    const groups = extensionGroups(state.plugins).map(group => ({ ...group,
      units: [{ key: `${group.id}:base`, group: group.id, id: 'base', title: t('extension-plugins.baseOf', { group: group.title }), packages: group.base, base: true },
        ...group.business.map(unit => ({ ...unit, key: `${group.id}:${unit.id}`, group: group.id }))].filter(unit => unit.packages.length) }))
    const shown = groups.flatMap(group => group.units).find(unit => unit.key === open)
    return h('div', { 'data-fig-extension-plugins': '' },
      shown ? h(Detail, { unit: shown, face, manager, onBack: () => setOpen(null) }) : h(react.Fragment, null,
        h('p', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 14, margin: '0 0 12px' } }, t(groups.length ? 'extension-plugins.intro' : 'extension-plugins.none')),
        !face && groups.length > 0 && h('p', { role: 'alert' }, t('extension-plugins.unavailable')),
        groups.map(group => h('section', { key: group.id, 'data-fig-extension-group': group.id },
          h('h2', null, group.title),
          group.units.map(unit => h(Bundle, { key: unit.key, unit, face, manager, onOpen: setOpen }))))))
  }
}
