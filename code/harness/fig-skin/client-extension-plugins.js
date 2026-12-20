import { useStore } from '../shared/page-client.js'
import { slotFace } from '../shared/dsh-internals.js'
import { t } from './client-locale.js'
import { isZh } from '../shared/page-locale.js'
import { localReason, shortName, teamUnits, unitState } from './client-team-plugins.js'

// 插件页「扩展插件」页签 (personal Profiles; user decision 2026-12-08). Every plugin group installed into the Profile
// from outside Fig's build (external-plugins.ts) gets a section here, named by its packages' `fig.groupTitle` (English
// pages: `fig.groupTitleEn` when declared, as for `pluginTitleEn`): its base
// layer as one card and each business plugin as one card, the same parts as 「协作版插件」. Here the switches are the
// user's: they go through DSH's own plugin manager, as the 已安装 list's do, so switching the base layer off stops the
// whole group from the next start (external-plugins.ts). A card opens its packages, each with version, signature and
// status. The group's packages leave the 已安装 list, as Fig's own plugins do for 个人版插件.

/** The Profile's external plugin groups, each split into its base layer and business plugins. */
export function extensionGroups(plugins = [], zh = isZh()) {
  const groups = new Map()
  for (const item of plugins) if (item.group) {
    const members = groups.get(item.group) ?? []
    members.push(item)
    groups.set(item.group, members)
  }
  return [...groups].map(([id, members]) => {
    const { base, business } = teamUnits(members, zh)
    const title = (zh ? undefined : members.find(item => item.groupTitleEn)?.groupTitleEn) ?? members.find(item => item.groupTitle)?.groupTitle
    return { id, title: title ?? id, base, business }
  })
}

/** The packages these groups take out of the 已安装 list. */
export const extensionPackageNames = groups => groups.flatMap(group => [...group.base, ...group.business.flatMap(unit => unit.packages)])
  .map(item => item.name).filter(Boolean)

// The list follows Fig Cowork's 协作版插件 design (user 2026-12-11): a heading per part with a line under it, each card
// with its own icon (yellow for the base layer, blue for business plugins), a tag of the same colour and one sentence
// on what it does (`fig.summary` / `fig.summaryEn`, else package.json `description`).
export const extensionPluginsCss = `
[data-fig-extension-plugins]{--fig-ext-base:#b7860b;--fig-ext-biz:#4176e6}
body[data-ds-dark-theme] [data-fig-extension-plugins]{--fig-ext-base:#f2c94c;--fig-ext-biz:#7aaaff}
[data-fig-extension-plugins] h2{margin:28px 0 0;font-size:13px;font-weight:500;color:var(--dsw-alias-label-secondary)}
[data-fig-extension-plugins] h2:first-child{margin-top:0}
[data-fig-extension-plugins] .fig-ext-h{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 10px;margin:24px 0 4px;font-size:15px;font-weight:500;color:var(--dsw-alias-label-primary)}
[data-fig-extension-plugins] section>.fig-ext-h:first-of-type{margin-top:8px}
[data-fig-extension-plugins] .fig-ext-h span{font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary)}
[data-fig-extension-plugins] [data-fig-team-bundle]+[data-fig-team-bundle]{border-top:0}
[data-fig-extension-plugins] [data-fig-team-bundle]{padding:10px 0}
[data-fig-extension-plugins] [data-fig-team-bundle]>button{display:flex;align-items:center;gap:16px;padding:10px 8px;margin-left:-8px;border-radius:12px}
[data-fig-extension-plugins] [data-fig-team-bundle]>button:hover{background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.04))}
[data-fig-extension-plugins] .fig-ext-text{display:grid;gap:4px;min-width:0;flex:1}
[data-fig-extension-plugins] .fig-team-name{font-size:15px}
[data-fig-extension-plugins] .fig-team-line{margin:0;font-size:13px}
[data-fig-extension-plugins] .fig-team-icon{border-radius:12px}
[data-fig-extension-plugins] .fig-team-icon.is-base{color:var(--fig-ext-base)}
[data-fig-extension-plugins] .fig-team-icon.is-biz{color:var(--fig-ext-biz)}
[data-fig-extension-plugins] .fig-ext-tag{font-size:11px;font-weight:500;line-height:18px;padding:0 7px;border-radius:999px;white-space:nowrap}
[data-fig-extension-plugins] .fig-ext-tag.is-base{color:var(--fig-ext-base);background:color-mix(in srgb,var(--fig-ext-base) 16%,transparent)}
[data-fig-extension-plugins] .fig-ext-tag.is-biz{color:var(--fig-ext-biz);background:color-mix(in srgb,var(--fig-ext-biz) 16%,transparent)}
[data-fig-extension-plugins] .fig-ext-intro{margin:8px 0 0;font-size:14px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
`

