import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { branchBase, readFilters, repoContext, visibleIndex } from './git.js'
import { operationActive } from './commit-plan.js'

// Git worktrees for the 研发工作台: list a repository's checkouts, create one under <repository>/.agents/worktrees/<name>
// for a new Session (as DSH's own worktree service places them), and remove one Fig created once it is clean and no
// open Session uses it. Creation and removal are the plugin Host's own git writes (user decision, discussion round 26):
// they run under the Session's sandbox, with hooks and the repository's filters off, never --force, never copying
// uncommitted files, and never deleting a branch that is not merged.

/** Worktrees a repository lists at most. */
const WORKTREE_LIMIT = 30

/**
 * `git worktree list --porcelain -z` as entries; the first is the main checkout.
 * @param {string} text
 */
export function parseWorktrees(text) {
  const entries = []
  /** @type {any} */
  let entry
  for (const field of text.split('\0')) {
    if (!field) { if (entry) entries.push(entry); entry = undefined; continue }
    const space = field.indexOf(' ')
    const key = space < 0 ? field : field.slice(0, space), value = space < 0 ? '' : field.slice(space + 1)
    if (key === 'worktree') entry = { path: value, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false }
    else if (!entry) continue
    else if (key === 'HEAD') entry.head = value
    else if (key === 'branch') entry.branch = value.replace(/^refs\/heads\//, '')
    else if (key === 'detached') entry.detached = true
    else if (key === 'bare') entry.bare = true
    else if (key === 'locked') entry.locked = true
    else if (key === 'prunable') entry.prunable = true
  }
  if (entry) entries.push(entry)
  return entries.slice(0, WORKTREE_LIMIT)
}

/** The pool for a checkout's new worktrees. @param {string} root */
const poolOf = root => join(root, '.agents', 'worktrees')

/** A directory name for a branch: path-safe, short. @param {string} branch */
export const worktreeName = branch => {
  const name = branch.replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || 'worktree'
  return /[^\x00-\x7f]/.test(branch) ? name + '-' + createHash('sha256').update(branch).digest('hex').slice(0, 10) : name
}

/**
 * Makes the pool directory and its ignore file. The pool is the Host's own write into the Session's checkout, so it
 * refuses a symlinked `.agents` or pool (which could point outside) rather than follow one.
 * @param {string} root - canonical checkout root
 */
export async function preparePool(root) {
  const pool = poolOf(root)
  for (const path of [join(root, '.agents'), pool]) {
    const info = await lstat(path).catch(() => undefined)
    if (info && !info.isDirectory()) throw Object.assign(new Error('pool is not a plain directory'), { refused: 'pool' })
    if (!info) await mkdir(path)
  }
  if (await realpath(pool) !== pool) throw Object.assign(new Error('pool is not a plain directory'), { refused: 'pool' })
  await writeFile(join(pool, '.gitignore'), '*\n', { flag: 'wx' }).catch(error => { if (error?.code !== 'EEXIST') throw error })
  return pool
}

/**
 * Adds a worktree at `path`: a new branch from `from`, an existing local branch, or a new branch tracking `track`.
 * @param {any} git - runner for the source checkout
 * @param {{ path: string, branch: string, from?: string, existing?: boolean, track?: string }} spec
 */
export async function addWorktree(git, { path, branch, from, existing, track }) {
  // Every filter driver off, so the checkout never runs a program the repository configures (LFS smudge, decryption…).
  const filters = await readFilters(git, { smudge: true })
  const args = existing ? ['worktree', 'add', '--', path, branch]
    : track ? ['worktree', 'add', '--track', '-b', branch, '--', path, track]
      : ['worktree', 'add', '--no-track', '-b', branch, '--', path, /** @type {string} */ (from)]
  await git(args, [0], filters)
}

/** Where Fig records the worktrees it created. @param {string} home - DSH home */
export const registryPath = home => join(home, 'fig', 'development-workbench', 'worktrees.json')

/**
 * The worktrees Fig created. Never treat damaged or inaccessible ownership data as an empty registry.
 * @param {string} file
 * @returns {Promise<{ path: string, branch: string, root: string, sessionId: string, createdAt: number, identity?: string }[]>}
 */
export async function readRegistry(file) {
  const value = await readFile(file, 'utf8').then(JSON.parse, error => {
    if (error.code === 'ENOENT') return { worktrees: [] }
    throw error
  })
  if (!Array.isArray(value?.worktrees) || !value.worktrees.every(entry => typeof entry?.path === 'string' && typeof entry?.sessionId === 'string'))
    throw new Error('Invalid worktree registry')
  return value.worktrees
}

/** Writes the record atomically; at most 200 entries, newest kept. @param {string} file @param {any[]} worktrees */
async function writeRegistry(file, worktrees) {
  await mkdir(dirname(file), { recursive: true })
  const temp = file + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify({ schema: 1, worktrees: worktrees.slice(-200) }, null, 2) + '\n')
  await rename(temp, file)
}

