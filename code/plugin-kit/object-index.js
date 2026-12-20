// A summary index for a business plugin's objects: one small record per object, kept beside the object's own storage
// so a list page reads summaries without opening the objects. Written for any plugin; nothing here knows what the
// objects are.
//
// Keeping the summaries in step with the objects' revisions:
//   1. before revision N is written, the summary is marked `pending: N`;
//   2. the revision is written by the owner;
//   3. the summary is recomputed from what was written and stored without `pending`.
// A process that stops between 1 and 3, or a failed step 3, leaves the mark. Marked, missing and old-format summaries
// are rebuilt from the object itself, one object at a time, by `reconcile` (at start-up) and by a retry timer. A failed
// summary write never fails the object's write: errors go to `onError`.

/**
 * @typedef {{ get(id: string): object | undefined, put(id: string, value: object): Promise<void>, keys(): string[] }} SummaryTable
 * @param {{
 *   table: SummaryTable,
 *   summarize(input: object, previous: object | undefined): object,
 *   version: number,
 *   load(id: string): Promise<object | undefined>,
 *   release?(id: string): Promise<void>,
 *   onChange?(id: string): void,
 *   onError?(error: unknown, context: { id: string, step: string }): void,
 *   retryMs?: number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout
 * }} options
 *   Every summary carries `rev`, the object revision it was computed from.
 *   `summarize(input, previous)`: the summary of an object from its committed state (`input` is what the owner passes
 *   to `commit`, or what `load` returns), given the previous summary. `load(id)`: the input for a rebuild, read from the
 *   object itself; `release(id)` frees what that read held.
 */
export function createObjectIndex({ table, summarize, version, load, release, onChange = () => {}, onError = () => {}, retryMs = 60_000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const retry = new Set()
  let timer, closed = false
  let chain = Promise.resolve()
  const serial = task => { const next = chain.then(task, task); chain = next.catch(() => {}); return next }

  async function put(id, value, step) {
    try { await table.put(id, value); onChange(id); return true }
    catch (error) { onError(error, { id, step }); return false }
  }
  function scheduleRetry(id) {
    retry.add(id)
    if (timer || closed) return
    timer = setTimer(() => { timer = undefined; const ids = [...retry]; retry.clear(); for (const x of ids) void rebuild(x) }, retryMs)
    timer?.unref?.()
  }
  /** The summary of `input`, or undefined when summarize throws (reported, and the object queued for a rebuild). */
  function compute(id, input, step) {
    try { return { ...summarize(input, table.get(id)), id, v: version } }
    catch (error) { onError(error, { id, step }); return undefined }
  }
  async function rebuild(id) {
    return serial(async () => {
      if (closed) return false
      let input
      try { input = await load(id) } catch (error) { onError(error, { id, step: 'load' }); scheduleRetry(id); return false }
      finally { await release?.(id).catch(() => {}) }
      if (!input) return false
      const value = compute(id, input, 'rebuild')
      if (!value) { scheduleRetry(id); return false }
      // A write may have committed while this one read: never go back to an older revision, and keep a newer mark.
      const cur = table.get(id)
      if (cur && cur.v === version && cur.pending === undefined && (cur.rev ?? 0) >= (value.rev ?? 0)) return true
      if (cur?.pending !== undefined && cur.pending > (value.rev ?? 0)) value.pending = cur.pending
      if (!(await put(id, value, 'rebuild'))) { scheduleRetry(id); return false }
      return true
    })
  }

  const stale = id => { const s = table.get(id); return !s || s.v !== version || s.pending !== undefined }

  return {
    /** Before revision `rev` of `id` is written. */
    async begin(id, rev) {
      const current = table.get(id)
      if (!(await put(id, { ...current ?? { id, v: 0 }, pending: rev }, 'begin'))) scheduleRetry(id)
    },
    /** After the revision is written: `input` is the object's committed state. */
    async commit(id, input) {
      const value = compute(id, input, 'commit')
      if (!value || !(await put(id, value, 'commit'))) scheduleRetry(id)
    },
    get: id => table.get(id),
    /** Whether a summary is missing, marked or in an older format. */
    stale,
    rebuild,
    /** Rebuilds, one after another in the background, the stale summaries among `ids`. Resolves with how many were rebuilt. */
    async reconcile(ids) {
      let done = 0
      for (const id of ids) {
        if (closed) break
        if (stale(id) && await rebuild(id)) done++
      }
      return done
    },
    close() { closed = true; if (timer) clearTimer(timer); timer = undefined; retry.clear() }
  }
}
