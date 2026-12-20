// Page half: what Fig Cowork's base plugin provides in the cloud workbench (harness/fig-skin/client-edition-source.js):
// figEditionSource version 1 with sign-out only, over a fixed signed-in member. window.__cloudSource records the calls.
window.__ModuleLoader__.load({
  id: '@fig-test/cloud-edition-source',
  factory() {
    return {
      inject: [],
      apply(ctx) {
        const listeners = new Set()
        // avatarUrl as Cowork's base sends it (NOTICE 2026-12-12): same origin, `?v=` the picture digest's first 16 hex digits.
        let state = { edition: 'team', available: true, name: 'Cloud Member', organization: 'Org A', allowPersonal: false,
          avatarUrl: '/fig-cowork/team/v1/members/cloud-member/avatar?v=0123456789abcdef' }
        const record = window.__cloudSource = { actions: [], reads: 0,
          setAvatar(avatarUrl) { state = { ...state, avatarUrl }; for (const listener of listeners) listener(state) } }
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
