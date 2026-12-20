import { nextStepService } from './next-step.js'
import { pageRoute, registerPageRoute, RouteError } from '../shared/http.js'

// The composer's Host half: the next-step hint. (Fig's per-workspace input history, `fig/input-history.json` under the DSH
// home, was removed 2026-12-15 in favour of DSH 0.3's own ↑ recall; an existing file is left as the user's data.)

export const name = 'fig-composer'
export const inject = ['llm']
const prefix = '/fig-composer'
const sessionOf = payload => {
  if (typeof payload?.sessionId !== 'string' || payload.sessionId === '') throw new RouteError(400, 'BAD_REQUEST')
  return payload.sessionId
}

export function apply(ctx) {
  const services = { nextStep: nextStepService({ llm: ctx.llm }) }
  ctx.on('session/event', (session, event) => services.nextStep.track(session, event))
  registerPageRoute(ctx, prefix, 'fig-composer: route', (connection, req, res) => route(connection, req, res, services))
}

/** POST /fig-composer/<endpoint> for the page plugin; services are `{ nextStep }`. */
export const route = pageRoute({
  prefix,
  bodyLimit: 1024,
  endpoints: {
    'next-step/get': (payload, { nextStep }) => nextStep.next(sessionOf(payload))
  },
  failure: (_error, endpoint) => ({ code: endpoint.split('/')[0].toUpperCase() })
})
