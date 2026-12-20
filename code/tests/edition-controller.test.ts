import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EditionController, confirmationMessage, previewDialog, previewMismatch, confirmationTarget, expiryRecheck, loginWait, type EditionHost } from '../app/main/edition-controller'
import { ConfirmPreviewRefused, CoworkApiError, confirmedActions, type CoworkSession } from '../app/main/cowork-session'

async function setup(t: test.TestContext, profileEdition?: 'team' | 'personal') {
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  await writeFile(join(userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'team' }))
  const launched: string[] = []
  let lookups = 0
  let answer: (value: { identity: any, profile?: string }) => void = () => {}
  const session = {
    current: () => { lookups++; return new Promise(resolve => { answer = resolve }) }
  } as unknown as CoworkSession
  const host: EditionHost = {
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => profileEdition, quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => {},
    trash: async () => {}, stop: async () => {}, launch: async home => { launched.push(home) }, changed: () => {}, pageChanged: () => {}, log: () => {}
  }
  const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'fig' })
  const identity = { member: 'm', name: 'Member', models: { organizationProviders: [], allowPersonal: true } }
  return { userData, edition, launched, identity, host, lookups: () => lookups, answer: (profile?: string) => answer({ identity, profile }) }
}

test('A Team Profile without a Cowork session can start sign-in from the account menu', async t => {
  const f = await setup(t, 'team')
  assert.equal(f.edition.state().edition, 'team')
  assert.equal(f.edition.state().name, undefined)
  assert.equal(f.edition.state().avatarUrl, undefined, 'signed out: no picture')
  const login = f.edition.action('team')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.lookups(), 1)
  f.answer('device-profile')
  await login
  assert.equal(f.edition.state().name, 'Member')
  // NOTICE 2026-12-12: base's same-origin picture route, without `?v=` (Fig has no digest).
  assert.equal(f.edition.state().avatarUrl, '/fig-cowork/team/v1/members/m/avatar')
  await f.edition.action('team')
  assert.equal(f.lookups(), 1, 'an active Team Profile does not start a duplicate login')
})

test('Return to Personal during the startup Cowork lookup wins: the late answer starts nothing', async t => {
  const f = await setup(t)
  const starting = f.edition.start()
  assert.ok(f.edition.busy, 'the startup lookup is the edition task')
  while (f.lookups() === 0) await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.edition.screen, 'signing-in')
  const personal = f.edition.action('personal')
  f.answer('device-profile')
  await Promise.all([starting, personal])
  assert.deepEqual(f.launched, ['/personal'], 'only the personal DSH runs')
  assert.equal(f.edition.selected, false)
  assert.deepEqual(JSON.parse(await readFile(join(f.userData, 'cowork', 'edition.json'), 'utf8')), { edition: 'personal' })
})

test('Check Again during the startup lookup waits for it instead of a second lookup with the same grant', async t => {
  const f = await setup(t)
  const starting = f.edition.start()
  while (f.lookups() === 0) await new Promise(resolve => setImmediate(resolve))
  const check = f.edition.action('check')
  f.answer('device-profile')
  await Promise.all([starting, check])
  assert.equal(f.lookups(), 1)
  assert.deepEqual(f.launched, [join(f.userData, 'fig-cowork', 'profiles', 'device-profile')])
})

test('A started Team Profile is written with the team look, replacing an earlier descriptor\'s (QA16)', async t => {
  const f = await setup(t)
  const home = join(f.userData, 'fig-cowork', 'profiles', 'device-profile')
  await mkdir(join(home, 'fig'), { recursive: true })
  await writeFile(join(home, 'fig', 'profile.json'), JSON.stringify({ schema: 1, edition: 'team', shell: { pinnedPanels: [] } }))
  const starting = f.edition.start()
  while (f.lookups() === 0) await new Promise(resolve => setImmediate(resolve))
  f.answer('device-profile')
  await starting
  const { shell } = JSON.parse(await readFile(join(home, 'fig', 'profile.json'), 'utf8'))
  assert.deepEqual(shell.pinnedPanels, ['fig-task-activity', 'cowork-market', 'cowork-projects', 'cowork-files', 'cowork-results'])
  assert.equal(shell.pluginMenuActions, false)
  assert.deepEqual(shell.activity, { views: false, figures: false, usage: false, filter: false, sessionGroups: false })
})

