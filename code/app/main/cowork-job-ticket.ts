import { createPublicKey, verify } from 'node:crypto'
import { ed25519Key, groupName, signingKeyId, type TrustedKey } from './profile'
import { offlinePluginLimit, readGrantVersion } from './cowork-plugin-manifest'

export interface TicketBinding {
  tenant: string
  member: string
  device: string
  profile: string
  recoveryEpoch?: number
  decisionKeys?: TrustedKey[]
}

export interface JobTicket {
  ticket: string
  plugin: string
  actions: string[]
  expires: number
}

export function decisionTrust(value: any): Partial<Pick<TicketBinding, 'decisionKeys' | 'recoveryEpoch'>> {
  const recoveryEpoch = readGrantVersion(value?.recoveryEpoch)
  const raw = value?.decisionKeys
  const decisionKeys: TrustedKey[] | undefined = Array.isArray(raw) && raw.length <= 16
    ? raw.filter(key => typeof key?.keyId === 'string' && signingKeyId.test(key.keyId) &&
      typeof key.publicKey === 'string' && ed25519Key.test(key.publicKey))
      .map(key => ({ id: key.keyId, publicKey: key.publicKey })) : undefined
  return { ...recoveryEpoch !== undefined ? { recoveryEpoch } : {}, ...decisionKeys ? { decisionKeys } : {} }
}

/** The Desktop fixture uses compact EdDSA JWS. An unrecognized server encoding cannot authorize a local job. */
export function verifyJobTicket(value: any, binding: TicketBinding, plugin: string, action: string, now: number): JobTicket {
  const invalid = () => new Error('COWORK_JOB_TICKET')
  if (typeof value?.ticket !== 'string' || value.ticket.length > 8192 || binding.recoveryEpoch === undefined) throw invalid()
  const parts = value.ticket.split('.')
  if (parts.length !== 3 || parts.some((part: string) => !/^[A-Za-z0-9_-]+$/.test(part))) throw invalid()
  const [header, payload, signature] = parts
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  const envelope = decode(header), claims = decode(payload)
  const key = binding.decisionKeys?.find(key => key.id === envelope?.kid)
  if (!key || envelope.alg !== 'EdDSA' || envelope.crit !== undefined || claims?.keyId !== key.id ||
    !verify(null, Buffer.from(header + '.' + payload),
      createPublicKey({ key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki' }), Buffer.from(signature, 'base64url'))) throw invalid()
  const expires = typeof claims.expiresAt === 'string' ? Date.parse(claims.expiresAt) : NaN
  if (!Number.isSafeInteger(expires) || expires <= now || expires > now + offlinePluginLimit ||
    claims.expiresAt !== value.expiresAt || claims.plugin !== plugin || value.plugin !== plugin ||
    claims.device !== binding.device || claims.profile !== binding.profile || claims.tenant !== binding.tenant ||
    claims.member !== binding.member || claims.recoveryEpoch !== binding.recoveryEpoch ||
    !Array.isArray(claims.actions) || claims.actions.length > 64 || !claims.actions.every((item: unknown) => typeof item === 'string' && groupName.test(item)) ||
    !claims.actions.includes(action) || JSON.stringify(claims.actions) !== JSON.stringify(value.actions)) throw invalid()
  return { ticket: value.ticket, plugin, actions: claims.actions, expires }
}
