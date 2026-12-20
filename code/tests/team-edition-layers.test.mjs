import assert from 'node:assert/strict'
import test from 'node:test'
import { cloudDirect, continuedGroups, lockedProvider, projectTeamGroups } from '../harness/fig-skin/client-team-models.js'
import { quietOff, teamUnits, unitState } from '../harness/fig-skin/client-team-plugins.js'
import { parseDescriptor } from '../app/main/profile.ts'

// The team model picker, and a team plugin group's two layers with the Team plugins tab.

test('team model groups: organization first as 「<vendor> 组织」, the default organization model badged, others untouched', () => {
  const groups = [
    { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'flash', name: 'Flash' }] },
    { id: 'fig-chatgpt', name: 'ChatGPT 订阅', models: [{ id: 'gpt', name: 'GPT' }] },
    { id: 'org-claude', name: 'Anthropic', models: [{ id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet', badge: { text: 'New', tone: 'info' } }] }
  ]
  const projected = projectTeamGroups(groups, { organizationProviders: ['org-claude'], platformProviders: [], defaultModel: { provider: 'org-claude', model: 'opus' } }, name => `${name} 组织`, { default: '默认', quota: '计入额度' })
  assert.deepEqual(projected.map(group => [group.id, group.name]), [['org-claude', 'Anthropic 组织'], ['deepseek-official', 'DeepSeek'], ['fig-chatgpt', 'ChatGPT 订阅']])
  assert.equal(projected[0].models[0].badge.text, '默认')
  assert.deepEqual(projected[0].models[1].badge, { text: 'New', tone: 'info' }, 'A provider badge is kept')
  assert.equal(projected[1], groups[0], 'A personal group is passed through as it is')
  assert.deepEqual(projectTeamGroups(groups, undefined).map(group => group.id), groups.map(group => group.id))
})

test('Fig Cowork\'s two routes: first, next to each other, without the 组织 suffix, and shown as one group (QA35)', () => {
  const name = 'Fig Cowork · 组织提供'
  const groups = [
    { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'flash', name: 'Flash' }] },
    { id: 'cowork-chat', name, models: [{ id: 'org:abc', name: 'Org Chat' }] },
    { id: 'tenant-key', name: 'Anthropic', models: [{ id: 'opus', name: 'Opus' }] },
    { id: 'cowork', name, models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }
  ]
  const projected = projectTeamGroups(groups, { organizationProviders: ['cowork', 'cowork-chat', 'tenant-key'], platformProviders: ['cowork'] }, n => `${n} 组织`, { default: '默认', quota: '计入额度' })
  assert.deepEqual(projected.map(group => [group.id, group.name]), [['cowork', name], ['cowork-chat', name], ['tenant-key', 'Anthropic 组织'], ['deepseek-official', 'DeepSeek']])
  // DSH's MenuGroup: <section data-menu-group><span data-menu-group-start/><div data-menu-group-heading>name</div>…rows</section>
  const section = (heading, next) => ({ querySelector: () => ({ textContent: heading }), nextElementSibling: next })
  const other = section('DeepSeek'), chat = section(name, other), platform = section(name, chat), first = section('Anthropic 组织', platform)
  const names = new Set([name])
  assert.deepEqual(continuedGroups([first, platform, chat, other], names), [chat], 'only the second Cowork group loses its heading')
  const apart = section(name), lone = section(name, other)
  assert.deepEqual(continuedGroups([lone, other, apart], names), [], 'groups that are not next to each other stay apart')
  const twin = section('OpenAI'), twin0 = section('OpenAI', twin)
  assert.deepEqual(continuedGroups([twin0, twin], names), [], 'two personal routes with the same name stay two groups')
})

test('Team plugins tab: base layer and business plugins, each on, off with its reason, or not enabled', () => {
  const ready = (name, plugin) => ({ name, status: 'ready', group: 'team', source: 'package', ...plugin ? { plugin, pluginTitle: '任务协作' } : {} })
  const plugins = [ready('@c/core'), ready('@c/team'), ready('@c/market', 'tasks'), { ...ready('@c/exec', 'tasks'), status: 'failed', reason: 'bad' }, { name: 'other', status: 'ready', source: 'directory' }]
  const units = teamUnits(plugins)
  assert.equal(units.group, 'team')
  assert.deepEqual(units.base.map(item => item.name), ['@c/core', '@c/team'])
  assert.deepEqual(units.business.map(unit => [unit.id, unit.title, unit.packages.length]), [['tasks', '任务协作', 2]])
  assert.deepEqual(unitState(units.base), { on: true })
  assert.deepEqual(unitState(units.business[0].packages), { on: false, reason: 'bad' })
  assert.deepEqual(unitState([{ ...ready('@c/market', 'tasks'), status: 'disabled', reason: 'org' }]), { on: false, disabled: true, off: 'tenant', reason: 'org' })
  assert.equal(unitState([{ ...ready('@c/market', 'tasks'), status: 'disabled', unavailable: { active: false, off: 'platform' } }]).off, 'platform')
})

