// Fig Desktop's `figEditionSource` provider (contract: fig-skin/client-edition-source.js), over the Electron bridge
// `__FIG_EDITION__` (app/preload/dsh-locale.ts), with every action.

/** Every action the desktop bridge carries out. */
export const desktopEditionActions = Object.freeze(['personal', 'team', 'signOut', 'check', 'removeDevice', 'devPluginsOn', 'devPluginsOff'])

/**
 * The desktop provider over the Electron bridge, or undefined without one.
 * @param {{ read(): Promise<any>, subscribe(listener: (state: any) => void): () => void, action(action: string): Promise<void> } | undefined} bridge
 */
export function desktopEditionSource(bridge) {
  if (!bridge) return undefined
  return Object.freeze({
    version: 1,
    actions: desktopEditionActions,
    read: () => bridge.read(),
    subscribe: listener => bridge.subscribe(listener),
    action: action => desktopEditionActions.includes(action) ? bridge.action(action) : Promise.reject(new Error('Unsupported edition action'))
  })
}
