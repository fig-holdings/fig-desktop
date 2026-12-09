import assert from 'node:assert/strict'
import test from 'node:test'
import { extensionGroups, extensionPackageNames } from '../harness/fig-skin/client-extension-plugins.js'

const pkg = (name, group, extra = {}) => ({ name, version: '1.0.0', source: 'package', origin: `${name}.tgz`, required: false, status: 'ready', group, ...extra })

test('Extensions tab: one section per plugin group, named by fig.groupTitle, base layer apart from business plugins', () => {
  const groups = extensionGroups([
    pkg('@acme/core', 'acme-tools', { groupTitle: '示例工具' }),
    pkg('@acme/notes', 'acme-tools', { plugin: 'notes', pluginTitle: '笔记' }),
    pkg('@acme/export', 'acme-tools', { plugin: 'export', pluginTitle: '导出', status: 'off', reason: '已关闭 / Off' }),
    pkg('@other/core', 'other'),
    pkg('@solo/plugin', undefined)])
  assert.deepEqual(groups.map(group => [group.id, group.title, group.base.map(item => item.name), group.business.map(unit => [unit.id, unit.title])]), [
    ['acme-tools', '示例工具', ['@acme/core'], [['notes', '笔记'], ['export', '导出']]],
    ['other', 'other', ['@other/core'], []]], 'A group without a title shows its id; a package outside any group stays in 已安装')
  assert.deepEqual(extensionPackageNames(groups), ['@acme/core', '@acme/notes', '@acme/export', '@other/core'])
  assert.deepEqual(extensionGroups([]), [])
})
