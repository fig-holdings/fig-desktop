import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EditionController, confirmationMessage, confirmationTarget, expiryRecheck, loginWait, type EditionHost } from '../app/main/edition-controller'
import { confirmedActions, type CoworkSession } from '../app/main/cowork-session'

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
    userData, personalHome: () => '/personal', profileEdition: () => profileEdition, quitting: () => false, blocked: () => false,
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
  const login = f.edition.action('team')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.lookups(), 1)
  f.answer('device-profile')
  await login
  assert.equal(f.edition.state().name, 'Member')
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
  assert.deepEqual(f.launched, [join(f.userData, 'cowork', 'profiles', 'device-profile')])
})

test('A started Team Profile is written with the team look, replacing an earlier descriptor\'s (QA16)', async t => {
  const f = await setup(t)
  const home = join(f.userData, 'cowork', 'profiles', 'device-profile')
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
    userData, personalHome: () => '/personal', profileEdition: () => undefined, quitting: () => false, blocked: () => false,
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
  assert.equal(confirmedActions.size, 20)
  assert.equal(confirmationMessage('model_api'), '修改你的个人模型 API？')
  assert.equal(confirmationMessage('recall'), '收回这项协作任务的认领？')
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
      userData, personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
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
    userData, personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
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
    userData, personalHome: () => '/personal', profileEdition: () => undefined, quitting: () => false, blocked: () => false,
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
      userData, personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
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
    userData, personalHome: () => '/personal', profileEdition: () => 'team', quitting: () => false, blocked: () => false,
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
