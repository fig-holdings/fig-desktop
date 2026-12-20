import { readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { settingsService } from './settings.js'
import { dshHome } from '../shared/dsh-plugin.js'
import { pageRoute, registerPageRoute } from '../shared/http.js'
import { overlapOf } from './plugin-overlaps.js'
import { readJsonFile, writeRecord } from '../shared/atomic-json.ts'
import { productIcon, profileShellDefaults } from '../shared/profile-contract.ts'
import { uiText } from '../shared/ui-text.ts'
import { coworkSessionHeader, teamModels } from '../shared/team-models.ts'

// Fig Desktop's skin, Host half: the folders and runtime facts its Runtime settings section shows, and which
// installed plugins duplicate a Fig feature. Config, written by Fig's main process at each start:
// - `startupDirectory`: where Fig started DSH (default: DSH's working directory);
// - `previousDshHome`: the data folder before the last move, while it can still be restored;
// - `skillDirectory`: the extra skill folder, when one is set;
// - `teamDirectories`: in the team edition, whether its startup and skill folders are the personal ones (team-directories.ts);
// - `defaultWorkspaceFollows`: DSH's default Workspace follows the startup folder (none chosen apart from it);
// - `profile`: this Profile (app/main/profile.ts, shared/profile-contract.ts): edition, shell look, external plugins.
//   The page gets it as the `figProfile` service (client-profile.js). Without one, a personal Profile with the default look.

export const name = 'fig-skin'
const prefix = '/fig-skin'
const absolute = value => typeof value === 'string' && isAbsolute(value) ? value : undefined
/** A team Profile's folder state from main (app/main/team-directories.ts): three booleans, or none in the personal edition. */
export const teamDirectoryState = value => value && typeof value === 'object'
  ? { startupInherited: value.startupInherited === true, skillsInherited: value.skillsInherited === true, overlap: value.overlap === true } : undefined

/** The Profile the page sees; a personal one with the default look when main gave none. A Profile from elsewhere (the
 * cloud launch layer, a product's patch) may leave out the look, plugins and generation: the defaults fill them. */
export function profileState(profile) {
  const defaults = { dshGeneration: 0, shell: profileShellDefaults(), plugins: [] }
  return profile && typeof profile === 'object' && typeof profile.id === 'string' ? { ...defaults, ...profile }
    : { id: 'personal', edition: 'personal', ...defaults }
}

/** The user's own sidebar pin choices in this Profile, over its defaults: panel id → shown. */
export function panelPins(home) {
  const path = join(home, 'fig', 'panel-pins.json')
  const valid = value => value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every(item => typeof item === 'boolean')
  const current = async () => { const value = (await readJsonFile(path))?.pinned; return valid(value) ? value : {} }
  // Writes run one at a time, each reading the last one's result: two quick clicks must both be kept.
  let queue = Promise.resolve()
  return {
    read: async () => { await queue; return current() },
    write(id, pinned) {
      if (typeof id !== 'string' || !id || id.length > 200 || typeof pinned !== 'boolean') return Promise.reject(new Error('Invalid pin'))
      const operation = queue.then(async () => {
        await writeRecord(path, { pinned: { ...await current(), [id]: pinned } })
        return true
      })
      queue = operation.then(() => {}, () => {})
      return operation
    }
  }
}

/**
 * Claims DSH's first-use Workspace before its page does. On an empty installation DSH's page asks the Workspace
 * controller to initialize the default Workspace, which creates `<Documents>/deepseek-harness/default-workspace`
 * outside the folder the user chose. The registry's own `initializeDefault` takes the directory from its caller and
 * answers every later call with the Workspace it already has, so calling it first with the startup directory keeps the
 * default there: the default Workspace is the startup directory (user 2026-12-14; main keeps them aligned at each
 * start; one set up before then, `<startup>/default-workspace`, stays listed). An installation that already has a
 * Workspace or a Session is not eligible and nothing happens.
 * @param {{ initializeDefault?: (resolve: () => Promise<string>) => Promise<unknown> } | undefined} registry
 * @param {string | undefined} startup the startup directory Fig's main process chose; without one nothing is claimed
 * @param {{ warn?: (line: string) => void }} [logger]
 */
export async function claimDefaultWorkspace(registry, startup, logger) {
  if (!startup || typeof registry?.initializeDefault !== 'function') return undefined
  try {
    return await registry.initializeDefault(async () => startup)
  } catch (error) {
    logger?.warn?.('fig-skin: the default workspace could not be set to the startup directory: ' + (error instanceof Error ? error.message : String(error)))
    return undefined
  }
}

/**
 * index.html with DSH's static `<title>DeepSeek Harness</title>` replaced by the Profile's product name, so the browser tab
 * reads it from the first paint, before the page script runs (Fig Cowork NOTICE 2026-12-03, QA21). The language is the
 * interface language the Host knows (ui-text.ts), the other one when that is missing; client-cloud.js then follows the
 * page's own language. Unchanged without a product name or when DSH changes its markup.
 * @param {string} html @param {{ zh?: string, en?: string } | undefined} productTitle
 */
export function indexTitle(html, productTitle) {
  const zh = productTitle?.zh?.trim(), en = productTitle?.en?.trim()
  const name = uiText(zh || en || '', en || zh || '')
  if (!name) return html
  const escaped = name.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
  return html.replace('<title>DeepSeek Harness</title>', () => `<title>${escaped}</title>`)
}

// DSH 0.3.0-rc.2's icon links in index.html (dsh-web-frontend/dist). Local adaptation: recheck on a DSH upgrade
// (tests/cloud-page.test.mjs reads the pinned release's file).
const dshIcons = {
  dark: '<link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />',
  light: '<link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />',
  touch: '<link rel="apple-touch-icon" href="./apple-touch-icon.png" />'
}

/**
 * index.html with DSH's tab icons replaced by the Profile's product icon (Fig Cowork NOTICE 2026-12-07): the light and
 * dark icons by `svg` and `svgDark` (each falling back to the other, then to `png`), the apple-touch-icon by `png`.
 * A part the Profile does not give, or markup DSH has changed, stays DSH's.
 * @param {string} html @param {import('../shared/profile-contract.ts').ProductIcon | undefined} icon
 */
export function indexIcon(html, icon) {
  const valid = productIcon(icon)
  if (!valid) return html
  const link = (uri, media) => `<link rel="icon" type="${uri.startsWith('data:image/png') ? 'image/png' : 'image/svg+xml'}" href="${uri}" media="${media}" />`
  const light = valid.svg ?? valid.svgDark ?? valid.png, dark = valid.svgDark ?? valid.svg ?? valid.png
  let next = html
  if (light) next = next.replace(dshIcons.light, () => link(light, '(prefers-color-scheme: light)'))
  if (dark) next = next.replace(dshIcons.dark, () => link(dark, '(prefers-color-scheme: dark)'))
  if (valid.png) next = next.replace(dshIcons.touch, () => `<link rel="apple-touch-icon" href="${valid.png}" />`)
  return next
}

/** The model routes the product names in the cloud: its organization routes and `cloudProviders` (Cowork's wrapper). */
export function cloudModelRoutes(value) {
  const settings = teamModels(value)
  return new Set([...settings.organizationProviders, ...settings.cloudProviders ?? []])
}

/**
 * Cowork routes written as llm-pi-ai rows in the cloud (`profile.teamModels`): pi-ai's session id goes on each of their
 * calls, whatever the protocol (#346). provider-cowork's own adapters (desktop, and the cloud since 2026-12-13 when its
 * row has `baseUrl`) add it themselves.
 * @param {any} ctx @param {any} profile
 */
export function cloudSessionHeaders(ctx, profile) {
  if (profile?.host !== 'cloud') return
  const routes = cloudModelRoutes(profile.teamModels)
  if (routes.size) ctx.on('llm-pi-ai/request-headers', (request, headers, next) => {
    if (routes.has(request?.provider)) coworkSessionHeader(request, headers)
    return next()
  })
}

/** @param {any} ctx @param {{ startupDirectory?: string, previousDshHome?: string, skillDirectory?: string, profile?: any, teamDirectories?: any, defaultWorkspaceFollows?: boolean }} [config] */
export function apply(ctx, config = {}) {
  const home = dshHome()
  const services = {
    home,
    profile: profileState(config?.profile),
    pins: panelPins(home),
    settings: settingsService({ home, startup: absolute(config?.startupDirectory) ?? process.cwd(),
      previousHome: absolute(config?.previousDshHome), skillDirectory: absolute(config?.skillDirectory), teamDirectories: teamDirectoryState(config?.teamDirectories),
      defaultWorkspaceFollows: config?.defaultWorkspaceFollows !== false })
  }
  // Only a start by Fig's main process names the startup directory; DSH's working directory is not used for this.
  const startup = absolute(config?.startupDirectory)
  if (startup) ctx.inject(['workspaceRegistry'], scope => { void claimDefaultWorkspace(scope.workspaceRegistry, startup, ctx.logger) })
  registerPageRoute(ctx, prefix, 'fig-skin: route', (connection, req, res) => route(connection, req, res, services))
  const { productTitle, productIcon: icon } = services.profile
  // The cloud page only, as client-cloud.js retitles it there.
  if ((productTitle || icon) && services.profile.host === 'cloud') {
    ctx.inject(['webServer'], scope => { scope.effect(() => scope.webServer.tapIndex(html => indexIcon(indexTitle(html, productTitle), icon))) })
  }
  cloudSessionHeaders(ctx, services.profile)
  // The Profile for server-side packages that the product's config does not reach in the cloud (fig-web-search).
  ctx.provide('figProfileState', Object.freeze(services.profile))
}

/** POST /fig-skin/<endpoint> for the page plugin. */
export const route = pageRoute({
  prefix,
  endpoints: {
    'settings/info': (_payload, { settings }) => settings.info(),
    'settings/open': (payload, { settings }) => settings.open(payload?.directory).then(() => true),
    'plugins/overlaps': (_payload, { home }) => installedOverlaps(home),
    'profile/state': (_payload, { profile }) => profile,
    'process/default-state': async (_payload, { home }) => ({ applied: (await readJsonFile(join(home, 'fig', 'process-default.json')))?.applied === true }),
    'process/default-applied': async (_payload, { home }) => { await writeRecord(join(home, 'fig', 'process-default.json'), { applied: true }); return true },
    'profile/pins': (_payload, { pins }) => pins.read(),
    'profile/pin': (payload, { pins }) => pins.write(payload?.id, payload?.pinned)
  },
  failure: (_error, endpoint) => ({ code: endpoint.split('/')[0].toUpperCase() })
})

/** Installed plugins of the Web profile that duplicate a Fig feature (plugin-overlaps.js), for the Plugins page. */
export async function installedOverlaps(home) {
  const manifest = await readFile(join(home, 'profiles/web/package.json'), 'utf8').then(JSON.parse, () => ({}))
  const selected = new Set(Array.isArray(manifest?.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : [])
  // An experimental plugin turned on is a bundle only, so both lists are read.
  const names = new Set([...Object.keys(manifest?.dependencies ?? {}), ...selected])
  return { plugins: [...names].flatMap(name => {
    const overlap = overlapOf(name)
    return overlap ? [{ name, feature: overlap.feature, partial: overlap.partial === true, on: selected.has(name) }] : []
  }) }
}

