import { t } from './client-locale.js'
import { coworkRoutes, modelSource, teamModels } from '../shared/team-models.ts'
import { watchPage } from '../shared/page-observer.js'

// The composer keeps DSH's own model picker in both editions: its two levels (模型 ›, 推理等级 ›), search and reasoning
// efforts. Fig reorders and badges its groups, greys
// personal ones the tenant closes, and refuses a selection the team policy forbids.
// - Both editions: a source icon before the model name on the trigger, with its hover text, and before each provider heading in the model pane: organization = two buildings,
//   yellow; subscription = a card, green; API key = a key, blue. The personal edition shows the last two (user
//   2026-11-24). DSH's own DeepSeek account has none.
// - Team only: the directory snapshot is projected — organization groups first, named 「<vendor> 组织」, the default
//   organization model badged 默认; Fig Cowork's two routes shown as one 「Fig Cowork · 组织提供」 group — and a selection outside policy is refused at the directory (the composer and
//   /model share it). While personal models are closed, the subscription and API groups are greyed with the reason.
// DSH's orderModelProviders always puts deepseek-official first; organization groups are moved ahead of it with CSS
// `order` (visual only: arrow keys keep DSH's order).
// Icons are CSS on DSH's own `data-provider-id` spans and MenuGroup headings (no element is added to DSH's React tree);
// a local adaptation on DSH 0.2.2-rc.5 until it gives provider groups a slot.

/** @type {Record<import('../shared/team-models.ts').ModelSource, string>} 20×20, stroke 1.6 (prototype srcGlyph). */
export const sourceGlyph = {
  organization: 'M3 16.5h14 M4.5 16.5V4.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v12 M11.5 8h3a1 1 0 0 1 1 1v7.5 M13.5 11v2.5',
  'personal-subscription': 'M4.5 4.5h11A1.5 1.5 0 0 1 17 6v8a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14V6a1.5 1.5 0 0 1 1.5-1.5Z M3 8.5h14 M6 12.5h3',
  'personal-api': 'M10.6 9.4a4 4 0 1 1 1.6 1.6L5.5 17.7H3.5v-2l.9-.9h1.4v-1.4h1.4l.9-.9z M13.6 6.4h.01'
}
/** Light / dark. */
export const sourceColor = {
  organization: ['#b7860b', '#f2c94c'],
  'personal-subscription': ['#1f9d55', '#3ecf8e'],
  'personal-api': ['#4176e6', '#7aaaff']
}
const mask = d => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="none" stroke="#000" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`)}")`
export const sourceCss = Object.entries(sourceGlyph).map(([type, d]) =>
  `[data-fig-model-source="${type}"]{--fig-model-source:light-dark(${sourceColor[type][0]},${sourceColor[type][1]});--fig-model-glyph:${mask(d)}}`).join('') + `
[data-fig-model-trigger]{display:inline-flex;align-items:center;gap:5px;min-width:0}
[data-fig-model-heading]{display:flex;align-items:center;gap:6px}
[data-fig-model-trigger]::before,[data-fig-model-heading]::before{content:'';flex:none;width:14px;height:14px;background:var(--fig-model-source);-webkit-mask:var(--fig-model-glyph) center/contain no-repeat;mask:var(--fig-model-glyph) center/contain no-repeat}
[role="menu"]:has(>[role="group"][data-fig-model-source="organization"]){display:flex;flex-direction:column}
[role="menu"]>[role="group"][data-fig-model-source="organization"]{order:-1}
[data-fig-model-continued]>:is([data-menu-group-heading],[data-menu-group-start]){display:none}
[data-fig-model-blocked] [role="menuitemradio"]{opacity:.45;pointer-events:none}
[data-fig-model-blocked]>[data-fig-model-heading]::after{content:attr(data-fig-model-blocked);margin-inline-start:auto;font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary)}
html[data-fig-host="cloud"] [class$="_addActions"]:has(>[class$="_addButton"]){display:none}
html[data-fig-host="cloud"] li:has([data-fig-locked-provider]) :is([class$="_rowActions"],[class$="_editor"]){display:none}
[data-fig-locked-provider]{display:flex;flex-direction:column;gap:4px;margin-top:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}
[data-fig-locked-provider] ul{display:flex;flex-wrap:wrap;gap:4px 12px;margin:0;padding:0;list-style:none;color:var(--dsw-alias-label-primary)}
`

