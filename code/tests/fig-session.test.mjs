import assert from 'node:assert/strict'
import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { managedHandoff, parentSettings } from '../harness/handoff/index.js'
import { tempDir } from './helpers/temp-dir.mjs'

test('handoff inherits the selected route and refuses ambiguous permissions', () => {
  const selected = { provider: 'fig-chatgpt', model: 'test-model', reasoningEffort: 'high' }
  const agent = { session: {}, options: { provider: 'wrong', model: 'wrong' }, model: { current: () => selected } }
  const context = preset => ({ get: () => ({ current: () => preset }) })
  assert.deepEqual(parentSettings(context('read-only'), agent), { preset: 'read-only', model: selected })
  // The Web sibling shares the host, so a live Auto selection is applied natively; custom stays unnamed.
  assert.equal(parentSettings(context('auto'), agent).preset, 'auto')
  for (const preset of ['custom', undefined]) assert.throws(() => parentSettings(context(preset), agent), /permission mode/)
})

/**
 * DSH's two permission facts as the fakes keep them: each Session's preset name and its approval override. Like
 * DSH rc.5, a preset switch writes the preset's own approval, and Auto keeps its name under `never`.
 */
function permissionStore(steps, { preset = 'workspace-write', approval } = {}) {
  const bundles = { 'read-only': 'ask', 'workspace-write': 'ask', 'danger-full-access': 'never', auto: 'ask' }
  const state = new Map()
  const of = session => state.get(session) ?? state.set(session, {}).get(session)
  const approvalService = {
    config: { policy: 'ask' },
    overrideOf: session => of(session).approval,
    setPolicy: (agent, policy) => { steps.push(['approval', policy]); of(agent.session).approval = policy }
  }
  return {
    seed(session, values) { Object.assign(of(session), values) },
    permissionPresets: {
      current: session => of(session).preset,
      set: (session, name) => { steps.push(['permission', name]); Object.assign(of(session), { preset: name, approval: bundles[name] }) }
    },
    approval: approvalService,
    defaults: { preset, approval }
  }
}

function managedServices({ workspaces, steps, created }) {
  const child = { session: {}, model: { select: model => steps.push(['model', model]) }, followup: message => steps.push(['prompt', message]) }
  const store = permissionStore(steps)
  return {
    store,
    workspaceRegistry: { list: () => workspaces, create: async path => { created.push(path); return { id: 'new', path, sessionIds: [] } },
      archiveSession: async (id, options) => steps.push(['archive', id, options]) },
    agentPresets: { composedPreset: () => 'cordis' },
    sessionController: { create: async request => { steps.push(['create', request]); return { sessionId: 'child' } } },
    agents: { get: () => child },
    permissionPresets: store.permissionPresets,
    approval: store.approval,
    workingDirectory: { set: async (_agent, path) => steps.push(['cwd', path]) },
    sessionTitle: { rename: (_session, title) => steps.push(['title', title]) }
  }
}

test('Web handoff creates a native sibling in the caller workspace with its preset, route and title', async t => {
  const root = await tempDir(t, 'fig-managed-')
  const workspace = await realpath(root)
  await mkdir(join(workspace, 'sub/dir'), { recursive: true })
  const steps = [], created = []
  const services = managedServices({ workspaces: [{ id: 'other', path: join(workspace, 'sub'), sessionIds: [] },
    { id: 'ws', path: workspace, sessionIds: ['parent'] }], steps, created })
  const settings = { preset: 'workspace-write', model: { provider: 'fig-chatgpt', model: 'test' } }
  const parent = { ctx: {}, session: { id: 'parent' } }
  services.store.seed(parent.session, { preset: 'workspace-write' })
  const result = await managedHandoff({ get: name => services[name] }, parent, { prompt: 'Review only', title: 'Review' },
    join(root, 'sub/dir'), settings, AbortSignal.timeout(1000), message => message)
  assert.equal(result.lifecycle, 'fig')
  assert.equal(result.workspaceId, 'ws', 'the caller workspace wins over a deeper registered one')
  assert.deepEqual(created, [], 'no extra workspace is registered for a subdirectory')
  assert.deepEqual(steps.map(step => step[0]), ['create', 'model', 'permission', 'cwd', 'title', 'prompt'])
  assert.deepEqual(steps[0][1], { workspaceId: 'ws', agentPreset: 'cordis' })
  assert.equal(steps[2][1], 'workspace-write', 'the preset keeps its native approval policy')
  assert.equal(steps[3][1], join(workspace, 'sub/dir'))

  // A subagent caller is not a Workspace member: the deepest registered Workspace containing the directory owns it.
  steps.length = 0
  const subagent = { ctx: {}, session: { id: 'subagent' } }
  services.store.seed(subagent.session, { preset: 'read-only' })
  const nested = await managedHandoff({ get: name => services[name] }, subagent, { prompt: 'Go' },
    join(root, 'sub/dir'), { preset: 'read-only' }, undefined, message => message)
  assert.equal(nested.workspaceId, 'other')
  // At the Workspace root nothing changes the directory, and cancellation before creation starts nothing.
  steps.length = 0
  await managedHandoff({ get: name => services[name] }, parent, { prompt: 'Go' }, root, { preset: 'workspace-write' }, undefined, message => message)
  assert.ok(!steps.some(step => step[0] === 'cwd'))
  steps.length = 0
  await assert.rejects(managedHandoff({ get: name => services[name] }, parent, { prompt: 'Go' }, root, { preset: 'workspace-write' },
    AbortSignal.abort(new Error('cancelled')), message => message), /cancelled/)
  assert.deepEqual(steps, [])
})

