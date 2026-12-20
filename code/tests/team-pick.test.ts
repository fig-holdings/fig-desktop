import assert from 'node:assert/strict'
import test from 'node:test'
import { teamPickDefaultPath } from '../app/main/team-pick'

test('audit F-3: on Windows the team file dialog starts only in a drive-letter folder, never a share or device path', () => {
  for (const value of ['\\\\host\\share', '//host/share', '\\\\?\\C:\\Users', '\\\\.\\pipe\\x', '\\\\?\\UNC\\host\\share', '/\\host\\share',
    '\\/host/share', '\\Users\\me', 'C:relative', 'relative\\path', '', 'C:\\a\0b', 42, undefined])
    assert.equal(teamPickDefaultPath(value, 'win32'), undefined, JSON.stringify(value))
  assert.equal(teamPickDefaultPath('C:\\Users\\me\\Documents', 'win32'), 'C:\\Users\\me\\Documents')
  assert.equal(teamPickDefaultPath('d:/work', 'win32'), 'd:/work')
})

test('audit F-3: elsewhere an absolute path is kept as before', () => {
  assert.equal(teamPickDefaultPath('/Users/me/Documents', 'darwin'), '/Users/me/Documents')
  assert.equal(teamPickDefaultPath('relative', 'darwin'), undefined)
  assert.equal(teamPickDefaultPath('/a\0b', 'darwin'), undefined)
})
