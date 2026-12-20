import { resolve, isAbsolute } from 'node:path'

// Session facts only: never scan the repository or parse prose links as deliveries.
const documents = /\.(?:md|mdx|txt|rst|adoc|html?|pdf|docx?|odt|rtf|xlsx?|csv|tsv|ods|pptx?|odp)$/i
export function sessionOutputs(events, cwd, writesOnly = false) {
  const calls = new Map(), files = new Map(), patches = new Map()
  const add = (path, seq, explicit = false, description) => {
    if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return
    if (!isAbsolute(path) && !cwd) return
    const absolute = resolve(cwd || '/', path)
    const previous = files.get(absolute)
    if (!writesOnly && !explicit && !previous?.explicit && !documents.test(path)) return
    const updatedAfterDelivery = !explicit && Boolean(previous?.explicit)
    files.set(absolute, { path: absolute, name: absolute.split(/[\\/]/).pop(), seq, updatedAfterDelivery,
      description: updatedAfterDelivery ? previous.description : description, explicit: explicit || updatedAfterDelivery })
  }
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const data = event.data
    if (!data || typeof data !== 'object') continue
    if (event.type === 'tool/call') {
      let args
      try { args = JSON.parse(data.arguments) } catch { continue }
      if (data.name === 'apply_patch' && typeof args?.input === 'string' && data.callId) {
        patches.set(data.callId, args.input)
        continue
      }
      const mutation = data.name === 'write' && typeof args?.content === 'string'
        || data.name === 'edit' && typeof args?.old_string === 'string' && args.old_string.length > 0 && typeof args.new_string === 'string' && args.old_string !== args.new_string
        || data.name === 'str_replace_editor' && (args?.command === 'create' && typeof args.file_text === 'string'
          || args?.command === 'str_replace' && typeof args.old_str === 'string' && args.old_str.length > 0 && (args.new_str === undefined || typeof args.new_str === 'string')
          || args?.command === 'insert' && Number.isInteger(args.insert_line) && args.insert_line >= 0 && typeof args.new_str === 'string')
      if (mutation) calls.set(data.callId, args.file_path ?? args.path)
    } else if (event.type === 'tool/result' && data.message?.isError !== true) {
      const id = data.message?.source?.callId
      const meta = data.meta ?? data.message?.meta
      const patch = patches.get(id)
      if (patch) {
        patches.delete(id)
        // DSH's diff metadata omits creations. For a stopped patch use only the completed result
        // block and applied hunks, never unexecuted paths from the request or error diagnostics.
        const content = data.message?.content
        const text = Array.isArray(content) ? content.filter(p => p.type === 'text').map(p => p.text).join('\n') : ''
        const stopped = meta?.stopped === true || text.startsWith('Patch stopped')
        const applied = new Map()
        if (Array.isArray(meta?.diffs)) for (const diff of meta.diffs) if (typeof diff?.path === 'string') applied.set(diff.path, 'M')
        const completed = text.match(/(?:^Success\. Updated the following files:|^Completed:)\r?\n((?:[AMD] .+(?:\r?\n|$))+)/m)
        if (completed) for (const line of completed[1].split(/\r?\n/)) if (line) applied.set(line.slice(2), line[0])
        if (typeof meta?.path === 'string' && isAbsolute(meta.path)) applied.set(meta.path, 'M')
        let previous
        for (const match of patch.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/gm)) {
          const path = match[2]
          const moved = match[1] === 'Move to'
          if (!stopped && !completed && !meta?.path) applied.set(path, match[1] === 'Delete File' ? 'D' : 'M')
          if (moved && previous && (!stopped || applied.has(path) || (cwd && applied.has(resolve(cwd, path))))) applied.set(previous, 'D')
          previous = path
        }
        for (const [path, kind] of applied) {
          if (kind === 'D' && !writesOnly) files.delete(resolve(cwd || '/', path))
          else add(path, event.seq)
        }
        continue
      }
      const path = calls.get(id)
      if (path) {
        // Modern records carry the exact resolved target; malformed relative metadata must not be guessed.
        if (meta && Object.hasOwn(meta, 'path')) { if (typeof meta.path === 'string' && isAbsolute(meta.path)) add(meta.path, event.seq) }
        else add(path, event.seq)
      }
    } else if (!writesOnly && event.type === 'deliverables/presented' && Array.isArray(data.files)) {
      for (const file of data.files) add(file?.path, event.seq, true, file?.description)
    }
  }
  return [...files.values()].sort((a, b) => b.seq - a.seq || a.path.localeCompare(b.path))
}

