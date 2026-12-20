import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fakeToolsFirst, isolatedProfile, launchFig, closeFig, cleanUp, until } from '../scripts/isolated-fig.mjs'
import { dshEngines, evidenceDir, insertProbes, openSessionById, openWorkbench, writeResult } from './helpers/fig-smoke.mjs'

const evidence = await evidenceDir('workbench-extension')
const state = await isolatedProfile('workbench-extension', { extraEnv: root => ({
  FIG_DESKTOP_DEV_EDITION: 'team', FIG_GH_LOG: join(root, 'gh.log')
}) })
// The fake gh must win over a real one: Fig puts its Node.js folder (Homebrew's, beside Homebrew's gh) first on DSH's PATH.
state.env.PATH = await fakeToolsFirst(join(state.profile, 'bin'))
const source = join(state.profile, 'signed-source'), folder = join(source, 'package')
const archive = join(state.profile, 'provider.tgz')
await mkdir(folder, { recursive: true })
await mkdir(join(state.dshHome, 'fig'), { recursive: true })
await writeFile(join(state.profile, 'bin/gh'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FIG_GH_LOG"\nprintf "[]"\n')
await chmod(join(state.profile, 'bin/gh'), 0o700)
await writeFile(join(folder, 'package.json'), JSON.stringify({ name: '@fig-fixture/workbench-source', version: '1.0.0', type: 'module',
  exports: { '.': './index.js', './package.json': './package.json', './bundle.patch.yml': './bundle.patch.yml' },
  engines: { dsh: dshEngines() }, dsh: { bundle: { patch: './bundle.patch.yml' } },
  figDevelopment: { version: 1, entry: 'test-workbench-source', module: './index.js' } }))
await writeFile(join(folder, 'bundle.patch.yml'), '- insert:\n    - id: test-workbench-source\n      name: "@fig-fixture/workbench-source"\n')
await writeFile(join(folder, 'index.js'), String.raw`
export const inject = ['figDevelopment', 'tools']
const base = 'a'.repeat(40), head = 'b'.repeat(40)
const patch = 'diff --git a/note.txt b/note.txt\n--- a/note.txt\n+++ b/note.txt\n@@ -1 +1 @@\n-old\n+new\n'
const pull = (repo, number) => ({ url: 'https://github.com/' + repo + '/pull/' + number, number, title: 'Fixture ' + number,
  headRefName: 'main', baseRefName: 'base', headRefOid: head, headRepository: repo, state: 'OPEN', mergeable: 'MERGEABLE', statusCheckRollup: [] })
const project = { platform: 'gitlab', instance: 'https://git.example.invalid:8443', projectId: 42, repo: 'design/frontend/Workspace' }
const mr = (number, title) => ({ ...pull(project.repo, number), title, url: project.instance + '/' + project.repo + '/-/merge_requests/' + number,
  headProjectId: number === 7 ? 42 : 43, author: 'fixture', checksComplete: true })
export function apply(ctx) {
  const report = { state: { accepted: false, actions: 0, calls: [], remotes: [] } }
  globalThis[Symbol.for('fig.workbench.test')] = report
  let revoked = false, scenario
  report.scenario = name => { scenario = name }
  const review = { name: 'fixture_pull_read', description: 'Read fixture pull request',
    parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'fixture' }
  // DSH 0.3 has no register(tool, { when }): revoking withdraws the registration.
  let withdraw
  ctx.effect(() => (withdraw = ctx.tools.register(review)))
  const extension = { version: 1,
    provider: {
      owns({ repo, instance, projectId }) {
        if (instance === project.instance && projectId === 42 && repo === project.repo && !revoked) return scenario === 'denied' ? 'unmanaged' : 'managed'
        return repo === 'fixture/local' ? 'unmanaged' : ['fixture/managed', 'fixture/other'].includes(repo) && !revoked ? 'managed' : 'unknown' },
      repoFromRemote({ remote }) {
        report.state.remotes.push(remote)
        if (remote.host === 'proxy.example.invalid:9443' && remote.path === 'git/design') return project
        if (remote.host === 'proxy.example.invalid' && remote.path === 'git/design') return { repo: 'fixture/managed' }
      },
      listPulls({ repo }) {
        if (repo === project.repo) return { ...project, projectId: scenario === 'replaced' ? 99 : 42, pulls: [
          { ...mr(7, '修复侧栏在小窗口中的换行'), additions: 1234, deletions: 99, statusCheckRollup: [{ name: 'Build', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://outside.invalid/' }] },
          mr(8, '补充键盘导航测试'), { ...mr(9, '整理主题色'), checksConfigured: false }] }
        return { repo, pulls: ['first-delivery','proxy-create'].includes(scenario) ? [] : [pull(repo, 7)] } },
      viewPull({ repo, url }) {
        report.state.calls.push(repo)
        return pull(scenario === 'wrong-repo' ? 'fixture/managed' : repo, Number(url.split('/').at(-1)))
      },
      reviews({ url, projectId }) { return projectId ? { ...project, url, pending: ['fixture'], threads: [{ body: '请核对窄屏对齐', path: 'note.txt' }] } : { url, threads: [] } },
      reviewRequests({ repo, projectId }) { return projectId ? { ...project, requests: [mr(12, '优化搜索结果')] } : { repo, requests: [] } },
      pullDiff({ url, projectId }) { return { ...(projectId ? { ...project, title: '修复侧栏在小窗口中的换行' } : {}), url, head, patchHead: scenario === 'wrong-head' ? base : head,
        patch: scenario === 'oversize-diff' ? 'x'.repeat(5 * 1024 * 1024) : patch, open: true } },
      compare({ sessionId, grant }) {
        if (!revoked && ['round-fixture', 'second-fixture'].includes(grant)) return { sessionId, repo: 'fixture/managed',
          round: grant === 'round-fixture' ? 'one' : 'two', base, head: grant === 'round-fixture' ? head : 'c'.repeat(40),
          patch: grant === 'round-fixture' ? patch : patch.replace('+new', '+newer') }
      }
    },
    sessionPolicy() { if (scenario === 'proxy-create' || scenario === 'no-push') return { allowCreatePull: true, allowPush: scenario !== 'no-push', targetBranch: 'release/next', draftDefault: false, linkedPulls: [] }
      return { deliver: { id: 'deliver', version: 'v1', label: 'Send fixture' },
      linkedPulls: scenario === 'first-delivery' ? [] : ['https://github.com/fixture/other/pull/9'], branchFor: 'fig/fixture' } },
    pullPolicy() { return { managed: true, merge: { label: 'Awaiting acceptance' }, allowed: ['agent-review'], actions: [] } },
    tools: { 'agent-review': review, 'create-pull': review },
    runAction() { report.state.actions++; return { completed: true } }
  }
  void ctx.figDevelopment.register(extension).then(handle => {
    report.state.accepted = true
    report.invalidate = () => { revoked = true; withdraw?.(); handle.invalidate() }
    report.dispose = () => handle.dispose()
  }, error => { report.state.error = error.message; report.state.entry = ctx.fiber?.entry?.options?.id })
}
`)
execFileSync('tar', ['-czf', archive, '-C', source, 'package'])
const bytes = await readFile(archive), keys = generateKeyPairSync('ed25519')
await writeFile(archive + '.sig.json', JSON.stringify({ algorithm: 'ed25519', keyId: 'fixture', sha256: createHash('sha256').update(bytes).digest('hex'),
  signature: sign(null, bytes, keys.privateKey).toString('base64') }))
await writeFile(join(state.dshHome, 'fig/profile.json'), JSON.stringify({ edition: 'team', id: 'workbench-fixture',
  plugins: [{ source: { kind: 'package', path: archive }, required: true }],
  trustedKeys: [{ id: 'fixture', publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }] }))
await insertProbes(state, ['handoff-probe', 'workbench-extension-probe'])

const repo = join(state.documents, 'repository')
await mkdir(repo)
const git = (...args) => execFileSync('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } })
git('init', '-q', '-b', 'main')
git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture')
git('remote', 'add', 'origin', 'https://github.com/fixture/managed.git')
git('update-ref', 'refs/remotes/origin/base', 'HEAD')

let app, passed = false
try {
  app = await launchFig(state.env)
  const page = await openWorkbench(app)
  const post = (prefix, endpoint, data = {}) => page.evaluate(async ({ prefix, endpoint, data }) => {
    const result = await (await fetch(`/${prefix}/${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })).json()
    if (!result.ok) throw new Error(`${endpoint}: ${JSON.stringify(result.error)}`)
    return result.value
  }, { prefix, endpoint, data })
  const fixture = (endpoint, data) => post('workbench-extension-probe', endpoint, data)
  const wb = (endpoint, data) => post('fig-development-workbench', endpoint, data)
  const registration = await until(async () => { const seen = await fixture('state'); return seen?.accepted || seen?.error ? seen : undefined })
  assert.equal(registration.accepted, true, JSON.stringify(registration))
  assert.equal((await wb('extension-state')).mode, 'mixed')
  assert.equal(await fixture('untrusted'), true)
  const probe = (endpoint, data) => post('handoff-probe', endpoint, data)
  const { id: session } = await probe('parent', { workspacePath: repo, preset: 'workspace-write' })
  await probe('hold', { id: session })
  await fixture('scenario', { name: 'first-delivery' })
  const first = await wb('pulls', { session })
  assert.deepEqual(first.session, [])
  assert.equal(first.sessionPolicy.deliver.label, 'Send fixture')
  assert.deepEqual(await wb('run-action', { session, token: first.sessionPolicy.deliver.token }), { completed: true })
  await fixture('scenario', { name: 'normal' })
  const pulls = await wb('pulls', { session })
  assert.deepEqual(pulls.session.map(row => row.repo).sort(), ['fixture/managed', 'fixture/other'])
  assert.equal(pulls.session.find(row => row.repo === 'fixture/other').current, false)
  assert.equal(pulls.sessionPolicy.branchFor, 'fig/fixture')
  const managed = pulls.session.find(row => row.repo === 'fixture/managed')
  assert.equal((await wb('merge-options', { session, url: managed.url })).refused, 'not-authorized')
  assert.equal((await wb('autofix', { session, url: managed.url, on: true })).refused, 'not-authorized')
  assert.equal((await wb('create-pull', { session, target: (await wb('status', { session })).repository.actionTarget, branch: 'main', head: git('rev-parse', 'HEAD').toString().trim(), base: 'base' })).refused, 'not-authorized')
  assert.equal((await wb('pull-diff', { session, url: managed.url })).head, managed.head)
  for (const name of ['wrong-head', 'oversize-diff']) {
    await fixture('scenario', { name })
    assert.equal((await wb('pull-diff', { session, url: managed.url })).clear, true)
  }
  await fixture('scenario', { name: 'wrong-repo' })
  assert.deepEqual((await wb('pulls', { session })).session.map(row => row.repo), ['fixture/managed'])
  await fixture('scenario', { name: 'normal' })
  const review = await wb('agent-review', { session, url: managed.url, language: 'zh' })
  assert.equal(review.sent, true, JSON.stringify(review))
  const held = await until(async () => {
    const value = await probe('held', { id: session })
    return value?.entries?.length ? value : undefined
  })
  assert.match(JSON.stringify(held.entries), /fixture_pull_read/)
  assert.doesNotMatch(JSON.stringify(held.entries), /gh pr/)
  await probe('stop', { id: session })
  await until(() => probe('idle', {}))
  const token = pulls.sessionPolicy.deliver.token
  assert.deepEqual(await wb('run-action', { session, token }), { completed: true })
  assert.deepEqual(await wb('run-action', { session, token }), { completed: true })
  assert.equal((await fixture('state')).actions, 2)
  assert.equal(await readFile(join(state.profile, 'gh.log'), 'utf8').catch(() => ''), '')
  const { handle } = await wb('open-comparison', { session, grant: 'round-fixture' })
  assert.equal((await wb('comparison', { session, handle })).files[0].path, 'note.txt')
  const second = await wb('open-comparison', { session, grant: 'second-fixture' })
  assert.notEqual(second.handle, handle)
  const original = await wb('comparison', { session, handle })
  const revised = await wb('comparison', { session, handle: second.handle })
  assert.notEqual(original.head, revised.head)
  assert.equal(original.files[0].hunks[0].lines.at(-1).text, 'new')
  assert.equal(revised.files[0].hunks[0].lines.at(-1).text, 'newer')
  const other = await probe('parent', { workspacePath: repo, preset: 'workspace-write' })
  assert.equal((await wb('comparison', { session: other.id, handle })).clear, true)
  git('remote', 'set-url', 'origin', 'https://fixture-user:fixture-secret@proxy.example.invalid/git/design.git?fixture-query=fixture-secret#fragment')
  assert.equal((await wb('pulls', { session, force: true })).session.find(row => row.url === managed.url).current, true)
  const mapped = (await fixture('state')).remotes.at(-1)
  assert.deepEqual(mapped, { host: 'proxy.example.invalid', path: 'git/design' })
  git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/base')
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-qm','ready')
  await fixture('scenario',{name:'proxy-create'})
  await page.setViewportSize({width:1600,height:1000})
  await openSessionById(page, session)
  if(!await page.locator('[data-fig-workbench="docked"]').isVisible()) await page.locator('[data-session-panel-toggle]:visible').first().click()
  await page.locator('[data-fig-workbench-create-pull]').click({timeout:12000})
  assert.equal(await page.locator('[data-fig-action-base]').inputValue(),'release/next')
  assert.equal(await page.locator('[data-fig-action-base]').isEditable(),false)
  assert.equal(await page.locator('[data-fig-action-draft]').isChecked(),false)
  assert.doesNotMatch(await page.locator('[data-fig-action-dialog="pull"]').innerText(),/gh pr/)
  await page.screenshot({path:join(evidence,'proxy-create.png')})
  const create = { session, target: (await wb('status', { session })).repository.actionTarget, head: git('rev-parse','HEAD').toString().trim(), repo: 'fixture/managed', branch: 'main', base: 'release/next', targetBranch: 'release/next' }
  assert.equal((await wb('create-pull', { ...create, base: 'base' })).refused, 'not-authorized')
  await fixture('scenario', { name: 'no-push' })
  assert.equal((await wb('create-pull', create)).refused, 'not-authorized')
  await fixture('scenario', { name: 'normal' })
  assert.equal((await wb('create-pull', create)).refused, 'not-authorized')
  await fixture('scenario', { name: 'proxy-create' })
  await probe('hold', { id: session })
  await page.locator('[data-fig-action-dialog="pull"] [data-fig-action-send]').click()
  const created = await until(async () => {
    const value = await probe('held', { id: session })
    return value?.entries?.length ? JSON.stringify(value.entries.at(-1)).replaceAll('\\"', '"') : undefined
  })
  assert.match(created, /"base":"release\/next"/); assert.match(created, /"draft":false/)
  assert.doesNotMatch(created, /gh pr create/)
  await probe('stop', { id: session }); await until(() => probe('idle', {}))
  await fixture('scenario', { name: 'normal' })
  git('remote', 'set-url', 'origin', 'https://proxy.example.invalid:9443/git/design.git')
  const gitlab = await wb('pulls', { session, force: true })
  assert.deepEqual(gitlab.session.map(p => p.number), [7], JSON.stringify(gitlab))
  assert.equal(gitlab.session[0].checks[0].url, undefined)
  assert.equal(gitlab.requests[0].number, 12)
  assert.equal(gitlab.pulls.find(p => p.number === 9).checksConfigured, false)
  const address = { session, url: gitlab.session[0].url, projectId: 42 }
  assert.equal((await wb('pull-diff', { ...address, projectId: 77 })).refused, 'unknown-pull')
  assert.equal((await wb('pull-diff', address)).allowReview, false)
  assert.equal((await wb('push', { session, head: create.head })).refused, 'not-authorized')
  assert.equal((await wb('create-pull', create)).refused, 'not-authorized')
  await assert.rejects(wb('agent-review', address), /BAD_REVIEW/)
  for (const name of ['replaced', 'denied']) {
    await fixture('scenario', { name }); assert.equal((await wb('pulls', { session, force: true })).clear, true)
  }
  await fixture('scenario', { name: 'normal' })
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  page.setDefaultTimeout(12000)
  const card = page.locator('[data-fig-workbench]:visible')
  await card.locator('[data-fig-workbench-pull="7"]').waitFor()
  assert.match(await card.innerText(), /!7\s*\+1,234\s*−99\s*1 项失败/)
  assert.match(await card.locator('[data-fig-workbench-pull="7"]').getAttribute('title'), /当前分支/)
  assert.equal(await card.locator('[data-fig-workbench-pull="8"]').count(), 0)
  assert.equal(await card.locator('[data-fig-workbench-push],[data-fig-workbench-create-pull],[data-fig-workbench-deliver]').count(), 0)
  await card.locator('[data-fig-workbench-other-pulls]').click()
  await card.locator('[data-fig-pull-menu="8"]').click(); await card.locator('[data-fig-pull-pin="8"]').click()
  await card.locator('[data-fig-workbench-other-pulls]').click(); assert.match(await card.innerText(), /已置顶/)
  await card.locator('[data-fig-workbench-requests-toggle]').click()
  await card.locator('[data-fig-review-request]').waitFor()
  const shell = await readFile(new URL('../app/main/window.css', import.meta.url), 'utf8')
  const capture = async name => {
    const metric = await card.evaluate(el => [document.documentElement.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth])
    assert.deepEqual(metric, [0, 0]); await page.screenshot({ path: join(evidence, name + '.png') })
    await writeFile(join(evidence, name + '.html'), await page.evaluate(shell => {
      const clone = document.documentElement.cloneNode(true)
      clone.querySelectorAll('script,link,img').forEach(n => n.remove())
      const style = document.createElement('style')
      style.textContent = [...document.styleSheets, ...document.adoptedStyleSheets].flatMap(s => {
        try { return [...s.cssRules].map(r => r.cssText) } catch { return [] }
      }).join('\n') + '\n' + shell
      clone.querySelector('head').append(style)
      return '<!doctype html>' + clone.outerHTML
    }, shell))
  }
  await capture('light-1600')
  await card.locator('[data-fig-workbench-pull="7"]').click()
  await page.locator('[data-fig-mr-diff]').waitFor(); await page.waitForTimeout(500)
  assert.equal(await page.locator('[data-fig-thread-agent],[data-fig-pull-merge]').count(), 0)
  await page.screenshot({ path: join(evidence, 'mr-detail.png') })
  await page.locator('[data-fig-mr-diff]').click(); await page.locator('[data-fig-diff-file="note.txt"]').waitFor()
  assert.equal(await page.locator('[data-fig-review-draft-toggle],[data-fig-review-agent]').count(), 0)
  await page.locator('[data-fig-diff-number="new"]').last().click(); assert.equal(await page.locator('[data-fig-diff-comment]').count(), 0)
  await page.locator('[data-sidebar-right-toggle]').click(); await card.waitFor()
  await page.getByRole('button', { name: '登录 Cowork', exact: true }).click()
  await page.getByRole('menuitem', { name: '主题外观', exact: true }).click()
  await page.getByRole('menuitem', { name: '深色', exact: true }).click()
  await page.waitForFunction(() => document.documentElement.dataset.dsThemeSource === 'dark')
  await page.setViewportSize({ width: 390, height: 900 }); await page.locator('[data-sidebar-opener]').click(); await page.keyboard.press('Escape'); await page.waitForTimeout(500)
  if (!await card.isVisible()) await page.locator('[data-session-panel-toggle]:visible').first().click()
  await card.locator('[data-fig-workbench-pull="8"]').waitFor(); await page.waitForTimeout(400); await capture('dark-390')
  await card.locator('[data-fig-pull-menu="8"]').click(); await card.locator('[data-fig-pull-pin="8"]').click()
  assert.doesNotMatch(await card.innerText(), /已置顶/)
  git('remote', 'set-url', 'origin', 'https://proxy.example.invalid/git/unmapped.git')
  assert.equal((await wb('pulls', { session, force: true })).extensionUnavailable, true)
  await fixture('invalidate')
  assert.equal((await wb('comparison', { session, handle })).clear, true)
  assert.equal((await wb('run-action', { session, token })).refused, 'changed')
  assert.equal((await wb('pulls', { session })).extensionUnavailable, true)
  assert.equal(await readFile(join(state.profile, 'gh.log'), 'utf8').catch(() => ''), '')
  git('remote', 'set-url', 'origin', 'https://github.com/fixture/local.git')
  await wb('pulls', { session, force: true })
  // The fake gh answered (so the empty logs above mean no gh at all, not a real gh elsewhere on PATH); a real gh would
  // also be signed out here (isolatedProfile moves GH_CONFIG_DIR into the profile and drops gh tokens).
  assert.match(await readFile(join(state.profile, 'gh.log'), 'utf8'), /pr list/)
  assert.equal(state.env.PATH.split(':')[0], join(state.profile, 'bin')); assert.equal(state.env.GH_CONFIG_DIR, join(state.profile, 'gh-config'))
  await fixture('stop')
  assert.equal(await fixture('untrusted'), true)
  assert.equal((await wb('pulls', { session })).extensionUnavailable, true)
  passed = true
  await writeResult(evidence, { status: 'pass', signedRegistration: true, crossRepo: true, rejectsMismatchedResponse: true,
    firstDelivery: true, agentTool: true, proxyMapping: true, proxyCreateDialog: true, proxyCreateHeld: true, noPushDenied: true, invalidation: true, mixedFallback: true,
    managedMR: true, readOnlyDiff: true, projectIsolation: true, pinAndUnpin: true, noOverflow: [1600, 390] })
  console.log('PASS: signed provider, cross-repository routing, action confirmation, Agent tool, proxy mapping, comparison isolation, and fail-closed invalidation')
} finally {
  if (app) await closeFig(app)
  await cleanUp(state.profile, passed)
}
