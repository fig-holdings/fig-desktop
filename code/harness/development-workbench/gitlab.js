// Optional, read-only projection. Only a signed provider's checked-out project can supply an MR.
// A URL from history, the page or a remote is never a provider binding.
import { displayBranch, isSha, parseMergeUrl } from './actions.js'
import { shapePulls } from './pulls.js'
import { parsePatch } from './patch.js'
import { unavailable } from './extension.js'

const text = (v, limit = 200) => typeof v === 'string' ? v.slice(0, limit) : ''
const names = list => Array.isArray(list) ? list.slice(0, 100).map(v => text(v)) : []
const count = n => Number.isSafeInteger(n) && n > 0 ? n : 0
export function managedProject(mapped, invoke, signal, memo = false) {
  if (mapped?.platform !== 'gitlab') return undefined
  const { instance, repo, projectId } = mapped
  if (typeof instance !== 'string' || typeof repo !== 'string' || !count(projectId)) return undefined
  const web = `${instance}/${repo}`, probe = parseMergeUrl(web + '/-/merge_requests/1')
  if (probe?.instance !== instance || probe.repo !== repo) return undefined
  const project = { platform: 'gitlab', instance, projectId, repo }
  const key = JSON.stringify(['gitlab', instance, projectId, repo])
  const matches = v => v?.projectId === projectId && v.instance === instance && v.repo === repo && v.platform === 'gitlab'
  const member = url => {
    const parsed = parseMergeUrl(url)
    return parsed?.instance === instance && parsed.repo === repo ? parsed.number : undefined
  }
  const link = v => {
    const url = typeof v === 'string' && v.length <= 2000 && URL.parse(v)
    return url && url.origin === instance && url.protocol === 'https:' && !url.username && !url.password && url.pathname.startsWith(`/${repo}/-/`) ? url.href : undefined
  }
  let owns
  const managed = () => {
    if (!memo) return invoke('owns', project, { maxBytes: 64 })
    owns ??= invoke('owns', project, { maxBytes: 64 }).then(value => { if (value !== 'managed') owns = undefined; return value }, error => { owns = undefined; throw error })
    return owns
  }
  const read = async (method, data = {}, limits = {}) => {
    if (await managed() !== 'managed') return undefined
    const value = await invoke(method, { ...project, ...data }, limits)
    return !signal.aborted && matches(value) ? value : undefined
  }
  const baseRow = v => {
    if (!v?.number || member(v.url) !== v.number) return undefined
    return { ...project, web, source: 'extension', url: v.url, number: v.number, title: text(v.title, 500), author: text(v.author), draft: v.isDraft === true }
  }
  const row = (v, branch) => {
    const base = baseRow(v)
    if (!base || !isSha(v.headRefOid) || !displayBranch(v.headRefName) || !displayBranch(v.baseRefName) || !['OPEN', 'CLOSED', 'MERGED'].includes(v.state)) return undefined
    const checks = Array.isArray(v.statusCheckRollup) ? v.statusCheckRollup.slice(0, 100).map(c => ({ name: text(c?.name), status: text(c?.status), conclusion: text(c?.conclusion), detailsUrl: link(c?.detailsUrl) })) : null
    const [shaped] = shapePulls(JSON.stringify([{ number: base.number, url: base.url, headRefName: v.headRefName, baseRefName: v.baseRefName,
      headRefOid: v.headRefOid, isDraft: base.draft, mergeable: text(v.mergeable), reviewDecision: text(v.reviewDecision), state: v.state,
      additions: v.additions, deletions: v.deletions, statusCheckRollup: checks }]), null)
    const complete = checks !== null && v.checksComplete === true && checks.length === v.statusCheckRollup.length
    return { ...shaped, ...base, checksComplete: complete, checksConfigured: v.checksConfigured === false && !checks?.length ? false : undefined,
      sameProject: v.headProjectId === projectId, current: v.headProjectId === projectId && v.headRefName === branch, policy: { managed: true, allowed: [], actions: [] } }
  }
  return {
    key, project, member,
    async list(branch) {
      const value = await read('listPulls', { author: 'self' })
      if (!Array.isArray(value?.pulls) || value.pulls.length > 30) return unavailable()
      const pulls = value.pulls.map(v => row(v, branch))
      return pulls.every(Boolean) ? { pulls } : unavailable()
    },
    async requests() {
      const value = await read('reviewRequests')
      if (!Array.isArray(value?.requests) || value.requests.length > 30) return unavailable()
      const requests = value.requests.map(baseRow)
      return requests.every(Boolean) ? { requests } : unavailable()
    },
    async reviews(url) {
      if (!member(url)) return unavailable()
      const value = await read('reviews', { url })
      if (value?.url !== url || !Array.isArray(value.threads) || value.threads.length > 100) return unavailable()
      return { approved: names(value.approved), pending: names(value.pending), changes: names(value.changes), resolved: count(value.resolved), more: value.more === true,
        threads: value.threads.map((thread, i) => ({ id: String(i), path: text(thread?.path, 1000), line: count(thread?.line), author: text(thread?.author),
          body: text(thread?.body, 2000), url: link(thread?.url), outdated: thread?.outdated === true, replies: count(thread?.replies) })) }
    },
    async diff(url, expected) {
      if (!member(url) || expected !== projectId) return unavailable()
      const value = await read('pullDiff', { url }, { maxBytes: 4 * 1024 * 1024 + 8192, ms: 30000 })
      if (value?.url !== url || !isSha(value.head) || value.patchHead !== value.head || typeof value.patch !== 'string' || Buffer.byteLength(value.patch) > 4 * 1024 * 1024) return unavailable()
      return { ...project, number: member(url), head: value.head, files: parsePatch(value.patch), title: text(value.title, 500), author: text(value.author),
        source: 'extension', allowReview: false, allowAgentReview: false }
    }
  }
}