// Cloud workbench (Profile `host: cloud`): the egress lets out only the product's model proxy, so a provider the Profile
// does not name is a direct one that can only fail. It is greyed with the reason and refused like a policy block, and
// Models settings loses its Add button (catalog and custom providers alike). The Add button rule adapts DSH 0.2.2-rc.5's
// settings-models markup (CSS-module classes `*_addActions` > `*_addButton`): no config turns adding off.
/** Whether `provider` is a direct one in the cloud. The product opts in by naming its proxied routes in `cloudProviders`;
 * without that list nothing is blocked (its organization list may be empty in the cloud). */
export function cloudDirect(provider, settings) {
  if (!settings?.cloudProviders?.length) return false
  return !settings.organizationProviders.includes(provider) && !settings.cloudProviders.includes(provider)
}

/** Whether the cloud Models settings card of `provider` is the product's, read-only (QA07 2026-12-02). */
export function lockedProvider(provider, settings) {
  return !!settings && (settings.organizationProviders.includes(provider) || !!settings.cloudProviders?.includes(provider))
}

/** Organization groups first, each named 「<vendor> 组织」; the default organization model badged 默认; a platform model
 * that has a namesake among the tenant's own organization APIs badged 计入额度 (it uses team quota; §4.9).
 * Fig Cowork's two routes come first, next to each other, under their own name (it already says 组织提供); `mark` then
 * shows them as one group (QA35). */
export function projectTeamGroups(groups, settings, organizationName = name => `${name} ${t('team-models.organizationSuffix')}`,
  text = { default: t('team-models.default'), quota: t('team-models.usesQuota') }) {
  const organization = settings?.organizationProviders ?? []
  const platform = new Set(settings?.platformProviders ?? [])
  const isOrganization = group => organization.includes(group.id)
  const tenantNames = new Set(groups.filter(group => isOrganization(group) && !platform.has(group.id)).flatMap(group => group.models.map(model => model.name)))
  const choice = settings?.defaultModel
  const rename = group => !isOrganization(group) ? group : { ...group, name: coworkRoutes.includes(group.id) ? group.name : organizationName(group.name), models: group.models.map(model => {
    const notes = [...choice?.provider === group.id && choice.model === model.id ? [text.default] : [],
      ...platform.has(group.id) && tenantNames.has(model.name) ? [text.quota] : []]
    return notes.length && !model.badge ? { ...model, badge: { text: notes.join(' · '), tone: 'info' } } : model
  }) }
  const cowork = coworkRoutes.flatMap(id => groups.filter(group => group.id === id && isOrganization(group)))
  return [...cowork, ...groups.filter(group => isOrganization(group) && !cowork.includes(group)), ...groups.filter(group => !isOrganization(group))].map(rename)
}

/** The groups of one menu that continue the group before them: adjacent, under the same heading, which is one of
 * `names` (Fig Cowork's routes). DSH keys a selection by its group's provider, so the two stay two groups in its data; the
 * later one only loses its heading. Works for the composer picker and the /model popup alike (neither marks rows the same
 * way, both use DSH's MenuGroup). @param {Element[]} sections @param {Set<string>} names */
export function continuedGroups(sections, names) {
  const heading = section => section.querySelector(':scope > [data-menu-group-heading]')?.textContent?.trim() ?? ''
  return sections.filter((section, index) => {
    const previous = sections[index - 1]
    return !!previous && previous.nextElementSibling === section && names.has(heading(section)) && heading(previous) === heading(section)
  })
}

