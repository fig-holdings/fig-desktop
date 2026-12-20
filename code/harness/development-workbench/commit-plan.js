import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { indexArgs, insideCheckout, operations, parseStatus, shellPath } from './commit.js'
import { EMPTY_TREE, repoContext, safeParent } from './git.js'

// No temporary index, write-tree or checkout: previews are read-only even for an unborn branch.
const digest = text => createHash('sha256').update(text).digest('hex')
const statusFlags = ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--renames', '--ignore-submodules=none']
const diffFlags = ['--no-renames', '--no-relative', '--ignore-submodules=none', '--submodule=short', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index', '--binary', '--src-prefix=a/', '--dst-prefix=b/']
const exists = path => lstat(path).then(() => true, error => error.code !== 'ENOENT')

/** Whether a merge, cherry-pick, revert, rebase or sequencer (plus any `extra` marker) is in progress in `gitDir`. */
export async function operationActive(gitDir, extra = []) {
  return (await Promise.all([...operations, ...extra].map(name => exists(join(gitDir, name))))).some(Boolean)
}

export async function changedFiles(git) {
  const context = await repoContext(git, { strict: true, dirs: true, filters: true, branch: true, head: true })
  if (!context) return { repository: false, files: [] }
  const { root, gitDir, branch, head, filters } = context
  const [status, index, active] = await Promise.all([
    git(['-C', root, ...statusFlags], [0], filters), git(['-C', root, ...indexArgs], [0], filters), operationActive(gitDir)
  ])
  const files = parseStatus(status.stdout)
  const paths = new Set(files.map(file => file.path))
  // Raw records alternate header and literal path. Never allow a gitlink to hide behind diff.ignoreSubmodules.
  const records = index.stdout.split('\0')
  const unsafeIndex = index.stdout.includes('\ufffd') || records.some((field, i) => i % 2 === 0 && /^:(?:160000 |\d+ 160000 )/.test(field))
  const blocked = !branch || unsafeIndex || active || paths.size !== files.length || files.some(file =>
    !insideCheckout(root, file.path) || file.path.includes('\ufffd') || /U|AA|DD/.test(file.index + file.worktree) ||
    (file.renamed && (!file.from || !insideCheckout(root, file.from) || paths.has(file.from))) || file.index === 'C' || /[RC]/.test(file.worktree))
  const indexHash = digest(index.stdout)
  const token = digest(JSON.stringify([root, gitDir, branch, head, indexHash, status.stdout]))
  return { repository: true, root, branch, head, files, blocked, token, indexHash, filters }
}

// Group a rename in the picker but verify both paths independently, including paths with magic.
function patchId(text) {
  const chunks = text.split(/^(?=diff --git )/m).filter(Boolean)
  return digest(JSON.stringify(chunks.map(digest).sort()))
}

export async function commitPreview(git, request) {
  const current = await changedFiles(git)
  const { root, head, branch, files, indexHash, filters } = current
  if (!root || current.blocked || current.token !== request.token) return { refused: 'changed' }
  const staged = request.mode === 'staged', unstaged = request.mode === 'unstaged'
  const paths = new Set(request.files)
  const picked = files.filter(file => staged ? file.staged : paths.has(file.path) && (!unstaged || file.worktree !== ' '))
  if (!picked.length || picked.length > 500 || (!staged && picked.length !== paths.size)) return { refused: 'changed' }
  const partial = !staged && picked.some(file => file.partial)
  const tracked = picked.filter(file => !file.untracked).flatMap(file => file.from && !unstaged ? [file.from, file.path] : [file.path])
  const fresh = picked.filter(file => file.untracked)
  const patches = [], checks = []
  const atRoot = ['-C', root, '--literal-pathspecs']
  // The Agent's check must read the same bytes: with clean filters on, a filtered file hashes differently.
  const overrides = Object.entries(filters).flatMap(([key, value]) => ['-c', `${key}=${value}`])
  const read = async (args, newFile = false) => {
    const { stdout } = await git([...atRoot, ...args], newFile ? [1] : [0], filters)
    const command = 'git ' + [...overrides, ...atRoot, ...args].map(shellPath).join(' ')
    checks.push({ command: newFile ? `( ${command} || test $? = 1 )` : command, hash: digest(stdout) })
    patches.push(stdout)
  }
  try {
    if (staged) await read(['diff', ...diffFlags, '--cached', '--'])
    else if (tracked.length) await read(['diff', ...diffFlags, ...unstaged ? [] : [head ?? EMPTY_TREE], '--', ...tracked])
    let remaining = 4 * 1024 * 1024 - Buffer.byteLength(patches[0] ?? '')
    for (const file of fresh) {
      if (!await safeParent(root, file.path)) return { refused: 'unsafe' }
      const info = await lstat(join(root, file.path))
      if (!info.isFile() || info.size > remaining) return { refused: 'unsafe' }
      await read(['diff', ...diffFlags, '--no-index', '--', '/dev/null', file.path], true)
      remaining -= Buffer.byteLength(patches.at(-1))
      if (remaining < 0) return { refused: 'unsafe' }
    }
  } catch (error) {
    if (String(error).includes('output too large')) return { refused: 'unsafe' }
    throw error
  }
  const text = patches.join('')
  if (text.includes('\ufffd') || /^GIT binary patch$|^Submodule |^[-+]Subproject commit /m.test(text) ||
      (text.match(/\n/g) ?? []).length > 20000 || checks.reduce((n, check) => n + check.command.length, 0) > 32000) return { refused: 'unsafe' }
  if (unstaged) return { text }
  // Whole-file commits with a net-zero change would unexpectedly discard staged contents for that path.
  if ((text.match(/^diff --git /gm) ?? []).length !== tracked.length + fresh.length) return { refused: 'unsafe' }
  const signature = patchId(text)
  const proof = digest(JSON.stringify([current.token, request.mode, picked.map(entry => entry.path), signature]))
  return { proof, text, partial, picked, plan: { root, head, branch, staged, signature, indexHash, checks } }
}

/** Compare only the next single-parent commit, not an arbitrary new HEAD or an Agent's claim. */
export async function verifyCommit(git, plan) {
  const context = await repoContext(git, { branch: true, head: true, filters: true })
  if (!context || context.root !== plan.root || context.branch !== plan.branch) return { state: 'unknown' }
  const { head, filters } = context
  if (head === plan.head) return { state: 'unchanged' }
  if (!head) return { state: 'unknown' }
  const parents = (await git(['show', '-s', '--format=%P', '--no-show-signature', head, '--'])).stdout.trim()
  if (parents !== (plan.head ?? '')) return { state: 'unknown' }
  const { stdout } = await git(['-C', plan.root, 'diff', ...diffFlags, plan.head ?? EMPTY_TREE, head, '--'], [0], filters)
  return patchId(stdout) === plan.signature ? { state: 'matched', head } : { state: 'unknown' }
}

/** A local branch name is a lookup key only. No fetch, checkout, merge-tree or ref updates. */
export async function localPreflight(git, target, root) {
  const current = await changedFiles(git)
  if (!current.head || current.root !== root || !target.startsWith('refs/heads/') || target === 'refs/heads/' + current.branch) return { refused: 'changed' }
  const refs = (await git(['for-each-ref', '--format=%(refname)%09%(objectname)', 'refs/heads/'])).stdout.split('\n')
  const base = refs.find(line => line.startsWith(target + '\t'))?.split('\t')[1]
  if (!base) return { refused: 'changed' }
  const fork = await git(['merge-base', base, current.head], [0, 1])
  const [behind, ahead] = (await git(['rev-list', '--left-right', '--count', base + '...' + current.head])).stdout.trim().split(/\s+/).map(Number)
  return { branch: current.branch, head: current.head, target: target.slice(11), base, ahead, behind,
    dirty: current.files.length, blocked: current.blocked, related: fork.exitCode === 0 }
}
