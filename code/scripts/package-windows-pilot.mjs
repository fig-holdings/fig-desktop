import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lockedRelease, readRuntimeLock } from '../harness/shared/dsh-runtime.js'
import { licenseDirectory, stageApplicationPayload } from './third-party-licenses.mjs'
import { buildWindowsIcon, windowsIconSizes, writeWindowsBrand } from './windows-brand.mjs'
import { fileSha256 as digest, verifyWindowsX64 as verifyX64 } from './lib/handoff.mjs'

const code = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(code, '..')
const { name, version, productName } = JSON.parse(await readFile(join(code, 'package.json'), 'utf8'))
const npm = process.env.npm_execpath
const input = process.argv.find(arg => arg.startsWith('--electron-zip='))?.slice(15)
if (!npm || !input || !/^\d+\.\d+\.\d+$/.test(version) || !process.env.FIG_LICENSE_NPM_CACHE) {
  throw new Error('Run npm run package:windows:pilot -- --electron-zip=<path> with a Windows x64 DSH license cache')
}

const electron = { version: '45.2.1', sha256: '7c342aee45d5b4ccafe5dfe9037028796b082735a576e21e2b4e2d8422ebb727' }
const lock = JSON.parse(await readFile(join(code, 'package-lock.json'), 'utf8'))
if (lock.packages['node_modules/electron'].version !== electron.version) throw new Error('The pilot requires the locked Electron version')
const zip = resolve(input)
if (await digest(zip) !== electron.sha256) throw new Error('Windows Electron archive SHA-256 mismatch')


const output = join(root, 'work/windows-pilot-packages')
await mkdir(output, { recursive: true })
const staging = await mkdtemp(join(output, `${version}-win-x64-`))
const dist = join(staging, productName)
const archive = `Fig-Desktop-${version}-win-x64-pilot.zip`
try {
  await mkdir(dist)
  execFileSync('/usr/bin/unzip', ['-q', zip, '-d', dist], { stdio: 'inherit' })
  const env = { ...process.env, FIG_WINDOWS_ELECTRON_DIST: dist, FIG_INVITE_BUILD: '1' }
  for (const key of ['FIG_VERIFICATION_BUILD', 'FIG_DSH_CANDIDATE', 'FIG_DSH_CANDIDATE_LOCK']) delete env[key]
  execFileSync(process.execPath, [npm, 'run', 'build'], { cwd: code, env, stdio: 'inherit' })

  const resources = join(dist, 'resources')
  const payload = join(resources, 'app')
  await rm(join(resources, 'default_app.asar'), { force: true })
  await stageApplicationPayload(join(root, 'work/build-windows-pilot'), payload, { name, version, productName })
  const { keys } = JSON.parse(await readFile(join(code, 'harness/plugin-update-keys.json'), 'utf8'))
  const main = await readFile(join(payload, 'main/index.js'), 'utf8')
  if (keys.some(key => key.id && main.includes(key.id))) throw new Error('The pilot payload contains a development plugin key')

  const dshInputs = await readRuntimeLock(join(code, 'dsh-runtime'))
  const dsh = lockedRelease(dshInputs.manifest, dshInputs.lock)
  const inventory = JSON.parse(await readFile(join(payload, licenseDirectory, 'manifest.json'), 'utf8'))
  if (inventory.platform !== 'win32-x64') throw new Error('Expected a Windows x64 license inventory')
  const licensed = new Set(inventory.entries.filter(entry => entry.category === 'dsh' && entry.dshVersion === dsh.version).map(entry => entry.location))
  for (const [location, entry] of Object.entries(dshInputs.lock.packages)) {
    if (entry.os?.length === 1 && entry.cpu?.length === 1 && ['darwin', 'linux', 'win32'].includes(entry.os[0])) {
      const expected = entry.os[0] === 'win32' && entry.cpu[0] === 'x64'
      if (licensed.has(location) !== expected) throw new Error(`Windows pilot license inventory does not match its native dependencies: ${location}`)
    }
  }

  const helper = join(resources, 'fig-win-job.exe')
  const goEnv = { ...process.env, GOOS: 'windows', GOARCH: 'amd64', GOAMD64: 'v1', CGO_ENABLED: '0', GOTOOLCHAIN: 'local', GOPROXY: 'off' }
  execFileSync('go', ['build', '-trimpath', '-ldflags', '-s -w -buildid=', '-o', helper, join(code, 'scripts/windows-job/main_windows.go')],
    { cwd: code, env: goEnv, stdio: 'inherit' })
  const goRoot = execFileSync('go', ['env', 'GOROOT'], { encoding: 'utf8' }).trim()
  const goVersion = execFileSync('go', ['version'], { encoding: 'utf8' }).trim()
  await copyFile(join(goRoot, 'LICENSE'), join(resources, 'GO-LICENSE.txt'))
  const executable = `${productName}.exe`
  const ico = await buildWindowsIcon()
  await writeFile(join(resources, 'fig-desktop.ico'), ico)
  const stockExecutable = join(dist, 'electron.exe')
  await writeWindowsBrand(stockExecutable, join(dist, executable), ico)
  for (const path of [join(dist, executable), join(dist, 'ffmpeg.dll'), helper]) await verifyX64(path)

  const temporary = join(staging, 'incomplete.zip')
  execFileSync('/usr/bin/zip', ['-q', '-r', temporary, productName, '-x', `${productName}/electron.exe`], { cwd: staging, stdio: 'inherit' })
  execFileSync('/usr/bin/unzip', ['-tq', temporary], { stdio: 'inherit' })
  const sha256 = await digest(temporary)
  await writeFile(join(staging, `${archive}.sha256`), `${sha256}  ${archive}\n`)
  await writeFile(join(staging, 'INSTALL.zh-CN.md'), `# Fig Desktop ${version} Windows 试点\n\nWindows 11 x64 · 未签名便携 ZIP · DSH ${dsh.version}\n\n1. 用 PowerShell 的 \`Get-FileHash -Algorithm SHA256\` 核对 ZIP 摘要。\n2. 将 ZIP 完整解压到当前用户可写的文件夹，再打开 \`${executable}\`。保留同目录的 \`resources\` 和其他运行文件。\n3. 首启保持联网。Fig 会在用户缓存里按需下载和校验 Node，并按锁文件安装 DSH。无需预装 Node 或使用管理员权限。\n4. 换装前退出 Fig，再解压新版。遇到组织策略拦截时，记录提示并按组织的测试流程处理。\n`)
  await writeFile(join(staging, 'build.json'), JSON.stringify({ version, architecture: 'x64', platform: 'win32', dsh, electron, goVersion, archive, sha256, iconSizes: windowsIconSizes }, null, 2) + '\n')
  await rename(temporary, join(staging, archive))
  console.log(join(staging, archive))
} catch (error) {
  await rm(staging, { recursive: true, force: true })
  throw error
} finally {
  await rm(dist, { recursive: true, force: true })
}