test('Contract v1 errors: not wired, a skewed clock and Cowork reasons each get their own screen, and no browser sign-in', async t => {
  const { CoworkApiError, CoworkAuthorizationExpired } = await import('../app/main/cowork-session')
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  let failure: Error = new CoworkApiError('not_wired')
  let opened = 0
  const session = { current: async () => { throw failure } } as unknown as CoworkSession
  const host: EditionHost = {
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => undefined, quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => { opened++ },
    trash: async () => {}, stop: async () => {}, launch: async () => {}, changed: () => {}, pageChanged: () => {}, log: () => {}
  }
  const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'cowork-desktop' })
  await edition.action('team')
  assert.equal(edition.state().screen, 'not-wired')
  failure = new CoworkAuthorizationExpired('clock_skew')
  await edition.action('check')
  assert.equal(edition.state().screen, 'clock')
  await edition.action('team')
  assert.equal(edition.state().screen, 'clock', 'signing in again does not fix the clock')
  assert.equal(opened, 0, 'no browser sign-in for a skewed clock')
  failure = new CoworkApiError('restricted_session', '请先在 Cowork 网页完成两步验证')
  await edition.action('check')
  assert.equal(edition.state().screen, 'unavailable')
  assert.equal(edition.state().reason, '请先在 Cowork 网页完成两步验证')
})

test('every action Cowork signs with x-cowork-confirm has a dialog question (contract v1 and v1.1, model_api and credential_revoke)', () => {
  assert.equal(confirmedActions.size, 21)
  // Fig NOTICE 2026-12-16: the R&D shell's four new actions, Cowork's wording; the old three stay one more version.
  assert.equal(confirmationMessage('score_mark'), '把这个 issue 计分，或取消计分？')
  assert.equal(confirmationMessage('change_claimant'), '更改认领人？')
  assert.equal(confirmationMessage('verify_resolve'), '处理待核实？')
  assert.equal(confirmationMessage('reissue'), '冲正后重发积分？')
  assert.equal(confirmationMessage('retier'), '确认档位？')
  for (const old of ['merge', 'split_activate', 'reassign_reviewer']) assert.equal(confirmationMessage(old), undefined, old)
  assert.equal(confirmationMessage('model_api'), '修改你的个人模型 API？')
  assert.equal(confirmationMessage('recall'), '收回这项 Cowork 任务的认领？')
  assert.equal(confirmationMessage('mobile_approval'), '修改这台设备的手机审批开关？')
  assert.equal(confirmationMessage('credential_revoke'), '吊销你的设备凭据？')
  for (const action of confirmedActions) assert.ok(confirmationMessage(action), action)
  assert.equal(confirmationMessage('progress'), undefined)
})

test('a browser sign-in may take ten minutes, second factor included', () => {
  assert.equal(loginWait, 600_000)
})

test('the confirmation target is display only: optional, cleaned and shortened, and only another type is refused', () => {
  assert.equal(confirmationTarget(undefined), undefined)
  assert.equal(confirmationTarget('  '), undefined)
  assert.equal(confirmationTarget('测试任务·（甲）, 第 2 轮'), '测试任务·（甲）, 第 2 轮')
  assert.equal(confirmationTarget('a\u0000b\u200bc\n d'), 'a b c d')
  assert.equal((confirmationTarget('x'.repeat(200)) as string).length, 160)
  assert.equal(confirmationTarget(42), false)
})

