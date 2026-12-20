import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { listenLoopback } from './loopback-server'
import { errorText } from '../../harness/shared/log'
import { CoworkAuthorizationExpired, modelProxyMethod, problemCode, readLimited, type TeamAuthorization } from './cowork-session'
import { tr } from './language'

// The team edition's organization models (Fig Cowork Desktop contract §8, QA29). DSH's `cowork` and `cowork-chat` routes
// (harness/provider-cowork) call this loopback port with the per-launch key as their API key; main signs each call as a
// /team/v1 request (plugin credential and device proof over the body's SHA-256) and streams it to the Cowork origin's
// /model/v1/*, sending exactly the bytes it signed. DSH and its plugins never hold a Cowork credential.

/** Cowork's limit on a model request body (contract §8 point 2). */
export const modelBodyLimit = 16 * 1024 * 1024
// Signing problems /team/v1 also retries once with a new nonce and time (cowork-session.ts proofRetry, plus clock_skew).
const resign = new Set(['unauthenticated', 'proof_invalid', 'nonce_replayed', 'clock_skew'])
// The credential, the device or trust itself is gone: main's edition check takes it from there (contract §8 point 5).
const expired = new Set(['session_expired', 'credential_revoked', 'device_revoked', 'key_revoked', 'recovery_epoch_changed'])
// Response headers DSH gets back; Cowork's attempt id is kept for tracing, nothing about the upstream.
const passed = ['content-type', 'cache-control', 'x-cowork-attempt', 'retry-after']
// Request headers passed on as they are: pi-ai's session id (contract §8 point 2; Fig sets it on every Cowork route,
// harness/provider-cowork) and the Anthropic protocol's version and betas, which Cowork's proxy filters (#346).
const forwarded = ['x-client-request-id', 'anthropic-version', 'anthropic-beta']

/** The key a DSH route sends in its protocol's own header: Anthropic `x-api-key`, Gemini `x-goog-api-key`, else Bearer (#346). */
function presentedKey(path: string, headers: IncomingMessage['headers']): string {
  const header = (name: string) => typeof headers[name] === 'string' ? headers[name] as string : ''
  if (path === '/model/v1/messages') return header('x-api-key')
  if (path.startsWith('/model/v1beta/')) return header('x-goog-api-key')
  const authorization = header('authorization')
  return authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
}

/** An error in the shape Cowork's proxy answers with, so DSH shows the same kind of message either way. */
function proxyError(res: ServerResponse, status: number, code: string, message: string) {
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
    .end(JSON.stringify({ error: { type: 'cowork_model_proxy', code, message } }))
}

/**
 * Cowork's `error.code` of a refused call, from a JSON body of at most 64 KB (Cowork's errors are small). A larger body is
 * cancelled at the source and comes back as `body: undefined`, never buffered or written back whole (audit F-7).
 */
export async function refusalCode(response: Response): Promise<{ code?: string, body?: Buffer }> {
  const body = await readLimited(response)
  if (!body) return {}
  try {
    const payload = JSON.parse(body.toString('utf8'))
    // The proxy's own errors ({error:{code}}), or a problem+json refusal before the proxy (the plugin credential check).
    const problem = problemCode(payload)
    let code = payload?.error?.code ?? (problem === 'unavailable' ? undefined : problem)
    // A credential replaced by a newer one (another sign-in on this device, U6 12-06) is session_expired with that sub-reason.
    if (code === 'session_expired' && typeof payload?.type === 'string' && payload.type.split('/').pop() === 'plugin_credential_superseded')
      code = 'plugin_credential_superseded'
    return { code: typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined, body }
  } catch { return { body } }
}

async function readBody(req: IncomingMessage, signal: AbortSignal): Promise<Buffer | undefined> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    signal.throwIfAborted()
    size += chunk.length
    if (size > modelBodyLimit) return undefined
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

export interface ModelForwarderOptions {
  /** The per-launch key DSH's routes send as their API key (Bearer, or the Anthropic and Gemini protocols' key headers). */
  key: string
  signal: AbortSignal
  /** Main's signature for one call: the Cowork origin and the plugin credential and device proof headers. */
  /** `renew`: Cowork refused the last plugin credential as plugin_credential_expired; issue a new one (code review 1). */
  authorize(method: string, path: string, bodySha256: string, renew?: boolean): Promise<TeamAuthorization>
  /** Cowork refused the credential or the device: main checks the sign-in again (its usual expiry flow). */
  expired?(code: string): void
  fetcher?: typeof fetch
  /** Codes only, never headers or bodies. */
  log?(line: string): void
}