test('a team descriptor keeps the organization\'s business plugin switches and each entry\'s business plugin', () => {
  const descriptor = parseDescriptor({ edition: 'team', teamPlugins: { tasks: false, audit: true, 'bad name': false, x: 'no' },
    plugins: [{ source: { kind: 'package', path: '/a.tgz' }, required: true, group: 'team', plugin: 'tasks' }, { source: '/b', plugin: 'tasks' }] }, 'id')
  assert.deepEqual(descriptor.teamPlugins, { tasks: { active: false, off: 'tenant' } })
  assert.equal(descriptor.plugins[0].plugin, 'tasks')
  assert.equal(descriptor.plugins[1].plugin, undefined, 'A business plugin needs a group')
  assert.equal(parseDescriptor({ teamPlugins: { tasks: false } }, 'id').teamPlugins, undefined, 'Personal Profiles have none')
})

test('a reason in both languages shows the page language\'s half', async () => {
  const { localReason } = await import('../harness/fig-skin/client-team-plugins.js')
  assert.equal(localReason('业务插件 tasks 已停用 / Business plugin tasks is off', true), '业务插件 tasks 已停用')
  assert.equal(localReason('业务插件 tasks 已停用 / Business plugin tasks is off', false), 'Business plugin tasks is off')
  assert.equal(localReason('failed to load', true), 'failed to load')
})

test('business plugin availability: the earlier boolean, the three causes, and anything else dropped', async () => {
  const { teamPluginPolicy } = await import('../harness/shared/profile-contract.ts')
  assert.deepEqual(teamPluginPolicy({ a: false, b: true, c: { active: true }, d: { active: false, off: 'unsubscribed' },
    e: { active: false, off: 'platform', platformOff: { kind: 'fault', reason: ' 上游故障 ', at: '2026-11-24' } }, f: { active: false, platformOff: { kind: 'security', reason: 'x' } },
    g: { active: false, off: 'nonsense' }, 'Bad Name': false }), {
    a: { active: false, off: 'tenant' }, d: { active: false, off: 'unsubscribed' },
    e: { active: false, off: 'platform', platformOff: { kind: 'fault', reason: '上游故障', at: '2026-11-24' } },
    f: { active: false, off: 'platform', platformOff: { kind: 'security', reason: 'x' } }, g: { active: false, off: 'tenant' } })
  const once = teamPluginPolicy({ e: { active: false, off: 'platform', platformOff: { kind: 'fault', reason: 'r' } } })
  assert.deepEqual(teamPluginPolicy(once), once, 'The descriptor keeps the same shape')
})

test('a platform model with a namesake among the tenant\'s own APIs is badged 计入额度; organizationProviders may carry source', async () => {
  const { teamModels } = await import('../harness/shared/team-models.ts')
  const settings = teamModels({ organizationProviders: [{ id: 'cowork-platform', source: 'platform' }, { id: 'tenant-key', source: 'tenant' }, 'legacy', { id: 'fig-chatgpt', source: 'tenant' }],
    defaultModel: { provider: 'cowork-platform', model: 'opus' } })
  assert.deepEqual([settings.organizationProviders, settings.platformProviders], [['cowork-platform', 'tenant-key', 'legacy'], ['cowork-platform']])
  assert.deepEqual(teamModels(settings), settings, 'The descriptor keeps the same shape')
  const projected = projectTeamGroups([
    { id: 'cowork-platform', name: 'Anthropic', models: [{ id: 'opus', name: 'Opus' }, { id: 'haiku', name: 'Haiku' }] },
    { id: 'tenant-key', name: 'Anthropic', models: [{ id: 'opus', name: 'Opus' }] }], settings, name => `${name} 组织`, { default: '默认', quota: '计入额度' })
  assert.deepEqual(projected[0].models.map(model => model.badge?.text ?? null), ['默认 · 计入额度', null])
  assert.deepEqual(projected[1].models.map(model => model.badge?.text ?? null), [null], 'The tenant\'s own API is not noted')
})

