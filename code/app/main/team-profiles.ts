import { existsSync } from 'node:fs'
import { mkdir, readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'

// Where team Profiles live (discussion 20261212-16, user 2026-12-14): `~/.fig-cowork/profiles/<Profile>`, beside the personal
// `~/.fig`, no longer inside Electron's userData (`<userData>/cowork/profiles/<Profile>`). Each Profile is moved once, with
// no DSH running on it, by a rename on the same disk; its plugins link again from the new place at the next start, as after
// the personal data folder moves (bundles.ts, external-plugins.ts compare the link paths).

export const legacyProfilesRoot = (userData: string) => join(userData, 'cowork', 'profiles')
export const profilesRoot = (teamRoot: string) => join(teamRoot, 'profiles')

/**
 * The DSH home of `profile`: the new place, or the old one while a Profile there could not be moved (another disk).
 * @param legacy the old `<userData>/cowork/profiles` @param current the new `<team root>/profiles`
 */
export function profileHome(profile: string, legacy: string, current: string): string {
  const moved = join(current, profile), old = join(legacy, profile)
  return !existsSync(moved) && existsSync(old) ? old : moved
}

/**
 * Moves every Profile in `legacy` that `current` does not have yet. Run before any team DSH starts. A Profile that cannot be
 * renamed (another disk, permissions) stays where it is and is used there; returns what moved and what stayed.
 */
export async function moveTeamProfiles(legacy: string, current: string): Promise<{ moved: string[], kept: string[] }> {
  const moved: string[] = [], kept: string[] = []
  let entries: string[]
  try { entries = (await readdir(legacy, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name) } catch { return { moved, kept } }
  if (!entries.length) return { moved, kept }
  await mkdir(current, { recursive: true, mode: 0o700 })
  for (const name of entries) {
    if (existsSync(join(current, name))) { kept.push(name); continue }
    try { await rename(join(legacy, name), join(current, name)); moved.push(name) } catch { kept.push(name) }
  }
  return { moved, kept }
}
