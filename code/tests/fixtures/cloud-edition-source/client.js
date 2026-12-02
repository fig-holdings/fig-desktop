// Page half: what Fig Cowork's base plugin provides in the cloud workbench (harness/fig-skin/client-edition-source.js):
// figEditionSource version 1 with sign-out only, over a fixed signed-in member. window.__cloudSource records the calls.
window.__ModuleLoader__.load({
  id: '@fig-test/cloud-edition-source',
  factory() {
    return {
      inject: [],
      apply(ctx) {
        const listeners = new Set()
        const state = { edition: 'team', available: true, name: 'Cloud Member', organization: 'Org A', allowPersonal: false }
        const record = window.__cloudSource = { actions: [], reads: 0 }
        ctx.provide('figEditionSource', Object.freeze({
          version: 1,
          actions: Object.freeze(['signOut']),
          read: async () => { record.reads++; return state },
          subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
          action: async action => {
            if (action !== 'signOut') throw new Error('Unsupported edition action')
            record.actions.push(action)
          }
        }))
      }
    }
  }
})
