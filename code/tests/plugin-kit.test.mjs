// The business plugin kit (plugin-kit/): the summary index, the key-value tables, the panel page's form, and the
// packing step (inlining into a client, copying kit modules into a staged package).
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createObjectIndex } from '../plugin-kit/object-index.js'
import { memoryTables, openDomainTables } from '../plugin-kit/kv-tables.js'
import { KIT, KIT_DIR, inlineClient, vendorKit } from '../plugin-kit/pack.mjs'

/** An index over objects `{ rev, items }` whose summary is the item count. */
function indexed({ fail = () => false, objects = new Map() } = {}) {
  const { tables } = memoryTables(['summaries'], { fail })
  const errors = [], timers = [], released = []
  const index = createObjectIndex({ table: tables.summaries, version: 2,
    summarize: input => { if (input.broken) throw new Error('cannot summarize'); return { rev: input.rev, count: input.items.length } },
    load: async id => objects.get(id), release: async id => { released.push(id) },
    onError: (e, c) => errors.push(c.step), setTimer: fn => { timers.push(fn); return timers.length }, clearTimer: () => {} })
  return { index, tables, errors, timers, released, objects }
}

test('object index: marked before a revision, recomputed after, never failing the owner', async () => {
  const { index, tables } = indexed()
  await index.begin('o1', 1)
  assert.equal(index.get('o1').pending, 1)
  assert.equal(index.stale('o1'), true)
  await index.commit('o1', { rev: 1, items: [1, 2] })
  assert.deepEqual(tables.summaries.get('o1'), { rev: 1, count: 2, id: 'o1', v: 2 })
  assert.equal(index.stale('o1'), false)
})

test('object index: a failed summary write keeps the mark and a retry rebuilds from the object', async () => {
  let failing = true
  const objects = new Map([['o1', { rev: 3, items: [1, 2, 3] }]])
  const { index, errors, timers } = indexed({ fail: () => failing, objects })
  await index.commit('o1', { rev: 3, items: [1, 2, 3] })
  assert.deepEqual(errors, ['commit'])
  assert.equal(index.get('o1'), undefined)
  failing = false
  assert.equal(timers.length, 1)
  timers[0]()
  await index.rebuild('o1') // waits for the retry queued before it
  assert.equal(index.get('o1').count, 3)
})

test('object index: reconcile rebuilds only missing, marked and old-format summaries, and releases what it read', async () => {
  const objects = new Map([['a', { rev: 1, items: [1] }], ['b', { rev: 1, items: [] }], ['c', { rev: 2, items: [1, 2] }]])
  const { index, tables, released } = indexed({ objects })
  await index.commit('b', { rev: 1, items: [] })
  await tables.summaries.put('c', { id: 'c', v: 1, rev: 2, count: 0 })
  assert.equal(await index.reconcile(['a', 'b', 'c']), 2)
  assert.equal(index.get('c').count, 2)
  assert.deepEqual(released.sort(), ['a', 'c'])
})

test('object index: a rebuild never goes back to an older revision; summarize errors are reported', async () => {
  const objects = new Map([['o', { rev: 1, items: [] }], ['x', { rev: 1, broken: true }]])
  const { index, errors } = indexed({ objects })
  await index.commit('o', { rev: 5, items: [1, 2, 3, 4, 5] })
  assert.equal(await index.rebuild('o'), true)
  assert.equal(index.get('o').rev, 5)
  assert.equal(await index.rebuild('x'), false)
  assert.deepEqual(errors, ['rebuild'])
  index.close()
})

test('key-value tables: copies in and out, simulated failures, and the domain form', async () => {
  const { tables } = memoryTables(['t'], { fail: (_, key) => key === 'bad' })
  const v = { a: [1] }
  await tables.t.put('k', v)
  v.a.push(2)
  const got = tables.t.get('k'); got.a.push(3)
  assert.deepEqual(tables.t.get('k'), { a: [1] })
  await assert.rejects(tables.t.put('bad', {}), /simulated/)
  assert.deepEqual(tables.t.keys(), ['k'])
  await tables.t.delete('k')
  assert.deepEqual(tables.t.values(), [])

  let spec, closed = false
  const store = new Map([['x', { n: 1 }]])
  const storageDomain = { open: async s => { spec = s; return { table: () => ({ get: k => store.get(k), put: async (k, val) => { store.set(k, val) }, delete: async k => { store.delete(k) }, keys: () => store.keys(), entries: () => store.entries() }), close: async () => { closed = true } } } }
  const z = { object: () => ({ passthrough: () => 'record' }) }
  const opened = await openDomainTables(storageDomain, { defineDomain: d => d, domainTable: r => ({ r }) }, z, 'demo', ['one', 'two'])
  assert.deepEqual(spec, { name: 'demo', version: 1, layout: 'per-record', tables: { one: { r: 'record' }, two: { r: 'record' } } })
  const x = opened.tables.one.get('x'); x.n = 9
  assert.deepEqual(opened.tables.one.values(), [{ n: 1 }])
  await opened.close()
  assert.equal(closed, true)
})

test('panel page: self-contained, generic, one exported factory', () => {
  const text = readFileSync(join(KIT_DIR, 'client-panel.js'), 'utf8')
  assert.doesNotMatch(text, /^\s*import /m)
  assert.deepEqual([...text.matchAll(/^export (function|const|class) (\w+)/gm)].map(m => m[2]), ['objectPanelKit'])
})

