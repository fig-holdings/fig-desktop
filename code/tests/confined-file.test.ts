import assert from 'node:assert/strict'
import { mkdir, open, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { serveConfinedFile, type ConfinedFs } from '../app/main/confined-file'
import { tempDir } from './helpers/temp-dir.mjs'

async function fixture(t: any) {
  const base = await realpath(await tempDir(t, 'fig-confined-'))
  const root = join(base, 'task'), outside = join(base, 'outside')
  await mkdir(join(root, 'site'), { recursive: true }); await mkdir(outside)
  await writeFile(join(root, 'site', 'page.html'), '<p>inside</p>')
  await writeFile(join(outside, 'page.html'), 'outside-only-marker')
  return { base, root, outside, url: pathToFileURL(join(root, 'site', 'page.html')).href }
}

test('audit F-8: a file inside the root is served from the opened file with its content type', async t => {
  const f = await fixture(t)
  const response = await serveConfinedFile(f.root, f.url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(await response.text(), '<p>inside</p>')
  await symlink(join(f.outside, 'page.html'), join(f.root, 'link.html'))
  assert.equal((await serveConfinedFile(f.root, pathToFileURL(join(f.root, 'link.html')).href)).status, 403, 'a stable link out is refused')
  assert.equal((await serveConfinedFile(f.root, pathToFileURL(join(f.root, 'missing.png')).href)).status, 403)
  assert.equal((await serveConfinedFile(f.root, pathToFileURL(join(f.root, 'site')).href)).status, 404, 'a folder is not a file')
})

test('audit F-8: a path swapped out of the root at any point after the check is refused, and the outside bytes never returned', async t => {
  const f = await fixture(t)
  const swapped = join(f.outside, 'page.html')
  // The calls in order: 0 realpath (the check), 1 open, 2 stat, 3 realpath again, 4 stat again. A swap of the path (for
  // example a parent folder replaced by a link) holds for one stretch of them, [from, to]: the race window, won.
  const steps = 5
  const raced = (from: number, to: number): ConfinedFs => {
    let call = 0
    const at = (path: string) => { const index = call++; return index >= from && index <= to && path.startsWith(f.root) ? swapped : path }
    return { realpath: async path => realpath(at(path)), stat: async path => stat(at(path)), open: async (path, flags) => open(at(path), flags) }
  }
  for (let from = 1; from < steps; from++) for (let to = from; to < steps + 2; to++) {
    const response = await serveConfinedFile(f.root, f.url, raced(from, to))
    const text = await response.text()
    assert.doesNotMatch(text, /outside-only-marker/, `swapped for calls ${from}..${to}`)
    // Swapped only after the file was opened inside the root: the inside file is still the one served.
    if (from >= 2) assert.ok(response.status === 403 || text === '<p>inside</p>', `${from}..${to}`)
    else assert.equal(response.status, 403, `swapped for calls ${from}..${to}`)
  }
})
