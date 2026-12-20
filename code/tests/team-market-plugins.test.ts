import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { tempDir } from './helpers/temp-dir.mjs'
import { applyTeamMarketPolicy } from '../app/main/team-market-plugins'
import { readWebProfile } from '../app/main/web-profile'

test('default-off keeps member dependencies, and permission restores only previous selections of unchanged packages', async t => {
  const home = await tempDir(t, 'fig-team-market-')
  const file = join(home, 'profiles', 'web', 'package.json')
  await mkdir(join(home, 'profiles', 'web'), { recursive: true })
  const official = '@deepseek-ai/dsh-base', fig = '@local/dsh-preview', cowork = '@fig-cowork/base'
  const dependencies = {
    member: '^1.0.0', off: '^1.0.0', replaced: 'link:/fixture/old',
    '@deepseek-ai/member-fixture': '^1.0.0', [fig]: 'link:/fig', [cowork]: 'link:/cowork'
  }
  const write = (installed: Record<string, string>, selected: string[]) =>
    writeFile(file, JSON.stringify({ dependencies: installed, dsh: { profile: { bundles: selected } } }))
  const selection = [official, 'member', fig, '@deepseek-ai/member-fixture', 'replaced', cowork]
  await write(dependencies, selection)
  const apply = (allow: boolean) => applyTeamMarketPolicy(home, allow, new Set([fig, cowork]), new Map([[official, '0.2.2-rc.5']]))
  const closed = await apply(false)
  assert.deepEqual(closed.blocked, ['member', 'off', 'replaced', '@deepseek-ai/member-fixture'])
  assert.deepEqual((await readWebProfile(home))?.bundles, [official, fig, cowork])
  assert.deepEqual((await readWebProfile(home))?.dependencies, dependencies)
  assert.deepEqual((await apply(false)).blocked, closed.blocked)
  await write({ ...dependencies, replaced: 'link:/fixture/replacement' }, [official, fig, cowork])
  await apply(true)
  assert.deepEqual((await readWebProfile(home))?.bundles, [official, 'member', fig, '@deepseek-ai/member-fixture', cowork])
  await assert.rejects(readFile(join(home, 'fig', 'paused-market-plugins.json')), { code: 'ENOENT' })
  await apply(false)
  await write(dependencies, [official, 'member', fig, '@deepseek-ai/member-fixture', cowork])
  await apply(false)
  await apply(true)
  assert.deepEqual((await readWebProfile(home))?.bundles, [official, 'member', fig, '@deepseek-ai/member-fixture', cowork])
})

test('audit F-9: with the market off, a selected package is turned off even when its name is outside Fig\'s pattern, and comes back when allowed', async t => {
  const home = await tempDir(t, 'fig-team-market-')
  const file = join(home, 'profiles', 'web', 'package.json')
  await mkdir(join(home, 'profiles', 'web'), { recursive: true })
  const fig = '@local/dsh-preview'
  const dependencies = { 'a~b': 'file:/fixture/a~b', 'a-b': 'file:/fixture/a-b', [fig]: 'link:/fig' }
  await writeFile(file, JSON.stringify({ dependencies, dsh: { profile: { bundles: ['a~b', fig, 'a-b'] } } }))
  const apply = (allow: boolean) => applyTeamMarketPolicy(home, allow, new Set([fig]), new Map())
  const closed = await apply(false)
  assert.deepEqual((await readWebProfile(home))?.bundles, [fig], 'neither a~b nor a-b stays selected')
  assert.deepEqual(closed.blocked, ['a~b', 'a-b'])
  assert.deepEqual((await readWebProfile(home))?.dependencies, dependencies, 'the packages stay installed')
  await apply(true)
  assert.deepEqual((await readWebProfile(home))?.bundles, ['a~b', fig, 'a-b'], 'both come back, in their order')
})
