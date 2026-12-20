import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, mkdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DirectorySettings } from '../app/main/directory-settings'
import { editionFolders, overlapping, teamDirectorySettings, teamFolders } from '../app/main/team-directories'

// The team edition's folders (discussion 20261212-16, 方案 v2; user 2026-12-14).

test('a team Profile without its own folders uses the personal ones, and says so', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-team-dirs-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const personal = join(root, 'personal'); await mkdir(personal)
  const folders = await teamFolders(teamDirectorySettings(join(root, 'home')), { startup: personal, skillDirectory: join(root, 'skills') })
  assert.deepEqual(folders, { startup: personal, skillDirectory: join(root, 'skills'), startupInherited: true, skillsInherited: true, overlap: true })
})

test('its own folders apply to the team Profile only; a cleared skill folder stays cleared', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-team-dirs-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const personal = join(root, 'personal'), team = join(root, 'team'), skills = join(root, 'team-skills')
  for (const path of [personal, team, skills]) await mkdir(path)
  const home = join(root, 'home'), settings = teamDirectorySettings(home)
  assert.ok(settings instanceof DirectorySettings)
  await settings.commit('startup', team, { startup: personal, dshHome: home }, '0')
  await settings.commit('skillDirectory', skills, { startup: personal, dshHome: home }, '0')
  assert.deepEqual(await teamFolders(settings, { startup: personal, skillDirectory: personal }),
    { startup: team, skillDirectory: skills, startupInherited: false, skillsInherited: false, overlap: false })
  await settings.writeSkillDirectory(undefined)
  assert.equal((await teamFolders(settings, { startup: personal, skillDirectory: personal })).skillDirectory, undefined, 'cleared, not the personal one')
  // The personal settings (another folder) are untouched.
  assert.equal(await new DirectorySettings(root).readSkillDirectory(), undefined)
})

test('a team startup folder that is unavailable falls back to the personal one and is reported; nested folders overlap', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-team-dirs-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const personal = join(root, 'personal'); await mkdir(personal)
  const settings = teamDirectorySettings(join(root, 'home'))
  await settings.saveStartup(join(root, 'gone'))
  const folders = await teamFolders(settings, { startup: personal })
  assert.equal(folders.startup, personal)
  // Reported as unavailable, not shown as inherited (review 15, A1).
  assert.equal(folders.unavailableStartup, join(root, 'gone'))
  assert.equal(folders.startupInherited, false)
  assert.equal(overlapping(personal, join(personal, 'team')), true)
  assert.equal(overlapping(join(personal, 'team'), personal), true)
  assert.equal(overlapping(join(root, 'a'), join(root, 'ab')), false)
})

test('editionFolders: the personal folders, or the team Profile\'s; a chosen default Workspace only while it is there (review 15)', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-team-dirs-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const personalStartup = join(root, 'personal'), apart = join(root, 'apart'), skills = join(root, 'skills'), home = join(root, 'home')
  for (const path of [personalStartup, apart, skills]) await mkdir(path)
  const personal = new DirectorySettings(join(root, 'user-data'))
  await mkdir(join(root, 'user-data'))
  await writeFile(personal.path, JSON.stringify({ schema: 1, defaultWorkspace: apart }))
  await personal.writeSkillDirectory(skills)
  assert.deepEqual(await editionFolders(false, home, personal, personalStartup),
    { startup: personalStartup, skillDirectory: skills, ownDefaultWorkspace: apart })
  await writeFile(personal.path, JSON.stringify({ schema: 1, defaultWorkspace: join(root, 'gone') }))
  assert.equal((await editionFolders(false, home, personal, personalStartup)).ownDefaultWorkspace, undefined, 'a gone folder follows the startup folder this start')
  // The team Profile: its own default Workspace choice, not the personal one; the personal folders where it has none.
  const team = await editionFolders(true, home, personal, personalStartup)
  assert.deepEqual(team, { startup: personalStartup, skillDirectory: skills, ownDefaultWorkspace: undefined, unavailableStartup: undefined,
    teamDirectories: { startupInherited: true, skillsInherited: true, overlap: true } })
})
