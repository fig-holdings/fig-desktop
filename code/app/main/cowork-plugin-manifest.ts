import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { verifyArchive } from './external-plugins'
import { coworkBase, coworkGroup, ed25519Key, groupName, signingKeyId, versionText as version, type ExternalPluginEntry, type TrustedKey } from './profile'

export const offlinePluginLimit = 24 * 60 * 60 * 1000
const archiveLimit = 64 * 1024 * 1024
const signatureLimit = 8 * 1024
const digest = /^[a-f0-9]{64}$/

export interface CoworkPackage {
  name: string
  version: string
  url: string
  sha256: string
  size: number
  keyId: string
  plugin?: string
}

export interface CoworkManifest {
  grantVersion: number
  trustedKeys: TrustedKey[]
  packages: CoworkPackage[]
}

export class CoworkDownloadAuthorizationExpired extends Error {}

export function readGrantVersion(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function readCoworkManifest(value: any, origin: string, allowTest = false): CoworkManifest {
  const invalid = () => new Error('COWORK_PLUGIN_MANIFEST')
  const grantVersion = readGrantVersion(value?.grantVersion)
  if (value?.group !== coworkGroup || grantVersion === undefined || !Array.isArray(value.trustedKeys) ||
    value.trustedKeys.length > 32 || !Array.isArray(value.packages) || value.packages.length > 64) throw invalid()
  const keys = new Map<string, TrustedKey>()
  const seen = new Set<string>()
  for (const key of value.trustedKeys) {
    if (typeof key?.keyId !== 'string' || !signingKeyId.test(key.keyId) || seen.has(key.keyId) ||
      !['release', 'test'].includes(key.channel) || typeof key.publicKey !== 'string' ||
      (key.status !== undefined && key.status !== 'active' && key.status !== 'retired') ||
      !ed25519Key.test(key.publicKey)) throw invalid()
    seen.add(key.keyId)
    if (key.channel === 'release' || allowTest) keys.set(key.keyId, { id: key.keyId, publicKey: key.publicKey, channel: key.channel,
      ...key.status === 'retired' ? { status: 'retired' } : {} })
  }
  const names = new Set<string>()
  const packages: CoworkPackage[] = value.packages.map((item: any) => {
    const plugin = item?.layer === 'business' && typeof item.plugin === 'string' && groupName.test(item.plugin) && item.plugin !== 'base' ? item.plugin : undefined
    const name = plugin ? '@fig-cowork/' + plugin : coworkBase
    const url = typeof item?.url === 'string' && item.url.length <= 4096 ? URL.parse(item.url) : null
    if (!item || (plugin ? item.layer !== 'business' : item.layer !== 'base' || item.plugin !== undefined) || item.name !== name ||
      names.has(name) || typeof item.version !== 'string' || !version.test(item.version) || typeof item.sha256 !== 'string' || !digest.test(item.sha256) ||
      !Number.isSafeInteger(item.size) || item.size < 1 || item.size > archiveLimit ||
      typeof item.keyId !== 'string' || !signingKeyId.test(item.keyId) ||
      !url || url.origin !== origin || url.username || url.password || url.hash || url.search || /[\\\s]|%2f|%5c/i.test(url.pathname) ||
      // Contract v1: a package is served at /api/desktop/v1/packages/{sha256}, its signature beside it with .sig.json.
      url.pathname !== '/api/desktop/v1/packages/' + item.sha256) throw invalid()
    names.add(name)
    return { name, version: item.version, url: url.href, sha256: item.sha256, size: item.size, keyId: item.keyId, plugin }
  })
  return { grantVersion, trustedKeys: [...keys.values()], packages }
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error('COWORK_PACKAGE_MISSING')
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > limit) throw new Error('COWORK_PACKAGE_INVALID')
      chunks.push(Buffer.from(part.value))
    }
    return Buffer.concat(chunks, size)
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function verifyCoworkArchive(archive: Buffer, signature: any, keys: readonly TrustedKey[], expected: CoworkPackage): void {
  if (archive.byteLength !== expected.size || signature?.keyId !== expected.keyId || signature?.sha256 !== expected.sha256)
    throw new Error('COWORK_PACKAGE_INVALID')
  verifyArchive(archive, signature, keys)
}

export async function coworkPackageEntries(home: string, manifest: CoworkManifest, get?: (url: URL) => Promise<Response>): Promise<ExternalPluginEntry[]> {
  const root = join(home, 'fig', 'cowork-downloads')
  const entries: ExternalPluginEntry[] = []
  for (const expected of manifest.packages) {
    const { plugin, sha256, keyId, name, version, size } = expected
    const path = join(root, sha256 + '.tgz')
    const signaturePath = path + '.sig.json'
    const entry: ExternalPluginEntry = { source: { kind: 'package', path }, required: true, group: coworkGroup, plugin,
      managed: { name, version, sha256, keyId, size } }
    entries.push(entry)
    if (!manifest.trustedKeys.some(key => key.id === keyId)) {
      entry.managed!.failure = 'key_untrusted'
      continue
    }
    const cached = await Promise.all([readFile(path), readFile(signaturePath, 'utf8')]).then(([archive, signature]) => {
      if (signature.length > signatureLimit) return false
      verifyCoworkArchive(archive, JSON.parse(signature), manifest.trustedKeys, expected)
      return true
    }).catch(() => false)
    if (cached) continue
    // A retired key verifies only a package this Profile already holds; anything new it signed is refused.
    if (manifest.trustedKeys.some(key => key.id === keyId && key.status === 'retired')) {
      entry.managed!.failure = 'key_untrusted'
      continue
    }
    if (!get) {
      entry.managed!.failure = 'package_missing'
      continue
    }
    const url = new URL(expected.url), signatureUrl = new URL(url)
    signatureUrl.pathname += '.sig.json'
    const temporary = path + '.' + randomUUID() + '.tmp'
    let fetched = false
    try {
      const signature = await readBounded(await get(signatureUrl), signatureLimit)
      const archive = await readBounded(await get(url), expected.size)
      fetched = true
      verifyCoworkArchive(archive, JSON.parse(signature.toString('utf8')), manifest.trustedKeys, expected)
      await mkdir(root, { recursive: true, mode: 0o700 })
      await writeFile(temporary, archive, { mode: 0o600 })
      await writeFile(temporary + '.sig.json', signature, { mode: 0o600 })
      await rename(temporary, path)
      await rename(temporary + '.sig.json', signaturePath)
    } catch (error) {
      if (error instanceof CoworkDownloadAuthorizationExpired) throw error
      // A download that did not finish (missing, offline, timed out) is not a bad signature; an oversized one is.
      entry.managed!.failure = !fetched && !(error instanceof Error && error.message === 'COWORK_PACKAGE_INVALID') ? 'package_missing' : 'signature_invalid'
    } finally {
      await Promise.all([rm(temporary, { force: true }), rm(temporary + '.sig.json', { force: true })])
    }
  }
  return entries
}
