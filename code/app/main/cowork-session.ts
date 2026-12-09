import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { writeRecord } from '../../harness/shared/atomic-json.ts'
import { coworkGrant, coworkRevoke, type CoworkConnection, type CoworkGrant } from './cowork-login'
import { teamModels, validId as id, type TeamModels } from '../../harness/shared/team-models.ts'
import { groupName, teamPluginPolicy, type TeamPluginOff } from '../../harness/shared/profile-contract.ts'
import { CoworkDownloadAuthorizationExpired, coworkPackageEntries, offlinePluginLimit, readCoworkManifest, readGrantVersion, type CoworkManifest } from './cowork-plugin-manifest'
import { decisionTrust, verifyJobTicket, type TicketBinding } from './cowork-job-ticket'
import type { CoworkPluginStatus } from './cowork-plugin-status'

export interface CoworkIdentity {
  member: string
  name: string
  organization?: { id: string, name: string, adminConsoleUrl?: string }
  models: TeamModels
  /** The organization's unavailable business plugins, with why each is off; a missing name is on. */
  plugins: Record<string, TeamPluginOff>
  grantVersion?: number
  allowMemberMarketPlugins?: boolean
}
interface Device {
  member: string
  tenant: string
  id: string
  profile: string
  privateKey: string
  publicKey: string
  pluginCredential?: { token: string, expires: number }
  decisionKeys?: TicketBinding['decisionKeys']
  recoveryEpoch?: number
  /** Cowork revoked this device or its credential, or reset trust: the next sign-in registers a new key for the same Profile. */
  stale?: true
}
interface PluginGrant {
  device: string
  profile: string
  identity: CoworkIdentity
  version: number
  manifest?: CoworkManifest
  fetchedAt?: number
  tickets: Record<string, unknown>
}
interface PluginStatusQueue { device: string, profile: string, snapshots: CoworkPluginStatus[] }
interface StoredSession {
  issuer: string
  origin: string
  grant: CoworkGrant
  lastUsed: number
  deviceId?: string
}
interface Vault {
  read<T>(key: string): Promise<T | undefined>
  save(key: string, value: unknown): Promise<void>
  clear(key: string): Promise<void>
}
interface Encryption {
  isEncryptionAvailable(): boolean
  encryptString(clear: string): Buffer
  decryptString(cipher: Buffer): string
}

export function coworkVault(root: string, keychain: Encryption): Vault {
  const path = (key: string) => join(root, 'cowork', key + '.json')
  return {
    async read(key) {
      const text = await readFile(path(key), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (text === undefined) return undefined
      // A record the keychain can no longer open (its key was reset, or the file is damaged) counts as missing, so the
      // user is asked to sign in again; the next save replaces it.
      try { return JSON.parse(keychain.decryptString(Buffer.from(JSON.parse(text).sealed, 'base64'))) } catch { return undefined }
    },
    async save(key, value) {
      if (!keychain.isEncryptionAvailable()) throw new Error('COWORK_KEYCHAIN')
      await writeRecord(path(key), { sealed: keychain.encryptString(JSON.stringify(value)).toString('base64') })
    },
    async clear(key) { await rm(path(key), { force: true }) }
  }
}

/** The sign-in is gone: `message` is Cowork's code when it gave one, `reason` its text for the person (code review 1). */
export class CoworkAuthorizationExpired extends Error {
  constructor(code?: string, readonly reason?: string) { super(code) }
}
/**
 * A Cowork answer other than an expired sign-in: `code` for the program, `reason` (Cowork's own text) to show as is, and
 * `actionUrl`, a page on Cowork's own origin where the person fixes it (two-step setup, code review 1).
 */
export class CoworkApiError extends Error {
  constructor(readonly code: string, readonly reason?: string, readonly retryAfter?: number, readonly status?: number,
    readonly actionUrl?: string) { super('COWORK_UNAVAILABLE') }
}
const idleLimit = 30 * 24 * 60 * 60 * 1000
const renewBefore = 30_000
// Cowork desktop contract v1: every desktop route is under /api/desktop/v1,
// team-api under /team/v1.
const desktopApi = '/api/desktop/v1'
const teamApi = '/team/v1/'
// The device itself is no longer trusted: sign in again and register a new key for the same Profile.
export const deviceGone = new Set(['device_revoked', 'credential_revoked', 'recovery_epoch_changed'])
// A proof the service refused once: sign it again with a new nonce and time before giving up.
const proofRetry = new Set(['proof_invalid', 'nonce_replayed'])
// 403s that are not about this sign-in, shown with Cowork's reason instead of a new sign-in that would be refused again:
// the session is restricted, two-step setup or re-binding is due, or the organization is disabled or closed (code review 1).
export const shownForbidden = new Set(['restricted_session', 'mfa_enrollment_required', 'mfa_rebind_required',
  'org_platform_disabled', 'org_closed'])
const errorCode = /^[a-z][a-z0-9_]{0,63}$/

/**
 * The program's code in a problem+json body. The contract names it three ways (Fig has asked Cowork to settle on
 * one): `desktopCode` on desktop routes, `code`, and the last segment of `type`, which is the
 * only place restricted_session, mfa_enrollment_required and step_up_* appear (their `code` is forbidden / action_rejected).
 */
export function problemCode(payload: any): string {
  const pick = (value: unknown) => typeof value === 'string' && errorCode.test(value) ? value : undefined
  const typed = typeof payload?.type === 'string' ? pick(payload.type.split('/').pop()) : undefined
  const code = pick(payload?.code)
  return pick(payload?.desktopCode) ?? ((code === 'forbidden' || code === 'action_rejected') && typed ? typed : code) ?? typed ?? 'unavailable'
}

/** Cowork's `reason` for the person, plain text of a sane length, or nothing. */
function problemReason(payload: any) {
  const reason = payload?.reason
  return typeof reason === 'string' && reason.length <= 500 && !/[\u0000-\u001f]/.test(reason) ? reason : undefined
}

/** Cowork's `actionUrl` when it is an https page on the connection's own origin, without credentials; otherwise none. */
export function problemActionUrl(payload: any, origin: string): string | undefined {
  const value = payload?.actionUrl
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.origin === origin && !url.username && !url.password ? url.href : undefined
  } catch { return undefined }
}

