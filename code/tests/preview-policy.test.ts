import assert from 'node:assert/strict'
import {test} from 'node:test'
import {previewStepPlan, authorizePreview, mutatesPreview} from '../harness/shared/preview-policy'
const click = [{action: 'click', selector: '#add'}]
test('preview validates all bounds and multiple widths before effects, without accepting scripts or system keys', () => {
  assert.equal(previewStepPlan({}), undefined); assert.equal(mutatesPreview({}), false)
  assert.deepEqual(previewStepPlan({steps: click})?.widths, [1440])
  for (const args of [
    {steps: click, widths: [390,390]}, {steps: click, widths: [0]}, {steps: Array(11).fill(click[0])},
    {steps: [{action: 'eval', selector: 'body'}]}, {steps: [{action: 'click', selector: '#a', script: 'evil'}]},
    {steps: [{action: 'press', selector: '#a', key: 'Meta+Q'}]}, {steps: [{action: 'fill', selector: '#a', text: 'a'.repeat(4097)}]},
    {steps: [{action: 'fill', selector: '#a', text: 'sk-' + 'a'.repeat(30)}]}, {steps: [{action: 'click', selector: 'a'.repeat(513)}]},
    {steps: click, target: 'x'.repeat(32769)}
  ]) assert.throws(() => previewStepPlan(args))
  assert.equal(previewStepPlan({steps: [{action: 'waitFor', selector: '#x'}]})?.mutating, false)
})

test('native approval gates effective preset knobs, all non-allow outcomes, full-access/never and permission changes', async () => {
  const plan = previewStepPlan({steps: click})!, agent = {session: {}}
  let name = 'workspace-write', sandbox = name, approval = 'ask', calls = 0, outcome = 'allowed-once', change = false
  const ctx = {permissionPresets: {current: () => name, resolve: () => ({sandbox, approval})}, approval: {request: async () => {calls++; if (change) sandbox = 'read-only'; return outcome}}}
  const exec = {agent, callId: 'synthetic'}, signal = new AbortController().signal
  assert.equal(await authorizePreview(ctx, exec, plan, 'http://127.0.0.1:1', signal), true); assert.equal(calls, 1)
  for (outcome of ['rejected','cancelled','unavailable']) await assert.rejects(authorizePreview(ctx, exec, plan, 'local', signal))
  for (name of ['read-only','custom','auto','unknown']) await assert.rejects(authorizePreview(ctx, exec, plan, 'local', signal))
  name = sandbox = 'danger-full-access'; approval = 'never'; const before = calls
  assert.equal(await authorizePreview(ctx, exec, plan, 'local', signal), true); assert.equal(calls, before)
  name = sandbox = 'workspace-write'; outcome = 'allowed-once'
  await assert.rejects(authorizePreview(ctx, exec, plan, 'local', signal), /disables approval/); assert.equal(calls, before)
  approval = 'ask'; change = true
  await assert.rejects(authorizePreview(ctx, exec, plan, 'local', signal), /Permission changed/)
  const observe = previewStepPlan({steps: [{action: 'waitFor', selector: '#x'}]})!
  name = 'unknown'; assert.equal(await authorizePreview(ctx, exec, observe, 'local', signal), false)
})

test('audit F-13: the approval card shows every fill text and pressed key, escaped; unreadable plans are refused before asking', async () => {
  const {previewApprovalReason, approvalFillLimit} = await import('../harness/shared/preview-policy')
  const plan = previewStepPlan({steps: [{action: 'fill', selector: '#q', text: 'say "hi"\nnext​'}, {action: 'press', selector: '#q', key: 'Enter'}, {action: 'click', selector: '#go'}]})!
  assert.equal(previewApprovalReason(plan, 'http://127.0.0.1:5173/'),
    'Local preview actions at http://127.0.0.1:5173/: fill("#q", text "say \\"hi\\"\\nnext\\u200b"), press("#q", key Enter), click("#go")')
  const one = (text: string) => previewStepPlan({steps: [{action: 'fill', selector: '#q', text}]})!
  assert.match(previewApprovalReason(one('a'.repeat(approvalFillLimit)), 'local'), /text "a{200}"/)
  assert.throws(() => previewApprovalReason(one('a'.repeat(approvalFillLimit + 1)), 'local'), /cannot be shown for approval/)
  assert.throws(() => previewApprovalReason(previewStepPlan({steps: Array(10).fill({action: 'click', selector: '#' + 'x'.repeat(300)})})!, 'local'), /too long to show/)
  // Asked with the full text; a refused plan is never put to the person.
  const reasons: string[] = []
  const ctx = {permissionPresets: {current: () => 'workspace-write', resolve: () => ({sandbox: 'workspace-write', approval: 'ask'})},
    approval: {request: async (request: any) => {reasons.push(request.reason); return 'allowed-once'}}}
  const exec = {agent: {session: {}}, callId: 'synthetic'}, signal = new AbortController().signal
  assert.equal(await authorizePreview(ctx, exec, plan, 'local', signal), true)
  assert.match(reasons[0], /fill\("#q", text "say \\"hi\\"\\nnext\\u200b"\), press\("#q", key Enter\)/)
  await assert.rejects(authorizePreview(ctx, exec, one('b'.repeat(201)), 'local', signal), /cannot be shown/)
  assert.equal(reasons.length, 1)
  // Full access asks nothing, so the card limits do not apply there.
  const full = {...ctx, permissionPresets: {current: () => 'danger-full-access', resolve: () => ({sandbox: 'danger-full-access', approval: 'never'})}}
  assert.equal(await authorizePreview(full, exec, one('c'.repeat(300)), 'local', signal), true)
})

test('audit F-13: a frozen plan cannot be changed after approval', async () => {
  const {freezePlan} = await import('../harness/shared/preview-policy')
  const args = {steps: [{action: 'fill', selector: '#q', text: 'approved'}], widths: [800]}
  const plan = freezePlan(previewStepPlan(args)!)
  args.steps[0].text = 'changed'; args.widths[0] = 1200
  assert.equal(plan.steps[0].text, 'approved'); assert.deepEqual(plan.widths, [800])
  assert.throws(() => { (plan.steps[0] as any).text = 'changed' })
  assert.throws(() => { (plan.steps as any).push({action: 'click', selector: '#x'}) })
})
