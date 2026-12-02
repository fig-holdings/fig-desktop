import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { findNodeRuntime, type NodeRuntime } from '../../harness/environment'

// Node.js v24.22.3 release SHASUMS256.txt.asc, macOS tar.gz and Windows ZIP archives.
export const inviteNode = {
  version: 'v24.22.3',
  sha256: {
    arm64: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
    x64: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
    'win-x64': 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
  }
}
const exec = promisify(execFile)
const archiveLimit = 100 * 1024 * 1024
const officialNode = 'https://nodejs.org/dist/'
const chinaNode = 'https://mirrors.huaweicloud.com/nodejs/'
const officialNpm = 'https://registry.npmjs.org/'
const chinaNpm = 'https://registry.npmmirror.com/'
const emptyDirectory = '/var/empty'
const systemDirectory = (environment: NodeJS.ProcessEnv) => join(environment.SystemRoot ?? process.env.SystemRoot ?? 'C:\\Windows', 'System32')

export const npmRegistries = (country: string) => country === 'CN' ? [chinaNpm, officialNpm] : [officialNpm]
const nodeSources = (country: string) => country === 'CN' ? [chinaNode, officialNode] : [officialNode, chinaNode]

export function lockedInstallEnvironment(environment: NodeJS.ProcessEnv, registry: string): NodeJS.ProcessEnv {
  const windows = process.platform === 'win32'
  const names = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
  if (windows) names.push('SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
    'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)', 'FIG_OWNED_JOB_EXE')
  const configDirectory = windows ? systemDirectory(environment) : emptyDirectory
  return {
    ...Object.fromEntries(names.map(name => [name, environment[name]])),
    // npm treats the two paths separately. These names are outside any user or project npm settings.
    CI: '1', NO_COLOR: '1', npm_config_userconfig: join(configDirectory, 'fig-desktop-npmrc'),
    npm_config_globalconfig: windows ? join(configDirectory, 'fig-desktop-global-npmrc') : '/dev/null',
    npm_config_registry: registry, npm_config_replace_registry_host: 'npmjs',
    npm_config_fetch_retries: '0', npm_config_fetch_timeout: '45000'
  }
}

interface ManagedRuntime extends NodeRuntime {
  abi: string
  source: 'cache' | 'local' | 'download'
}

export type FetchNodeArchive = (url: string, init: RequestInit) => Promise<Response>

interface Options {
  root: string
  country: string
  environment: NodeJS.ProcessEnv
  signal: AbortSignal
  fetchArchive: FetchNodeArchive
  onDownload: (host: string) => void
  release?: typeof inviteNode
}

/** Downloads only from the compiled source list, with a pinned checksum and no cookies or redirects. */
async function downloadArchive(fetchArchive: FetchNodeArchive, url: URL, path: string, sha256: string, signal: AbortSignal) {
  const response = await fetchArchive(url.href, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const reader = response.body.getReader()
  const hash = createHash('sha256')
  let bytes = 0
  async function* chunks() {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      bytes += value.byteLength
      if (bytes > archiveLimit) throw new Error('Node archive exceeds the expected size')
      hash.update(value)
      yield value
    }
  }
  try {
    await pipeline(chunks(), createWriteStream(path, { flags: 'wx' }), { signal })
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  if (hash.digest('hex') !== sha256) throw new Error('Node archive SHA-256 mismatch')
}

/** Try a completed install, a validated local runtime, then the exact upstream archive. */
export async function inviteRuntime({ root, country, environment, signal, fetchArchive, onDownload, release = inviteNode }: Options): Promise<ManagedRuntime> {
  const architecture = process.arch
  const windows = process.platform === 'win32'
  if (!(windows && architecture === 'x64') && !(process.platform === 'darwin' && (architecture === 'arm64' || architecture === 'x64'))) {
    throw new Error('Unsupported platform for the Fig-managed Node runtime')
  }
  const stem = `node-${release.version}-${windows ? 'win' : 'darwin'}-${architecture}`
  const filename = `${stem}${windows ? '.zip' : '.tar.gz'}`
  const digest = windows ? release.sha256['win-x64'] : architecture === 'arm64' ? release.sha256.arm64 : release.sha256.x64
  const cache = join(root, stem)
  const env = { ...environment }
  for (const key of ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE']) delete env[key]
  const probe = async (source: ManagedRuntime['source'], onlyBin?: string) => {
    let abi = ''
    const runtime = await findNodeRuntime(env, { onlyBin, accept: async candidate => {
      if (candidate.version !== release.version) return false
      const { stdout } = await exec(candidate.node, ['-p', 'process.arch + " " + process.versions.modules'], { env, signal, timeout: 5000, windowsHide: true })
      const match = /^(arm64|x64) (\d+)$/.exec(stdout.trim())
      if (!match || match[1] !== architecture) return false
      const npm = await exec(candidate.node, [candidate.npm, '--version'], {
        cwd: windows ? systemDirectory(env) : emptyDirectory, env: lockedInstallEnvironment(env, officialNpm), signal, timeout: 5000, windowsHide: true
      })
      if (!/^(?:11\.19\.1|12\.0\.1)$/.test(npm.stdout.trim())) return false
      abi = match[2]
      return true
    } }).catch(() => undefined)
    signal.throwIfAborted()
    return runtime && { ...runtime, abi, source }
  }
  await mkdir(cache, { recursive: true })
  for (const entry of await readdir(cache, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('node-')) continue
    const runtime = await probe('cache', windows ? join(cache, entry.name) : join(cache, entry.name, 'bin'))
    if (runtime) return runtime
  }
  const local = await probe('local')
  if (local) return local

  const failures: string[] = []
  for (const base of nodeSources(country)) {
    const url = new URL(`${release.version}/${filename}`, base)
    onDownload(url.hostname)
    const staging = await mkdtemp(join(root, '.node-download-'))
    try {
      const path = join(staging, filename)
      const attempt = AbortSignal.any([signal, AbortSignal.timeout(150_000)])
      await downloadArchive(fetchArchive, url, path, digest, attempt)
      const tar = windows ? join(systemDirectory(env), 'tar.exe') : '/usr/bin/tar'
      await exec(tar, ['-xf', path, '-C', staging], { signal: attempt, timeout: 30_000, windowsHide: true })
      const unpacked = join(staging, stem)
      if (!await probe('download', windows ? unpacked : join(unpacked, 'bin'))) throw new Error('Downloaded Node/npm did not pass the runtime check')
      // The final folder is visible only after checksum, extraction and executable checks succeed.
      const target = join(cache, `node-${randomUUID()}`)
      signal.throwIfAborted()
      await rename(unpacked, target)
      const runtime = await probe('download', windows ? target : join(target, 'bin'))
      if (!runtime) throw new Error('Installed Node/npm could not be started')
      return runtime
    } catch (error) {
      signal.throwIfAborted()
      failures.push(`${url.hostname}: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  }
  throw new Error(failures.join('; '))
}