/** Retry-After in milliseconds (seconds or an HTTP date), when given. */
function retryAfter(response: Response, now: number) {
  const value = response.headers.get('retry-after')
  if (!value) return undefined
  const seconds = /^\d{1,6}$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

interface RequestOptions {
  /** Device proof headers, signed again on each attempt. */
  proof?: () => Record<string, string>
  /** Fixed extra headers (a plugin credential's proof made by authorize). */
  headers?: Record<string, string>
  /** A write's Idempotency-Key; a new UUID when not given, kept across this call's retries. */
  idempotencyKey?: string
  /** Read with If-None-Match and reuse the last body on 304. */
  cache?: boolean
}
const digestOf = (value: string) => createHash('sha256').update(value).digest('base64url')
const pluginGrantKey = 'plugin-grant'
const packageTimeout = 120_000
const parkedDevicesKey = 'devices-parked'
const networkCodes = new Set(['EAI_AGAIN', 'ENOTFOUND', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET'])

class CoworkNetworkError extends Error { constructor() { super('COWORK_NETWORK') } }

/** A refusal that drops cached grants now: any refusal, unless the caller will ask again and the device is not revoked. */
const final = (error: CoworkAuthorizationExpired, tentative?: boolean) => !tentative || deviceGone.has(error.message)

export interface TeamRequestProof {
  method: string
  path: string
  bodySha256?: string
  /** The person's own action (Cowork confirmation contract v1). Main asks the person first; see cowork-plugin-bridge.ts. */
  confirm?: { action: string, target?: string }
  /**
   * Cowork refused the last credential as `plugin_credential_expired` (code review 1): issue a new one now instead of
   * handing back the cached one until its own expiry. A refused renewal ends the sign-in as usual.
   */
  renew?: boolean
}

/**
 * Actions Cowork accepts only with the person's confirmation: contract v1 (PRD M02-R05, M01-R22), v1.1 (M03-R09, M02-AC09)
 * and Cowork code review 1 (IMP-141 D1, D6): the task market's own actions and the device's mobile approval switch.
 */
export const confirmedActions = new Set(['publish', 'retier', 'split_activate', 'deliver', 'review', 'approve',
  'claim', 'abandon', 'merge', 'repo_bind', 'decide', 'model_api', 'credential_revoke',
  'recall', 'remind', 'reassign_reviewer', 'assign', 'extend_due', 'cancel', 'mobile_approval'])

/**
 * `x-cowork-confirm`: the device key's signature over the confirmed action, bound to the same time and nonce as the
 * request's device proof, so it is good for this one request only. No body is written `-`.
 */
function confirmationProof(device: Pick<Device, 'privateKey'>, action: string, method: string, path: string,
  bodySha256: string | undefined, proof: Record<string, string>) {
  const text = ['cowork-confirm/v1', action, method.toUpperCase(), path, bodySha256 ?? '-', proof['x-cowork-time'], proof['x-cowork-nonce']].join('\n')
  return sign(null, Buffer.from(text, 'utf8'), device.privateKey).toString('base64url')
}

export interface TeamAuthorization {
  origin: string
  headers: Record<string, string>
  expiresAt: string
}

function deviceProof(device: Device, method: string, path: string, digest: string, now: number) {
  const timestamp = String(now), nonce = randomUUID()
  const proof = sign(null, Buffer.from([method, path, device.id, timestamp, nonce, digest].join('\n')), device.privateKey)
  return { 'x-cowork-device': device.id, 'x-cowork-time': timestamp, 'x-cowork-nonce': nonce, 'x-cowork-proof': proof.toString('base64url') }
}

function pluginCredential(value: any, now: number): NonNullable<Device['pluginCredential']> {
  const token = value?.pluginCredential, timestamp = value?.pluginCredentialExpiresAt
  const expires = typeof timestamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(timestamp) ? Date.parse(timestamp) : NaN
  if (typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token) || !Number.isFinite(expires) || expires <= now)
    throw new Error('COWORK_PLUGIN_CREDENTIAL')
  return { token, expires }
}

function teamRequest(value: TeamRequestProof, origin: string) {
  if (typeof value?.path !== 'string' || value.path.length > 4096 || !value.path.startsWith(teamApi) || /[\\#\s]|%2f|%5c/i.test(value.path))
    throw new Error('COWORK_TEAM_REQUEST')
  const target = new URL(value.path, origin)
  if (target.origin !== origin || target.pathname !== value.path.split('?')[0] || target.pathname === teamApi ||
    !['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(value.method) ||
    (value.bodySha256 !== undefined && (typeof value.bodySha256 !== 'string' || !/^[\w-]{43}$/.test(value.bodySha256))))
    throw new Error('COWORK_TEAM_REQUEST')
  const confirm = value.confirm
  // The target is display only (main's dialog, edition-controller.ts confirmationTarget) and optional; it is not signed.
  if (confirm !== undefined && (typeof confirm?.action !== 'string' || !confirmedActions.has(confirm.action) ||
    (confirm.target !== undefined && typeof confirm.target !== 'string')))
    throw new Error('COWORK_TEAM_REQUEST')
  if (value.renew !== undefined && value.renew !== true) throw new Error('COWORK_TEAM_REQUEST')
  return { method: value.method, path: target.pathname, digest: value.bodySha256 ?? digestOf(''), bodySha256: value.bodySha256,
    ...confirm ? { action: confirm.action } : {}, renew: value.renew === true }
}

/**
 * Cowork's organization model proxy (Desktop contract §8): main's loopback forwarder (cowork-model-forwarder.ts) signs
 * each DSH call to these paths exactly as a /team/v1 request, over the body bytes it then sends unchanged.
 */
export const modelProxyRoutes: Readonly<Record<string, 'GET' | 'POST'>> = Object.freeze({
  '/model/v1/models': 'GET', '/model/v1/responses': 'POST', '/model/v1/chat/completions': 'POST', '/model/v1/messages': 'POST' })

/** Gemini's streaming call (Cowork #346): the model reference (`org:…`, with its colons) is part of the path. */
const geminiModelPath = /^\/model\/v1beta\/models\/([\w.:@-]+(?:\/[\w.:@-]+)*):streamGenerateContent$/

/** The method a model proxy path takes, or undefined for any other path. Cowork signs the pathname without the query
 * (`?alt=sse`) and the model reference's colons as they are (#346 settled 2026-12-08). */
export function modelProxyMethod(path: string): 'GET' | 'POST' | undefined {
  if (Object.hasOwn(modelProxyRoutes, path)) return modelProxyRoutes[path]
  const reference = geminiModelPath.exec(path)?.[1]
  return reference && reference.length <= 200 && !reference.split('/').some(part => /^\.+$/.test(part)) ? 'POST' : undefined
}

/** GET /session with this, so Cowork lists organization models: the forwarder is part of every team launch. */
const sessionPath = desktopApi + '/session?capabilities=org-model-forwarder'

/** The signed-in member as GET /session describes them; throws on a malformed answer. */
function coworkIdentity(account: any, origin: string): CoworkIdentity {
  if (!id(account?.member) || typeof account.name !== 'string' || (account.organization !== null &&
    (!id(account.organization?.id) || typeof account.organization.name !== 'string'))) throw new Error('COWORK_SESSION')
  // Optional capability from the authenticated session: Cowork only returns it for tenant admins.
  // It controls discoverability, not authorization. No off-origin URL may reach the renderer.
  const organization = account.organization
  const adminPath = organization?.adminConsolePath
  const adminUrl = typeof adminPath === 'string' && adminPath.startsWith('/') ? URL.parse(adminPath, origin) : null
  const adminConsoleUrl = adminUrl?.origin === origin && !adminUrl.username && !adminUrl.password ? adminUrl.href : undefined
  const identity: CoworkIdentity = { member: account.member, name: account.name, models: teamModels(account.models), plugins: teamPluginPolicy(account.plugins),
    // Contract v1: marketPlugins.allowed; the pre-contract flag is read until Cowork's mock and service both send the new one.
    allowMemberMarketPlugins: (account.marketPlugins?.allowed ?? account.allowMemberMarketPlugins) === true,
    ...organization && { organization: { id: organization.id, name: organization.name, ...adminConsoleUrl && { adminConsoleUrl } } } }
  if (account.grantVersion !== undefined) {
    identity.grantVersion = readGrantVersion(account.grantVersion)
    if (identity.grantVersion === undefined) throw new Error('COWORK_PLUGIN_GRANT_VERSION')
  }
  return identity
}

/** Fig's side of the desktop API. The Cowork service owns authorization and verifies every signed proof. */
export class CoworkSession {
  private pending: Promise<unknown> = Promise.resolve()

  constructor(private readonly connection: CoworkConnection, private readonly vault: Vault,
    private readonly fetcher = fetch, private readonly now = Date.now, private readonly deviceLabel?: string) {}

  /** The timeout covers reading the body too: a package download gets longer than an API call. */
  private async transport(url: URL, init: RequestInit, timeout = 10_000): Promise<Response> {
    try { return await this.fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) }) }
    catch (error) {
      const cause = (error as { cause?: { code?: string } })?.cause
      if ((error as Error)?.name === 'TimeoutError' || cause?.code && networkCodes.has(cause.code)) throw new CoworkNetworkError()
      throw error
    }
  }

  private readonly etags = new Map<string, { etag: string, body: unknown }>()

  private async request(path: string, grant: Pick<CoworkGrant, 'access'>, body?: object, options: RequestOptions = {}): Promise<any> {
    const key = body ? options.idempotencyKey ?? randomUUID() : undefined
    const cached = options.cache ? this.etags.get(path) : undefined
    for (let attempt = 0; ; attempt++) {
      const response = await this.transport(new URL(path, this.connection.origin), {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + grant.access, ...body ? { 'content-type': 'application/json', 'idempotency-key': key! } : {},
          ...cached ? { 'if-none-match': cached.etag } : {}, ...options.headers, ...options.proof?.() },
        ...body ? { body: JSON.stringify(body) } : {}
      })
      if (response.status === 304 && cached) return structuredClone(cached.body)
      if (response.ok) {
        const value = response.status === 204 ? undefined : await response.json()
        const etag = response.headers.get('etag')
        if (options.cache && etag && /^(?:W\/)?"[!#-~]{0,256}"$/.test(etag)) this.etags.set(path, { etag, body: structuredClone(value) })
        return value
      }
      const payload = await response.json().catch(() => undefined)
      const code = problemCode(payload)
      const wait = retryAfter(response, this.now())
      if (attempt === 0 && options.proof && proofRetry.has(code)) continue
      if (attempt === 0 && (response.status === 429 || response.status === 503) && wait !== undefined && wait <= 5000) { await delay(wait); continue }
      if ((response.status === 401 || response.status === 403) && !shownForbidden.has(code)) {
        if (deviceGone.has(code)) await this.markDeviceStale()
        throw new CoworkAuthorizationExpired(code, problemReason(payload))
      }
      throw new CoworkApiError(code, problemReason(payload), wait, response.status, problemActionUrl(payload, this.connection.origin))
    }
  }

  /** Keeps the Profile, drops what Cowork no longer trusts; the next sign-in registers a new key (readCurrent). */
  private async markDeviceStale() {
    const device = await this.vault.read<Device>('device')
    if (device && !device.stale) {
      const { pluginCredential: _credential, decisionKeys: _keys, ...rest } = device
      await this.vault.save('device', { ...rest, stale: true })
    }
    await this.vault.clear(pluginGrantKey)
  }

  private save(grant: CoworkGrant, lastUsed: number, deviceId?: string) {
    return this.vault.save('session', { issuer: this.connection.issuer, origin: this.connection.origin, grant, lastUsed, deviceId })
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation)
    this.pending = result.catch(() => undefined)
    return result
  }

  /**
   * This member's device on this Mac. Each member's is kept apart: when another member signs in here, the current device
   * is parked by organization and member, and a parked one is taken back, so a member returns to the same Profile and key
   * (L4-3 round two: one record per install let a second member's sign-in cost the first one its Profile). At most 8.
   */
  private async deviceFor(current: Device | undefined, member: string, tenant: string): Promise<Device | undefined> {
    if (current?.member === member && current.tenant === tenant) return current
    const key = (who: { member: string, tenant: string }) => who.tenant + '/' + who.member
    const parked = await this.vault.read<Record<string, Device>>(parkedDevicesKey) ?? {}
    const mine = parked[key({ member, tenant })]
    delete parked[key({ member, tenant })]
    if (current) {
      delete parked[key(current)]
      parked[key(current)] = current
    }
    await this.vault.save(parkedDevicesKey, Object.fromEntries(Object.entries(parked).slice(-8)))
    if (mine) await this.vault.save('device', mine)
    else await this.vault.clear('device')
    return mine
  }

  private async enroll(member: string, tenant: string, grant: CoworkGrant, oldProfile?: string): Promise<Device> {
    let pending = await this.vault.read<Omit<Device, 'id' | 'pluginCredential'>>('device-pending')
    if (!pending || pending.member !== member || pending.tenant !== tenant || (oldProfile && pending.profile !== oldProfile)) {
      const pair = generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'der' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      })
      pending = { member, tenant, profile: oldProfile ?? randomUUID(), publicKey: pair.publicKey.toString('base64url'), privateKey: pair.privateKey }
      await this.vault.save('device-pending', pending)
    }
    // label: what Cowork's Admin lists the device as (contract M01DeviceRegister, at most 64 characters).
    const registration = await this.request(desktopApi + '/devices', grant, { profile: pending.profile, publicKey: pending.publicKey,
      ...this.deviceLabel ? { label: this.deviceLabel.slice(0, 64) } : {} })
    if (!id(registration?.id) || registration.id === '.' || registration.id === '..') throw new Error('COWORK_DEVICE')
    // The pre-contract fixture only returned id. A legacy device obtains its first credential through the renewal route.
    const device = { ...pending, id: registration.id, ...decisionTrust(registration),
      ...registration.pluginCredential !== undefined || registration.pluginCredentialExpiresAt !== undefined
        ? { pluginCredential: pluginCredential(registration, this.now()) } : {} }
    await this.vault.save('device', device)
    await this.vault.clear('device-pending')
    return device
  }

  /**
   * `tentative`: the caller asks again before treating a refusal as final (Cowork answers 401 for a few seconds while it
   * restarts), so only a revoked device drops the plugin grant and credential on this try.
   */
  current(newGrant?: CoworkGrant, options?: { touch?: boolean, registeredOnly?: boolean, offline?: boolean, tentative?: boolean }): Promise<{ identity: CoworkIdentity, profile?: string }> {
    return this.serialize(async () => {
      try { return await this.readCurrent(newGrant, options) }
      catch (error) {
        if (error instanceof CoworkAuthorizationExpired && final(error, options?.tentative)) await this.vault.clear(pluginGrantKey)
        if (!(error instanceof CoworkNetworkError) || newGrant || !options?.offline) throw error
        const { device } = await this.activeDevice()
        const cached = await this.cachedPluginGrant(device)
        if (!this.usableOffline(cached)) throw error
        return { identity: cached.identity, profile: device.profile }
      }
    })
  }

  private async readCurrent(newGrant?: CoworkGrant, { touch = true, registeredOnly = false, tentative = false } = {}): Promise<{ identity: CoworkIdentity, profile?: string }> {
    // A new sign-in may be another member: no conditional read reuses the previous one's answer.
    if (newGrant) this.etags.clear()
    const stored = newGrant ? undefined : await this.vault.read<StoredSession>('session')
    if (!newGrant && (!stored || stored.issuer !== this.connection.issuer || stored.origin !== this.connection.origin ||
      this.now() - stored.lastUsed >= idleLimit)) throw new CoworkAuthorizationExpired()
    let grant = newGrant ?? stored!.grant
    const lastUsed = stored && !touch ? stored.lastUsed : this.now()
    const device = await this.vault.read<Device>('device')
    if (grant.expires <= this.now() + renewBefore) {
      if (!device || newGrant || stored?.deviceId !== device.id) throw new CoworkAuthorizationExpired()
      const path = desktopApi + '/session/refresh', refreshDigest = digestOf(grant.refresh)
      // The refresh token's digest is the Idempotency-Key: a retry after a lost answer gets the same rotation back.
      grant = coworkGrant(await this.request(path, grant, { refresh_token: grant.refresh }, {
        idempotencyKey: refreshDigest, proof: () => deviceProof(device, 'POST', path, refreshDigest, this.now())
      }), this.now())
      // Persist a rotated grant immediately, even if a later account lookup fails.
      await this.save(grant, lastUsed, device.id)
    }

    const account = await this.request(sessionPath, grant, undefined, { cache: true })
    const identity = coworkIdentity(account, this.connection.origin)
    if (!identity.organization) {
      await this.vault.clear(pluginGrantKey)
      await this.save(grant, lastUsed)
      return { identity }
    }
    const tenant = identity.organization.id
    const ours = await this.deviceFor(device, identity.member, tenant)
    let enrolled = ours?.stale ? undefined : ours
    // A new sign-in supersedes the plugin credential Cowork issued under the previous one (U6 12-06): drop it, the next call gets a new one.
    if (enrolled && newGrant && enrolled.pluginCredential) {
      delete enrolled.pluginCredential
      await this.vault.save('device', enrolled)
    }
    if (enrolled) await this.observePluginGrant(enrolled, identity)
    else await this.vault.clear(pluginGrantKey)
    // A stale device keeps its Profile: the new key is registered for the same one (Cowork revokes the old device).
    const oldProfile = ours?.profile
    if (enrolled) {
      try {
        const remote = await this.request(desktopApi + '/devices/' + encodeURIComponent(enrolled.id), grant)
        if ((remote?.status !== undefined && remote.status !== 'active') || (remote?.id !== undefined && remote.id !== enrolled.id) ||
          (remote?.profile !== undefined && remote.profile !== enrolled.profile)) throw new CoworkAuthorizationExpired()
        const trust = { ...decisionTrust(account), ...decisionTrust(remote) }
        if (trust.recoveryEpoch !== undefined && trust.recoveryEpoch !== enrolled.recoveryEpoch) {
          await this.vault.clear(pluginGrantKey)
          delete enrolled.pluginCredential
          delete enrolled.decisionKeys
        }
        if (Object.keys(trust).length) {
          Object.assign(enrolled, trust)
          await this.vault.save('device', enrolled)
        }
      }
      catch (error) {
        if (error instanceof CoworkAuthorizationExpired && final(error, tentative)) {
          await this.vault.clear(pluginGrantKey)
          delete enrolled.pluginCredential
          // Written back from memory: keep the stale mark markDeviceStale may have just stored.
          if (deviceGone.has(error.message)) { enrolled.stale = true; delete enrolled.decisionKeys }
          await this.vault.save('device', enrolled)
        }
        if (!newGrant || registeredOnly || !(error instanceof CoworkAuthorizationExpired)) throw error
        // Re-enrollment after an explicit new login is still authorized by Cowork.
        enrolled = undefined
      }
    }
    if (!enrolled) {
      if (registeredOnly) throw new CoworkAuthorizationExpired()
      enrolled = await this.enroll(identity.member, tenant, grant, oldProfile)
    }
    await this.observePluginGrant(enrolled, identity)
    if (!stored || stored.lastUsed !== lastUsed || stored.grant !== grant || stored.deviceId !== enrolled.id)
      await this.save(grant, lastUsed, enrolled.id)
    return { identity, profile: enrolled.profile }
  }

  /** Signs out on this Mac. The refresh token is revoked at Cowork's identity service first (RFC 7009, contract D-13);
   * a failed revocation still signs out here. The device stays registered. */
  signOut() { return this.serialize(async () => {
    const stored = await this.vault.read<StoredSession>('session')
    if (stored?.grant.refresh && stored.issuer === this.connection.issuer)
      await coworkRevoke(this.connection, stored.grant.refresh, this.fetcher).catch(() => {})
    await this.vault.clear('session')
    await this.vault.clear(pluginGrantKey)
    await this.vault.clear('plugin-status')
    this.etags.clear()
  }) }

  private async activeDevice(profile?: string) {
    const stored = await this.vault.read<StoredSession>('session')
    const device = await this.vault.read<Device>('device')
    if (!stored || stored.issuer !== this.connection.issuer || stored.origin !== this.connection.origin ||
      this.now() - stored.lastUsed >= idleLimit || !device || profile !== undefined && device.profile !== profile || stored.deviceId !== device.id)
      throw new CoworkAuthorizationExpired()
    return { device, stored }
  }

  private async cachedPluginGrant(device: Device): Promise<PluginGrant | undefined> {
    const cached = await this.vault.read<PluginGrant>(pluginGrantKey)
    if (cached?.device !== device.id || cached.profile !== device.profile || cached.identity.member !== device.member ||
      cached.identity.organization?.id !== device.tenant) return undefined
    if (this.connection.pluginChannel !== 'test' && cached.manifest?.trustedKeys.some(key => key.channel === 'test')) {
      const restricted = { ...cached, manifest: undefined, fetchedAt: undefined, tickets: {} }
      await this.vault.save(pluginGrantKey, restricted)
      return restricted
    }
    return cached
  }

  private usableOffline(cached: PluginGrant | undefined): cached is PluginGrant & { manifest: CoworkManifest } {
    return Boolean(cached?.manifest && cached.fetchedAt !== undefined && this.now() >= cached.fetchedAt && this.now() - cached.fetchedAt < offlinePluginLimit)
  }

  private async observePluginGrant(device: Device, identity: CoworkIdentity) {
    const existing = await this.cachedPluginGrant(device)
    if (identity.grantVersion === undefined && !existing) return
    if (existing && (identity.grantVersion === undefined || identity.grantVersion < existing.version)) return
    const version = identity.grantVersion!
    const same = existing?.version === version && JSON.stringify(existing.identity.plugins) === JSON.stringify(identity.plugins)
    const next: PluginGrant = same ? { ...existing, identity } : { device: device.id, profile: device.profile, identity, version, tickets: {} }
    await this.vault.save(pluginGrantKey, next)
  }

  /** Signed manifest and verified cache for one launch. A newer grant invalidates the older offline snapshot immediately. */
  pluginsForStart(profile: string, home: string, identity: CoworkIdentity) {
    return this.serialize(async () => {
      let { device, stored } = await this.activeDevice(profile)
      let cached = await this.cachedPluginGrant(device)
      if (identity.grantVersion === undefined && !cached) return undefined
      const started = this.now()
      let observedVersion = cached?.version ?? identity.grantVersion!
      try {
        // Refresh authorization even on Retry. Only known network outages may use the offline snapshot.
        for (let attempt = 0; attempt < 3; attempt++) {
          const current = await this.readCurrent(undefined, { registeredOnly: true, touch: false })
          if (current.profile !== profile) throw new CoworkAuthorizationExpired()
          identity = current.identity
          const active = await this.activeDevice(profile)
          device = active.device
          stored = active.stored
          const path = desktopApi + '/plugin-group'
          const signer = device
          const raw = await this.request(path, stored.grant, undefined, { cache: true, proof: () => deviceProof(signer, 'GET', path, digestOf(''), this.now()) })
          observedVersion = Math.max(observedVersion, readGrantVersion(raw?.grantVersion) ?? 0, identity.grantVersion ?? 0)
          cached = await this.cachedPluginGrant(device)
          if (!cached || observedVersion > cached.version) {
            cached = { device: device.id, profile, version: observedVersion, identity, tickets: {} }
            await this.vault.save(pluginGrantKey, cached)
          }
          const manifest = readCoworkManifest(raw, this.connection.origin, this.connection.pluginChannel === 'test')
          if (identity.grantVersion !== observedVersion || manifest.grantVersion !== observedVersion) continue
          manifest.packages = manifest.packages.filter(item => !item.plugin || !Object.hasOwn(identity.plugins, item.plugin))
          const allowed = new Set(manifest.packages.map(item => item.plugin))
          const next: PluginGrant = { device: device.id, profile, identity, version: observedVersion, manifest,
            fetchedAt: this.now(), tickets: Object.fromEntries(Object.entries(cached?.tickets ?? {}).filter(([plugin]) => allowed.has(plugin))) }
          await this.vault.save(pluginGrantKey, next)
          const entries = await coworkPackageEntries(home, manifest, async url => {
            const response = await this.transport(url, { headers: { authorization: 'Bearer ' + stored.grant.access,
              ...deviceProof(device, 'GET', url.pathname, digestOf(''), this.now()) } }, packageTimeout)
            if (response.status === 401 || response.status === 403) {
              const code = problemCode(await response.json().catch(() => undefined))
              // As request() does: a revoked device registers a new key at the next sign-in.
              if (deviceGone.has(code)) await this.markDeviceStale()
              if (response.status === 401 || ['device_revoked', 'unauthenticated', 'not_member'].includes(code)) throw new CoworkDownloadAuthorizationExpired()
            }
            if (!response.ok) throw new Error('COWORK_PACKAGE_MISSING')
            return response
          })
          return { entries, keys: manifest.trustedKeys, identity }
        }
      } catch (error) {
        if (error instanceof CoworkAuthorizationExpired || error instanceof CoworkDownloadAuthorizationExpired) {
          await this.vault.clear(pluginGrantKey)
          throw new CoworkAuthorizationExpired()
        }
        if (error instanceof CoworkNetworkError) {
          const offline = await this.cachedPluginGrant(device)
          if (this.usableOffline(offline) && offline.version === observedVersion && started >= offline.fetchedAt!)
            return { entries: await coworkPackageEntries(home, offline.manifest), keys: offline.manifest.trustedKeys, identity: offline.identity }
        }
        throw error
      }
      throw new Error('COWORK_PLUGIN_GRANT_MISMATCH')
    })
  }

  /** `confirmed` is true only after the person agreed in main's own dialog; a request naming an action needs it. */
  authorizeTeamRequest(profile: string, request: TeamRequestProof, confirmed = false): Promise<TeamAuthorization> {
    return this.serialize(async () => {
      const checked = teamRequest(request, this.connection.origin)
      if (checked.action && !confirmed) throw new Error('COWORK_CONFIRM_DECLINED')
      return this.authorize(profile, checked)
    })
  }

  /** The headers for one organization model call (contract §8): the plugin credential and a device proof over its body. */
  authorizeModelRequest(profile: string, method: string, path: string, bodySha256: string, renew = false): Promise<TeamAuthorization> {
    return this.serialize(async () => {
      if (modelProxyMethod(path) !== method || !/^[\w-]{43}$/.test(bodySha256)) throw new Error('COWORK_MODEL_REQUEST')
      return this.authorize(profile, { method, path, digest: bodySha256, renew })
    })
  }

  private async authorize(profile: string, { method, path, digest, bodySha256, action, renew }:
    { method: string, path: string, digest: string, bodySha256?: string, action?: string, renew?: boolean }): Promise<TeamAuthorization> {
    let { device, stored } = await this.activeDevice(profile)
    try {
      let credential = device.pluginCredential
      const needsRenewal = renew || !credential || credential.expires <= this.now() + renewBefore
      if (needsRenewal || stored.grant.expires <= this.now() + renewBefore) {
        const active = await this.readCurrent(undefined, { touch: false, registeredOnly: true })
        if (active.profile !== profile) throw new CoworkAuthorizationExpired()
        const refreshed = await this.activeDevice(profile)
        if (refreshed.device.id !== device.id) throw new CoworkAuthorizationExpired()
        device = refreshed.device
        stored = refreshed.stored
        credential = device.pluginCredential
      }
      if (needsRenewal || !credential) {
        const renew = desktopApi + '/devices/' + encodeURIComponent(device.id) + '/plugin-credential'
        const signer = device
        const response = await this.request(renew, stored.grant, {}, { proof: () => deviceProof(signer, 'POST', renew, digestOf('{}'), this.now()) })
        credential = pluginCredential(response, this.now())
        await this.vault.save('device', { ...device, pluginCredential: credential })
      }
      const proof = deviceProof(device, method, path, digest, this.now())
      return { origin: this.connection.origin,
        headers: { authorization: 'Bearer ' + credential.token, ...proof,
          ...action ? { 'x-cowork-confirm': confirmationProof(device, action, method, path, bodySha256, proof) } : {} },
        expiresAt: new Date(credential.expires).toISOString() }
    } catch (error) {
      if (error instanceof CoworkAuthorizationExpired) await this.vault.clear(pluginGrantKey)
      throw error
    }
  }

  authorizeLocalJob(profile: string, plugin: string, action: string): Promise<{ expiresAt: string }> {
    return this.serialize(async () => {
      if (typeof plugin !== 'string' || !groupName.test(plugin) || typeof action !== 'string' || !groupName.test(action)) throw new Error('COWORK_JOB_ACTION')
      const { device } = await this.activeDevice(profile)
      const active = await this.cachedPluginGrant(device)
      if (!this.usableOffline(active) || !active.manifest.packages.some(item => item.plugin === plugin && active.manifest.trustedKeys.some(key => key.id === item.keyId)) ||
        Object.hasOwn(active.identity.plugins, plugin)) throw new CoworkAuthorizationExpired()
      const binding = { ...device, device: device.id }
      const checked = (value: unknown) => verifyJobTicket(value, binding, plugin, action, this.now())
      let previous: ReturnType<typeof verifyJobTicket> | undefined
      try { previous = checked(active.tickets[plugin]) } catch { /* missing, expired or signed by an old key */ }
      let ticket = previous
      if (!previous || previous.expires - this.now() <= 60 * 60 * 1000) {
        try {
          // Credential header and digest as Fig sends them today; Fig has asked Cowork to confirm both.
          const path = teamApi + 'plugin-tickets', payload = { plugin, action }
          const proof = await this.authorize(profile, { method: 'POST', path, digest: digestOf(JSON.stringify(payload)) })
          const raw = await this.request(path, { access: '' }, payload, { headers: proof.headers })
          const latest = await this.cachedPluginGrant(device)
          if (latest?.version !== active.version || !this.usableOffline(latest)) throw new CoworkAuthorizationExpired()
          const current = (await this.activeDevice(profile)).device
          ticket = verifyJobTicket(raw, { ...current, device: current.id }, plugin, action, this.now())
          await this.vault.save(pluginGrantKey, { ...latest, tickets: { ...latest.tickets, [plugin]: raw } })
        } catch (error) {
          if (!(error instanceof CoworkNetworkError) || !previous || previous.expires <= this.now()) {
            if (error instanceof CoworkAuthorizationExpired) await this.vault.clear(pluginGrantKey)
            throw error
          }
        }
      }
      return { expiresAt: new Date(ticket!.expires).toISOString() }
    })
  }

  reportPlugins(profile: string, snapshot?: CoworkPluginStatus): Promise<void> {
    return this.serialize(async () => {
      const { device, stored } = await this.activeDevice(profile)
      if (!await this.cachedPluginGrant(device)) return
      const key = 'plugin-status'
      const previous = await this.vault.read<PluginStatusQueue>(key)
      const snapshots = previous?.device === device.id && previous.profile === profile ? previous.snapshots : []
      if (snapshot?.profile === profile) snapshots.push(snapshot)
      const queue = { device: device.id, profile, snapshots: snapshots.slice(-20) }
      if (!queue.snapshots.length) return
      await this.vault.save(key, queue)
      for (const item of [...queue.snapshots]) {
        const path = desktopApi + '/devices/' + encodeURIComponent(device.id) + '/status'
        // One snapshot is one intent: profile, DSH start and sequence name it (contract C03-03).
        try { await this.request(path, stored.grant, item, { idempotencyKey: `${item.profile}:${item.dshGeneration}:${item.sequence}`,
          proof: () => deviceProof(device, 'POST', path, digestOf(JSON.stringify(item)), this.now()) }) }
        catch (error) {
          if (error instanceof CoworkAuthorizationExpired && error.message !== 'proof_invalid' && error.message !== 'clock_skew') await this.vault.clear(pluginGrantKey)
          // Cowork refused this snapshot itself (a 4xx other than 429): sending it again would hold back every later one.
          const refused = error instanceof CoworkApiError && error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 429
          if (!refused) throw error
        }
        queue.snapshots.shift()
        await this.vault.save(key, queue)
      }
    })
  }

  revokeDevice(profile: string, reason?: string): Promise<void> {
    return this.serialize(() => this.revoke(profile, reason))
  }

  private async revoke(profile: string, reason?: string) {
    const current = await this.readCurrent(undefined, { registeredOnly: true })
    const device = await this.vault.read<Device>('device')
    const session = await this.vault.read<StoredSession>('session')
    if (current.profile !== profile || !device || device.profile !== profile || !session || session.deviceId !== device.id)
      throw new CoworkAuthorizationExpired()
    await this.request(desktopApi + '/devices/' + encodeURIComponent(device.id) + '/revoke', session.grant, reason ? { reason } : {})
    await this.vault.clear('session')
    await this.vault.clear('device')
    await this.vault.clear('device-pending')
    await this.vault.clear(pluginGrantKey)
    await this.vault.clear('plugin-status')
    this.etags.clear()
  }
}
