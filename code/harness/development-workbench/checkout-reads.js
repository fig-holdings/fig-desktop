// Read-only projections for sibling worktrees. Never reuse action confirmations, policies
// or the current-branch flag. A refresh owns its own short-lived set of platform reads.
export function checkoutReads() {
  const batches = new Map()
  return {
    begin(id, session, epoch) {
      while (batches.size >= 12) batches.delete(batches.keys().next().value)
      batches.set(id, { session, epoch, expires: Date.now() + 30_000, entries: new Map() })
    },
    read(id, session, epoch, key, load) {
      const batch = batches.get(id)
      if (!batch || batch.session !== session || batch.epoch !== epoch || batch.expires < Date.now()) return load()
      const entry = batch.entries.get(key)
      if (entry) return entry
      const value = load()
      if (batch.entries.size < 96) {
        batch.entries.set(key, value)
        // One timeout must not fail every sibling of this refresh: drop rejected or unavailable reads.
        const drop = () => { if (batch.entries.get(key) === value) batch.entries.delete(key) }
        Promise.resolve(value).then(result => { if (result?.problem) drop() }, drop)
      }
      return value
    },
    clear() { batches.clear() }
  }
}

export function forCheckout(rows, repo, branch) {
  return rows.map(row => ({ ...row, current: Boolean(branch && row.branch === branch &&
    (row.platform === 'gitlab' ? row.sameProject : repo && row.headRepository === repo.toLowerCase())) }))
}
