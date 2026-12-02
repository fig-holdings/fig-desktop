import { appendFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const sizeLimit = 256 * 1024

/**
 * Cowork's edition events on this Mac (sign-in expired, device revoked, a plugin bridge 503): one timestamped line each in
 * `cowork/events.log`. DSH's own log is in memory and restarts with DSH, which is exactly when these happen (L4-3 round
 * two). Codes and routes only: callers never pass tokens, headers or bodies. Over 256 KB the older half is dropped.
 * Writes are queued and never throw.
 */
export function coworkEventLog(path: string, now = () => new Date()): (line: string) => void {
  let queue: Promise<void> = Promise.resolve()
  return line => {
    const text = `${now().toISOString()} ${line.replace(/[\r\n]+/g, ' ').slice(0, 500)}\n`
    queue = queue.then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      if (((await stat(path).catch(() => undefined))?.size ?? 0) > sizeLimit) {
        const kept = (await readFile(path, 'utf8')).slice(-sizeLimit / 2)
        await writeFile(path, kept.slice(kept.indexOf('\n') + 1), { mode: 0o600 })
      }
      await appendFile(path, text, { mode: 0o600 })
    }).catch(() => undefined)
  }
}
