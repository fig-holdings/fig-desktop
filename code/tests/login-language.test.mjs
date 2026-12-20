import assert from 'node:assert/strict'
import test from 'node:test'
import { followLoginLanguage, loginLanguage, loginLanguageToApply } from '../harness/fig-skin/client-languages.js'

// Cowork #128: the cloud workbench takes the Fig Cowork sign-in language from `__Host-cowork-lang`.
test('the sign-in language cookie is read, and applied only when new since the last one', () => {
  assert.equal(loginLanguage('a=1; __Host-cowork-lang=en; b=2'), 'en')
  assert.equal(loginLanguage('__Host-cowork-lang=zh'), 'zh')
  for (const cookie of ['', undefined, 'cowork-lang=en', '__Host-cowork-lang=fr', '__Host-cowork-lang=']) assert.equal(loginLanguage(cookie), undefined, String(cookie))
  assert.equal(loginLanguageToApply('__Host-cowork-lang=en', undefined), 'en', 'first sign-in')
  assert.equal(loginLanguageToApply('__Host-cowork-lang=en', 'en'), undefined, 'a switch made in the workbench since stays')
  assert.equal(loginLanguageToApply('__Host-cowork-lang=zh', 'en'), 'zh', 'a sign-in in another language switches')
  assert.equal(loginLanguageToApply('', 'en'), undefined)
})

test('review 16 P9: a sign-in language not yet offered is not recorded as applied, so it is tried again', async () => {
  const store = new Map()
  globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }
  globalThis.document = { cookie: '__Host-cowork-lang=en' }
  try {
    const set = []
    const run = async locales => {
      const ctx = { locale: { getSnapshot: () => ({ active: 'zh', locales: locales.map(id => ({ id })) }), setLocale: id => set.push(id) } }
      followLoginLanguage(ctx, { ready: Promise.resolve({ host: 'cloud' }) })
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    await run(['zh'])
    assert.deepEqual(set, [])
    assert.equal(store.get('fig.cowork-login-language'), undefined, 'not recorded before it applies')
    await run(['zh', 'en'])
    assert.deepEqual(set, ['en'])
    assert.equal(store.get('fig.cowork-login-language'), 'en')
  } finally { delete globalThis.localStorage; delete globalThis.document }
})
