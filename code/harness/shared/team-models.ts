export type ModelSource = 'organization' | 'personal-subscription' | 'personal-api'

/** An id Cowork or Fig hands out: a member, organization, device, Profile, client or provider. */
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value)

export interface TeamModels {
  organizationProviders: string[]
  /** Organization providers the platform supplies (they use team quota); the rest are the tenant's own APIs. */
  platformProviders: string[]
  allowPersonal: boolean
  defaultModel?: { provider: string, model: string }
  /** Cloud workbench only: providers the product routes through its own proxy besides the organization ones (members'
   * subscriptions, for example). In the cloud every other provider is a direct one the egress blocks. */
  cloudProviders?: string[]
}

const personalOnly = ['deepseek-account', 'fig-grok-oauth', 'fig-chatgpt']

/** Fig Cowork's organization routes (contract §8): Responses and Chat Completions, and since #346 Anthropic Messages and
 * Gemini. All are one source to a member, so the model picker shows them as one group under one name (QA35 2026-12-03). */
export const coworkRoutes: readonly string[] = ['cowork', 'cowork-chat', 'cowork-messages', 'cowork-gemini']

/** pi-ai's session id on a call to Cowork's model proxy, whatever the protocol: Cowork records usage against it (#346
 * point 4). pi-ai sends it itself only on the OpenAI protocols; Desktop's provider-cowork and the cloud's fig-skin add it. */
export function coworkSessionHeader(request: { sessionId?: unknown } | undefined, headers: Headers): Headers {
  if (typeof request?.sessionId === 'string' && request.sessionId) headers.set('x-client-request-id', request.sessionId.slice(0, 256))
  return headers
}

/** Cowork's model policy. `organizationProviders` items are provider ids, or
 * `{ id, source: "platform" | "tenant" }`; Fig keeps ids and a `platformProviders` list, read back the same way. */
export function teamModels(value: any): TeamModels {
  const items: unknown[] = Array.isArray(value?.organizationProviders) ? value.organizationProviders : []
  const idOf = (item: any) => typeof item === 'string' ? item : item?.id
  const organizationProviders = [...new Set<string>(items.map(idOf).filter((id: unknown) => validId(id) && !personalOnly.includes(id)))].slice(0, 128)
  const platform = new Set<string>([
    ...items.filter((item: any) => item && typeof item === 'object' && item.source === 'platform').map(idOf),
    ...Array.isArray(value?.platformProviders) ? value.platformProviders : []])
  const choice = value?.defaultModel
  const cloud: unknown[] = Array.isArray(value?.cloudProviders) ? value.cloudProviders : []
  const cloudProviders = [...new Set(cloud.filter(validId))].slice(0, 128)
  return { organizationProviders, platformProviders: organizationProviders.filter(id => platform.has(id)), allowPersonal: value?.allowPersonal !== false,
    ...(cloudProviders.length ? { cloudProviders } : {}),
    ...(organizationProviders.includes(choice?.provider) && typeof choice.model === 'string' && choice.model.length > 0
      ? { defaultModel: { provider: choice.provider, model: choice.model } } : {}) }
}

export function modelSource(provider: string, organizationProviders: readonly string[]): ModelSource | undefined {
  if (!provider || provider === 'deepseek-account') return undefined
  if (organizationProviders.includes(provider)) return 'organization'
  return provider === 'fig-grok-oauth' || provider === 'fig-chatgpt' ? 'personal-subscription' : 'personal-api'
}
