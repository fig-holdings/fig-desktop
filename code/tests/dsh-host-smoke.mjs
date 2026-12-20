import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedProfile, launchFig, workbenchPage, cleanUp, closeFig, until } from '../scripts/isolated-fig.mjs'

// Multi-device sessions plan, phase 1: the personal DSH outlives Fig when Fig quits keeping it, the next Fig
// adopts it without starting another, and a plain Quit stops it. Real DSH in an isolated profile, no model call.
if (process.platform !== 'darwin') { console.log('SKIP: background DSH is macOS only'); process.exit(0) }

const state = await isolatedProfile('dsh-host')
const recordPath = join(state.dshHome, 'fig/host/dsh.json')
const record = () => readFile(recordPath, 'utf8').then(JSON.parse, () => undefined)
const alive = pid => { try { process.kill(-pid, 0); return true } catch { return false } }
let passed = false
try {
  const first = await launchFig(state.env)
  await workbenchPage(first, 240_000)
  const started = await until(record, { timeout: 10_000, message: 'No background DSH record was written' })
  assert.equal((await stat(recordPath)).mode & 0o777, 0o600, 'the record is owner-only')
  const closed = first.waitForEvent('close')
  await first.evaluate(({ Menu }) => { setTimeout(() => Menu.getApplicationMenu().getMenuItemById('fig-quit-keep-dsh').click(), 0) })
  await closed
  await new Promise(resolve => setTimeout(resolve, 1000))
  assert.ok(alive(started.pid), 'Quit keeping DSH leaves the DSH running')
  assert.equal((await record())?.pid, started.pid)
  console.log('PASS quit keeping DSH leaves it running with its record')

  const begun = Date.now()
  const second = await launchFig(state.env)
  const page = await workbenchPage(second, 60_000)
  const adoptedIn = Date.now() - begun
  assert.equal((await record())?.pid, started.pid, 'the next Fig adopts the same DSH')
  await page.waitForLoadState('domcontentloaded')
  console.log(`PASS the next Fig adopted the running DSH (workbench in ${adoptedIn} ms)`)

  await closeFig(second)
  await until(() => !alive(started.pid), { timeout: 15_000, message: 'A plain Quit did not stop DSH' })
  assert.equal(await record(), undefined)
  console.log('PASS a plain Quit stops DSH and removes its record')
  passed = true
} finally {
  // cleanUp also stops a background DSH the record still names.
  await cleanUp(state.profile, passed)
}
