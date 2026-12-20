// 研发工作台 as rows of DSH's 环境 section of the Session panel, beside DSH's own sections
// (user 2026-12-16); a real background job shows in DSH's 后台任务, and the rows repeat neither the job nor the
// working folder (user 2026-12-15).
// Offline, temporary Profile, no model; the repository is only read.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedProfile, launchFig, cleanUp } from '../scripts/isolated-fig.mjs'
import { evidenceDir, insertProbes, openWorkbench } from './helpers/fig-smoke.mjs'
import { initRepo } from './helpers/git-fixture.mjs'
const evidence = await evidenceDir('workbench-jobs')
const state = await isolatedProfile('workbench-jobs', { extraEnv: root => ({ GROK_HOME: join(root, 'grok'), GROK_AUTH_PATH: join(root, 'grok/auth.json'), CODEX_HOME: join(root, 'codex') }) })
await insertProbes(state, ['handoff-probe'])
// A repository whose remote was added after init (no origin/HEAD), on main with nothing of its own, one file partly staged.
const repo = join(state.documents, 'p0repo')
const git = await initRepo(repo, { remote: join(repo, 'no-such-remote') })
await writeFile(join(repo, 'a.txt'), 'a\n'); await writeFile(join(repo, 'b.txt'), 'b\n')
git('add', '.'); git('commit', '-q', '-m', 'base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD')
await writeFile(join(repo, 'a.txt'), 'a\nstaged\n'); git('add', 'a.txt'); await writeFile(join(repo, 'a.txt'), 'a\nstaged\nunstaged\n')
await writeFile(join(repo, 'b.txt'), 'b\nchanged\n')
let app, page, passed = false
const checks = {}
const probe = (endpoint, payload) => page.evaluate(async ({ endpoint, payload }) => (await (await fetch('/handoff-probe/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).json()).value, { endpoint, payload })
try {
  app = await launchFig(state.env); page = await openWorkbench(app)
  await page.setViewportSize({ width: 1600, height: 900 })
  const item = await probe('parent', { workspacePath: repo, cwd: repo, preset: 'workspace-write', title: 'Workbench jobs' })
  await probe('hold', { id: item.id }); await probe('followup', { id: item.id, text: 'Offline P0 check' })
  const group = page.locator(`[data-row-key="workspace:${item.workspaceId}"]`); await group.waitFor()
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click()
  await page.locator(`[data-row-key="session:${item.id}"]`).click()
  await probe('stop', { id: item.id })
  for (let i = 0; i < 50 && !await probe('idle', {}); i++) await page.waitForTimeout(200)
  const card = page.locator('[data-fig-workbench="docked"]')
  if (!await card.isVisible().catch(() => false)) await page.locator('[data-session-panel-toggle]:visible').first().click()
  await card.locator('[data-fig-workbench-repository]').waitFor({ timeout: 20_000 })
  // DSH 0.3's 环境 section carries the workbench as rows: no 研发工作台 section, title, refresh or ⋯ menu of its own.
  checks.inEnvironment = await page.locator('[data-session-panel-section="environment"] [data-fig-workbench="docked"]').count() === 1
  assert.ok(checks.inEnvironment)
  checks.noOwnSection = await page.locator('[data-session-panel-section="fig-development-workbench"]').count() === 0
  assert.ok(checks.noOwnSection)
  checks.noControlRow = await card.getByRole('button', { name: /^(刷新|Refresh|更多|More)$/ }).count() === 0
  assert.ok(checks.noControlRow)
  // A real background job: DSH's 后台任务 lists it; the 研发工作台 section shows no job and no working folder row.
  const job = await probe('call', { id: item.id, name: 'bash', args: { command: 'sleep 30', description: 'Workbench P1 job', run_in_background: true } })
  checks.jobStarted = Boolean(job)
  const list = page.locator('[data-session-panel-section="background-jobs"]')
  await list.getByText('sleep 30').first().waitFor({ timeout: 20_000 })
  checks.jobInDshList = true
  checks.noRepeatedJobs = await card.getByText('sleep 30').count() === 0 && await card.locator('[data-fig-workbench-jobs]').count() === 0
  assert.ok(checks.noRepeatedJobs, 'the section does not repeat DSH\'s background jobs')
  checks.noRepeatedFolder = await card.locator('[data-fig-workbench-path]').count() === 0
  assert.ok(checks.noRepeatedFolder, 'the section does not repeat DSH\'s working folder')
  await page.screenshot({ path: join(evidence, 'panel-sections.png') })
  await probe('stop', { id: item.id })
  checks.repositoryUntouched = git('status', '--porcelain=v1') === 'MM a.txt\n M b.txt\n'
  assert.ok(checks.repositoryUntouched)
  passed = true
  await writeFile(join(evidence, 'result.json'), JSON.stringify({ date: new Date().toISOString().slice(0, 10), scope: 'development-workbench as rows of DSH\'s 环境 section, beside its working folder and background jobs', status: 'pass', checks,
    not_verified: ['packaged app', 'job output contents (DSH renders them)'] }, null, 2))
  console.log('PASS', JSON.stringify(checks))
} catch (error) { await page?.screenshot({ path: join(evidence, 'failure.png') }); throw error } finally { await app?.close(); await cleanUp(state.profile, passed) }
