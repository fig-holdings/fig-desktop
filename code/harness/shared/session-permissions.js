// A new Session opened on another Session's behalf (handoff, a worktree Session) runs with that Session's permissions,
// never more. DSH stores the permission preset and the approval policy as separate facts: a preset whose bundle says
// `ask` can still be live with `never` (Auto keeps its name under `never`), so copying the preset name alone can turn
// "never ask the user" into "ask". Both are copied by their effective values and read back.

/**
 * A Session's effective approval policy, as DSH's approval service resolves it: the logged override, else the
 * configured default, else `ask`.
 * @param {any} approval - `ctx.approval` @param {any} session
 * @returns {'ask' | 'never'}
 */
export function effectiveApproval(approval, session) {
  const policy = approval.overrideOf(session) ?? approval.config?.policy ?? 'ask'
  if (policy !== 'ask' && policy !== 'never') throw new Error(`Unknown approval policy "${String(policy)}".`)
  return policy
}

/**
 * Gives `child` the source Session's permission preset and effective approval policy, then checks both read back
 * the same. Throws when they cannot be copied or do not match; the caller must not start the child then.
 * @param {{ get: (name: string) => any }} ctx @param {any} source - the source Agent @param {any} child - the new Agent
 * @returns {{ preset: string, approval: 'ask' | 'never' }}
 */
export function copyPermissions(ctx, source, child) {
  const presets = ctx.get('permissionPresets'), approval = ctx.get('approval')
  if (!presets || !approval) throw new Error('This host cannot copy permission settings to a new session.')
  const preset = presets.current(source.session)
  if (!preset || preset === 'custom') throw new Error('Choose Read only, Workspace write or Full access as the permission mode first.')
  const policy = effectiveApproval(approval, source.session)
  presets.set(child.session, preset)
  if (policy === 'never') approval.setPolicy(child, 'never')
  if (presets.current(child.session) !== preset || effectiveApproval(approval, child.session) !== policy) {
    throw new Error('The new session did not take the permission settings of the current one.')
  }
  return { preset, approval: policy }
}