test('cloud workbench: once cloudProviders is given, only it and the organization providers can be chosen; otherwise nothing is blocked', async () => {
  const { teamModels } = await import('../harness/shared/team-models.ts')
  const settings = teamModels({ organizationProviders: [{ id: 'cowork', source: 'platform' }], cloudProviders: ['cowork-personal', 'bad id', 'cowork-personal'] })
  assert.deepEqual(settings.cloudProviders, ['cowork-personal'])
  assert.deepEqual(teamModels(settings), settings, 'parsing twice keeps the shape')
  assert.equal(cloudDirect('cowork', settings), false)
  assert.equal(cloudDirect('cowork-personal', settings), false)
  assert.equal(cloudDirect('my-openai', settings), true, 'a member-added provider is direct')
  assert.equal(cloudDirect('my-openai', teamModels({ organizationProviders: ['cowork'] })), false, 'without cloudProviders the cloud does not block')
  assert.equal(cloudDirect('cowork-mine', teamModels({ organizationProviders: [], cloudProviders: ['cowork', 'cowork-mine'] })), false, 'an empty organization list is fine')
  assert.equal(cloudDirect('my-openai', undefined), false)
  assert.equal('cloudProviders' in teamModels({ organizationProviders: ['cowork'] }), false)
})

test('cloud: pi-ai\'s session id goes on the calls of the routes the Profile names, and no others (#346)', async () => {
  const { cloudModelRoutes, cloudSessionHeaders } = await import('../harness/fig-skin/index.js')
  const teamModels = { organizationProviders: [{ id: 'cowork-messages', source: 'platform' }], cloudProviders: ['cowork-messages', 'cowork-mine-gemini'] }
  assert.deepEqual([...cloudModelRoutes(teamModels)], ['cowork-messages', 'cowork-mine-gemini'])
  const hooks = []
  const ctx = { on: (name, listener) => hooks.push([name, listener]) }
  cloudSessionHeaders(ctx, { host: 'cloud', teamModels })
  const [[name, listener]] = hooks
  assert.equal(name, 'llm-pi-ai/request-headers')
  const prepared = provider => {
    const headers = new Headers()
    let continued = false
    const result = listener({ provider, sessionId: 'session-9' }, headers, () => { continued = true; return headers })
    assert.equal(continued && result === headers, true, 'the waterfall goes on')
    return headers.get('x-client-request-id')
  }
  assert.equal(prepared('cowork-mine-gemini'), 'session-9')
  assert.equal(prepared('my-anthropic'), null, 'a route the product does not name is left alone')
  cloudSessionHeaders(ctx, { host: 'desktop', teamModels })
  cloudSessionHeaders(ctx, { host: 'cloud' })
  assert.equal(hooks.length, 1, 'not on the desktop (provider-cowork adds it there), nor without routes')
})

test('cloud Models settings: routes the Profile names are read-only cards (QA07)', async () => {
  const { teamModels } = await import('../harness/shared/team-models.ts')
  const settings = teamModels({ organizationProviders: [{ id: 'cowork', source: 'platform' }], cloudProviders: ['cowork-personal'] })
  assert.equal(lockedProvider('cowork', settings), true)
  assert.equal(lockedProvider('cowork-personal', settings), true)
  assert.equal(lockedProvider('my-openai', settings), false)
  assert.equal(lockedProvider('cowork', teamModels({ organizationProviders: ['cowork'] })), true, 'no cloud list still locks the organization route')
  assert.equal(lockedProvider('cowork', undefined), false)
})

// Cowork #136: the organization's choices are grey notes on their cards, faults stay alerts. The unsubscribed card itself
// exists only in a Fig Cowork managed Profile (external-plugins.ts adds teamPlugins entries without a package there).
test('team plugin reasons: unsubscribed, tenant and member are quiet notes; a platform pause or a failure is an alert', () => {
  for (const off of ['unsubscribed', 'tenant', 'member']) assert.equal(quietOff(off), true, off)
  for (const off of ['platform', 'requires', undefined]) assert.equal(quietOff(off), false, String(off))
})