test('pack: kit and package modules are inlined with their exports dropped; paths outside are refused', () => {
  const files = { 'own.js': 'export function own() {}' }
  const out = inlineClient('a\n  /* @inline kit:client-panel.js */\n  /* @inline own.js */\nb', rel => files[rel])
  assert.doesNotMatch(out, /@inline/)
  assert.match(out, new RegExp(`// ---- inlined from ${KIT.name}@${KIT.version}/client-panel\\.js ----`))
  assert.match(out, /^ {2}\/\/ ---- end of own\.js ----$/m)
  assert.match(out, /\nfunction objectPanelKit\(/)
  assert.match(out, /\nfunction own\(\)/)
  assert.throws(() => inlineClient('/* @inline ../x.js */', () => ''), /outside the package/)
  assert.throws(() => inlineClient('/* @inline kit:../x.js */', () => ''), /outside the kit/)
  assert.throws(() => inlineClient('/* @inline kit:sub/x.js */', () => ''), /outside the kit/)
  assert.throws(() => inlineClient('/* @inline other:x.js */', () => ''), /unknown prefix/)
  assert.throws(() => inlineClient('/* @inline kit:missing.js */', () => ''), /ENOENT/)
  // Review 15: absolute paths are refused; every export form is dropped or refused.
  assert.throws(() => inlineClient('/* @inline /etc/hosts */', () => ''), /outside the package/)
  const forms = { 'forms.js': 'export async function f() {}\nexport let n = 1\nexport const c = 2\nexport class K {}' }
  assert.doesNotMatch(inlineClient('/* @inline forms.js */', rel => forms[rel]), /export/)
  assert.throws(() => inlineClient('/* @inline d.js */', () => 'export default 1'), /an export the client cannot load: export default 1/)
  assert.throws(() => inlineClient('/* @inline d.js */', () => 'const a = 1\n  export { a }'), /cannot load/)
})

test('pack: the kit modules a package imports are copied in, imports repointed, the version recorded', () => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-kit-'))
  try {
    const kit = join(root, 'kit-src'), source = join(root, 'plugins/demo'), staged = join(root, 'staged')
    mkdirSync(kit, { recursive: true }); mkdirSync(join(source, 'lib'), { recursive: true })
    writeFileSync(join(kit, 'a.js'), "import { b } from './b.js'\nexport const a = b\n")
    writeFileSync(join(kit, 'b.js'), 'export const b = 1\n')
    writeFileSync(join(kit, 'unused.js'), 'export const u = 1\n')
    writeFileSync(join(source, 'index.js'), "import { a } from '../../kit-src/a.js'\nimport { x } from './lib/x.js'\nexport default [a, x]\n")
    writeFileSync(join(source, 'lib/x.js'), "export const x = await import(\"../../../kit-src/a.js\")\n")
    writeFileSync(join(source, 'plain.mjs'), "import './lib/x.js'\n")
    cpSync(source, staged, { recursive: true })
    const kitInfo = { name: 'k', version: '9.9.9' }
    const record = vendorKit(source, staged, { kitDir: kit, kit: kitInfo })
    assert.deepEqual(record, { name: 'k', version: '9.9.9', files: ['a.js', 'b.js'] })
    assert.equal(readFileSync(join(staged, 'index.js'), 'utf8'), "import { a } from './kit/a.js'\nimport { x } from './lib/x.js'\nexport default [a, x]\n")
    assert.equal(readFileSync(join(staged, 'lib/x.js'), 'utf8'), 'export const x = await import("../kit/a.js")\n')
    assert.equal(readFileSync(join(staged, 'plain.mjs'), 'utf8'), "import './lib/x.js'\n")
    assert.equal(readFileSync(join(staged, 'kit/a.js'), 'utf8'), readFileSync(join(kit, 'a.js'), 'utf8'))
    assert.equal(existsSync(join(staged, 'kit/unused.js')), false)
    assert.deepEqual(JSON.parse(readFileSync(join(staged, 'kit/VERSION.json'), 'utf8')), record)
    // Already vendored: the folder is taken.
    const again = join(root, 'again'); cpSync(source, again, { recursive: true }); mkdirSync(join(again, 'kit'))
    assert.throws(() => vendorKit(source, again, { kitDir: kit, kit: kitInfo }), /already has a folder kit/)
    // A package that uses nothing from the kit is left alone.
    const none = join(root, 'none'); mkdirSync(none); writeFileSync(join(none, 'index.js'), "import './x.js'\n")
    assert.equal(vendorKit(none, none, { kitDir: kit }), null)
    assert.equal(existsSync(join(none, 'kit')), false)
    // A kit module that reaches outside the kit is refused.
    writeFileSync(join(kit, 'b.js'), "import '../plugins/demo/index.js'\n")
    const bad = join(root, 'bad'); cpSync(source, bad, { recursive: true })
    assert.throws(() => vendorKit(source, bad, { kitDir: kit }), /imports outside the kit/)
    writeFileSync(join(kit, 'b.js'), 'export const b = 1\n')
    // Review 15: an import left pointing outside the package fails before anything is written; require() is rewritten.
    const leak = join(root, 'leak'); cpSync(source, leak, { recursive: true })
    writeFileSync(join(leak, 'leak.js'), "import '../../elsewhere/x.js'\n")
    assert.throws(() => vendorKit(source, leak, { kitDir: kit }), /leak\.js imports outside the package/)
    assert.equal(existsSync(join(leak, 'kit')), false)
    assert.equal(readFileSync(join(leak, 'index.js'), 'utf8'), readFileSync(join(source, 'index.js'), 'utf8'))
    const cjs = join(root, 'cjs'); mkdirSync(cjs); writeFileSync(join(cjs, 'index.js'), "const { a } = require('../kit-src/a.js')\n")
    vendorKit(cjs, cjs, { kitDir: kit, kit: kitInfo })
    assert.equal(readFileSync(join(cjs, 'index.js'), 'utf8'), "const { a } = require('./kit/a.js')\n")
  } finally { rmSync(root, { recursive: true, force: true }) }
})