test('a periodic check believes an unexplained 401 only when it repeats; a revoked device stops at once', async t => {
  const { CoworkAuthorizationExpired } = await import('../app/main/cowork-session')
  for (const [code, stopsAt] of [['unauthenticated', 'never'], ['device_revoked', 'first']] as const) {
    const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
    t.after(() => rm(userData, { recursive: true, force: true }))
    await mkdir(join(userData, 'cowork'), { recursive: true })
    await writeFile(join(userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'team' }))
    const identity = { member: 'm', name: 'Member', models: { organizationProviders: [], allowPersonal: true } }
    let calls = 0, stopped = 0
    const lines: string[] = []
    const session = { current: async () => {
      calls++
      if (calls === 2) throw new CoworkAuthorizationExpired(code)
      return { identity, profile: 'p' }
    }, reportPlugins: async () => {} } as unknown as CoworkSession
    const host: EditionHost = {
      userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
      attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => {},
      trash: async () => {}, stop: async () => { stopped++ }, launch: async () => {}, changed: () => {}, pageChanged: () => {},
      log: line => { lines.push(line) }
    }
    const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'fig' })
    await edition.start()
    assert.equal(calls, 1)
    t.mock.timers.enable({ apis: ['setTimeout'] })
    edition.check(false)
    while (calls < 2) await new Promise(resolve => setImmediate(resolve))
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
    if (stopsAt === 'first') {
      assert.equal(stopped, 1, code)
      assert.equal(edition.screen, 'expired')
      assert.match(lines.join('\n'), /sign-in expired \(device_revoked\)/)
    } else {
      assert.equal(stopped, 0, 'not stopped before the second look')
      assert.match(lines.join('\n'), /checking again/)
      t.mock.timers.tick(expiryRecheck)
      while (calls < 3) await new Promise(resolve => setImmediate(resolve))
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
      assert.equal(stopped, 0, 'the second look succeeded, so the team edition keeps running')
      assert.equal(edition.screen, undefined)
    }
    t.mock.timers.reset()
  }
})

test('a reason Cowork gave for an earlier failed sign-in is not shown on a later expired screen', async t => {
  const { CoworkApiError, CoworkAuthorizationExpired } = await import('../app/main/cowork-session')
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  await writeFile(join(userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'team' }))
  const identity = { member: 'm', name: 'Member', models: { organizationProviders: [], allowPersonal: true } }
  const answers: (() => unknown)[] = [
    () => { throw new CoworkApiError('restricted_session', 'Finish two-step setup first') },
    () => ({ identity, profile: 'p' }),
    () => { throw new CoworkAuthorizationExpired('device_revoked') }
  ]
  const options: unknown[] = []
  const session = { current: async (_grant: unknown, option: unknown) => { options.push(option); return answers.shift()!() },
    reportPlugins: async () => {} } as unknown as CoworkSession
  const host: EditionHost = {
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => {},
    trash: async () => {}, stop: async () => {}, launch: async () => {}, changed: () => {}, pageChanged: () => {}, log: () => {}
  }
  const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'fig' })
  await edition.start()
  assert.equal(edition.state().reason, 'Finish two-step setup first')
  await edition.action('check')
  assert.equal(edition.state().screen, undefined)
  edition.check(false)
  while (edition.state().screen !== 'expired') await new Promise(resolve => setImmediate(resolve))
  assert.equal(edition.state().reason, undefined)
  assert.equal((options[2] as { tentative?: boolean }).tentative, true, 'the periodic check asks tentatively first')
})

test('code review 1: two-step setup offers 「去网页完成」 on Cowork\'s page; a sign-in Cowork ended shows its reason', async t => {
  const { CoworkApiError, CoworkAuthorizationExpired } = await import('../app/main/cowork-session')
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  let failure: Error = new CoworkApiError('mfa_rebind_required', '请先在网页重新绑定两步验证', undefined, 403, 'https://cowork.example/account/mfa')
  const opened: string[] = []
  const session = { current: async () => { throw failure } } as unknown as CoworkSession
  const host: EditionHost = {
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => undefined, quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async url => { opened.push(url) },
    trash: async () => {}, stop: async () => {}, launch: async () => {}, changed: () => {}, pageChanged: () => {}, log: () => {}
  }
  const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'cowork-desktop' })
  await edition.action('check')
  await edition.action('team')
  assert.equal(edition.state().screen, 'unavailable')
  assert.equal(edition.state().reason, '请先在网页重新绑定两步验证')
  assert.equal(edition.state().webAction, true)
  await edition.action('web')
  assert.deepEqual(opened, ['https://cowork.example/account/mfa'], 'only the page Cowork named, no browser sign-in')
  failure = new CoworkApiError('restricted_session', 'Recovery in progress')
  await edition.action('check')
  assert.equal(edition.state().webAction, undefined, 'no page named: no button')
  await edition.action('web')
  assert.equal(opened.length, 1)
  failure = new CoworkAuthorizationExpired('session_expired', '你的密码已重置，请重新登录。')
  await edition.action('check')
  assert.equal(edition.state().screen, 'expired')
  assert.equal(edition.state().reason, '你的密码已重置，请重新登录。')
})

