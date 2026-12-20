import { join } from 'node:path'
import { writeRecord } from '../../harness/shared/atomic-json.ts'
import { publicProfile, type ProfileState } from '../../harness/shared/profile-contract.ts'
import type { WorkbenchProviderEntry } from './external-plugins'

// Fig's plugin packages take their settings as plugin config, not environment variables
// (DSH hands each package its own plugin config). At each start main writes a patch layer of config rows for the Web
// profile, one per package that needs settings, under the DSH home. A row `{ id, config }` replaces that entry's
// config. Being rewritten at every start, an edit to this file lasts only until Fig starts DSH again.


/** The DSH preview notice version Fig acknowledges (deploy/launch.mjs keeps the cloud's own copy; tests/deploy-launch.test.mjs holds both to the pinned release). */
export const dshWelcomeNoticeVersion = '2026-09-28.1'
export interface PluginSettings {
  /** Where Fig starts DSH; parent AGENTS.md rules are read from here down to the project's Git root. */
  startupDirectory: string
  /** The data folder before the last move, while it can still be restored. */
  previousDshHome?: string
  /** The extra skill folder. */
  skillDirectory?: string
  /** A team Profile's folders as its settings page shows them (team-directories.ts). */
  teamDirectories?: import('./team-directories').TeamDirectoryState
  defaultWorkspaceFollows?: boolean
  /** How the shell-bridge starts this app in capture mode for the `preview` tool. */
  previewRenderer?: { executable: string, args: string[] }
  /** This Profile (profile.ts): fig-skin applies its shell look, shell-bridge lends its public facts. */
  profile?: ProfileState
  workbenchProvider?: WorkbenchProviderEntry
}

type Row = { id: string, config: Record<string, unknown> } | { id: string, disabled: true }

const defined = (value: Record<string, unknown>) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))

/** The Web profile's rows. */
export function webConfigRows(settings: PluginSettings): Row[] {
  return [
    { id: 'fig-skin', config: defined({ startupDirectory: settings.startupDirectory, previousDshHome: settings.previousDshHome, skillDirectory: settings.skillDirectory, profile: settings.profile,
      teamDirectories: settings.teamDirectories, defaultWorkspaceFollows: settings.defaultWorkspaceFollows }) },
    { id: 'fig-rule-sources', config: { startupDirectory: settings.startupDirectory } },
    { id: 'fig-instructions', config: { startupDirectory: settings.startupDirectory } },
    { id: 'fig-skills', config: defined({ directory: settings.skillDirectory }) },
    { id: 'fig-shell-bridge', config: defined({ renderer: settings.previewRenderer, profile: publicProfile(settings.profile), coworkOrigin: settings.profile?.coworkOrigin, teamModels: settings.profile?.teamModels }) },
    { id: 'fig-development-workbench', config: defined({ githubSource: settings.profile?.edition === 'team' ? 'mixed' : 'local', workbenchProvider: settings.workbenchProvider,
      nativeCoworkConfirmation: settings.profile?.managedCowork }) },
    ...settings.profile?.edition === 'team' ? [
      // session-log-deepseek uploads session logs to DeepSeek (on by default): an organization's sessions do not go
      // there, as the cloud turns it off too (cloud.patch.yml; Fig Cowork NOTICE 2026-12-13, #45).
      ...['deepseek-account', 'llm-deepseek-account', 'ui-settings-account', 'ui-account-notifications', 'session-log-deepseek'].map(id => ({ id, disabled: true as const })),
      { id: 'web', config: { searchProvider: 'fig-follow-model' } },
      { id: 'fig-web-search', config: { team: true, organizationProviders: settings.profile.teamModels?.organizationProviders ?? [] } },
      ...settings.profile.teamModels?.defaultModel ? [{ id: 'agent-default-model', config: { ...settings.profile.teamModels.defaultModel } }] : []
    ] : [],
    // DSH's preview notice (「预览版说明」, dsh-client-ui-settings-models WelcomeNotice) shows until ui-settings-general holds
    // this exact version; Fig starts with it acknowledged, as the cloud does (deploy/launch.mjs). DSH 0.3 closes an open
    // Settings when an onboarding step appears, so the notice is not shadowed in the page any more.
    { id: 'ui-settings-general', config: { welcomeNoticeVersion: dshWelcomeNoticeVersion } },
    // DSH 0.3's 远程连接 (dsh-client-remote-connection, a dsh-web-app row) signs other devices in to this DSH. Fig's DSH
    // listens on 127.0.0.1 only, so the panel can do nothing here, yet it shows a link carrying the launch token; and its
    // name sits next to Fig's own 设备. Off on the desktop (user 2026-12-15); DSH's own Desktop window omits it too.
    { id: 'remote-connection', disabled: true as const },
    // The Profile turns DSH's plugin browse/create rows off by switching off the package that adds them
    // (dsh-client-ui-entry-customization, inserted by dsh-web-app); fig-skin then fills the More menus itself.
    ...settings.profile?.shell.pluginMenuActions === false ? [{ id: 'entry-customization', disabled: true as const }] : []
  ]
}

/** Writes the Web profile's layer under `<dshHome>/fig/launch/` and returns it, to load after the packages.
 * `switchedOff`: insert ids of bundles the user switched off on the Plugins page; their rows are left out, since a
 * row naming an absent entry makes DSH warn. */
export async function writePluginConfig(dshHome: string, settings: PluginSettings, switchedOff: ReadonlySet<string> = new Set()): Promise<string> {
  const web = join(dshHome, 'fig', 'launch', 'web.patch.yml')
  // JSON is YAML; DSH reads the layer as a patch list.
  await writeRecord(web, webConfigRows(settings).filter(row => !switchedOff.has(row.id)))
  return web
}
