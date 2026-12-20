// The packing step for plugins that use this kit. A plugin's source imports the kit where it lives (a relative path
// into this folder), so tests and a source checkout run as they are; a signed plugin package must stand alone, so at
// packing the kit modules it uses are copied into the package and its imports pointed at the copies. The browser client
// is one served file: modules are inlined into it.
//
//   inlineClient(source, read)            replaces `/* @inline <path> */` lines in a client with the named module
//   vendorKit(sourceDir, stagedDir)       copies the kit modules a staged package imports into its `kit/` folder
//
// Both record the kit's name and version in what they write (the inlined block's header, `kit/VERSION.json`).

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/** This folder: where `kit:` paths and kit imports point. */
export const KIT_DIR = dirname(fileURLToPath(import.meta.url))
/** @type {{ name: string, version: string }} */
export const KIT = (({ name, version }) => ({ name, version }))(JSON.parse(readFileSync(join(KIT_DIR, 'package.json'), 'utf8')))
/** The marker prefix naming a kit module, as in `/* @inline kit:client-panel.js *\/`. */
export const KIT_PREFIX = 'kit:'

const inside = (/** @type {string} */ dir, /** @type {string} */ path) => { const r = relative(dir, path); return r !== '' && !r.startsWith('..') && !isAbsolute(r) }

/**
 * Inlines a browser client's modules. A line holding only `/* @inline <path> *\/` is replaced by that file with its
 * `export` keywords removed (`export [async] function|const|let|class`), between two comment lines naming it:
 *   - `<path>`: a file of the plugin package, relative to it; `..` and absolute paths are refused (`read` must not
 *     follow links out of the package either);
 *   - `kit:<file>`: a module of this kit, read from this folder; the comment lines carry the kit's name and version.
 * A marker naming a missing file fails, and so does an inlined file with another `export` form (`export default`,
 * `export { … }`), which a served classic script could not load. `@inline` markers inside an inlined file stay as
 * they are (one level).
 * @param {string} source @param {(rel: string) => string} read reads a file of the plugin package
 * @param {{ kitDir?: string, kit?: { name: string, version: string } }} [options]
 */
export function inlineClient(source, read, { kitDir = KIT_DIR, kit = KIT } = {}) {
  return source.replace(/^([ \t]*)\/\* @inline ([\w./:-]+) \*\/[ \t]*$/gm, (_, indent, ref) => {
    let label, text
    if (ref.startsWith(KIT_PREFIX)) {
      const file = ref.slice(KIT_PREFIX.length)
      if (!/^[\w.-]+\.js$/.test(file) || file.startsWith('.')) throw new Error(`inline path outside the kit: ${ref}`)
      label = `${kit.name}@${kit.version}/${file}`
      text = readFileSync(join(kitDir, file), 'utf8')
    } else {
      if (ref.includes('..') || isAbsolute(ref)) throw new Error(`inline path outside the package: ${ref}`)
      if (ref.includes(':')) throw new Error(`inline path with an unknown prefix: ${ref}`)
      label = ref
      text = read(ref)
    }
    const body = text.replace(/^export (async function|function|const|let|class) /gm, '$1 ')
    const left = /^[ \t]*export\b.*$/m.exec(body)
    if (left) throw new Error(`inline ${label}: an export the client cannot load: ${left[0].trim()}`)
    return `${indent}// ---- inlined from ${label} ----\n` + body + `\n${indent}// ---- end of ${label} ----`
  })
}

// Relative module specifiers: `from '…'`, `import '…'`, `import('…')`, `require('…')`.
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g

/** @param {string} dir @returns {string[]} the .js and .mjs files under `dir`, relative to it */
function scripts(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? scripts(join(dir, e.name), base)
    : /\.m?js$/.test(e.name) ? [relative(base, join(dir, e.name))] : [])
}

/**
 * Makes a staged plugin package stand alone. `stagedDir` holds a copy of the package source at `sourceDir`. Every
 * relative import in its .js and .mjs files is resolved as from the source; an import that lands in this kit is
 * rewritten to point at `<into>/<module>` inside the package, and those modules (with the kit modules they import) are
 * copied there, unchanged. `<into>/VERSION.json` records the kit's name, version and the copied files. A package that
 * imports nothing from the kit is left as it is (returns null). Fails, before writing anything, if the package already
 * has a folder `<into>`, if a copied kit module imports outside the kit, or if any relative import left in the package
 * would point outside it once packed (an import the rewrite did not catch).
 * @param {string} sourceDir @param {string} stagedDir
 * @param {{ into?: string, kitDir?: string, kit?: { name: string, version: string } }} [options]
 * @returns {{ name: string, version: string, files: string[] } | null}
 */
export function vendorKit(sourceDir, stagedDir, { into = 'kit', kitDir = KIT_DIR, kit = KIT } = {}) {
  kitDir = resolve(kitDir)
  /** @type {Set<string>} */
  const needed = new Set()
  /** @type {[string, string][]} */
  const rewrites = []
  for (const rel of scripts(stagedDir)) {
    const text = readFileSync(join(stagedDir, rel), 'utf8')
    let changed = false
    const out = text.replace(SPECIFIER, (all, lead, quote, spec) => {
      const target = resolve(sourceDir, dirname(rel), spec)
      if (!inside(kitDir, target)) return all
      const file = relative(kitDir, target)
      needed.add(file)
      let to = relative(dirname(join(stagedDir, rel)), join(stagedDir, into, file)).split(sep).join('/')
      if (!to.startsWith('.')) to = './' + to
      changed = true
      return lead + quote + to + quote
    })
    if (changed) rewrites.push([rel, out])
  }
  // Every relative import as it will be packed must stay inside the package.
  const final = new Map(rewrites)
  for (const rel of scripts(stagedDir)) {
    for (const [, , , spec] of (final.get(rel) ?? readFileSync(join(stagedDir, rel), 'utf8')).matchAll(SPECIFIER)) {
      if (!inside(stagedDir, resolve(stagedDir, dirname(rel), spec))) throw new Error(`${rel} imports outside the package: ${spec}`)
    }
  }
  if (!needed.size) return null
  if (existsSync(join(stagedDir, into))) throw new Error(`the package already has a folder ${into}/; the kit is copied there`)
  // The kit modules the copied ones import, so the copies work on their own.
  for (const file of needed) {
    for (const [, , , spec] of readFileSync(join(kitDir, file), 'utf8').matchAll(SPECIFIER)) {
      const target = resolve(kitDir, dirname(file), spec)
      if (!inside(kitDir, target)) throw new Error(`kit module ${file} imports outside the kit: ${spec}`)
      needed.add(relative(kitDir, target))
    }
  }
  for (const [rel, out] of rewrites) writeFileSync(join(stagedDir, rel), out)
  const files = [...needed].sort()
  for (const file of files) {
    mkdirSync(dirname(join(stagedDir, into, file)), { recursive: true })
    cpSync(join(kitDir, file), join(stagedDir, into, file))
  }
  const record = { name: kit.name, version: kit.version, files }
  writeFileSync(join(stagedDir, into, 'VERSION.json'), JSON.stringify(record, null, 2) + '\n')
  return record
}
