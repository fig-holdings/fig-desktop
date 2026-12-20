import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Stand-ins for the user's other Macs in the devices tests: an ssh client that runs locally, and a background DSH record.

const fakeSsh = fileURLToPath(new URL('../fixtures/fake-ssh.mjs', import.meta.url))
const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`

/**
 * Writes `<dir>/ssh`, an executable stand-in for the system ssh client (tests/fixtures/fake-ssh.mjs): the "other Mac"
 * is this one with HOME set by the host argument (the word after `--`). `homesByHost` is one home for every host, or a
 * map from host to home, where any other host fails like an unknown name. `fail: 'permission'` fails every call like a
 * refused key. Returns the path.
 * @param {string} dir
 * @param {string | Record<string, string>} homesByHost
 * @param {{ fail?: string }} [options]
 */
export async function fakeSshExecutable(dir, homesByHost, { fail = '' } = {}) {
  const path = join(dir, 'ssh')
  const cases = typeof homesByHost === 'string' ? `  *) h=${quote(homesByHost)};;`
    : [...Object.entries(homesByHost).map(([host, home]) => `  ${quote(host)}) h=${quote(home)};;`),
      `  *) echo "ssh: Could not resolve hostname $host: nodename nor servname provided, or not known" >&2; exit 255;;`].join('\n')
  await writeFile(path, `#!/bin/sh
host=; previous=
for a in "$@"; do if [ "$previous" = "--" ] && [ -z "$host" ]; then host="$a"; fi; previous="$a"; done
case "$host" in
${cases}
esac
FAKE_SSH_HOME="$h" FAKE_SSH_FAIL=${quote(fail)} exec ${quote(process.execPath)} ${quote(fakeSsh)} "$@"
`, { mode: 0o755 })
  return path
}

/**
 * A background DSH record (`<DSH home>/fig/host/dsh.json`) as the other Mac's Fig writes it. Its pid is this test's
 * own process, so the record's process is alive when Fig checks it on the other Mac (`kill -0`).
 * @param {string} url
 * @param {Record<string, unknown>} [extra]
 */
export const hostRecord = (url, extra = {}) => ({ schema: 1, pid: process.pid, url, contract: 1, fingerprint: 'f',
  startedAt: new Date().toISOString(), updates: {}, ...extra })

/**
 * Opens 设置 from the sidebar, again if DSH's first navigation closed it, and then its `section` (the nav button's
 * text, for instance 设备). Returns the settings dialog.
 * @param {import('playwright').Page} page
 * @param {string} [section]
 */
export async function openSettings(page, section) {
  const modal = page.locator('[data-shortcut-modal="settings"]')
  const opener = page.locator('[data-fig-sidebar-settings]')
  await opener.waitFor({ timeout: 60_000 })
  for (let attempt = 0; attempt < 5 && !await modal.isVisible(); attempt++) {
    await opener.click()
    await modal.waitFor({ timeout: 5000 }).catch(() => {})
  }
  await modal.waitFor()
  // DSH 0.3 closes Settings once more when its connection becomes ready, and fig-skin opens them again (keepSettingsOpen),
  // which resets a half-filled form: act once they have stayed open for a moment.
  for (let since = Date.now(); Date.now() - since < 1500; await page.waitForTimeout(100)) if (!await modal.isVisible()) { await modal.waitFor(); since = Date.now() }
  if (section) await modal.locator('nav button', { hasText: section }).click()
  return modal
}
