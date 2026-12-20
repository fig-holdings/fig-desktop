import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isolatedProfile, launchFig, workbenchPage, cleanUp, closeFig } from '../scripts/isolated-fig.mjs'
import { openSettings } from './helpers/devices.mjs'

// Multi-device sessions plan, phase 2: 设置 › 设备 lists, adds and removes the user's other Macs through the
// preload bridge, and a host that cannot be reached reads as a failed connection with a reason. The host used here
// cannot resolve (.invalid), so the real ssh client runs and no machine is contacted. It runs with `-F /dev/null`
// (through FIG_DESKTOP_SSH, development only), so a `Host *` proxy or other entry in this Mac's ~/.ssh/config cannot
// change the answer.
if (process.platform !== 'darwin') { console.log('SKIP: devices are macOS only'); process.exit(0) }

const state = await isolatedProfile('devices')
let passed = false
try {
  const ssh = join(state.profile, 'ssh')
  await writeFile(ssh, '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n', { mode: 0o755 })
  const app = await launchFig({ ...state.env, FIG_DESKTOP_SSH: ssh })
  const page = await workbenchPage(app, 240_000)
  await openSettings(page, '设备')
  const section = page.locator('[data-fig-devices-settings]')
  await section.waitFor()
  await section.getByLabel('SSH 主机', { exact: true }).fill('fig-devices-smoke.invalid')
  await section.getByLabel('名称', { exact: true }).fill('测试机')
  await section.getByRole('button', { name: '添加', exact: true }).click()
  const row = section.locator('[data-fig-device="fig-devices-smoke.invalid"]')
  await row.waitFor()
  await row.locator('[data-fig-device-status="error"]').waitFor({ timeout: 30_000 })
  const text = await row.innerText()
  assert.match(text, /测试机/)
  assert.match(text, /找不到这个主机名|连不上这台主机/)
  assert.ok(!/token|127\.0\.0\.1/.test(await section.innerText()), 'the page shows no address or credential')
  const saved = JSON.parse(await readFile(join(state.profile, 'devices.json'), 'utf8'))
  assert.deepEqual(saved.devices.map(item => item.host), ['fig-devices-smoke.invalid'])
  console.log('PASS 设备 adds a host and shows why it cannot connect')

  await section.getByLabel('SSH 主机', { exact: true }).fill('fig-devices-smoke.invalid')
  await section.getByRole('button', { name: '添加', exact: true }).click()
  await section.getByRole('alert').filter({ hasText: '已经添加过' }).waitFor()
  await row.getByRole('button', { name: '移除' }).click()
  await row.waitFor({ state: 'detached' })
  console.log('PASS 设备 refuses a duplicate and removes a device')
  await closeFig(app)
  passed = true
} finally {
  await cleanUp(state.profile, passed)
}
