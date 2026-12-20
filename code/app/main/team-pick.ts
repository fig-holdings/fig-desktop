import { posix, win32 } from 'node:path'

/**
 * The team file dialog's starting folder, from the workbench page (audit F-3): an absolute local path, or none. On
 * Windows only a drive-letter path is kept: anything starting `\\` or `//` (a network share, `\\?\`, `\\.\`) is dropped
 * before the dialog or any file system call can touch it, and so is a path relative to the current drive's root.
 */
export function teamPickDefaultPath(value: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) return undefined
  if (platform === 'win32') {
    if (/^[\\/]{2}/.test(value) || !/^[A-Za-z]:[\\/]/.test(value)) return undefined
    return win32.isAbsolute(value) ? value : undefined
  }
  return posix.isAbsolute(value) ? value : undefined
}
