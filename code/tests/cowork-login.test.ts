import assert from 'node:assert/strict'
import test from 'node:test'
import { callbackText, coworkLogin, loginLocale } from '../app/main/cowork-login'

// Fig Cowork NOTICE 2026-12-02: the Keycloak sign-in page follows Fig's interface language through `ui_locales`.

test('the sign-in request names Fig\'s interface language as ui_locales', async () => {
  assert.equal(loginLocale('zh'), 'zh-CN')
  assert.equal(loginLocale('en'), 'en')
  // The callback tab follows the same language (Cowork #128).
  assert.match(callbackText('zh', true), /^登录完成/)
  assert.match(callbackText('zh', false), /^登录没有完成/)
  assert.match(callbackText('en', true), /^You can close this tab/)
  const issuer = 'http://127.0.0.1:9/realms/tenant'
  const request = (async () => Response.json({ issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token' })) as typeof fetch
  for (const [language, expected] of [['zh', 'zh-CN'], ['en', 'en'], [undefined, 'zh-CN']] as const) {
    const abort = new AbortController()
    let opened: URL | undefined
    const login = coworkLogin({ issuer, origin: 'http://127.0.0.1:9', clientId: 'cowork-desktop' }, async url => { opened = new URL(url); abort.abort() },
      abort.signal, { request, ...language ? { language } : {} })
    await assert.rejects(login, /COWORK_CANCELLED/)
    assert.equal(opened?.searchParams.get('ui_locales'), expected, String(language))
    assert.equal(opened?.searchParams.get('code_challenge_method'), 'S256', 'the rest of the request is unchanged')
  }
})
