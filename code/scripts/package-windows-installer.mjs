import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fileSha256 as sha256, verifyWindowsX64 } from './lib/handoff.mjs'

const code = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { name, productName, version } = JSON.parse(await readFile(join(code, 'package.json'), 'utf8'))
const [input, destination] = process.argv.slice(2)
if (!input || !destination || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error('Run npm run package:windows:installer -- <portable ZIP> <new output directory>')
}


const zip = resolve(input)
const zipHash = await sha256(zip)
if ((await readFile(`${zip}.sha256`, 'utf8')).trim() !== `${zipHash}  ${basename(zip)}`) {
  throw new Error('Portable ZIP SHA-256 verification failed')
}

const zipEntries = execFileSync('unzip', ['-Z', '-1', zip], { encoding: 'utf8' }).trimEnd().split('\n')
const entryKeys = new Set()
for (const entry of zipEntries) {
  const parts = entry.replace(/\/$/, '').split('/')
  if (parts[0] !== productName || parts.some(part =>
    !part || /[<>:"\\|?*\x00-\x1f$]/.test(part) || /[. ]$/.test(part) ||
    /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)
  )) throw new Error(`Invalid Windows ZIP entry: ${entry}`)
  const key = parts.join('/').toLowerCase()
  if (entryKeys.has(key)) throw new Error(`Duplicate Windows ZIP entry: ${entry}`)
  entryKeys.add(key)
}
const zipSummary = execFileSync('unzip', ['-Z', '-l', zip], { encoding: 'utf8' })
if (/^l\S{9}\s/m.test(zipSummary)) throw new Error('The portable ZIP contains a symbolic link')

const output = resolve(destination)
const staging = await mkdtemp(join(dirname(output), '.windows-installer-'))
try {
  const payload = join(staging, productName)
  const installer = join(staging, 'installer')
  execFileSync('unzip', ['-q', zip, '-d', staging], { stdio: 'inherit' })
  await mkdir(installer)

  const app = JSON.parse(await readFile(join(payload, 'resources/app/package.json'), 'utf8'))
  if (app.name !== name || app.version !== version) throw new Error('Portable app identity or version mismatch')

  const executable = `${productName}.exe`
  await verifyWindowsX64(join(payload, executable))

  const removal = []
  const emptyDirectories = []
  async function addRemoval(directory = '') {
    const entries = await readdir(join(payload, directory), { withFileTypes: true })
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name, 'en'))) {
      const path = directory ? `${directory}\\${entry.name}` : entry.name
      if (entry.isDirectory()) {
        await addRemoval(path.replaceAll('\\', '/'))
        emptyDirectories.push(`  RMDir "$INSTDIR\\${path}"`)
      } else if (entry.isFile() && path !== executable) {
        removal.push(`  !insertmacro RemoveInstalledFile "$INSTDIR\\${path}"`)
      } else if (!entry.isFile()) {
        throw new Error(`Unsupported payload entry: ${path}`)
      }
    }
  }
  await addRemoval()
  const removalFile = join(staging, 'remove-payload.nsh')
  await writeFile(removalFile, [...removal, '  IfErrors uninstallFailed', ...emptyDirectories].join('\n') + '\n')

  const filename = `Fig-Desktop-${version}-win-x64-Setup.exe`
  const setup = join(installer, filename)
  execFileSync(process.env.MAKENSIS || 'makensis', [
    '-WX', '-V2', `-DFIG_VERSION=${version}`, `-DFIG_PAYLOAD_DIR=${payload}`,
    `-DFIG_OUTPUT=${setup}`, `-DFIG_REMOVE_PAYLOAD=${removalFile}`,
    `-DFIG_ICON=${join(payload, 'resources/fig-desktop.ico')}`, join(code, 'scripts/windows-installer/pilot.nsi')
  ], { stdio: 'inherit' })

  await writeFile(join(installer, `${filename}.sha256`), `${await sha256(setup)}  ${filename}\n`)
  await writeFile(join(installer, 'INSTALL.zh-CN.md'), `# Fig Desktop ${version} Windows 试点安装包

Windows 11 x64 · 当前用户安装 · 未签名

1. 在安装包所在目录打开 PowerShell，运行 \`Get-FileHash -Algorithm SHA256 -LiteralPath '.\\${filename}'\`，与随附的 SHA-256 文件核对。
2. 退出已打开的 Fig，再双击 \`${filename}\`。安装到 \`%LOCALAPPDATA%\\Programs\\Fig Desktop\`，无需管理员权限。若系统或组织策略阻止运行，请记录提示并按测试环境的流程处理。
3. 从开始菜单打开「Fig Desktop」。首启保持联网，Fig 会按需下载并校验 Node，再安装 DSH。安装包携带的应用与已验证的 ${version} 便携版一致。用独立测试用的 Windows 用户验收首启。
4. 卸载时先退出 Fig，再到「设置 → 应用 → 已安装的应用」找到「Fig Desktop」并卸载。卸载保留 Fig 数据和下载缓存。试点安装器重装前需卸载已有安装。
`)

  // Reserve a new destination so an existing handoff cannot be replaced.
  await mkdir(output)
  try {
    for (const entry of await readdir(installer)) await rename(join(installer, entry), join(output, entry))
  } catch (error) {
    await rm(output, { force: true, recursive: true })
    throw error
  }
  console.log(join(output, filename))
} finally {
  await rm(staging, { force: true, recursive: true })
}
