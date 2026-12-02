import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { validId } from '../../harness/shared/team-models.ts'

export interface CoworkConnection {
  issuer: string
  clientId: string
  origin: string
  pluginChannel?: 'test'
}
export interface CoworkGrant {
  access: string
  refresh: string
  expires: number
}

function endpoint(value: unknown, loopback: boolean): URL {
  if (typeof value !== 'string') throw new Error('COWORK_CONFIG')
  const url = new URL(value)
  if (url.username || url.password || url.hash || url.search || (url.protocol !== 'https:' &&
    !(loopback && url.protocol === 'http:' && url.hostname === '127.0.0.1'))) throw new Error('COWORK_CONFIG')
  return url
}

export function coworkConnection(value: any, loopback: boolean, isolatedDevelopment = false): CoworkConnection | undefined {
  try {
    const issuer = endpoint(value?.issuer, loopback).href.replace(/\/$/, '')
    const origin = endpoint(value?.origin, loopback).origin
    // Cowork's desktop client (Cowork IMP-114); a connection file may still name another for a test realm.
    const clientId = value?.clientId ?? 'cowork-desktop'
    if (!validId(clientId)) return undefined
    return { issuer, origin, clientId, ...isolatedDevelopment && value.pluginChannel === 'test' ? { pluginChannel: 'test' } : {} }
  } catch { return undefined }
}

export function coworkGrant(value: any, now = Date.now()): CoworkGrant {
  if (typeof value?.access_token !== 'string' || !value.access_token || typeof value?.refresh_token !== 'string'
    || !value.refresh_token || !Number.isFinite(value.expires_in) || value.expires_in <= 0) throw new Error('COWORK_AUTH')
  return { access: value.access_token, refresh: value.refresh_token, expires: now + value.expires_in * 1000 }
}

/** The issuer's OIDC discovery: returns a reader of its endpoints, each required to be on the issuer's own origin. */
async function discover(connection: CoworkConnection, request: typeof fetch, signal: AbortSignal) {
  const issuer = new URL(connection.issuer)
  const discovery = await request(connection.issuer + '/.well-known/openid-configuration', { redirect: 'error', signal })
  if (!discovery.ok) throw new Error('COWORK_DISCOVERY')
  const metadata = await discovery.json()
  if (metadata?.issuer !== connection.issuer) throw new Error('COWORK_DISCOVERY')
  return (name: string) => {
    if (typeof metadata[name] !== 'string') throw new Error('COWORK_DISCOVERY')
    const url = endpoint(metadata[name], issuer.protocol === 'http:')
    if (url.origin !== issuer.origin) throw new Error('COWORK_DISCOVERY')
    return url
  }
}

/**
 * Revokes a refresh token at the issuer's RFC 7009 endpoint, named by its discovery document (contract D-13). Throws when
 * the issuer has none or refuses; the caller signs out on this Mac either way. Five seconds at most.
 */
export async function coworkRevoke(connection: CoworkConnection, refreshToken: string, request: typeof fetch = fetch): Promise<void> {
  const signal = AbortSignal.timeout(5_000)
  const revoke = (await discover(connection, request, signal))('revocation_endpoint')
  const response = await request(revoke, { method: 'POST', redirect: 'error', signal,
    body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: connection.clientId }) })
  if (!response.ok) throw new Error('COWORK_REVOKE')
}

/** The sign-in page's language: Fig's interface language as `ui_locales` (Fig Cowork NOTICE 2026-12-02). */
export const loginLocale = (language: 'zh' | 'en'): string => language === 'zh' ? 'zh-CN' : 'en'

export async function coworkLogin(connection: CoworkConnection, openBrowser: (url: string) => Promise<void>,
  signal: AbortSignal, { request = fetch, language = 'zh' }: { request?: typeof fetch, language?: 'zh' | 'en' } = {}): Promise<CoworkGrant> {
  const endpointOf = await discover(connection, request, signal)
  const authorize = endpointOf('authorization_endpoint'), token = endpointOf('token_endpoint')

  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  let callback: URL
  let accepted = false
  let complete!: (code: string) => void
  let failed!: (error: Error) => void
  const code = new Promise<string>((resolve, reject) => { complete = resolve; failed = reject })
  // Cancellation during browser launch must not generate an unhandled rejection.
  void code.catch(() => {})
  const server = createServer((incoming, response) => {
    const path = callback && URL.parse(incoming.url ?? '/', callback)
    if (!path || incoming.method !== 'GET' || incoming.headers.host !== callback.host || path.origin !== callback.origin
      || path.pathname !== callback.pathname || path.searchParams.getAll('state').length !== 1
      || path.searchParams.get('state') !== state || accepted) {
      response.writeHead(404).end()
      return
    }
    accepted = true
    const codes = path.searchParams.getAll('code')
    const valid = codes.length === 1 && codes[0] && !path.searchParams.has('error')
    response.writeHead(valid ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
      .end(valid ? 'You can close this tab and return to Fig Desktop.' : 'Sign-in did not complete. Return to Fig Desktop.')
    server.close()
    if (valid) complete(codes[0])
    else failed(new Error('COWORK_AUTH'))
  })
  const abort = () => { failed(new Error('COWORK_CANCELLED')); server.closeAllConnections() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    signal.throwIfAborted()
    callback = new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/oauth/cowork')
    authorize.search = new URLSearchParams({
      response_type: 'code', client_id: connection.clientId, scope: 'openid profile',
      redirect_uri: callback.href, state, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), ui_locales: loginLocale(language)
    }).toString()
    await openBrowser(authorize.href)
    const acceptedCode = await code
    const response = await request(token, { method: 'POST', redirect: 'error', signal, body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: connection.clientId, code: acceptedCode,
      redirect_uri: callback.href, code_verifier: verifier
    }) })
    if (!response.ok) throw new Error('COWORK_AUTH')
    return coworkGrant(await response.json())
  } finally {
    signal.removeEventListener('abort', abort)
    server.close()
    if (!accepted) server.closeAllConnections()
  }
}
