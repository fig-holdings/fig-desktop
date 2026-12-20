import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, realpath, lstat, rm, writeFile } from 'node:fs/promises'
import { resolve, join, dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

/** A verification that could not run safely (missing evidence, credentials or isolation); reported as blocked, not failed. */
export class BlockedError extends Error { status = 'blocked' }

/** Whether `pid` (negative: a process group) still exists. */
const alive = pid => {
  try { process.kill(pid, 0); return true } catch (/** @type {any} */ error) { return error.code !== 'ESRCH' }
}

/** Waits up to `timeout` ms for every one of `pids` to exit; true once they all have. */
export async function exited(pids, timeout = 5000) {
  const end = Date.now() + timeout
  while (pids.some(alive) && Date.now() < end) await delay(50)
  return !pids.some(alive)
}

/** The DSH service's pid as Fig's startup window reports it, or undefined. */
export function servicePid(app) {
  return app.evaluate(async ({ BrowserWindow }) => {
    const page = BrowserWindow.getAllWindows()[0]?.webContents
    return page ? page.executeJavaScript('window.fig?.getState().then(s => s.pid)') : undefined
  })
}

/** An app's own process plus, when known, the DSH service and its process group. */
export const appProcesses = (pid, service) => service ? [pid, service, -service] : [pid]

/**
 * Stops every background DSH (app/main/dsh-host.ts) that a verification profile's records name. Such a DSH writes its
 * output to a file and so outlives a Fig that a failed test ended abruptly. Records are `<DSH home>/fig/host/dsh.json`
 * anywhere under `profile` up to `depth` folders down (a moved data folder included). A record's process group gets
 * SIGTERM, then SIGKILL after `timeout` ms, only when that process's command line names the profile: a record can
 * name a pid that has since been reused, or a stand-in record this test's own process. Returns the pids signalled.
 * @param {string} profile
 * @param {{ depth?: number, timeout?: number }} [options]
 */
export async function stopRecordedDsh(profile, { depth = 4, timeout = 5000 } = {}) {
  const roots = [...new Set([resolve(profile), await realpath(profile).catch(() => resolve(profile))])]
  const records = []
  const walk = async (dir, level) => {
    records.push(join(dir, 'fig/host/dsh.json'))
    if (level >= depth) return
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') await walk(join(dir, entry.name), level + 1)
  }
  await walk(roots[0], 0)
  const stopped = []
  for (const path of records) {
    const record = await readFile(path, 'utf8').then(JSON.parse, () => undefined)
    const pid = record?.pid
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid || stopped.includes(pid)) continue
    let command = ''
    try { command = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }) } catch { continue }
    if (!roots.some(root => command.includes(root))) continue
    try { process.kill(-pid, 'SIGTERM') } catch { continue }
    stopped.push(pid)
    if (!await exited([-pid], timeout)) try { process.kill(-pid, 'SIGKILL') } catch {}
  }
  return stopped
}

/** Own only a freshly created profile; reused directories are never cleanup targets. */
export async function profileLifecycle({ evidence, prefix, reuse, reportName = `${prefix}lifecycle.json`, retainForReuse = false, timeout = 5000 }) {
  await mkdir(evidence, { recursive: true })
  const parent = await realpath(evidence)
  if (!prefix || /[/\\]/.test(prefix)) throw new Error('Invalid profile prefix')
  if (dirname(reportName) !== '.' || reportName.includes('..')) throw new Error('Invalid lifecycle report name')
  const profile = reuse ? await realpath(reuse) : await mkdtemp(join(parent, prefix))
  if (dirname(profile) !== parent || !profile.startsWith(join(parent, prefix))) throw new Error('Profile outside expected evidence parent/prefix')
  const identity = await lstat(profile)
  const applications = new Set()
  const pids = new WeakMap()
  const closed = new WeakSet()
  let unsafe = false
  return {
    profile,
    track(app) { const pid = app.process().pid; pids.set(app, pid); applications.add(pid); return app },
    async close(app) {
      if (!app || closed.has(app)) return
      const pid = pids.get(app) ?? app.process().pid
      applications.add(pid)
      let service
      try { service = await servicePid(app) } catch { unsafe = true }
      try { await app.close() } catch (error) { unsafe = true; throw error }
      if (!await exited(appProcesses(pid, service), timeout)) { unsafe = true; throw new Error('Verification processes still alive; profile retained') }
      applications.delete(pid)
      closed.add(app)
    },
    async finish(passed = false) {
      // A background DSH outlives a Fig that ended abruptly; none of this profile's is left running after the test.
      await stopRecordedDsh(profile)
      const report = { profile, outcome: passed ? 'passed' : 'failed', disposition: 'retained', reason: '' }
      if (!passed) report.reason = 'test-failed-or-incomplete'
      else if (reuse || retainForReuse) report.reason = 'explicit-reuse'
      else if (unsafe || applications.size) report.reason = 'process-exit-not-confirmed'
      else {
        const current = await lstat(profile)
        if (current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino || await realpath(profile) !== resolve(profile)) throw new Error('Profile identity changed; refusing removal')
        // Exact newly-created absolute path, parent and inode were checked above. No directory scan.
        await rm(profile, { recursive: true })
        report.disposition = 'removed'
        report.reason = 'owned-successful-profile-processes-exited'
      }
      await writeFile(join(parent, reportName), JSON.stringify(report, null, 2) + '\n')
      if (report.disposition === 'retained') console.error('Verification profile retained:', profile, report.reason)
      return report
    }
  }
}
