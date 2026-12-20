import assert from 'node:assert/strict'
import test from 'node:test'
import { parseMergeUrl, parsePullUrl, safeBranch } from '../harness/development-workbench/actions.js'
import { checkCoverage, safeCheckUrl } from '../harness/development-workbench/ci.js'
import { shapePulls, verifiedMerge } from '../harness/development-workbench/pulls.js'
import { cleanSessionPolicy, repoId } from '../harness/development-workbench/extension.js'
import { parseRemote } from '../harness/development-workbench/git.js'
import { managedProject } from '../harness/development-workbench/gitlab.js'
import { diffAddress, parseDiffAddress } from '../harness/development-workbench/client-diff.js'
import { pullDetailAddress, parsePullDetailAddress } from '../harness/development-workbench/client-pull-detail.js'

const project = { platform: 'gitlab', instance: 'https://git.example.invalid:8443', repo: 'A/sub/B', projectId: 42 }
const path = project.instance + '/' + project.repo + '/-/merge_requests/', url = path + '7'
test('MR resource identity includes the port, original path, project id and IID and never parses as a PR', () => {
  assert.equal(parsePullUrl(url), undefined)
  assert.equal(repoId(project.repo), undefined)
  assert.equal(parseRemote('https://github.com:8443/me/app.git').web, null)
  assert.deepEqual(parseMergeUrl(url), { instance: project.instance, repo: project.repo, number: 7 })
  for (const bad of [url + '#note', url + '?token=1', url + '/files', url.replace('A/', 'A/../'), url.replace('sub', '%73ub'),
    url.replace('https:', 'http:'), url.replace('//', '//a:b@'), url.replace('git.example.invalid', 'github.com'), path + '0', path + '9007199254740992']) {
    assert.equal(parseMergeUrl(bad), undefined, bad)
  }
  for (const [address, parse] of [[diffAddress('s', 'pull', url), parseDiffAddress], [pullDetailAddress('s', url), parsePullDetailAddress]]) {
    assert.equal(parse(address), undefined)
    assert.equal(parse(address + '&project=42').projectId, 42)
  }
  assert.equal(safeCheckUrl('https://a:b@example.invalid/path'), undefined)
  assert.equal(cleanSessionPolicy({ targetBranch: '../escape', allowCreatePull: true }), undefined)
  assert.equal(cleanSessionPolicy({}).draftDefault, true)
})

test('MR list, source branch, links and diff are scoped to one managed project', async () => {
  const head = 'a'.repeat(40), signal = new AbortController()
  const row = { number: 7, url, headRefOid: head, headRefName: 'feat', baseRefName: 'main', state: 'OPEN', headProjectId: 43 }
  const replies = { owns: 'managed', listPulls: { ...project, pulls: [row] }, pullDiff: { ...project, url, head, patch: '', patchHead: head } }
  const factory = v => managedProject(v, async method => replies[method], signal.signal)
  const client = factory(project)
  assert.equal(factory({ ...project, projectId: 0 }), undefined)
  assert.notEqual(client.key, factory({ ...project, projectId: 41 }).key)
  assert.equal((await client.list('feat')).pulls[0].current, false)
  for (const branch of ['feature/修复', 'équipe/bug+1', 'release/1.0#21', 'topic/$draft']) {
    replies.listPulls.pulls = [{ ...row, headProjectId: 42, headRefName: branch }]
    assert.equal((await client.list(branch)).pulls[0].current, true, branch)
  }
  assert.equal(safeBranch('feature/修复'), true)
  for (const bad of ['../bad', 'feature/.bad', 'a//b', 'a.lock/b', 'topic/$draft', 'b;echo', 'release/1.0#21']) assert.equal(safeBranch(bad), false)
  for (const other of [url.replace('8443', '9443'), url.replace('/A/', '/a/'), path + '8']) {
    replies.listPulls.pulls = [{ ...row, url: other }]
    assert.ok((await client.list('feat')).clear)
    assert.ok((await client.diff(other, 42)).clear)
  }
  assert.ok((await client.diff(url, 41)).clear)
  replies.pullDiff.patchHead = 'b'.repeat(40); assert.ok((await client.diff(url, 42)).clear)
  replies.pullDiff.patchHead = head; replies.owns = 'unmanaged'; assert.ok((await client.diff(url, 42)).clear)
  replies.owns = 'managed'; signal.abort(); assert.ok((await client.diff(url, 42)).clear)
})

test('CI coverage is independent of check results; gh list cannot certify completeness', () => {
  const read = statusCheckRollup => shapePulls(JSON.stringify([{ statusCheckRollup, checksComplete: true }]), null)[0]
  assert.equal(checkCoverage(read(undefined)), 'unread')
  assert.equal(checkCoverage(read([])), 'empty')
  assert.equal(checkCoverage({ ...read([]), checksConfigured: false }), 'unconfigured')
  const failed = read([{ status: 'COMPLETED', conclusion: 'FAILURE' }])
  assert.equal(failed.state, 'attention'); assert.equal(checkCoverage(failed), 'partial')
  assert.equal(checkCoverage({ ...failed, checksComplete: true }), 'complete')
})

test('merge verification requires the exact open PR, latest head, clean gate and complete rollup', () => {
  const pull = { url: 'https://github.com/me/app/pull/7', head: 'a'.repeat(40), branch: 'feat', base: 'main' }
  const nodes = [{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'StatusContext', state: 'SUCCESS' }]
  const contexts = { nodes, totalCount: 2, pageInfo: { hasNextPage: false } }
  const commit = { oid: pull.head, statusCheckRollup: { state: 'SUCCESS', contexts } }
  const pr = { url: pull.url, headRefOid: pull.head, headRefName: pull.branch, baseRefName: pull.base, state: 'OPEN', isDraft: false,
    mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', reviewDecision: null, commits: { nodes: [{ commit }] } }
  const verify = changes => verifiedMerge({ data: { repository: { pullRequest: { ...pr, ...changes } } } }, pull)
  assert.ok(verify({}))
  for (const changes of [{ url }, { headRefOid: 'old' }, { baseRefName: 'release' }, { state: 'CLOSED' }, { mergeStateStatus: 'BLOCKED' },
    { isDraft: true }, { reviewDecision: 'REVIEW_REQUIRED' }, { commits: null }]) assert.equal(verify(changes), false)
  for (const changes of [{ totalCount: 3 }, { pageInfo: { hasNextPage: true } }, { nodes: [], totalCount: 0 }, { nodes: [nodes[0], null] },
    { nodes: [nodes[0], { __typename: 'StatusContext', state: 'ERROR' }] }]) {
    commit.statusCheckRollup.contexts = { ...contexts, ...changes }; assert.equal(verify({}), false)
  }
})
