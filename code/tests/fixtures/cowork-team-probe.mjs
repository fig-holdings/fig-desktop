import { pageRoute, registerPageRoute } from '../../harness/shared/http.js'

export function apply(ctx) {
  ctx.inject(['shellCapabilities'], scope => {
    registerPageRoute(scope, '/cowork-team-probe', 'Cowork test probe', pageRoute({
      prefix: '/cowork-team-probe', endpoints: {
        loadedPackages() { return ['base', 'tasks', 'rd'].filter(name => scope.get('fixtureCowork-' + name) === true) },
        async market({ operation, spec, name }) {
          const manager = scope.get('pluginManager')
          try {
            if (!manager) throw new Error('TEST_PLUGIN_MANAGER_MISSING')
            if (operation === 'install') return await manager.installBundle(spec, { enable: true })
            if (operation === 'update') return await manager.updateBundle(name, '1.0.1')
            if (operation === 'enable') return await manager.setBundleEnabled(name, true)
            return { loaded: scope.get('fixtureMemberMarket') === true }
          } catch (error) { return { refused: error.message } }
        },
        async confirm() { return scope.shellCapabilities.coworkTeam?.confirmAction?.({ action: 'abandon', target: 'fixture-task-1' }) },
        async ticket() { return scope.shellCapabilities.coworkTeam?.authorizeLocalJob?.({ plugin: 'tasks', action: 'audit' }) },
        async roundTrip() {
          const team = scope.shellCapabilities.coworkTeam
          if (!team) return false
          const path = '/team/v1/fig-smoke?proof=1'
          const { headers, origin } = await team.authorize({ method: 'GET', path })
          const response = await fetch(new URL(path, origin), { headers, redirect: 'error' })
          return response.ok && typeof scope.shellCapabilities.openCachedFile === 'function'
        }
      }
    }))
  })
}
