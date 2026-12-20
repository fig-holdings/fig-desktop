import assert from 'node:assert/strict'
import test from 'node:test'
import { productName, retitle } from '../harness/fig-skin/client-cloud.js'

// The cloud workbench's browser title (Fig Cowork NOTICE 2026-12-02): DSH's product name becomes the Profile's.

test('the product name part of DSH\'s title is swapped, the session part kept as DSH writes it', () => {
  assert.equal(retitle('DeepSeek Harness', 'Fig Cowork 云端运行时'), 'Fig Cowork 云端运行时')
  assert.equal(retitle('修复登录 — DeepSeek Harness', 'Fig Cowork 云端运行时'), '修复登录 — Fig Cowork 云端运行时')
  assert.equal(retitle('Something else', 'Fig Cowork 云端运行时'), 'Something else', 'other titles stay')
  assert.equal(retitle('修复登录 — Fig Cowork 云端运行时', 'Fig Cowork Cloud Runtime', ['Fig Cowork 云端运行时']), '修复登录 — Fig Cowork Cloud Runtime',
    'a language switch replaces the name written before')
})

test('the name follows the interface language, zh or en, never mixed; none when that language has none', () => {
  const title = { zh: 'Fig Cowork 云端运行时', en: 'Fig Cowork Cloud Runtime' }
  assert.equal(productName(title, 'zh'), 'Fig Cowork 云端运行时')
  assert.equal(productName(title, 'zh-CN'), 'Fig Cowork 云端运行时')
  assert.equal(productName(title, 'en'), 'Fig Cowork Cloud Runtime')
  assert.equal(productName({ zh: 'Fig Cowork 云端运行时' }, 'en'), undefined)
  assert.equal(productName(undefined, 'zh'), undefined)
})

test('index.html already carries the product name in the Host\'s interface language, before the page script runs (QA21)', async () => {
  const { indexTitle } = await import('../harness/fig-skin/index.js')
  const html = '<head>\n    <title>DeepSeek Harness</title>\n</head>'
  const title = { zh: 'Fig Cowork 云端运行时', en: 'Fig Cowork Cloud Runtime' }
  const saved = { LC_ALL: process.env.LC_ALL, DSH_HOME: process.env.DSH_HOME }
  try {
    process.env.DSH_HOME = '/nonexistent-fig-index-title'
    process.env.LC_ALL = 'zh_CN.UTF-8'
    assert.equal(indexTitle(html, title), '<head>\n    <title>Fig Cowork 云端运行时</title>\n</head>')
    process.env.LC_ALL = 'en_US.UTF-8'
    assert.equal(indexTitle(html, title), '<head>\n    <title>Fig Cowork Cloud Runtime</title>\n</head>')
    assert.equal(indexTitle(html, { zh: 'Fig Cowork 云端运行时' }), '<head>\n    <title>Fig Cowork 云端运行时</title>\n</head>', 'the other language when one is missing')
    assert.equal(indexTitle(html, { en: 'A <b>&' }), '<head>\n    <title>A &lt;b&gt;&amp;</title>\n</head>', 'escaped')
    const literal = "Studio $$ · $& · $` · $'"
    assert.equal(indexTitle(html, { en: literal }), "<head>\n    <title>Studio $$ · $&amp; · $` · $'</title>\n</head>")
    assert.equal(retitle('Session — DeepSeek Harness', literal), 'Session — ' + literal)
    assert.equal(indexTitle(html, undefined), html, 'no product name: DSH\'s')
    assert.equal(indexTitle('<title>Other</title>', title), '<title>Other</title>', 'other markup stays')
  } finally {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value
  }
})