test('code review 1: a running check that meets a disabled or closed organization stops and shows the reason, not a sign-in', async t => {
  const { CoworkApiError, CoworkAuthorizationExpired } = await import('../app/main/cowork-session')
  for (const failure of [new CoworkApiError('org_closed', '组织已注销', undefined, 403),
    new CoworkAuthorizationExpired('session_expired', '两步验证已清除，请重新登录。')]) {
    const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
    t.after(() => rm(userData, { recursive: true, force: true }))
    await mkdir(join(userData, 'cowork'), { recursive: true })
    await writeFile(join(userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'team' }))
    const identity = { member: 'm', name: 'Member', models: { organizationProviders: [], allowPersonal: true } }
    let calls = 0, stopped = 0
    const session = { current: async () => {
      if (++calls >= 2) throw failure
      return { identity, profile: 'p' }
    }, reportPlugins: async () => {} } as unknown as CoworkSession
    const host: EditionHost = {
      userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
      attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => {},
      trash: async () => {}, stop: async () => { stopped++ }, launch: async () => {}, changed: () => {}, pageChanged: () => {}, log: () => {}
    }
    const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'fig' })
    await edition.start()
    t.mock.timers.enable({ apis: ['setTimeout'] })
    edition.check(false)
    while (calls < 2) await new Promise(resolve => setImmediate(resolve))
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
    if (failure instanceof CoworkApiError) {
      assert.equal(stopped, 1, 'stopped at once')
      assert.equal(edition.state().screen, 'unavailable')
      assert.equal(edition.state().reason, '组织已注销')
    } else {
      t.mock.timers.tick(expiryRecheck)
      while (calls < 3) await new Promise(resolve => setImmediate(resolve))
      for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
      assert.equal(edition.state().screen, 'expired')
      assert.equal(edition.state().reason, '两步验证已清除，请重新登录。')
    }
    t.mock.timers.reset()
  }
})

test('U6 12-06: a plugin\'s "Sign in again" stops the team workbench and shows the sign-in screen; the personal edition ignores it', async t => {
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  await writeFile(join(userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'team' }))
  const identity = { member: 'm', name: 'Member', models: { organizationProviders: [], allowPersonal: true } }
  const session = { current: async () => ({ identity, profile: 'p' }), reportPlugins: async () => {} } as unknown as CoworkSession
  let stopped = 0
  const host: EditionHost = {
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => {},
    trash: async () => {}, stop: async () => { stopped++ }, launch: async () => {}, changed: () => {}, pageChanged: () => {}, log: () => {}
  }
  const edition = new EditionController(host, session, { issuer: 'https://cowork.example', origin: 'https://cowork.example', clientId: 'fig' })
  await edition.start()
  assert.equal(edition.state().screen, undefined)
  edition.signInAgain()
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(stopped, 1)
  assert.equal(edition.state().screen, 'expired')
  edition.signInAgain()
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(stopped, 1, 'already on the sign-in screen')

  const personal = await setup(t, 'personal')
  await writeFile(join(personal.userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'personal' }))
  personal.edition.signInAgain()
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  assert.equal(personal.edition.state().screen, undefined)
})

test('model refusals recheck the active Profile; banner clicks survive an in-flight check and respect a mode switch', async t => {
  for (const switchMode of [false, true]) {
    const f = await setup(t)
    const stop = t.mock.method(f.host, 'stop', async () => {})
    const starting = f.edition.start()
    while (!f.lookups()) await new Promise(resolve => setImmediate(resolve))
    f.answer('p')
    await starting
    f.host.attached = () => false
    f.edition.check(false, 'old-profile')
    assert.equal(f.lookups(), 1)
    f.edition.check(false, 'p')
    f.edition.check(false, 'p')
    assert.equal(f.lookups(), 2, 'one running check, even before a view is attached')
    const switching = switchMode ? f.edition.action('personal') : undefined
    const clicks = [f.edition.signInAgain(), f.edition.signInAgain()]
    f.answer('p')
    await Promise.all([...clicks, switching])
    assert.equal(stop.mock.callCount(), 1)
    assert.equal(f.edition.state().screen, switchMode ? undefined : 'expired')
    assert.equal(f.edition.selected, !switchMode)
  }
})

