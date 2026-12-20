import { join } from 'node:path'
import { DirectorySettings, contains, existingDirectory } from './directory-settings'

// The team edition's folders (discussion 20261212-16, 方案 v2; user 2026-12-14 「需要放开可配置」): each team Profile keeps
// its own startup folder and extra skill folder, in the Profile's own data (`<home>/fig/directories/`), so they are per
// member and per Mac and leave with the Profile. One not set yet follows the personal edition's. The two editions may use
// the same folders: the settings page says so, and Fig asks before saving a startup folder that overlaps the other one.

export const teamDirectorySettings = (home: string) => new DirectorySettings(join(home, 'fig', 'directories'))

/** What the settings page shows for a team Profile's folders (fig-skin config `teamDirectories`). */
export interface TeamDirectoryState {
  /** The startup folder is the personal edition's, as none was set for the team. */
  startupInherited: boolean
  /** The extra skill folder is the personal edition's (none chosen or cleared for the team). */
  skillsInherited: boolean
  /** The team and personal startup folders are the same or one holds the other. */
  overlap: boolean
}

export interface TeamFolders extends TeamDirectoryState {
  startup: string; skillDirectory?: string
  /** The team's own startup folder, set but unavailable this start (the personal one is used); the setting is kept. */
  unavailableStartup?: string
}

/** Whether two folders are the same or one holds the other. */
export const overlapping = (a: string, b: string) => contains(a, b) || contains(b, a)

/** The folders a team Profile runs with: its own where set and usable, else the personal ones. One set but unavailable
 * (disk unplugged) is reported, as the personal edition reports its own, rather than shown as inherited. */
export async function teamFolders(team: DirectorySettings, personal: { startup: string; skillDirectory?: string }): Promise<TeamFolders> {
  const saved = await team.read().catch(() => ({ schema: 1 as const, startup: undefined }))
  const own = saved.startup ? await existingDirectory(saved.startup).catch(() => undefined) : undefined
  const chosen = await team.hasSkillChoice()
  const skills = chosen ? await team.readSkillDirectory() : undefined
  const startup = own ?? personal.startup
  return {
    startup, skillDirectory: chosen ? skills && await existingDirectory(skills).catch(() => undefined) : personal.skillDirectory,
    startupInherited: !saved.startup, skillsInherited: !chosen, overlap: overlapping(startup, personal.startup),
    ...(saved.startup && own === undefined ? {unavailableStartup: saved.startup} : {})
  }
}

/** The folders the edition about to start runs with (index.ts applies them before each DSH start). */
export interface EditionFolders {
  startup: string
  skillDirectory?: string
  /** The team Profile's folder state for the settings page; none in the personal edition. */
  teamDirectories?: TeamDirectoryState
  /** A default Workspace chosen apart from the startup folder and still there; unset, it follows the startup folder (Cowork #62). */
  ownDefaultWorkspace?: string
  /** The team's own startup folder, set but unavailable this start. */
  unavailableStartup?: string
}

/** The personal folders, or a team Profile's own where set (`home` is the team Profile's DSH home). A chosen folder that
 * is gone (disk unplugged) is left out for this start; the choice is kept. */
export async function editionFolders(team: boolean, home: string, personal: DirectorySettings, personalStartup: string): Promise<EditionFolders> {
  const ownDefaultWorkspace = await (team ? teamDirectorySettings(home) : personal).read()
    .then(value => value.defaultWorkspace && existingDirectory(value.defaultWorkspace)).catch(() => undefined) || undefined
  const personalSkills = await personal.readSkillDirectory().then(path => path && existingDirectory(path)).catch(() => undefined) || undefined
  if (!team) return { startup: personalStartup, skillDirectory: personalSkills, ownDefaultWorkspace }
  const folders = await teamFolders(teamDirectorySettings(home), { startup: personalStartup, skillDirectory: personalSkills })
  return { startup: folders.startup, skillDirectory: folders.skillDirectory, ownDefaultWorkspace, unavailableStartup: folders.unavailableStartup,
    teamDirectories: { startupInherited: folders.startupInherited, skillsInherited: folders.skillsInherited, overlap: folders.overlap } }
}
