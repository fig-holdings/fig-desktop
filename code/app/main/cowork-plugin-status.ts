import { release } from 'node:os'
import { join } from 'node:path'
import { readJsonFile } from '../../harness/shared/atomic-json.ts'
import { sanitizeLog } from '../../harness/shared/log'
import type { ExternalPluginState, ProfileState } from '../../harness/shared/profile-contract.ts'
import { coworkGroup, packageName as registryName, versionText } from './profile'
import { readWebProfile } from './web-profile'

const packageSummary = (item: ExternalPluginState) => ({ name: item.name, version: item.version, sha256: item.sha256 })
const safeDetail = (detail: string) => sanitizeLog(detail)
  .replace(/(?:file:\/\/)?\/(?:Users|home|private|var|tmp|Volumes|opt|usr)\/[^\n]*?(?= \/ |[）)]|$)/g, '~')
  .slice(0, 300)

export async function coworkPluginStatus(home: string, profile: ProfileState, appVersion: string, dshVersion: string,
  updates: Readonly<Record<string, string>>, figPackages: ReadonlySet<string>, sequence = 1, inactive: readonly string[] = [], osVersion = release()) {
  const failed = (name: string | undefined) => Boolean(name && inactive.some(entry => entry === name || entry.startsWith(name + '/')))
  const states = profile.plugins.filter(item => item.source === 'package' && item.group === coworkGroup)
    .map(item => item.status === 'ready' && failed(item.name) ? { ...item, status: 'failed' as const, failure: 'load_failed' as const,
      reason: '插件未能在 DSH 中启动 / The plugin did not activate in DSH' } : item)
  const base = states.find(item => !item.plugin)
  const baseReady = base?.status === 'ready'
  const business = states.filter(item => item.plugin).map(item => {
    const status = baseReady && item.status === 'ready' ? 'ready' : 'unavailable'
    const off = !baseReady ? 'requires' : item.unavailable?.off ?? (status === 'ready' ? undefined : item.failure === 'requires_unmet' ? 'requires' : 'load_failed')
    // The package that stopped it: itself when it failed, what it requires when that is unavailable (the base layer
    // when the group is stopped).
    const culprit = off === 'load_failed' ? item.name : off === 'requires' ? (!baseReady ? base?.name : item.requires) : undefined
    return { plugin: item.plugin, status, off, ...culprit ? { culprit } : {},
      packages: item.name ? [packageSummary(item)] : [] }
  })
  const web = await readWebProfile(home)
  const selected = new Set(web?.bundles)
  const blocked = new Set(profile.blockedMarketPlugins)
  const market = await Promise.all(Object.entries(web?.dependencies ?? {}).filter(([name, spec]) =>
    registryName.test(name) && !figPackages.has(name) && !name.startsWith('@fig-cowork/') &&
    (blocked.has(name) || !name.startsWith('@deepseek-ai/') && typeof spec === 'string' && /^[\w.*^~<>= |+-]+$/.test(spec))
  ).map(async ([name]) => {
    const manifest = await readJsonFile(join(home, 'profiles', 'web', 'node_modules', name, 'package.json'))
    const version = manifest?.name === name && typeof manifest.version === 'string' && versionText.test(manifest.version) ? manifest.version : undefined
    // The contract requires a version; a market package whose manifest cannot be read reports it as unknown.
    return { name, version: version ?? 'unknown', source: 'market', required: false, status: failed(name) ? 'failed' : selected.has(name) ? 'ready' : 'off' }
  }))
  return {
    schema: 1, profile: profile.id, dshGeneration: profile.dshGeneration, sequence, reportedAt: Date.now(),
    app: { version: appVersion, platform: process.platform, arch: process.arch, os: osVersion }, dsh: { version: dshVersion },
    figUpdates: Object.entries(updates).map(([name, version]) => ({ name, version })),
    groups: [{ group: coworkGroup, status: baseReady ? 'ready' : 'stopped',
      // Contract v1 M03DeviceStatusReport: the base layer is ready or failed; the group is ready or stopped.
      base: { status: baseReady ? 'ready' : 'failed', culprit: baseReady ? null : base?.name, packages: base ? [packageSummary(base)] : [] }, business }],
    plugins: [...states.filter(item => item.name && item.version).map(item => ({
      ...packageSummary(item), group: item.group, layer: item.plugin ? 'business' : 'base', plugin: item.plugin,
      source: item.source, keyId: item.keyId, required: item.required, status: item.status,
      ...item.failure ? { reason: { code: item.failure, ...item.reason ? { detail: safeDetail(item.reason) } : {} } } : {}
    })), ...market]
  }
}

export type CoworkPluginStatus = Awaited<ReturnType<typeof coworkPluginStatus>>
