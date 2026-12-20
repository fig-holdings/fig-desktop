import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { listenLoopback } from './loopback-server'
import { errorText } from '../../harness/shared/log'
import { ConfirmPreviewRefused, CoworkAuthorizationExpired, maxConfirmBody, teamConfirmation, type SignedConfirmation, type TeamAuthorization, type TeamRequestProof } from './cowork-session'

/** How long main's confirmation dialog waits for the person (Cowork confirmation contract v1). */
const confirmWait = 120_000

/** Private loopback link for one DSH Host launch. Its token reaches the Host through FD 3 only. */
export async function startCoworkPluginBridge(capability: string, signal: AbortSignal,
  authorize: (request: TeamRequestProof, confirmed: boolean) => Promise<TeamAuthorization>,
  managed?: { job(plugin: string, action: string): Promise<{ expiresAt: string }>, confirm(action: unknown, target: unknown, signal: AbortSignal,
    /** For a request to be signed: what is signed, body included, for Cowork's confirm preview (audit F-4). */
    signed?: SignedConfirmation): Promise<boolean> },
  /** Why a request failed with 503, so the Host's 「暂时连不上 Cowork」 can be traced (L4-3). Codes only, no headers or bodies. */
  log?: (line: string) => void) {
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
      let body = '', bytes = 0
      req.setEncoding('utf8')
      // A confirmed request brings its body for the preview (up to base's 1 MiB, JSON-escaped); any other stays small.
      // Counted in bytes; a request past it is answered 413, not as Cowork being unreachable (code review 16, M6).
      // 4× in bytes: main checks the body itself against 1 MiB in characters, and a CJK body is about 3 bytes each.
      const limit = req.url === '/authorize' ? 4 * maxConfirmBody : 8192
      for await (const chunk of req) {
        body += chunk
        bytes += Buffer.byteLength(chunk)
        if (bytes > limit) {
          log?.(`Cowork plugin bridge ${req.url} refused: request over ${limit} bytes`)
          res.writeHead(413, { 'cache-control': 'no-store', connection: 'close' }).end()
          return
        }
      }
      signal.throwIfAborted()
      const input = JSON.parse(body)
      const closed = new AbortController()
      res.once('close', () => closed.abort())
      const ask = () => managed!.confirm(input?.action, input?.target, AbortSignal.any([signal, closed.signal]))
      // A request naming the person's own action (confirmation contract v1): main's dialog first, and only an agreed
      // request is signed with x-cowork-confirm. Declined, timed out or unmanaged: 409, nothing is signed.
      if (req.url === '/authorize' && input?.confirm !== undefined) {
        // Checked first, as signing will check it: a method and path that are not the action's own route are refused
        // without a dialog (422 CONFIRM_TARGET_MISMATCH, audit F-4); the dialog names the resource of the signed path.
        let checked: ReturnType<typeof teamConfirmation>
        try { checked = teamConfirmation(input) } catch (error) {
          const mismatch = (error as Error)?.message === 'CONFIRM_TARGET_MISMATCH'
          log?.(`Cowork plugin bridge /authorize refused: ${mismatch ? 'CONFIRM_TARGET_MISMATCH' : 'COWORK_TEAM_REQUEST'}`)
          res.writeHead(mismatch ? 422 : 400, { 'cache-control': 'no-store', connection: 'close' }).end()
          return
        }
        // Cowork's confirm preview gives the dialog's text first; one that fails or does not match what is signed is 422
        // as well, and nothing is asked or signed (audit F-4).
        let agreed = false
        try {
          agreed = Boolean(managed) && await managed!.confirm(checked.action, checked.target,
            AbortSignal.any([signal, closed.signal, AbortSignal.timeout(confirmWait)]),
            { method: checked.method, path: checked.path, resource: checked.resource,
              ...checked.bodySha256 !== undefined ? { bodySha256: checked.bodySha256, body: checked.body } : {} })
        } catch (error) {
          if (!(error instanceof ConfirmPreviewRefused)) throw error
          log?.(`Cowork plugin bridge /authorize refused: CONFIRM_PREVIEW_REFUSED (${error.reason})`)
          res.writeHead(422, { 'cache-control': 'no-store', connection: 'close' }).end()
          return
        }
        if (!agreed) {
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
  return listenLoopback(server, signal)
}