// The cloud workbench's tab icon (Fig Cowork NOTICE 2026-12-07): the Profile's product icon replaces DSH's in index.html.
test('index.html carries the Profile\'s product icon in place of DSH\'s, on the pinned release\'s markup', async () => {
  const { readFile } = await import('node:fs/promises')
  const { join } = await import('node:path')
  const { prepareDshCache } = await import('../scripts/dsh-cache.mjs')
  const { indexIcon } = await import('../harness/fig-skin/index.js')
  const { verified } = JSON.parse(await readFile(new URL('../harness/dsh-versions.json', import.meta.url), 'utf8'))
  const { folder } = await prepareDshCache(verified[0], { code: new URL('..', import.meta.url).pathname })
  const html = await readFile(join(folder, 'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html'), 'utf8')
  const svg = 'data:image/svg+xml;base64,PHN2Zy8+', dark = 'data:image/svg+xml;base64,PHN2ZyBkYXJrLz4=', png = 'data:image/png;base64,iVBORw0KGgo='
  const icons = page => [...page.matchAll(/<link rel="(?:icon|apple-touch-icon)"[^>]*href="([^"]+)"[^>]*>/g)].map(match => match[1])

  const full = indexIcon(html, { svg, svgDark: dark, png })
  assert.deepEqual(icons(full).sort(), [dark, png, svg].sort(), 'all three of DSH\'s icons are replaced: ' + icons(html).join(', '))
  assert.match(full, new RegExp(`href="${dark.replace(/[+]/g, '\\+')}" media="\\(prefers-color-scheme: dark\\)"`))
  assert.match(full, /type="image\/svg\+xml" href="data:image\/svg\+xml;base64,PHN2Zy8\+" media="\(prefers-color-scheme: light\)"/)

  const lightOnly = indexIcon(html, { svg })
  assert.deepEqual(icons(lightOnly).filter(href => href === svg).length, 2, 'without a dark icon, dark mode uses the light one')
  assert.ok(icons(lightOnly).includes('./apple-touch-icon.png'), 'without a png, DSH\'s apple-touch-icon stays')
  const pngOnly = indexIcon(html, { png })
  assert.equal((pngOnly.match(/rel="icon" type="image\/png"/g) ?? []).length, 2, 'a png alone serves the tab too, typed as png')

  assert.equal(indexIcon(html, undefined), html)
  assert.equal(indexIcon(html, { svg: 'https://example.com/icon.svg' }), html, 'only data URIs')
  assert.equal(indexIcon(html, { svg: 'data:image/png;base64,AAAA' }), html, 'svg must be an svg')
  assert.equal(indexIcon(html, { svg: 'data:image/svg+xml,<svg onload="x"/>' }), html, 'no quotes or markup')
  assert.equal(indexIcon(html, { svg: 'data:image/svg+xml;base64,' + 'A'.repeat(64 * 1024) }), html, 'at most 64 KB')
  assert.equal(indexIcon('<link rel="icon" href="/x.svg">', { svg }), '<link rel="icon" href="/x.svg">', 'other markup stays')
})

test('the cloud team workbench hides 联网搜索, 模型 and Agent 预设 in settings; the desktop and cloud personal keep them', async () => {
  const { hiddenSection } = await import('../harness/fig-skin/client-settings.js')
  const cloudTeam = { host: 'cloud', edition: 'team' }
  for (const id of ['fig-web-search', 'models', 'agent-presets']) assert.equal(hiddenSection(id, cloudTeam), true, id)
  for (const id of ['general', 'cowork-team', 'account', undefined]) assert.equal(hiddenSection(id, cloudTeam), false, String(id))
  for (const state of [{ edition: 'team' }, { host: 'desktop', edition: 'team' }, { host: 'cloud', edition: 'personal' }, undefined]) {
    assert.equal(hiddenSection('models', state), false, JSON.stringify(state))
  }
  // The desktop team edition hides 联网搜索 too: there it only says the team edition sets the search (user 2026-12-14).
  for (const id of ['fig-web-search', 'agent-presets']) {
    for (const state of [{ edition: 'team' }, { host: 'desktop', edition: 'team' }]) assert.equal(hiddenSection(id, state), true, id + JSON.stringify(state))
    for (const state of [{ host: 'desktop', edition: 'personal' }, { host: 'cloud', edition: 'personal' }, undefined]) assert.equal(hiddenSection(id, state), false, id + JSON.stringify(state))
  }
  assert.equal(hiddenSection('models', { host: 'desktop', edition: 'team' }), false, 'the desktop team edition keeps its models section')
})
