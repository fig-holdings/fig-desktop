import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const within = (root: string, path: string) => { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) }

/** The file system calls serveConfinedFile makes, so a test can change a path between them. */
export interface ConfinedFs {
  realpath(path: string): Promise<string>
  stat(path: string): Promise<{ dev: number, ino: number }>
  open(path: string, flags: number): Promise<{ stat(): Promise<{ dev: number, ino: number, isFile(): boolean }>, readFile(): Promise<Buffer>, close(): Promise<void> }>
}
const nodeFs: ConfinedFs = { realpath, stat, open }
const contentTypes: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.map': 'application/json', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.pdf': 'application/pdf'
}
const same = (a: { dev: number, ino: number }, b: { dev: number, ino: number }) => a.dev === b.dev && a.ino === b.ino

/**
 * One file request of an interactive file preview (audit F-8): the path is resolved once and checked against `root`; the
 * file is opened (O_NOFOLLOW) at that resolved path, the open file's identity is compared with the path's, the path is
 * resolved again and must be the same inside the root, and the identity is compared once more. The bytes come from the
 * open file itself, never from the path again. 403 for anything outside the root or changed in between; 404 for a
 * non-regular file.
 */
export async function serveConfinedFile(root: string, url: string, fs: ConfinedFs = nodeFs): Promise<Response> {
  const refused = () => new Response('', { status: 403 })
  let canonical: string
  try { canonical = await fs.realpath(fileURLToPath(url)) } catch { return refused() }
  if (!within(root, canonical)) return refused()
  let handle: Awaited<ReturnType<ConfinedFs['open']>>
  try { handle = await fs.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch { return refused() }
  try {
    const opened = await handle.stat()
    if (!same(opened, await fs.stat(canonical))) return refused()
    const again = await fs.realpath(canonical)
    if (again !== canonical || !within(root, again)) return refused()
    if (!same(opened, await fs.stat(canonical))) return refused()
    if (!opened.isFile()) return new Response('', { status: 404 })
    const body = await handle.readFile()
    return new Response(new Uint8Array(body), { status: 200, headers: { 'content-type': contentTypes[extname(canonical).toLowerCase()] ?? 'application/octet-stream' } })
  } catch { return refused() }
  finally { await handle.close().catch(() => {}) }
}
