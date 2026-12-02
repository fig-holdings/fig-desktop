import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lockedRelease, readRuntimeLock } from '../harness/shared/dsh-runtime.js'
import { helperApps } from './macos-bundle.mjs'
import { licenseDirectory } from './third-party-licenses.mjs'
import { fileSha256 } from './lib/handoff.mjs'

const code = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = resolve(code, '..')
const { version } = JSON.parse(await readFile(join(code, 'package.json'), 'utf8'))
const architecture = process.arch
if (process.platform !== 'darwin' || (architecture !== 'arm64' && architecture !== 'x64') || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error('An invite DMG requires Apple Silicon or Intel macOS and a numeric x.y.z version')
}
const machArchitecture = architecture === 'x64' ? 'x86_64' : 'arm64'
const machineName = architecture === 'x64' ? 'Intel Mac（x64）' : 'Apple Silicon'
const npm = process.env.npm_execpath
if (!npm) throw new Error('Run this script with npm run package:mac:invite')

const output = join(root, 'work/invite-packages')
await mkdir(output, { recursive: true })
const staging = await mkdtemp(join(output, `${version}-${architecture}-`))
const filename = `Fig-Desktop-${version}-mac-${architecture}-invite.dmg`
try {
  const image = join(staging, 'image')
  const app = join(image, 'Fig Desktop.app')
  const env = { ...process.env, FIG_INVITE_BUILD: '1', FIG_DEV_RUNTIME_DIR: join(staging, 'runtime') }
  for (const name of ['FIG_VERIFICATION_BUILD', 'FIG_DSH_CANDIDATE', 'FIG_DSH_CANDIDATE_LOCK']) delete env[name]
  const run = (command, args) => execFileSync(command, args, { cwd: code, env, stdio: 'inherit' })
  run(process.execPath, [npm, 'run', 'build'])
  run(process.execPath, ['scripts/package-mac.mjs', '--invite', `--staging=${image}`])

  const helpers = await helperApps(app, 'Fig Desktop')
  const executables = [join(app, 'Contents/MacOS/Fig Desktop'),
    join(app, 'Contents/Frameworks/Electron Framework.framework/Electron Framework'),
    ...helpers.map(helper => join(helper.path, 'Contents/MacOS', helper.name))]
  for (const executable of executables) {
    const arches = execFileSync('/usr/bin/lipo', ['-archs', executable], { encoding: 'utf8' }).trim()
    if (arches !== machArchitecture) throw new Error(`Expected ${machArchitecture} for ${executable}, found ${arches}`)
  }
  const { keys } = JSON.parse(await readFile(join(code, 'harness/plugin-update-keys.json'), 'utf8'))
  const payload = join(app, 'Contents/Resources/app')
  const main = await readFile(join(payload, 'main/index.js'), 'utf8')
  if (keys.some(key => key.id && main.includes(key.id))) throw new Error('Invite App contains a development plugin update key')
  const { manifest, lock } = await readRuntimeLock(join(code, 'dsh-runtime'))
  const dsh = lockedRelease(manifest, lock)
  const inventory = JSON.parse(await readFile(join(payload, licenseDirectory, 'manifest.json'), 'utf8'))
  if (inventory.platform !== `darwin-${architecture}`) throw new Error('Invite license inventory has the wrong architecture')
  const licensed = new Set(inventory.entries.filter(entry => entry.category === 'dsh' && entry.dshVersion === dsh.version)
    .map(entry => entry.location))
  for (const [location, entry] of Object.entries(lock.packages)) {
    if (entry.os?.includes('darwin') && entry.cpu?.length === 1 && licensed.has(location) !== (entry.cpu[0] === architecture)) {
      throw new Error(`Invite license inventory does not match the ${architecture} lockfile packages: ${location}`)
    }
  }

  await symlink('/Applications', join(image, 'Applications'))
  const incomplete = join(staging, 'image.incomplete.dmg')
  run('/usr/bin/hdiutil', ['create', '-srcfolder', image, '-volname', 'Fig Desktop', '-fs', 'HFS+', '-format', 'UDZO', incomplete])
  run('/usr/bin/hdiutil', ['verify', incomplete])
  const sha256 = await fileSha256(incomplete)
  await writeFile(join(staging, `${filename}.sha256`), `${sha256}  ${filename}\n`)
  await writeFile(join(staging, 'INSTALL.zh-CN.md'), `# Fig Desktop ${version} 受邀安装\n\n${machineName} · macOS 15 或更新版本 · DSH ${dsh.version}\n\n1. 核对收到的 DMG 文件 SHA-256 与随包摘要一致。\n2. 打开 DMG，将 Fig Desktop 拖到「应用程序」，从「应用程序」打开。\n3. 首次打开如被系统拦截，前往「系统设置 → 隐私与安全性」，为本次已核对的 Fig Desktop 点按「仍要打开」。\n4. 首次启动保持联网，让 Fig 准备 Node 和 DSH。换装新版前先退出 Fig，再手动替换应用。\n`)
  await writeFile(join(staging, 'build.json'), JSON.stringify({ version, architecture, dsh, filename, sha256 }, null, 2) + '\n')
  await rename(incomplete, join(staging, filename))
  console.log(join(staging, filename))
} catch (error) {
  await rm(staging, { recursive: true, force: true })
  throw error
} finally {
  for (const temporary of ['image', 'runtime']) await rm(join(staging, temporary), { recursive: true, force: true })
}
