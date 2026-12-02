import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

const asset = file => fileURLToPath(new URL('../../assets/brand/' + file, import.meta.url))
export const windowsIconSizes = [16, 24, 32, 48, 64, 128, 256]

/** Build a multi-resolution icon from Fig's brand artwork; sips writes each size to a scratch folder removed after. */
export async function buildWindowsIcon() {
  const icon = new Data.IconFile()
  const scratch = await mkdtemp(join(tmpdir(), 'fig-windows-icon-'))
  try {
    for (const size of windowsIconSizes) {
      const frame = join(scratch, `${size}.ico`)
      execFileSync('/usr/bin/sips', ['-s', 'format', 'ico', '-z', String(size), String(size),
        asset(size <= 32 ? 'icon-small.png' : 'app-icon.png'), '--out', frame])
      const [image] = Data.IconFile.from(await readFile(frame)).icons
      assert.ok(image)
      assert.equal(image.width || 256, size)
      assert.equal(image?.height || 256, size)
      icon.icons.push(image)
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
  return Buffer.from(icon.generate())
}

/** Only replace icon resources. The pilot remains deliberately unsigned after rewriting stock Electron. */
export async function writeWindowsBrand(source, destination, ico) {
  const exe = NtExecutable.from(await readFile(source), { ignoreCert: true })
  const resources = NtExecutableResource.from(exe)
  const groups = Resource.IconGroupEntry.fromEntries(resources.entries)
  if (!groups.length) throw new Error('No Electron icon group found')
  const icons = Data.IconFile.from(ico).icons.map(frame => frame.data)
  for (const { id, lang } of groups) Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, lang, icons)
  resources.outputResource(exe)
  const branded = Buffer.from(exe.generate())
  const readback = NtExecutableResource.from(NtExecutable.from(branded))
  const replaced = Resource.IconGroupEntry.fromEntries(readback.entries)
  assert.deepEqual(replaced.map(({id, lang}) => [id, lang]), groups.map(({id, lang}) => [id, lang]))
  for (const group of replaced) {
    assert.deepEqual(group.icons.map(item => item.width || 256), windowsIconSizes)
    for (const [index, item] of group.icons.entries()) {
      const entry = readback.entries.find(resource => resource.type === 3 && resource.id === item.iconID && resource.lang === group.lang)
      const icon = icons[index]
      assert.ok(entry)
      assert.deepEqual(Buffer.from(entry.bin), Buffer.from(icon.isRaw() ? icon.bin : icon.generate()))
    }
  }
  await writeFile(destination, branded)
}