test('audit F-1: after Cowork restricts the account, an offline cold start or Check Again does not launch the team Profile', async t => {
  const { CoworkSession } = await import('../app/main/cowork-session')
  const { coworkConnection } = await import('../app/main/cowork-login')
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  await writeFile(join(userData, 'cowork', 'edition.json'), JSON.stringify({ edition: 'team' }))
  const config = coworkConnection({ issuer: 'https://login.example/realms/test', origin: 'https://team.example', clientId: 'desktop' }, false)!
  const now = 1_000_000_000
  const identity = { member: 'm1', name: 'Member', organization: { id: 't1', name: 'Team' }, models: { organizationProviders: [], allowPersonal: false }, plugins: {} }
  const records = new Map<string, unknown>([
    ['session', { issuer: config.issuer, origin: config.origin, grant: { access: 'synthetic-access', refresh: 'synthetic-refresh', expires: now + 3_600_000 }, lastUsed: now, deviceId: 'device-1' }],
    ['device', { member: 'm1', tenant: 't1', id: 'device-1', profile: 'profile-1', privateKey: 'unused', publicKey: 'unused' }],
    ['plugin-grant', { device: 'device-1', profile: 'profile-1', identity, version: 1, fetchedAt: now - 1000, tickets: { tasks: { synthetic: true } },
      manifest: { group: 'fig-cowork', grantVersion: 1, trustedKeys: [], packages: [] } }]
  ])
  const vault = {
    async read<T>(key: string) { return structuredClone(records.get(key)) as T | undefined },
    async save(key: string, value: unknown) { records.set(key, structuredClone(value)) },
    async clear(key: string) { records.delete(key) }
  }
  let network: 'down' | 'restricted' = 'down'
  const session = new CoworkSession(config, vault, async () => {
    if (network === 'down') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
    return Response.json({ type: '/problems/restricted_session', code: 'forbidden', reason: '账户已被限制' }, { status: 403 })
  }, () => now)
  const launched: string[] = []
  const controller = () => new EditionController({
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => undefined, quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async () => 0, errorBox: () => {}, openExternal: async () => {},
    trash: async () => {}, stop: async () => {}, launch: async home => { launched.push(home) }, changed: () => {}, pageChanged: () => {}, log: () => {}
  }, session, config)
  // Before any restriction, the offline window works as designed.
  assert.equal(await controller().start(), true)
  assert.equal(launched.length, 1)
  network = 'restricted'
  const restricted = controller()
  await restricted.start()
  assert.equal(restricted.state().screen, 'unavailable')
  assert.equal(launched.length, 1)
  assert.equal(records.has('plugin-grant'), false, 'the offline grant and its job tickets are gone')
  network = 'down'
  await restricted.action('check')
  assert.equal(launched.length, 1, 'Check Again while offline does not bring the workbench back')
  const cold = controller()
  await cold.start()
  assert.equal(launched.length, 1, 'an offline cold start does not launch either')
  assert.notEqual(cold.state().screen, undefined)
})

