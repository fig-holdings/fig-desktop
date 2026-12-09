// --import completes before DSH and its environment snapshots. FD3 (stdin on Windows) is a private one-use pipe;
// neither argv nor the original exec environment carries the capability. NODE_OPTIONS is preserved.
import { createReadStream } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const pipe = createReadStream('', {fd: process.platform === 'win32' ? 0 : 3, autoClose: true})
const timer = setTimeout(() => pipe.destroy(new Error('Attention bootstrap timeout')), 5000)
let input = ''
try {for await (const chunk of pipe) {input += chunk.toString(); if (Buffer.byteLength(input) > 32_768) throw new Error('Attention bootstrap bound')}}
finally {clearTimeout(timer); pipe.destroy()}
let payload
try {payload = JSON.parse(input)} catch {throw new Error('Invalid attention bootstrap')}
const {capability, generation, teamPort, teamCapability, modelPort, modelKey, managedCowork, allowedMarketBundles} = payload ?? {}
const loopbackPort = (port, token) => port === undefined || (Number.isInteger(port) && port >= 1 && port <= 65535 && /^[a-f0-9]{64}$/.test(token ?? ''))
if (!/^[a-f0-9]{64}$/.test(capability ?? '') || !/^[a-f0-9-]{36}$/.test(generation ?? '') ||
  !loopbackPort(teamPort, teamCapability) || !loopbackPort(modelPort, modelKey))
  throw new Error('Invalid attention bootstrap')

if (allowedMarketBundles !== undefined) {
  if (!Array.isArray(allowedMarketBundles) || !allowedMarketBundles.every(name => typeof name === 'string' && /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)))
    throw new Error('Invalid Cowork market plugin policy')
  const allowed = new Set(allowedMarketBundles)
  // The pinned DSH manager has no policy switch. Guard its Host entry points before it registers the Web RPCs and Agent tools.
  const { PluginManager } = await import(pathToFileURL(createRequire(process.argv[1]).resolve('@deepseek-ai/dsh-plugin-manager')).href)
  const manager = PluginManager?.prototype
  const configure = (name, wrap) => {
    const method = manager && Object.getOwnPropertyDescriptor(manager, name)
    if (!method || typeof method.value !== 'function') throw new Error('Unsupported DSH plugin manager policy entry: ' + name)
    Object.defineProperty(manager, name, { ...method, value: wrap(method.value) })
  }
  const deny = async () => { throw new Error('COWORK_MARKET_PLUGINS_DISABLED') }
  configure('installBundle', () => deny)
  configure('updateBundle', () => deny)
  configure('setBundleEnabled', set => /** @this {unknown} */ function (name, enabled) {
    return enabled && !allowed.has(name) ? deny() : set.call(this, name, enabled)
  })
}
Object.defineProperty(globalThis, Symbol.for('fig.attention.bootstrap'), {value: Object.freeze({capability, generation, teamPort, teamCapability, modelPort, modelKey, managedCowork: managedCowork === true}), configurable: true})