/** Team policy at the directory, the snapshot projection, the source icons and the greyed groups. */
export function installTeamModels(ctx, profile, react) {
  const sessions = new Map()
  const listeners = new Set()
  let revision = 0
  let livePersonal, team = false, cloud = false
  const changed = () => { revision++; for (const listener of listeners) listener() }
  // A cloud Profile comes from the product's patch as written; parsing again is harmless for the desktop's parsed one.
  let raw, parsed
  const settings = () => {
    if (!team) return undefined
    const value = profile.getSnapshot()?.teamModels
    if (value !== raw) { raw = value; parsed = value ? teamModels(value) : undefined }
    return parsed
  }
  const source = provider => modelSource(provider, settings()?.organizationProviders ?? [])
  const restriction = sessionId => !team ? undefined : (livePersonal ?? settings()?.allowPersonal) === false ? t('team-models.tenantOnly')
    : sessions.has(sessionId) ? t('team-models.projectOnly') : undefined
  const direct = provider => cloud && cloudDirect(provider, settings())
  /** Why `provider` cannot be chosen in this Session, or undefined. */
  const blockedBy = (provider, sessionId) => direct(provider) ? t('team-models.cloudDirect')
    : source(provider) === 'organization' ? undefined : restriction(sessionId)
  const allowed = (provider, sessionId) => !blockedBy(provider, sessionId)
  ctx.provide('figTeamModels', Object.freeze({
    version: 1,
    /** The team plugin owns this binding. Unregister when the Session changes its linked project. */
    restrictPersonal(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return () => {}
      const binding = Symbol()
      sessions.set(sessionId, binding)
      changed()
      return () => { if (sessions.get(sessionId) === binding) { sessions.delete(sessionId); changed() } }
    }
  }))
  const subscribe = listener => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const tips = /** @type {const} */ ({
    organization: ['team-models.tip.organization', 'team-models.personalTip.organization'],
    'personal-subscription': ['team-models.tip.personal-subscription', 'team-models.personalTip.personal-subscription'],
    'personal-api': ['team-models.tip.personal-api', 'team-models.personalTip.personal-api']
  })
  /** @param {import('../shared/team-models.ts').ModelSource} type */
  const tip = type => t(tips[type][team ? 0 : 1])

  // DSH wraps every model name (trigger, root menu, rows) in <span data-provider-id data-model-id>. The trigger's gets the
  // source icon and its hover text; each MenuGroup in the model pane takes the source of its rows.
  let currentSession = () => undefined
  // The names Fig Cowork's routes have in the latest projection, for `continuedGroups`.
  let coworkNames = new Set()
  const triggerSelector = '[data-provider-id]'
  function mark() {
    for (const span of document.querySelectorAll(triggerSelector)) {
      if (span.closest('[role="menu"]')) continue
      const type = source(span.getAttribute('data-provider-id') ?? '')
      if (type) { span.setAttribute('data-fig-model-source', type); span.setAttribute('data-fig-model-trigger', ''); span.setAttribute('title', tip(type)) }
      else if (span.hasAttribute('data-fig-model-trigger')) { span.removeAttribute('data-fig-model-source'); span.removeAttribute('data-fig-model-trigger'); span.removeAttribute('title') }
    }
    const session = currentSession()
    for (const row of document.querySelectorAll('[role="menu"] [role="menuitemradio"] [data-provider-id]')) {
      const group = row.closest('[role="group"]')
      const heading = group?.querySelector(':scope > [data-menu-group-heading]')
      if (!group || !heading) continue
      const provider = row.getAttribute('data-provider-id') ?? ''
      const type = source(provider)
      if (!type) continue
      if (group.getAttribute('data-fig-model-source') !== type) group.setAttribute('data-fig-model-source', type)
      if (!heading.hasAttribute('data-fig-model-heading')) heading.setAttribute('data-fig-model-heading', '')
      const blocked = blockedBy(provider, session)
      if (blocked && group.getAttribute('data-fig-model-blocked') !== blocked) group.setAttribute('data-fig-model-blocked', blocked)
      else if (!blocked && group.hasAttribute('data-fig-model-blocked')) group.removeAttribute('data-fig-model-blocked')
    }
    const continued = new Set(coworkNames.size ? continuedGroups([...document.querySelectorAll('[data-menu-group]')], coworkNames) : [])
    for (const section of continued) if (!section.hasAttribute('data-fig-model-continued')) section.setAttribute('data-fig-model-continued', '')
    for (const section of document.querySelectorAll('[data-fig-model-continued]')) if (!continued.has(section)) section.removeAttribute('data-fig-model-continued')
  }

  let active = true, dispose, stopPolicy, stopHeadings, stopMarks, stopCards
  const style = document.createElement('style')
  style.textContent = sourceCss
  document.head.append(style)
  void profile.ready.then(state => {
    if (!active) return
    team = state?.edition === 'team'
    cloud = state?.host === 'cloud'
    // The tenant's live switch for personal models, from figEditionSource (client-edition-source.js).
    if (team) stopPolicy = ctx.inject(['figEditionSource'], scope => {
      scope.effect(() => scope.figEditionSource.subscribe(value => {
        if (typeof value?.allowPersonal === 'boolean') { livePersonal = value.allowPersonal; changed() }
      }))
    })
    changed()
    if (team && cloud && react) stopCards = lockProviderCards(ctx, react, provider => lockedProvider(provider, settings()))
    stopHeadings = watchPage({ name: 'model source', childList: true, attributes: ['data-provider-id'], run: mark })
    const unsubscribe = subscribe(mark)
    const stopLocale = ctx.locale.subscribe?.(mark)
    stopMarks = () => { unsubscribe(); stopLocale?.() }
    dispose = ctx.inject(['modelDirectories', 'sessions'], scope => {
      const resolver = scope.modelDirectories
      const before = resolver.directoryFor
      const original = new WeakMap(), directories = []
      currentSession = () => Object.values(scope.sessions.list?.getSnapshot?.().byId ?? {}).find(row => (row.retainedBy?.mainView ?? 0) > 0)?.id
      resolver.directoryFor = function (sessionId) {
        const directory = before.call(this, sessionId)
        if (original.has(directory)) return directory
        const select = directory.select, read = directory.store.getSnapshot
        // Organization providers come from the Profile, fixed for the launch: one projection per snapshot and language.
        let seen, seenLocale, projected
        const project = () => {
          const snapshot = read.call(directory.store)
          if (!team || !Array.isArray(snapshot?.groups)) return snapshot
          const locale = ctx.locale?.getSnapshot?.().active
          if (snapshot !== seen || locale !== seenLocale) {
            seen = snapshot; seenLocale = locale; projected = { ...snapshot, groups: projectTeamGroups(snapshot.groups, settings()) }
            coworkNames = new Set(projected.groups.filter(group => coworkRoutes.includes(group.id)).map(group => group.name))
          }
          return projected
        }
        // The composer and /model select through the same directory.
        const wrapped = selection => allowed(selection.provider, sessionId) ? select.call(directory, selection)
          : Promise.resolve({ ok: false, error: { code: 'fig/team-model-policy', message: blockedBy(selection.provider, sessionId) } })
        original.set(directory, { select, wrapped, read, project })
        directories.push(new WeakRef(directory))
        if (team) { directory.select = wrapped; directory.store.getSnapshot = project }
        return directory
      }
      scope.effect(() => () => {
        resolver.directoryFor = before
        for (const ref of directories) {
          const directory = ref.deref(), entry = directory && original.get(directory)
          if (!entry) continue
          if (directory.select === entry.wrapped) directory.select = entry.select
          if (directory.store.getSnapshot === entry.project) directory.store.getSnapshot = entry.read
        }
      })
    })
  })
  return () => { active = false; void stopPolicy?.dispose(); stopHeadings?.(); stopMarks?.(); stopCards?.(); void dispose?.dispose(); style.remove() }
}