test('audit F-4: the dialog for a signed request is Cowork\'s confirm preview; the plugin target is only a note', async t => {
  const preview = { action: 'assign', operationId: 'itemsAssign', bodySha256: 'a'.repeat(43), title: '指派任务',
    lines: [{ label: '任务', value: '「标题甲」' }, { label: '指派给', value: '成员乙' }] }
  assert.deepEqual(previewDialog(preview, 'Plugin title'), { message: '指派任务', detail: '任务：「标题甲」\n指派给：成员乙\n插件附注：Plugin title' })
  assert.deepEqual(previewDialog({ title: '认领任务', lines: [] }, undefined), { message: '认领任务', detail: '' })
  // A note that repeats a line's value (or the title) is not shown again.
  assert.deepEqual(previewDialog(preview, '标题甲'), { message: '指派任务', detail: '任务：「标题甲」\n指派给：成员乙' })
  assert.deepEqual(previewDialog({ title: '把 org/repo 设为默认 issue 仓库', lines: [{ label: '项目', value: '项目丙' }] }, 'org/repo'),
    { message: '把 org/repo 设为默认 issue 仓库', detail: '项目：项目丙' })
  assert.equal(previewMismatch(preview, 'assign', { bodySha256: 'a'.repeat(43) }), undefined)
  assert.equal(previewMismatch(preview, 'reassign_reviewer', { bodySha256: 'a'.repeat(43) }), 'action')
  assert.equal(previewMismatch(preview, 'assign', { bodySha256: 'b'.repeat(43) }), 'bodySha256')
  assert.equal(previewMismatch(preview, 'assign', {}), 'bodySha256', 'no body is signed `-`')
  assert.equal(previewMismatch({ ...preview, bodySha256: '-' }, 'assign', {}), undefined)

  const f = await setup(t, 'team')
  const login = f.edition.action('team')
  while (f.lookups() === 0) await new Promise(resolve => setImmediate(resolve))
  f.answer('device-profile')
  await login
  const asked: any[] = [], previews: any[] = [], logged: string[] = []
  f.host.ask = async options => { asked.push(options); return 1 }
  f.host.log = line => { logged.push(line) }
  let answer: () => Promise<any> = async () => preview
  ;(f.edition as any).session.confirmPreview = async (profile: string, request: unknown) => { previews.push([profile, request]); return answer() }
  const signed = { method: 'POST', path: '/team/v1/items/it_1/assignment', resource: { route: '/team/v1/items/{itemId}/assignment', ids: [{ name: 'itemId', value: 'it_1' }] },
    bodySha256: 'a'.repeat(43), body: '{"memberId":"m_2"}' }
  const confirm = () => f.edition.confirmTeamAction('device-profile', 'assign', 'Shown title', undefined, signed)

  // Consistent: Cowork's title and lines are the dialog; the plugin's target is the last line, as a note.
  assert.equal(await confirm(), true)
  assert.deepEqual(previews, [['device-profile', signed]])
  assert.equal(asked[0].message, '指派任务')
  assert.equal(asked[0].detail, '任务：「标题甲」\n指派给：成员乙\n插件附注：Shown title')

  // Not consistent: another action, or another body digest. Refused without a dialog, never the plugin's text.
  for (const wrong of [{ ...preview, action: 'reassign_reviewer' }, { ...preview, bodySha256: 'b'.repeat(43) }]) {
    answer = async () => wrong
    await assert.rejects(confirm(), (error: unknown) => error instanceof ConfirmPreviewRefused)
  }
  // Cowork refuses the preview: 404 (not visible), 422 of both types, 400. Refused, no dialog.
  for (const [status, code] of [[404, 'not_found'], [422, 'confirmation_not_required'], [422, 'unknown_operation'], [400, 'validation_failed']] as const) {
    answer = async () => { throw new CoworkApiError(code, undefined, undefined, status) }
    await assert.rejects(confirm(), (error: unknown) => error instanceof ConfirmPreviewRefused && error.reason === `${status} ${code}`)
  }
  // The network or a 5xx is not a refusal by Cowork: it goes on as it is (the bridge answers 503), still without a dialog.
  answer = async () => { throw new Error('COWORK_NETWORK') }
  await assert.rejects(confirm(), (error: unknown) => !(error instanceof ConfirmPreviewRefused) && (error as Error).message === 'COWORK_NETWORK')
  answer = async () => { throw new CoworkApiError('unavailable', undefined, undefined, 503) }
  await assert.rejects(confirm(), (error: unknown) => !(error instanceof ConfirmPreviewRefused))
  assert.equal(asked.length, 1, 'only the consistent preview opened a dialog')
  assert.ok(logged.some(line => line === 'confirm preview refused for assign: action differs'))
  assert.ok(logged.some(line => line === 'confirm preview failed for assign: 422 unknown_operation'))
  // After a failure the next confirmation is asked again (the one-dialog guard is released).
  answer = async () => preview
  assert.equal(await confirm(), true)
  // A plain /confirm (nothing to sign) keeps Fig's own question and asks Cowork nothing.
  const count = previews.length
  assert.equal(await f.edition.confirmTeamAction('device-profile', 'abandon', 'Task', undefined), true)
  assert.equal(previews.length, count)
  assert.equal(asked.at(-1).message, '放弃这项任务？')
  // An action that also changes the code platform keeps Fig's effect line above Cowork's lines (Cowork 12-16).
  answer = async () => ({ ...preview, action: 'change_claimant', bodySha256: '-', title: '更改认领人', lines: [{ label: '任务', value: '「标题甲」' }] })
  assert.equal(await f.edition.confirmTeamAction('device-profile', 'change_claimant', undefined, undefined,
    { method: 'POST', path: '/team/v1/rd/items/it_1/claimant', resource: { route: '/team/v1/rd/items/{itemId}/claimant', ids: [{ name: 'itemId', value: 'it_1' }] } }), true)
  assert.equal(asked.at(-1).message, '更改认领人')
  assert.equal(asked.at(-1).detail, '会在代码平台上改指派。\n任务：「标题甲」')
})

