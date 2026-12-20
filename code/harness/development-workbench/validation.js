import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { gitRunner, limits, readUntracked, repoRoot, safeParent, visibleIndex } from './git.js'
import { changedFiles } from './commit-plan.js'

// Observe only direct validation invocations. No shell pipelines, arbitrary scripts, flags with secrets,
// background launches, or conclusions drawn from text printed by the command.
export function validationCommand(args) {
  const command = typeof args?.command === 'string' && args.command.trim()
  if (!command || args.run_in_background || command.length > 240) return null
  const runner = /^(?:(?:npm|pnpm|yarn|bun) (?:run )?(?:test|lint|check|build|typecheck)(?::[\w-]+)?|node --test|(?:python3? -m )?pytest|python3? -m unittest|go test|cargo (?:test|check)|make (?:test|check)|(?:npx )?(?:tsc --noEmit|vitest run|jest))$/
  return runner.test(command) ? command : null
}

// Both endpoints of a check and subsequent refreshes use the same bounded fingerprint. Ignored files
// are intentionally outside this Git snapshot. Failed/partial reads are never evidence of a pass.
export async function codeSnapshot(git) {
  const { root, branch, head, files, blocked, token, filters } = await changedFiles(git)
  if (!root || !head || blocked || files.length > limits.maxUntracked || !await visibleIndex(git, root)) return null
  const { stdout } = await git(['-C', root, 'diff', '--binary', '--no-relative', '--submodule=short', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--'], [0], filters)
  if (stdout.includes('\ufffd') || /^[-+]Subproject commit /m.test(stdout)) return null
  const hash = createHash('sha256').update(token).update(stdout)
  let budget = limits.maxUntrackedTotalBytes
  for (const file of files) {
    if (!file.untracked) continue
    if (!await safeParent(root, file.path)) return null
    const data = await readUntracked(join(root, file.path), budget)
    if (!data) return null
    budget -= data.length
    hash.update(`\0${data.length}:`).update(data)
  }
  return { root, branch, head, id: hash.digest('hex') }
}

export function validationLedger(ctx) {
  const ledger = new Map()
  const snapshot = async (agent, cwd, workdir) => {
    const directories = ctx.get('workingDirectory')
    if (!directories || directories.host?.(agent.session) || await realpath(directories.get(agent.session)) !== cwd) return null
    const services = { sandbox: ctx.get('sandbox'), subprocess: ctx.get('subprocess') }
    const policy = ctx.get('sandboxPolicy').resolve({ session: agent.session })
    const signal = AbortSignal.timeout(4000)
    const git = gitRunner(services, policy, cwd, signal)
    if (workdir !== cwd && (await realpath(workdir) !== workdir ||
      await repoRoot(gitRunner(services, policy, workdir, signal)) !== await repoRoot(git))) return null
    return codeSnapshot(git)
  }
  ctx.on?.('tools/execute', async (exec, next) => {
    const command = exec.name === 'bash' && validationCommand(exec.arguments)
    if (!command || !exec.agent?.session) return next()
    const { agent } = exec, session = agent.session.id
    let cwd, before, workdir
    try {
      cwd = await realpath(ctx.get('workingDirectory').get(agent.session))
      workdir = resolve(cwd, exec.arguments.workdir || '.')
      if (workdir === cwd || workdir.startsWith(cwd + sep)) before = await snapshot(agent, cwd, workdir)
    } catch { /* observation must never prevent tool execution */ }
    if (!before || !cwd || !workdir) return next()
    const entry = { command, cwd: workdir, head: before.head, root: before.root, id: before.id, time: Date.now(), state: 'running', exit: null }
    const previous = ledger.get(session) ?? []
    ledger.delete(session)
    ledger.set(session, [entry, ...previous].slice(0, 6))
    if (ledger.size > 256) ledger.delete(ledger.keys().next().value)
    try {
      const result = await next(), value = result?.value
      entry.state = 'unknown'
      if (!result?.isError && value?.kind === 'foreground' && value.cwd === workdir && !value.signal && !value.timedOut && !value.aborted &&
          !value.sandbox?.denied && Number.isInteger(value.exitCode)) {
        entry.exit = value.exitCode
        const after = await snapshot(agent, cwd, workdir).catch(() => null)
        if (after) entry.state = before.id !== after.id ? 'stale' : value.exitCode === 0 ? 'passed' : 'failed'
      }
      return result
    } finally { if (entry.state === 'running') entry.state = 'unknown' }
  })
  return async (session, root, withSession) => {
    const entries = (ledger.get(session) ?? []).filter(entry => entry.root === root)
    if (!entries.length) return []
    const current = await withSession(session, ({ git }) => codeSnapshot(git)).catch(() => null)
    return entries.map(({ id, state, ...entry }) => ({ ...entry,
      state: state === 'running' || state === 'unknown' || state === 'stale' ? state : !current?.id ? 'unknown' : id === current.id ? state : 'stale' }))
  }
}