// Cloud Models settings (QA07 2026-12-02): DSH's card for a product route opens its own editor, whose 获取可用模型 probes the
// proxy without the route's key (401) and whose fields a member must not change. Through DSH's provider-card slot (keyed by
// settings namespace; every pi-ai route is `llm-pi-ai`) the card of a route the Profile names gets a note and its models from
// the Host catalog; the CSS above then hides that card's 编辑／删除 and its setup editor. DSH 0.2.2-rc.5 has no read-only flag
// per provider.
function lockProviderCards(ctx, react, locked) {
  const { createElement: h, useEffect, useState } = react
  // The Host catalog (dsh-api-settings-controller's models.catalog from DSH 0.3), as DSH's model picker loads it.
  let catalog
  const injected = ctx.inject(['remote', 'remote.models'], scope => {
    catalog = () => scope.remote.models.catalog()
    scope.effect(() => () => { catalog = undefined })
  })
  function LockedProvider({ provider }) {
    const id = provider?.provider
    const [models, setModels] = useState(/** @type {string[] | undefined} */ (undefined))
    useEffect(() => {
      if (!locked(id)) return
      let live = true
      void Promise.resolve(catalog?.()).then(response => {
        const group = response?.ok ? response.value.groups.find(item => item.id === id) : undefined
        if (live) setModels(group ? group.models.map(model => model.name ?? model.id) : [])
      }).catch(() => { if (live) setModels([]) })
      return () => { live = false }
    }, [id])
    if (!locked(id)) return null
    return h('div', { 'data-fig-locked-provider': id }, h('span', null, t('team-models.lockedProvider')),
      models?.length ? h('ul', null, models.map(name => h('li', { key: name }, name))) : null)
  }
  const remove = ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register(
    { name: 'settings.models.provider-card', key: 'llm-pi-ai' }, LockedProvider))
  return () => { remove?.(); void injected.dispose() }
}
