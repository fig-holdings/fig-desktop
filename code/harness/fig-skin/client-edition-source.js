// The `figEditionSource` page service: where the team edition's account menu and model policy read the signed-in
// Cowork identity, and where its account actions go. fig-skin reads it; it does not care who provides it:
// - Fig Desktop: shell-bridge, over the Electron bridge `__FIG_EDITION__` (shell-bridge/client-edition-source.js), with every action;
// - the cloud workbench: Fig Cowork's base plugin, over its team-api session (no edition switch, no device to remove;
//   sign-out goes through the gateway).
//
// Contract, version 1 (a provider freezes the object):
//   version: 1
//   actions: the EditionAction values it carries out ('personal' | 'team' | 'signOut' | 'check' | 'removeDevice' |
//            'devPluginsOn' | 'devPluginsOff', the last two on the desktop only);
//            the menu offers only these
//   read(): Promise<EditionState>            app/shared/protocol.ts: edition, available, name, organization,
//                                             adminConsoleUrl, allowPersonal, screen, avatarUrl (optional,
//                                             same-origin picture; a failed load shows the initial)
//   subscribe(listener): () => void          each new EditionState
//   action(action): Promise<void>            one of `actions`; rejects otherwise

/**
 * What the team account menu offers for a source: the 版本 submenu needs both switches, sign-in and sign-out need
 * signOut/team, and the device can be removed only where there is one.
 * @param {{ actions?: readonly string[] } | undefined} source
 */
export function editionCapabilities(source) {
  const has = action => Array.isArray(source?.actions) && source.actions.includes(action)
  return { switchEdition: has('personal') && has('team'), signIn: has('team'), signOut: has('signOut'), removeDevice: has('removeDevice'),
    devPlugins: has('devPluginsOn') && has('devPluginsOff') }
}
