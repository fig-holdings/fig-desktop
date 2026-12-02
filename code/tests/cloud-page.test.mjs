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