const PULL_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+(?![\w/])/g
/** Pull requests the session tracks at most; the newest win. */
export const SESSION_PULL_LIMIT = 10

const GH_PR = /(^|[\s;&|(])gh\s+pr\s/
const BACKGROUND_JOB = /moved to background job (bash-[\w-]+)/

/**
 * The pull requests this Session worked with: GitHub pull request links in the successful output of its bash commands
 * that ran `gh pr …` (create, view, checks, merge…), newest first. Links in prose, file reads or other commands do
 * not count. A command that outlives the bash tool's wait becomes a background job: its output, and so the link, comes
 * back later through `job_output` for that job id, which is followed too.
 * @param {any[]} events
 */
export function sessionPullUrls(events) {
  const calls = new Set(), jobs = new Set(), seen = new Map()
  const textOf = message => (Array.isArray(message?.content) ? message.content : []).filter(part => part?.type === 'text').map(part => String(part.text)).join('\n')
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    const data = event.data
    if (!data || typeof data !== 'object') continue
    if (event.type === 'tool/call' && (data.name === 'bash' || data.name === 'job_output')) {
      let args
      try { args = JSON.parse(data.arguments) } catch { continue }
      if (data.name === 'bash' ? typeof args?.command === 'string' && GH_PR.test(args.command) : jobs.has(args?.job_id)) calls.add(data.callId)
    } else if (event.type === 'job/registered' && data.kind === 'bash' && typeof data.label === 'string' && GH_PR.test(data.label)) {
      jobs.add(data.jobId)
    } else if (event.type === 'tool/result' && data.message?.isError !== true && calls.has(data.message?.source?.callId)) {
      const text = textOf(data.message)
      const job = BACKGROUND_JOB.exec(text)?.[1]
      if (job) jobs.add(job)
      for (const url of text.match(PULL_URL) ?? []) { seen.delete(url); seen.set(url, event.seq) }
    }
  }
  return [...seen.keys()].reverse().slice(0, SESSION_PULL_LIMIT)
}

/** Cold-safe, paged history; never activates an Agent. A bound is surfaced instead of implying completeness. */
export async function readOutputs(controller, sessionId, signal, cache = new Map()) {
  const events = []
  let beforeSeq, throughSeq, cwd, more = true
  for await (const frame of controller.follow({ address: { kind: 'session', sessionId }, maxMessages: 1 }, signal)) {
    if (frame.type === 'snapshot') { cwd = frame.header.cwd; throughSeq = frame.cursor; break }
  }
  // Keep only the derived projection, never the raw conversation. A new cut, changed cwd or
  // unknown cursor must re-read: tool calls/results can straddle pages and turns.
  const key = Number.isSafeInteger(throughSeq) ? JSON.stringify([sessionId, cwd, throughSeq]) : null
  if (key && cache.has(key)) return cache.get(key)
  for (let page = 0; page < 100 && more; page++) {
    const value = await controller.events({ address: { kind: 'session', sessionId }, maxMessages: 100, beforeSeq, throughSeq }, signal)
    throughSeq ??= value.cursor
    const batch = value.records.map(record => record.event)
    if (!batch.length) break
    events.push(...batch)
    const first = Math.min(...batch.map(event => event.seq))
    if (beforeSeq !== undefined && first >= beforeSeq) throw new Error('Output history cursor did not advance')
    beforeSeq = first
    more = value.hasMore
  }
  for (const event of events) if (event.type === 'session/start') cwd = event.data?.cwd ?? cwd
  const value = { writes: sessionOutputs(events, cwd, true).map(f => f.path), files: sessionOutputs(events, cwd), pullUrls: sessionPullUrls(events), truncated: more }
  // A truncated cut is as deterministic for its throughSeq as a complete one (`truncated` says so), so it is kept too:
  // otherwise every diff, commit list and PR read in a long session pages through the whole bounded history again.
  if (key && !signal.aborted && Buffer.byteLength(JSON.stringify(value)) <= 1024 * 1024) {
    while (cache.size >= 16) cache.delete(cache.keys().next().value)
    cache.set(key, value)
  }
  return value
}
