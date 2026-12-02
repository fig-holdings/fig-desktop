import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { parse } from 'yaml'

// Checks Fig's real requests to Cowork, and the test service's answers, against Cowork's desktop contract
// (prd/cowork-desktop-contract-v1-plan.md, option A). The contract lives in Cowork's private product repository and is
// never copied into Fig: it is read from FIG_COWORK_CONTRACT, else the sibling checkout
// projects/fig-cowork/code/cowork/docs/contract/openapi.yaml. Without it, contractChecker() returns undefined and the
// caller skips the check (a public checkout of Fig has no contract).
const sibling = fileURLToPath(new URL('../../../../fig-cowork/code/cowork/docs/contract/openapi.yaml', import.meta.url))

/** Path templates of the routes Fig calls, matched in this order. */
const scope = path => path.startsWith('/api/desktop/v1/') || path.startsWith('/team/v1/plugin-tickets')

export async function contractChecker(file = process.env.FIG_COWORK_CONTRACT ?? sibling) {
  const text = await readFile(file, 'utf8').catch(() => undefined)
  if (!text) return undefined
  const document = parse(text)
  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: true })
  addFormats(ajv)
  ajv.addSchema(document, 'contract')
  const routes = Object.entries(document.paths).filter(([path]) => scope(path)).map(([path, item]) => ({
    path, item, pattern: new RegExp('^' + path.replace(/[.]/g, '\\.').replace(/\{[^}]+\}/g, '[^/]+') + '$')
  }))
  // Literal routes before templated ones (/packages/{sha256}.sig.json before /packages/{sha256}).
  routes.sort((a, b) => (a.path.match(/\{/g)?.length ?? 0) - (b.path.match(/\{/g)?.length ?? 0) || b.path.length - a.path.length)
  const deref = value => {
    let node = value
    for (let i = 0; node?.$ref && i < 8; i++) node = node.$ref.slice(2).split('/').reduce((at, key) => at?.[key.replace(/~1/g, '/').replace(/~0/g, '~')], document)
    return node
  }
  const validate = (pointer, value) => {
    const check = ajv.getSchema('contract#' + pointer)
    if (!check || check(value)) return []
    return check.errors.map(error => `${error.instancePath || '/'} ${error.message}`)
  }
  const pointerOf = (ref, fallback) => ref?.startsWith('#/') ? ref.slice(1) : fallback

  /**
   * Problems with one exchange: { method, path, status, headers (lower-case request headers), body (parsed request JSON),
   * response (parsed response JSON or undefined) }. An exchange outside the desktop routes returns [].
   */
  function check({ method, path, status, headers = {}, body, response }) {
    const pathname = path.split('?')[0]
    if (!scope(pathname)) return []
    const route = routes.find(item => item.pattern.test(pathname))
    if (!route) return [`${method} ${pathname}: not in the contract`]
    const operation = route.item[method.toLowerCase()]
    if (!operation) return [`${method} ${route.path}: method not in the contract`]
    const problems = []
    const at = `${method} ${route.path} (${operation.operationId})`
    for (const raw of [...route.item.parameters ?? [], ...operation.parameters ?? []]) {
      const parameter = deref(raw)
      if (parameter?.in === 'header' && parameter.required && !(parameter.name.toLowerCase() in headers))
        problems.push(`${at}: missing request header ${parameter.name}`)
    }
    const signed = (operation.security ?? []).some(requirement => Object.keys(requirement).some(name => /device|proof|signature/i.test(name)))
    if (signed) for (const name of ['x-cowork-device', 'x-cowork-time', 'x-cowork-nonce', 'x-cowork-proof'])
      if (!(name in headers)) problems.push(`${at}: missing device proof header ${name}`)
    const requestSchema = deref(operation.requestBody)?.content?.['application/json']?.schema
    if (body !== undefined && requestSchema)
      for (const error of validate(pointerOf(requestSchema.$ref, `/paths/${route.path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/requestBody/content/application~1json/schema`), body))
        problems.push(`${at} request ${error}`)
    const answer = deref(operation.responses?.[String(status)])
    if (!answer) problems.push(`${at}: status ${status} not in the contract`)
    else if (response !== undefined) {
      const content = answer.content ?? {}
      const media = content['application/json'] ?? content['application/problem+json']
      const schema = media?.schema
      if (schema) for (const error of validate(pointerOf(schema.$ref, `/paths/${route.path.replace(/~/g, '~0').replace(/\//g, '~1')}/${method.toLowerCase()}/responses/${status}/content/${content['application/json'] ? 'application~1json' : 'application~1problem+json'}/schema`), response))
        problems.push(`${at} response ${status} ${error}`)
    }
    return problems
  }
  return { check, file }
}
