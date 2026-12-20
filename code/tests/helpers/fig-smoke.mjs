import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { until, workbenchPage } from '../../scripts/isolated-fig.mjs'

/** `work/verification/<name>/`, created; `--evidence=<path>` on the command line overrides it. */
export async function evidenceDir(name) {
  const dir = process.argv.find(arg => arg.startsWith('--evidence='))?.slice(11)
    ?? fileURLToPath(new URL(`../../../work/verification/${name}/`, import.meta.url))
  await mkdir(dir, { recursive: true })
  return dir
}

/** Writes `data` as indented JSON to `<evidence>/<file>`. */
export const writeResult = (evidence, data, file = 'result.json') => writeFile(join(evidence, file), JSON.stringify(data, null, 2) + '\n')

/**
 * The web Profile patch for an isolated Profile: its documents folder as the Workspace and the given
 * test fixtures inserted as plugins. `probes` lists fixture names (the id is the name) or maps ids to fixture names.
 */
export function insertProbes(state, probes) {
  const entries = Array.isArray(probes) ? probes.map(id => [id, id]) : Object.entries(probes)
  return writeFile(join(state.dshHome, 'profiles/web/cordis.patch.yml'), JSON.stringify([
    { id: 'workspace-controller', config: { documentsDirectory: state.documents } },
    { insert: entries.map(([id, fixture]) => ({ id, name: fileURLToPath(new URL(`../fixtures/${fixture}.mjs`, import.meta.url)) })) }]))
}

/** The desktop workbench with the composer ready. */
export async function openWorkbench(app, { timeout = 30_000 } = {}) {
  const page = await workbenchPage(app)
  await page.locator('[data-lexical-editor="true"]').first().waitFor({ timeout })
  return page
}

/** No next-step hint in `app`'s windows: the composer's hint call answers nothing, so a smoke makes no extra model call.
 * The hint has no switch of its own (it is on whenever composer is), so smokes that count or pay for model calls use this. */
export const withoutNextStepHint = app => app.context().route('**/fig-composer/next-step/get',
  route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, value: null }) }))

/**
 * The `engines.dsh` a test plugin declares: the verified DSH releases (harness/dsh-versions.json), as Fig's own plugins
 * name them (harness/dsh-versions.ts dshEngines). DSH refuses a plugin whose range misses the release it runs.
 */
export function dshEngines() {
  const { verified } = JSON.parse(readFileSync(new URL('../../harness/dsh-versions.json', import.meta.url), 'utf8'))
  return verified.join(' || ')
}

/**
 * Opens a Session by id, as rules-native does: DSH 0.3's session tree re-lays its rows while the list settles, so a
 * click on a row can land on one being replaced; and the page learns a Session the Host just created a moment later.
 */
export async function openSessionById(page, id) {
  await until(() => page.evaluate(id => typeof window.__figAttentionNavigate === 'function'
    && window.__figAttentionNavigate({ sessionId: id, navigationId: 'synthetic-smoke', eventIdentity: 'synthetic' }).then(r => r.accepted, () => false), id),
  { timeout: 15000, message: `session ${id} did not open` })
  await page.locator(`[data-slot="main.conversation"] [data-conversation-session="${id}"]`).first().waitFor()
}
