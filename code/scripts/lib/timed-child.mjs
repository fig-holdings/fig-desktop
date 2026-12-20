// A child process with a time limit (code review 16, T11): a smoke that hangs must not stop a whole verification run.
// The child gets its own process group, so on timeout the smoke and what it started in that group (Electron, ssh) are
// ended together: SIGTERM first, SIGKILL after a grace period. Only the group this call started is signalled. A process
// that starts its own group (Fig starts DSH detached) is left to the smoke's own cleanup when the smoke is ended with
// SIGTERM; one still holding the output pipes after SIGKILL no longer holds up the run: the streams are dropped.
import { spawn } from 'node:child_process'

/**
 * @param {string} command @param {string[]} args @param {import('node:child_process').SpawnOptions} options
 * @param {{ timeoutMs: number, graceMs?: number }} limit
 * @returns {{ child: import('node:child_process').ChildProcess, done: Promise<{ status: number | null, timedOut: boolean }> }}
 */
export function spawnTimed(command, args, options, { timeoutMs, graceMs = 10_000 }) {
  const child = spawn(command, args, { ...options, detached: true })
  let timedOut = false, settle = () => {}
  /** @type {NodeJS.Timeout[]} */
  const timers = []
  const signal = name => { if (child.pid) try { process.kill(-child.pid, name) } catch {} }
  timers.push(setTimeout(() => {
    timedOut = true
    signal('SIGTERM')
    timers.push(setTimeout(() => {
      signal('SIGKILL')
      // `close` waits for every holder of the pipes; past one more grace period, the run goes on without them.
      timers.push(setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); settle() }, graceMs))
    }, graceMs))
  }, timeoutMs))
  // Ctrl-C ends the group, which a detached child would otherwise escape, then stops this run as it would have
  // stopped without the listener (code review 16 follow-up): the signal is raised again with the listener gone.
  const interrupt = () => { signal('SIGTERM'); process.kill(process.pid, 'SIGINT') }
  process.once('SIGINT', interrupt)
  const done = new Promise(resolve => {
    let settled = false
    settle = () => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      process.off('SIGINT', interrupt)
      // A timed-out leader can end while others of its group ignore SIGTERM (Electron): they still get SIGKILL.
      if (timedOut) setTimeout(() => signal('SIGKILL'), graceMs).unref()
      resolve({ status: child.exitCode, timedOut })
    }
    child.on('close', settle)
  })
  return { child, done }
}
