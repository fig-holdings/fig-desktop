import { once } from 'node:events'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/** Bind a service to a private ephemeral port for one DSH launch, including cancellation during startup. */
export async function listenLoopback(server: Server, signal: AbortSignal) {
  signal.throwIfAborted()
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const close = () => {
    signal.removeEventListener('abort', close)
    if (server.listening) {
      server.close()
      server.closeAllConnections()
    }
  }
  signal.addEventListener('abort', close, { once: true })
  if (signal.aborted) { close(); signal.throwIfAborted() }
  return { port: (server.address() as AddressInfo).port, close }
}