test('开发版插件: the switch shows only where the connection file offers the test channel, saves per Mac and restarts a running team Profile', async t => {
  const { CoworkSession } = await import('../app/main/cowork-session')
  const { coworkConnection } = await import('../app/main/cowork-login')
  const { pluginChannelPreference } = await import('../app/main/edition-controller')
  const userData = await mkdtemp(join(tmpdir(), 'fig-edition-'))
  t.after(() => rm(userData, { recursive: true, force: true }))
  await mkdir(join(userData, 'cowork'), { recursive: true })
  const vault = { read: async () => undefined, save: async () => {}, clear: async () => {} }
  const asked: string[] = [], logged: string[] = []
  let answer = 0, stops = 0
  const host: EditionHost = {
    userData, profileHome: (profile: string) => join(userData, 'fig-cowork', 'profiles', profile), personalHome: () => '/personal', profileEdition: () => 'personal', quitting: () => false, blocked: () => false,
    attached: () => true, confirmChange: async () => true, ask: async options => { asked.push(String(options.message)); return answer },
    errorBox: () => {}, openExternal: async () => {}, trash: async () => {}, stop: async () => { stops++ }, launch: async () => {},
    changed: () => {}, pageChanged: () => {}, log: line => { logged.push(line) }
  }
  const file = { issuer: 'https://login.example/realms/lab', origin: 'https://lab.example', clientId: 'desktop' }
  // Not offered: no switch, and the actions do nothing.
  const plainConfig = coworkConnection(file, false)!
  const plain = new EditionController(host, new CoworkSession(plainConfig, vault as any), plainConfig)
  assert.equal(plain.state().devPlugins, undefined)
  await plain.action('devPluginsOn')
  assert.deepEqual(asked, [])
  // Offered: off by default; turning it on asks first, and Cancel changes nothing.
  const config = coworkConnection({ ...file, pluginChannel: 'test' }, false)!
  const session = new CoworkSession(config, vault as any)
  const edition = new EditionController(host, session, config)
  assert.equal(edition.state().devPlugins, 'off')
  await edition.action('devPluginsOn')
  assert.equal(asked.length, 1)
  assert.equal(edition.state().devPlugins, 'off', 'cancelled')
  answer = 1
  await edition.action('devPluginsOn')
  assert.equal(edition.state().devPlugins, 'on')
  assert.equal(session.pluginTestChannel, true)
  assert.deepEqual(JSON.parse(await readFile(pluginChannelPreference(userData), 'utf8')), { test: true })
  assert.equal(stops, 0, 'no team Profile running: nothing restarts')
  await edition.action('devPluginsOff')
  assert.equal(edition.state().devPlugins, 'off')
  assert.equal(session.pluginTestChannel, false)
  assert.deepEqual(JSON.parse(await readFile(pluginChannelPreference(userData), 'utf8')), { test: false })
  assert.deepEqual(logged, ['development plugins on', 'development plugins off'])
  // The session refuses the channel where the file does not offer it.
  const refused = new CoworkSession(plainConfig, vault as any)
  refused.setPluginTestChannel(true)
  assert.equal(refused.pluginTestChannel, false)
})
