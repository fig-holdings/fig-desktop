import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm, mkdir, readFile, readlink, realpath, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { moveTeamProfiles, profileHome } from '../app/main/team-profiles'

// Team Profiles move from <userData>/cowork/profiles to ~/.fig-cowork/profiles (user 2026-12-14).

test('each Profile moves once with its files and relative links; one already in the new place is left alone', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-team-profiles-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = join(root, 'userData', 'cowork', 'profiles'), current = join(root, '.fig-cowork', 'profiles')
  await mkdir(join(legacy, 'a', 'fig', 'external', 'p'), { recursive: true })
  await writeFile(join(legacy, 'a', 'fig', 'profile.json'), '{"edition":"team"}')
  await mkdir(join(legacy, 'a', 'profiles', 'web', 'node_modules'), { recursive: true })
  await symlink('../../../fig/external/p', join(legacy, 'a', 'profiles', 'web', 'node_modules', 'p'))
  await mkdir(join(legacy, 'b'), { recursive: true }); await mkdir(join(current, 'b'), { recursive: true })
  assert.deepEqual(await moveTeamProfiles(legacy, current), { moved: ['a'], kept: ['b'] })
  assert.equal(await readFile(join(current, 'a', 'fig', 'profile.json'), 'utf8'), '{"edition":"team"}')
  assert.equal(await realpath(join(current, 'a', 'profiles', 'web', 'node_modules', 'p')), join(current, 'a', 'fig', 'external', 'p'))
  assert.equal(await readlink(join(current, 'a', 'profiles', 'web', 'node_modules', 'p')), '../../../fig/external/p')
  assert.equal(profileHome('a', legacy, current), join(current, 'a'))
  assert.equal(profileHome('new', legacy, current), join(current, 'new'), 'a new Profile starts in the new place')
  assert.deepEqual(await moveTeamProfiles(legacy, current), { moved: [], kept: ['b'] }, 'running again moves nothing')
})

test('a Profile left in the old place is used there; no old folder moves nothing', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'fig-team-profiles-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = join(root, 'old'), current = join(root, 'new')
  assert.deepEqual(await moveTeamProfiles(legacy, current), { moved: [], kept: [] })
  await mkdir(join(legacy, 'stuck'), { recursive: true })
  assert.equal(profileHome('stuck', legacy, current), join(legacy, 'stuck'))
})