/**
 * Whether one listed worktree may be removed from the card, and why not.
 * @param {{ path: string, branch: string | null, locked?: boolean }} worktree
 * @param {{ record?: { sessionId: string }, dirty: boolean, current: boolean, ownerOpen: boolean, main: boolean }} facts
 * @returns {{ ok: true } | { ok: false, reason: 'main' | 'foreign' | 'current' | 'open' | 'dirty' | 'locked' }}
 */
export function removable(worktree, { record, dirty, current, ownerOpen, main }) {
  if (main) return { ok: false, reason: 'main' }
  if (!record) return { ok: false, reason: 'foreign' }
  if (current) return { ok: false, reason: 'current' }
  if (ownerOpen) return { ok: false, reason: 'open' }
  if (worktree.locked) return { ok: false, reason: 'locked' }
  if (dirty) return { ok: false, reason: 'dirty' }
  return { ok: true }
}

const inside = (path, parent) => path === parent || path.startsWith(parent + sep)
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

// Re-creating another checkout under an old name does not transfer ownership of it to Fig.
export async function treeIdentity(path) {
  const info = await lstat(join(path, '.git'), { bigint: true })
  if (!info.isFile() || await realpath(path) !== path) throw new Error('Invalid worktree')
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`
}

/** The list cwd is the original Workspace, not the directory the Host moved the Session to.
 * Never resume another Agent to ask where it is. Missing/incomplete projections veto removal. */
export async function treeUsers(ctx, paths, source) {
  const users = new Map(paths.map(path => [path, []]))
  let unknown = false
  try {
    const sessions = ctx.get('sessionController'), registry = ctx.get('workspaceRegistry')
    const signal = AbortSignal.timeout(5000), { items } = await sessions.list({}, signal)
    const archived = new Set(registry.archivedSessionIds), listed = new Set(items.map(item => item.sessionId))
    if (!listed.has(source) || items.length > 4096 || registry.list().some(w => w.sessionIds.some(id => !listed.has(id) && !archived.has(id)))) throw new Error('Incomplete list')
    for (let i = 0; i < items.length; i += 12) await Promise.all(items.slice(i, i + 12).map(async item => {
      const id = item.sessionId
      if (archived.has(id) && !item.running && !ctx.get('jobs')?.list(id).some(job => ['running', 'stopping'].includes(job.status))) return
      const projection = item.projections?.kind === 'sequenced' ? item.projections : await sessions.projections({ sessionId: id }, signal)
      const directory = projection?.values?.workingDirectory
      if (projection?.kind !== 'sequenced' || typeof directory !== 'string' || !isAbsolute(directory)) { unknown = true; return }
      const cwd = await realpath(directory).catch(() => null)
      if (!cwd) { unknown = true; return }
      const entry = paths.filter(path => inside(cwd, path)).sort((a, b) => b.length - a.length)[0]
      const title = projection.values.title
      if (entry) users.get(entry).push({ id, title: typeof title === 'string' ? title.slice(0, 120) : '', running: item.running })
    }))
    signal.throwIfAborted()
  } catch { unknown = true }
  return { users, unknown }
}

// Resolve a starting point without requiring an origin or consulting the display-only comparison picker.
export async function treeSource(git) {
  const context = await repoContext(git, { branch: true, head: true, upstream: true })
  if (!context?.head || !context.branch) return null
  const { root, head, branch, upstream } = context
  const base = await branchBase(git, branch, upstream)
  const baseHead = base && (await git(['rev-parse', '--verify', '--quiet', 'refs/remotes/' + base + '^{commit}'], [0, 1, 128])).stdout.trim()
  return { root, head, branch, base: baseHead ? base : null, baseHead, token: fingerprint([root, head, branch, base, baseHead]) }
}

export async function inspectTrees(ctx, session, git, file, homePath) {
  const context = await repoContext(git, { filters: true })
  if (!context) return { worktrees: [] }
  const list = parseWorktrees((await git(['worktree', 'list', '--porcelain', '-z'])).stdout)
  const paths = list.map(e => e.path)
  const [records, source, usage] = await Promise.all([readRegistry(file), treeSource(git), treeUsers(ctx, paths, session)])
  // Four or five git processes a worktree: at most 12 worktrees at a time, as treeUsers reads sessions.
  const inspect = async (entry, index) => {
    const { path, head, branch } = entry, current = path === context.root, main = index === 0
    const record = records.find(r => r.path === path)
    const users = usage.users.get(path) ?? []
    const identity = !main && await treeIdentity(path).catch(() => null)
    const owned = Boolean(identity && record?.identity === identity && record.branch === branch && record.root === context.root &&
      path === join(poolOf(context.root), worktreeName(branch ?? '')))
    const status = main || identity ? await git(['-C', path, 'status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none',
      ...(owned ? ['--ignored=matching'] : [])], [0, 128], context.filters).catch(() => null) : null
    const dirty = status?.exitCode === 0 && status.stdout.split('\0').some(line => line && !line.startsWith('!! '))
    const ignored = status?.stdout.split('\0').some(line => line.startsWith('!! '))
    const ownerOpen = users.length > 0
    let verdict = /** @type {any} */ (removable(entry, { record, dirty, current, ownerOpen, main }))
    if (verdict.ok && (usage.unknown || !owned || entry.prunable || status?.exitCode !== 0 || !source)) verdict = { ok: false, reason: 'unknown' }
    if (verdict.ok && ignored) verdict = { ok: false, reason: 'ignored' }
    if (verdict.ok && !await visibleIndex(git, path)) verdict = { ok: false, reason: 'hidden' }
    if (verdict.ok) {
      const directory = (await git(['-C', path, 'rev-parse', '--absolute-git-dir'])).stdout.trim()
      if (await operationActive(directory, ['index.lock', 'BISECT_START'])) verdict = { ok: false, reason: 'busy' }
    }
    const merged = Boolean(verdict.ok && branch && source?.baseHead && (await git(['merge-base', '--is-ancestor', head, source.baseHead], [0, 1, 128])).exitCode === 0)
    const token = owned ? fingerprint([source?.token, identity, head, branch, path, record?.createdAt]) : undefined
    return { path, display: homePath(path), branch, head, main, current, dirty, users, token, fig: Boolean(record), ownerOpen, removable: verdict, merged }
  }
  const worktrees = []
  for (let i = 0; i < list.length; i += 12) worktrees.push(...await Promise.all(list.slice(i, i + 12).map((entry, n) => inspect(entry, i + n))))
  return { source, worktrees }
}

let registryQueue = Promise.resolve()
/**
 * Read-modify-write of the record, one at a time in this process, so two Sessions changing worktrees together keep
 * both changes. @param {string} file @param {(worktrees: Awaited<ReturnType<typeof readRegistry>>) => any[]} change
 */
export function updateRegistry(file, change) {
  const next = registryQueue.then(async () => writeRegistry(file, change(await readRegistry(file))))
  registryQueue = next.catch(() => undefined)
  return next
}