const bundleGlyph = 'M9 3H4v6h2a3 3 0 0 1 0 6H4v5h5v-2a3 3 0 0 1 6 0v2h5v-5h-2a3 3 0 0 1 0-6h2V3h-5v2a3 3 0 0 1-6 0Z'

/** A unit's sentence in the page's language: its packages' `summary` / `summaryEn`, else their `description`. */
export function unitSummary(packages = [], zh = isZh()) {
  const pick = key => packages.map(item => item[key]).find(Boolean)
  return (zh ? pick('summary') : pick('summaryEn') ?? pick('description')) ?? pick('summary') ?? pick('description') ?? ''
}

/** @param {typeof import('react')} react */
export function extensionPluginsTab(react, { Switch }, profile) {
  const { createElement: h, useState, useSyncExternalStore } = react
  /** The package's own icon (`fig.icon`, a 20×20 path) when it declares one, else the bundle glyph. */
  const icon = (small, unit) => {
    const own = unit?.packages?.map(item => item.icon).find(Boolean)
    const size = small ? 16 : 24
    return h('span', { className: 'fig-team-icon' + (small ? ' is-small' : '') + (unit ? (unit.base ? ' is-base' : ' is-biz') : ''), 'aria-hidden': true },
      h('svg', { width: size, height: size, viewBox: own ? '0 0 20 20' : '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: own ?? bundleGlyph })))
  }
  const tag = unit => h('span', { className: 'fig-ext-tag ' + (unit.base ? 'is-base' : 'is-biz') }, t(unit.base ? 'extension-plugins.baseTag' : 'team-plugins.business'))
  const line = unit => unitSummary(unit.packages) || (unit.base ? t('extension-plugins.baseLine') : t(unit.packages.length === 1 ? 'extension-plugins.businessLine.one' : 'extension-plugins.businessLine.other', { count: unit.packages.length }))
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
      h('button', { type: 'button', onClick: () => onOpen(unit.key) },
        icon(false, unit),
        h('span', { className: 'fig-ext-text' },
          h('span', { className: 'fig-team-name' }, unit.title, tag(unit)),
          h('p', { className: 'fig-team-line', title: line(unit) }, line(unit)),
          !state.on && state.reason && h('p', { className: 'fig-team-reason', role: 'alert' }, localReason(state.reason)))),
      h(UnitSwitch, { unit, face, manager }))
  }

  function Detail({ unit, face, manager, onBack }) {
    const state = unitState(unit.packages)
    const ready = unit.packages.filter(item => item.status === 'ready').length
    return h('div', { 'data-fig-team-detail': unit.key },
      h('button', { type: 'button', className: 'fig-team-back', onClick: onBack }, '‹ ' + t('main.extensionPlugins')),
      h('header', null, icon(false, unit), h(UnitSwitch, { unit, face, manager })),
      h('div', { className: 'fig-team-name', style: { marginTop: 12 } }, unit.title, tag(unit)),
      h('code', null, `${unit.group} · ${unit.base ? 'base' : unit.id}`),
      h('p', { className: 'fig-ext-intro' }, line(unit)),
      !state.on && state.reason && h('p', { className: 'fig-team-reason', role: 'alert' }, localReason(state.reason)),
      h('hr'),
      h('h2', null, t('team-plugins.components', { count: unit.packages.length, ready })),
      unit.packages.map(item => h('div', { key: item.name ?? item.origin, 'data-fig-team-component': item.name ?? item.origin },
        icon(true, { base: unit.base, packages: [item] }),
        h('div', null,
          h('strong', { style: { display: 'block' } }, shortName(item.name) || item.origin),
          // One package: the intro above already says what it does. Several: each in the page's language.
          unit.packages.length > 1 && unitSummary([item]) && h('p', null, unitSummary([item])),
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
        !groups.length && h('p', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 14, margin: '0 0 12px' } }, t('extension-plugins.none')),
        !face && groups.length > 0 && h('p', { role: 'alert' }, t('extension-plugins.unavailable')),
        groups.map(group => {
          const base = group.units.filter(unit => unit.base), business = group.units.filter(unit => !unit.base)
          return h('section', { key: group.id, 'data-fig-extension-group': group.id },
            groups.length > 1 && h('h2', null, group.title),
            base.length > 0 && h('h3', { className: 'fig-ext-h' }, base[0].title, h('span', null, t('extension-plugins.baseNote'))),
            base.map(unit => h(Bundle, { key: unit.key, unit, face, manager, onOpen: setOpen })),
            business.length > 0 && h('h3', { className: 'fig-ext-h' }, t('team-plugins.businessHeading'), h('span', null, t('extension-plugins.businessNote'))),
            business.map(unit => h(Bundle, { key: unit.key, unit, face, manager, onOpen: setOpen })))
        })))
  }
}
