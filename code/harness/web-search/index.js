import { pageRoute, registerPageRoute, RouteError } from '../shared/http.js'
import { unsupportedSearch } from '../shared/native-search.js'
import { fromDsh } from '../shared/dsh-plugin.js'
import { uiText } from '../shared/ui-text.ts'
import { searchModelRoute } from './model-route.js'
import { deepseekConfigured } from './deepseek-auth.js'
import { teamModels } from '../shared/team-models.ts'

export const inject = ['web', 'deepseekAuth']
const follow = 'fig-follow-model'
const fixed = 'fig-deepseek-search'
const legacy = 'fig-brave-search'
const prefix = '/fig-web-search'

// Use DSH's native search implementation, not the initiating chat route. ctx.deepseekAuth (DSH 0.3) releases the API
// key or the account sign-in for one request, only to a destination under that credential's deployment.
async function fixedBackend(ctx) {
  const [ds, env] = await Promise.all([fromDsh('@deepseek-ai/dsh-web-search-deepseek'), fromDsh('@deepseek-ai/dsh-launch-environment')])
  const baseURL = env.launchEnvironmentOf(ctx).get('DEEPSEEK_SEARCH_BASE_URL')?.value ?? ds.DEEPSEEK_DEFAULT_BASE_URL
  const request = endpoint => ({ consumer: 'fig-web-search', accepts: ['account', 'api-key'], billing: 'auto',
    route: ctx.get('agents')?.currentInitiator()?.session.requestContext()?.provider, destination: { url: endpoint },
    connections: { 'api-key': { baseURL, reference: 'DEEPSEEK_API_KEY' } }, apiKeyHeaders: ['x-api-key', 'authorization'] })
  return {
    configured: () => deepseekConfigured(ctx, request(baseURL + '/messages')),
    provider: new ds.DeepSeekSearchProvider(() => ({ baseURL, model: ds.DEEPSEEK_DEFAULT_MODEL,
      apiVersion: ds.DEEPSEEK_DEFAULT_API_VERSION, maxTokens: ds.DEEPSEEK_DEFAULT_MAX_TOKENS, maxUses: ds.DEEPSEEK_DEFAULT_MAX_USES,
      authorize: (endpoint, signal) => ctx.deepseekAuth.authorize(request(endpoint), signal) }))
  }
}

export async function personalMode(ctx) {
  const selected = ctx.settings.describe().find(item => item.ns === 'web')?.value.searchProvider ?? process.env.DSH_WEB_SEARCH_PROVIDER ?? follow
  if (selected !== legacy) return selected
  await ctx.settings.update('web', { searchProvider: follow })
  return follow
}

/**
 * Whether search is the organization's (team edition) and its organization providers. On the desktop Fig's main process
 * says so in this package's config (app/main/plugin-config.ts). In the cloud the product writes only fig-skin's row, so
 * a team Profile there is read from fig-skin's `figProfileState` when a search runs: the workbench then has no personal
 * search credentials and searches through Cowork (契约 §9 组织搜索; Fig NOTICE 2026-12-02).
 * @param {any} ctx @param {{ team?: boolean, organizationProviders?: string[] }} config
 */
export function searchEdition(ctx, config) {
  if (config.team === true) return { team: true, organization: Array.isArray(config.organizationProviders) ? config.organizationProviders : [] }
  const profile = ctx.get('figProfileState')
  return profile?.edition === 'team' ? { team: true, organization: teamModels(profile.teamModels).organizationProviders } : { team: false, organization: [] }
}

export function apply(ctx, config = {}) {
  const edition = () => searchEdition(ctx, config)
  const currentModel = (request, signal) => {
    const route = ctx.get('agents')?.currentInitiator()?.session.requestContext()
    const { team, organization } = edition()
    if (!route?.model || !request.llmProvider || request.llmProvider !== route.provider || (team &&
      (route.provider === 'deepseek-account' || organization.includes(route.provider)))) throw unsupportedSearch()
    return searchModelRoute(ctx, route, request, signal)
  }
  // Cowork's team plugins reuse this; a personal edition never loads them, so it is offered whatever the edition.
  ctx.provide('figNativeModelSearch', { search: currentModel })
  ctx.web.registerSearchProvider({
    id: follow, title: uiText('跟随当前模型', 'Follow current model'),
    description: { zh: '通过本次会话所选的模型接入执行搜索，使用该账号的额度。',
      en: 'Search through the current conversation’s model connection and account.' },
    available: () => true,
    async search(request, signal) {
      const controller = edition().team && ctx.get('figCoworkSearch')
      return controller ? controller.search(request, signal) : currentModel(request, signal)
    }
  })
  if (config.team !== true) ctx.web.registerSearchProvider({
    id: fixed, title: uiText('始终使用 DeepSeek 搜索', 'Always use DeepSeek Search'),
    description: { zh: '使用 DeepSeek 登录或 API Key 搜索，不改变聊天模型。', en: 'Search with DeepSeek without changing your chat model.' },
    available: () => !edition().team,
    ready: async () => !edition().team && await (await fixedBackend(ctx)).configured(),
    async search(request, signal) {
      if (edition().team) throw unsupportedSearch()
      return (await fixedBackend(ctx)).provider.search(request, signal)
    }
  })
  ctx.inject(['settings', 'credentials'], scope => {
    scope.on('ready', async () => { if (!edition().team) await personalMode(scope) })
    registerPageRoute(scope, prefix, 'Fig web search settings', (connection, req, res) => settingsRoute(connection, req, res, {scope, get team() { return edition().team }}))
  })
}

const settingsRoute = pageRoute({
  prefix,
  endpoints: {
    async status(_, {scope: ctx, team}) {
      if (team) return { managed: true }
      const selected = await personalMode(ctx)
      return { selected, configured: selected === fixed ? await (await fixedBackend(ctx)).configured() : undefined }
    },
    async select({ mode }, {scope: ctx, team}) {
      if (team) throw new RouteError(403, 'COWORK_SEARCH_MANAGED')
      if (![follow, fixed].includes(mode)) throw new RouteError(400, 'UNKNOWN_MODE')
      await ctx.settings.update('web', { searchProvider: mode })
    }
  },
  failure: () => ({ code: 'WEB_SEARCH_SETTINGS' })
})