test('a Web handoff that fails after creating the sibling archives it instead of leaving an orphan', async t => {
  const root = await realpath(await tempDir(t, 'fig-managed-fail-'))
  const steps = [], created = []
  const services = managedServices({ workspaces: [{ id: 'ws', path: root, sessionIds: ['parent'] }], steps, created })
  const parent = { ctx: {}, session: { id: 'parent' } }
  services.store.seed(parent.session, { preset: 'read-only' })
  services.permissionPresets = { ...services.permissionPresets, set: () => { throw new Error('preset refused') } }
  await assert.rejects(managedHandoff({ get: name => services[name] }, parent, { prompt: 'Go' },
    root, { preset: 'read-only' }, undefined, message => message), /preset refused/)
  assert.deepEqual(steps.at(-1), ['archive', 'child', { stopActivity: true }])
  // An archive that fails too still reports the handoff's own failure.
  services.workspaceRegistry.archiveSession = async () => { throw new Error('archive failed') }
  await assert.rejects(managedHandoff({ get: name => services[name] }, parent, { prompt: 'Go' },
    root, { preset: 'read-only' }, undefined, message => message), /preset refused/)
})

test('F-16: a handoff keeps the caller\'s effective approval policy, not only the preset name', async t => {
  const root = await realpath(await tempDir(t, 'fig-managed-never-'))
  const steps = [], created = []
  const services = managedServices({ workspaces: [{ id: 'ws', path: root, sessionIds: [] }], steps, created })
  // A subagent on Auto whose approval is `never`: the preset alone would bring the sibling back to `ask`.
  const subagent = { ctx: {}, session: { id: 'subagent' } }
  services.store.seed(subagent.session, { preset: 'auto', approval: 'never' })
  await managedHandoff({ get: name => services[name] }, subagent, { prompt: 'Go' }, root, { preset: 'auto' }, undefined, message => message)
  const child = services.agents.get()
  assert.equal(services.approval.overrideOf(child.session), 'never')
  assert.deepEqual(steps.filter(step => step[0] === 'permission' || step[0] === 'approval'), [['permission', 'auto'], ['approval', 'never']])
  assert.equal(steps.at(-1)[0], 'prompt')

  // An approval service that does not take `never`: the sibling is archived and never prompted.
  steps.length = 0
  services.approval = { ...services.approval, setPolicy: () => {} }
  await assert.rejects(managedHandoff({ get: name => services[name] }, subagent, { prompt: 'Go' }, root, { preset: 'auto' }, undefined, message => message),
    /did not take the permission settings/)
  assert.ok(!steps.some(step => step[0] === 'prompt'))
  assert.deepEqual(steps.at(-1), ['archive', 'child', { stopActivity: true }])

  // A host with no approval service cannot copy the policy: refused the same way.
  steps.length = 0
  delete services.approval
  await assert.rejects(managedHandoff({ get: name => services[name] }, subagent, { prompt: 'Go' }, root, { preset: 'auto' }, undefined, message => message),
    /cannot copy permission/)
  assert.ok(!steps.some(step => step[0] === 'prompt'))
  assert.deepEqual(steps.at(-1), ['archive', 'child', { stopActivity: true }])
})
