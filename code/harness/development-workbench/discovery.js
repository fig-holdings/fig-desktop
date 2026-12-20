import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, join, relative, resolve, sep } from 'node:path'
import { repoRoot } from './git.js'

const skip = new Set(['.git', 'node_modules', '.cache', '.venv', 'vendor', 'dist', 'build', 'target', 'backup', 'archive'])
// Keep the original session policy and working directory; -C only scopes these read-only git calls.
export async function checkoutAt(directory, path, git) {
  const base = await realpath(directory), root = resolve(base, path)
  if (!path || relative(base, root) !== path || path.split(/[\\/]/).includes('..') || await realpath(root).catch(() => '') !== root) return null
  const marker = await lstat(join(root, '.git')).catch(() => null)
  if (!marker?.isDirectory() && !marker?.isFile()) return null
  const scoped = (args, allowed = [0], config = {}) => git(['-C', root, ...args], allowed, config)
  return await repoRoot(scoped) === root ? { root, git: scoped } : null
}

export async function discoverCheckouts(directory, git) {
  const base = await realpath(directory), queue = [base], candidates = []
  let partial = false
  for (let i = 0; i < queue.length; i++) {
    const dir = queue[i]
    if (await realpath(dir).catch(() => '') !== dir) continue
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => { partial = true; return [] })
    const path = relative(base, dir)
    if (path && entries.some(e => e.name === '.git')) {
      const checkout = await checkoutAt(base, path, git)
      if (checkout) {
        const ref = await checkout.git(['symbolic-ref', '--short', '-q', 'HEAD'], [0, 1, 128])
        const dirs = (await checkout.git(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'])).stdout.trimEnd().split('\n')
        const linked = dirs[0] !== dirs[1]
        candidates.push({ path, root: checkout.root, branch: ref.stdout.trim(), linked, family: dirs[1] })
        if (candidates.length >= 32) { partial = true; break }
      }
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || skip.has(e.name)) continue
      // Repos can contain linked worktrees (commonly under .worktrees).
      if (queue.length >= 2048) { partial = true; break }
      queue.push(join(dir, e.name))
    }
  }
  return { candidates, partial }
}

/** Newest successful session write wins; other sessions' dirty checkouts do not. */
export function checkoutContext(directory, candidates, writes = [], override) {
  const name = basename(directory).toLowerCase().replace(/^fig-/, '')
  const rank = c => (c.linked ? 100 : 0) + (c.branch === 'main' ? 0 : c.branch === 'master' ? 10 : 20) +
    (basename(c.path).toLowerCase() === name ? 0 : 5)
  const ranked = [...candidates].sort((a,b) => rank(a) - rank(b) || a.path.length - b.path.length || a.path.localeCompare(b.path))
  const byDepth = [...candidates].sort((a,b) => b.path.length - a.path.length)
  const touched = new Set(writes.map(path => relative(directory, path))
    .map(path => byDepth.find(c => path === c.path || path.startsWith(c.path + sep))).filter(Boolean))
  const selected = override ? candidates.find(c => c.path === override) : [...touched][0] ?? ranked[0]
  const main = ranked.find(c => !c.linked && c.family === selected?.family) ?? ranked.find(c => !c.linked)
  return { selected, main, related: touched.size ? [...touched] : selected ? [selected] : [] }
}
