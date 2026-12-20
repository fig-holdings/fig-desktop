import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { sep } from 'node:path'
import { RouteError } from '../shared/http.js'
import { fromDsh } from '../shared/dsh-plugin.js'
import { gitRunner } from './git.js'
import { copyPermissions } from '../shared/session-permissions.js'

// The 研发工作台 Host's link to DSH's Sessions: a git runner under a Session's working directory and sandbox policy, the
// instructions it queues for the Session's Agent, and the new Sessions it opens in a worktree.

/**
 * Runs `read` with a git runner for the Session's working directory and sandbox policy.
 * @param {any} ctx @param {string} sessionId
 * @param {(tools: { git: any, services: any, directory: string, agent: any }) => Promise<any>} read
 */
export async function withSession(ctx, sessionId, read) {
  const sessions = ctx.get('sessionController')
  const directories = ctx.get('workingDirectory')
  const services = { subprocess: ctx.get('subprocess'), sandbox: ctx.get('sandbox') }
  const policies = ctx.get('sandboxPolicy')
  if (!sessions || !directories || !services.subprocess || !services.sandbox || !policies) throw new RouteError(503, 'WORKBENCH_UNAVAILABLE')
  const { agent } = await sessions.resolveAgent(sessionId)
  if (!agent) throw new RouteError(404, 'UNKNOWN_SESSION')
  const directory = directories.get(agent.session)
  if (!directory) return { repository: null }
  const git = gitRunner(services, policies.resolve({ session: agent.session }), directory, AbortSignal.timeout(30_000))
  return read({ git, services, directory, agent })
}

/** Queues `text` as the Session's next message. @param {any} sessions - DSH's session controller @param {string} sessionId @param {string} text */
export const promptSession = (sessions, sessionId, text) =>
  sessions.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(10_000))

/**
 * Sends one fixed instruction to the Session's Agent, only while it is idle: like 提交…, a write never interleaves with
 * a running turn. @param {any} ctx @param {string} sessionId @param {string} text @param {() => boolean | Promise<boolean>} [allowed]
 */
export async function send(ctx, sessionId, text, allowed = () => true) {
  const sessions = ctx.get('sessionController')
  // The permission re-check can take seconds; the idle check comes after it, right before the prompt.
  if (!await allowed()) return { refused: 'changed' }
  if ((await sessions.state({ sessionId }, AbortSignal.timeout(5000)))?.running) return { refused: 'running' }
  await promptSession(sessions, sessionId, text)
  return { sent: true }
}

/**
 * 自动修复's own delivery. `allowed` re-checks the task (it reads GitHub and git, so it awaits); after it the Agent is
 * resolved, and then, with no await in between, the watch (`admit`), the Agent's identity and its idle state are
 * checked and the message is put on the Agent's queue. Going through `sessions.prompt` would put an await between the
 * last check and the queue, where stopping the watch or replacing the extension could no longer hold the message back.
 * The cost: no request id, so the controller does not deduplicate it (the watch's own `handled` set does).
 * @param {any} ctx @param {string} sessionId @param {string} text
 * @param {() => Promise<boolean>} allowed @param {(agent: any) => boolean} admit - synchronous: the watch is still on and
 *   current, and `agent` is the one the task was checked against
 * @param {(input: any) => any} [createMessage] - DSH's createUserMessage (tests pass their own)
 * @returns {Promise<{ sent: true } | { refused: 'changed' | 'running' }>}
 */
export async function deliverAutofix(ctx, sessionId, text, allowed, admit, createMessage = undefined) {
  const sessions = ctx.get('sessionController'), agents = ctx.get('agents')
  if (!sessions || !agents) return { refused: 'changed' }
  const createUserMessage = createMessage ?? (await fromDsh('@deepseek-ai/dsh-llm')).createUserMessage
  if (!await allowed()) return { refused: 'changed' }
  const { agent } = await sessions.resolveAgent(sessionId)
  // From here to followup nothing awaits: the checks hold when the message is queued.
  if (!agent || !admit(agent) || agents.get(sessionId) !== agent) return { refused: 'changed' }
  if (agent.status === 'running') return { refused: 'running' }
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  return { sent: true }
}

/**
 * A new Session in the source Session's Workspace, working in `path`, with the source's agent preset, model, permission
 * preset and effective approval policy. Permissions that do not read back the same archive the new Session before it
 * gets `message`: { refused: 'permissions' }.
 * @param {any} ctx @param {string} sourceId @param {string} path @param {string} [message]
 */
export async function openSessionIn(ctx, sourceId, path, message) {
  const sessions = ctx.get('sessionController'), workspaces = ctx.get('workspaceRegistry'), directories = ctx.get('workingDirectory')
  const workspace = workspaces?.list?.().find(each => [...(each.sessionIds ?? [])].includes(sourceId))
  if (!workspace) return { refused: 'no-workspace' }
  const { agent: source } = await sessions.resolveAgent(sourceId)
  if (!source) throw new RouteError(404, 'UNKNOWN_SESSION')
  const agentPreset = ctx.get('agentPresets')?.composedPreset?.(source.ctx)
  const { sessionId } = await sessions.create({ workspaceId: workspace.id, ...(agentPreset ? { agentPreset } : {}) })
  // A Session that cannot be set up is archived rather than left empty in the sidebar, as handoff and side chat do.
  const archive = async () => { try { await workspaces.archiveSession(sessionId, { stopActivity: true }) } catch { /* the setup failure is what is reported */ } }
  try {
    const { agent } = await sessions.resolveAgent(sessionId)
    if (!agent) throw new Error('The new session could not be resolved.')
    await directories.set(agent, path, AbortSignal.timeout(10_000))
    try { copyPermissions(ctx, source, agent) } catch { await archive(); return { refused: 'permissions' } }
    try { agent.model?.select?.(source.model.current()) } catch { /* the default model applies */ }
  } catch (error) { await archive(); throw error }
  if (message) await promptSession(sessions, sessionId, message)
  return { sessionId, opened: true }
}

/** A path under the home folder as ~/…, as the card shows it. @param {string} path */
export function homePath(path) {
  const home = homedir()
  return path === home ? '~' : path.startsWith(home + sep) ? '~' + path.slice(home.length) : path
}
