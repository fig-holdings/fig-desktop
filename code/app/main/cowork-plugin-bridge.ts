import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { errorText } from '../../harness/shared/log'
import { CoworkAuthorizationExpired, type TeamAuthorization, type TeamRequestProof } from './cowork-session'

/** How long main's confirmation dialog waits for the person (Cowork confirmation contract v1). */
const confirmWait = 120_000

/** Private loopback link for one DSH Host launch. Its token reaches the Host through FD 3 only. */
export async function startCoworkPluginBridge(capability: string, signal: AbortSignal,
  authorize: (request: TeamRequestProof, confirmed: boolean) => Promise<TeamAuthorization>,
  managed?: { job(plugin: string, action: string): Promise<{ expiresAt: string }>, confirm(action: unknown, target: unknown, signal: AbortSignal): Promise<boolean> },
  /** Why a request failed with 503, so the Host's 「暂时连不上 Cowork」 can be traced (L4-3). Codes only, no headers or bodies. */
  log?: (line: string) => void) {
  signal.throwIfAborted()
  const expected = Buffer.from(`Bearer ${capability}`)
  const server = createServer(async (req, res) => {
    const token = Buffer.from(req.headers.authorization ?? '')
    const allowed = req.url === '/authorize' || managed && (req.url === '/local-job' || req.url === '/confirm')
    if (req.method !== 'POST' || !allowed || req.headers.origin ||
      token.length !== expected.length || !timingSafeEqual(token, expected) || signal.aborted) {
      res.writeHead(404, { connection: 'close' }).end()
      return
    }
    try {
      let body = ''
      req.setEncoding('utf8')
      for await (const chunk of req) {
        body += chunk
        if (body.length > 8192) throw new Error('COWORK_TEAM_REQUEST')
      }
      signal.throwIfAborted()
      const input = JSON.parse(body)
      const closed = new AbortController()
      res.once('close', () => closed.abort())
      const ask = () => managed!.confirm(input?.action, input?.target, AbortSignal.any([signal, closed.signal]))
      // A request naming the person's own action (confirmation contract v1): main's dialog first, and only an agreed
      // request is signed with x-cowork-confirm. Declined, timed out or unmanaged: 409, nothing is signed.
      if (req.url === '/authorize' && input?.confirm !== undefined) {
        if (!managed || !await managed.confirm(input.confirm?.action, input.confirm?.target,
          AbortSignal.any([signal, closed.signal, AbortSignal.timeout(confirmWait)]))) {
          res.writeHead(409, { 'cache-control': 'no-store', connection: 'close' }).end()
          return
        }
      }
      const authorization = req.url === '/local-job' ? await managed!.job(input?.plugin, input?.action) :
        req.url === '/confirm' ? { confirmed: await ask() } : await authorize(input, input?.confirm !== undefined)
      signal.throwIfAborted()
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(authorization))
    } catch (error) {
      const expired = error instanceof CoworkAuthorizationExpired
      if (!expired) log?.(`Cowork plugin bridge ${req.url} failed: ${errorText(error)}`)
      res.writeHead(expired ? 401 : 503, { 'cache-control': 'no-store' }).end()
    }
  })
  server.requestTimeout = 5000
  const close = () => {
    signal.removeEventListener('abort', close)
    server.close()
    server.closeAllConnections()
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted) { close(); signal.throwIfAborted() }
  return { port: (server.address() as AddressInfo).port, close }
}
