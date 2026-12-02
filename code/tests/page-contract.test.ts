import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { fullScreenAttribute, pageAttributes } from '../harness/shared/page-contract'

// window.css cannot import page-contract.ts, so every data-fig-* attribute it or fig-skin's page look styles must be
// registered there.
test('every data-fig-* attribute app/main/window.css and fig-skin page CSS style is listed in pageAttributes', async () => {
  const css = await readFile(new URL('../app/main/window.css', import.meta.url), 'utf8')
    + await readFile(new URL('../harness/fig-skin/client-page-css.js', import.meta.url), 'utf8')
    + await readFile(new URL('../harness/fig-skin/client-cloud-css.js', import.meta.url), 'utf8')
  const used = new Set(css.match(/data-fig-[a-z-]*[a-z]/g) ?? [])
  const registered = new Set<string>(Object.values(pageAttributes))
  assert.ok(used.size > 0)
  assert.deepEqual([...used].filter(name => !registered.has(name)), [])
  assert.equal(fullScreenAttribute, pageAttributes.fullScreen)
})