/** Starts the forwarder for one DSH launch; it closes with `signal`. */
export async function startCoworkModelForwarder(options: ModelForwarderOptions) {
  const { key, signal, authorize, expired: onExpired, fetcher = fetch, log } = options
  const expected = Buffer.from(key)
  const server = createServer(async (req, res) => {
    const url = URL.parse(req.url ?? '', 'http://127.0.0.1')
    const path = url?.pathname ?? ''
    const token = Buffer.from(presentedKey(path, req.headers))
    // Only DSH's own calls: no browser page (Origin), only the model routes with their methods, only this launch's key.
    if (!url || !modelProxyMethod(path) || modelProxyMethod(path) !== req.method || req.headers.origin ||
      token.length !== expected.length || !timingSafeEqual(token, expected) || signal.aborted) {
      res.writeHead(404, { connection: 'close' }).end()
      return
    }
    // DSH hanging up (a stopped turn) cancels the call to Cowork.
    const closed = new AbortController()
    res.once('close', () => closed.abort())
    const cancel = AbortSignal.any([signal, closed.signal])
    try {
      const body = req.method === 'POST' ? await readBody(req, cancel) : Buffer.alloc(0)
      if (!body) return proxyError(res, 413, 'too_large', tr('请求内容超过 16 MB。', 'The request is larger than 16 MB.'))
      const digest = createHash('sha256').update(body).digest('base64url')
      const headers: Record<string, string> = {
        accept: req.headers.accept ?? 'application/json',
        ...req.method === 'POST' ? { 'content-type': req.headers['content-type'] ?? 'application/json' } : {},
      }
      for (const name of forwarded) { const value = req.headers[name]; if (typeof value === 'string') headers[name] = value.slice(0, 512) }
      let response: Response | undefined
      let renew = false
      for (let attempt = 0; attempt < 2; attempt++) {
        const authorization = await authorize(req.method!, path, digest, renew)
        response = await fetcher(new URL(path + (url.search ?? ''), authorization.origin), {
          method: req.method, redirect: 'error', signal: cancel,
          headers: { ...headers, ...authorization.headers },
          // The signed bytes, unchanged: a re-serialized body fails as proof_invalid.
          ...req.method === 'POST' ? { body: new Uint8Array(body) } : {}
        })
        if (response.status !== 401) break
        const refused = await refusalCode(response)
        if (!refused.body) {
          log?.(`Cowork model proxy ${path}: 401 body over the limit`)
          return proxyError(res, 401, 'unauthenticated', tr('Fig Cowork 拒绝了这次模型调用。', 'Fig Cowork refused this model call.'))
        }
        if (attempt === 0 && refused.code && resign.has(refused.code)) continue
        // An early-ended credential (code review 1): one new one, then the request again; a second refusal goes back to DSH.
        if (attempt === 0 && (refused.code === 'plugin_credential_expired' || refused.code === 'plugin_credential_superseded')) { renew = true; continue }
        if (refused.code && expired.has(refused.code)) onExpired?.(refused.code)
        log?.(`Cowork model proxy ${path}: 401 ${refused.code ?? 'unknown'}`)
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(refused.body)
        return
      }
      const outgoing: Record<string, string> = {}
      for (const name of passed) { const value = response!.headers.get(name); if (value) outgoing[name] = value }
      res.writeHead(response!.status, outgoing)
      if (response!.body) await pipeline(Readable.fromWeb(response!.body as any), res, { signal: cancel })
      else res.end()
    } catch (error) {
      if (cancel.aborted) { res.destroy(); return }
      if (error instanceof CoworkAuthorizationExpired) {
        onExpired?.(error.message || 'unauthenticated')
        return proxyError(res, 401, error.message || 'unauthenticated', tr('协作版登录已失效，请重新登录。', 'The team edition sign-in has expired. Sign in again.'))
      }
      log?.(`Cowork model proxy ${path} failed: ${errorText(error)}`)
      return proxyError(res, 503, 'model_proxy_unavailable', tr('暂时连不上 Fig Cowork 的组织模型，请稍后重试。', 'Fig Cowork organization models are unreachable for now. Try again shortly.'))
    }
  })
  // Model answers stream for minutes; DSH bounds its own calls.
  server.requestTimeout = 0
  server.headersTimeout = 10_000
  return listenLoopback(server, signal)
}
