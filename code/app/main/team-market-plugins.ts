import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readJsonFile, writeRecord } from '../../harness/shared/atomic-json.ts'
import type { ExternalPluginState } from '../../harness/shared/profile-contract.ts'
import { updateSelectedBundles } from './web-profile'
import { packageName as bundleName } from './profile'


interface PausedBundle { name: string, spec: string }
interface PauseRecord { order: string[], paused: PausedBundle[] }

/** Keep the DSH-shipped bundles, Fig bundles and the external bundles admitted by Fig's loader. */
export async function teamBundleAllowlist(dshEntry: string, figBundles: readonly string[], plugins: readonly ExternalPluginState[]) {
  const dsh = JSON.parse(await readFile(join(dirname(dshEntry), '..', 'package.json'), 'utf8'))
  const shipped = Object.entries(dsh.dependencies ?? {}).flatMap(([name, spec]) =>
    name.startsWith('@deepseek-ai/') && typeof spec === 'string' ? [[name, spec] as const] : [])
  const admitted = new Set([...figBundles, ...plugins.flatMap(plugin => plugin.name && plugin.status === 'ready' ? [plugin.name] : [])])
  return { admitted, shipped: new Map(shipped) }
}

function readPaused(raw: any): PauseRecord {
  return {
    order: Array.isArray(raw?.order) ? raw.order.filter((name: unknown) => typeof name === 'string' && bundleName.test(name)) : [],
    paused: Array.isArray(raw?.paused) ? raw.paused.filter((entry: any) => typeof entry?.name === 'string' &&
      bundleName.test(entry.name) && typeof entry.spec === 'string') : []
  }
}

/** Restore only the package the user selected, keeping the order of the bundles that are still selected. */
function restoreOrder(selected: unknown[], order: string[], restore: string[]): unknown[] {
  const next = [...selected]
  const restored = new Set(restore)
  for (let i = 0; i < order.length; i++) {
    const name = order[i]
    if (!restored.has(name) || next.includes(name)) continue
    const after = order.slice(i + 1).find(item => next.includes(item))
    next.splice(after ? next.indexOf(after) : next.length, 0, name)
    restored.delete(name)
  }
  return [...next, ...restored]
}

/** Stage the pause record before deselecting, so an interrupted launch can still restore it. */
export async function applyTeamMarketPolicy(home: string, allow: boolean, admitted: ReadonlySet<string>, shipped: ReadonlyMap<string, string>) {
  const path = join(home, 'fig', 'paused-market-plugins.json')
  const record = readPaused(await readJsonFile(path))
  const result = { blocked: [] as string[], trusted: [...admitted] }
  await updateSelectedBundles(home, (selected, dependencies) => {
    const trusted = new Set(admitted)
    for (const [name, spec] of shipped)
      if (!Object.hasOwn(dependencies, name) || dependencies[name] === spec) trusted.add(name)
    result.trusted = [...trusted]
    const retained = record.paused.filter(entry => !trusted.has(entry.name) && dependencies[entry.name] === entry.spec)
    if (allow) {
      const restore = retained.map(entry => entry.name).filter(name => !selected.includes(name))
      return { next: restoreOrder(selected, record.order, restore), changed: restore }
    }
    const blocked = selected.filter((name): name is string => typeof name === 'string' && bundleName.test(name) && !trusted.has(name))
    const pausing = blocked.flatMap(name => typeof dependencies[name] === 'string' ? [{ name, spec: dependencies[name] }] : [])
    result.blocked = Object.keys(dependencies).filter(name => bundleName.test(name) && !trusted.has(name))
    return { next: selected.filter(name => !blocked.includes(name as string)), changed: blocked,
      beforeWrite: pausing.length ? () => writeRecord(path, {
        order: [...new Set([...record.order, ...selected.filter((name): name is string => typeof name === 'string')])],
        paused: [...retained.filter(entry => !pausing.some(item => item.name === entry.name)), ...pausing]
      }) : undefined }
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (allow) await rm(path, { force: true })
  return result
}
