import assert from 'node:assert/strict'
import test from 'node:test'
import { extensionGroups, extensionPackageNames, unitSummary } from '../harness/fig-skin/client-extension-plugins.js'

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

test('Extensions tab: English pages take fig.groupTitleEn and fig.pluginTitleEn, falling back to the Chinese titles', () => {
  const plugins = [
    pkg('@acme/core', 'acme-tools', { groupTitle: '示例工具', groupTitleEn: 'Sample tools' }),
    pkg('@acme/notes', 'acme-tools', { plugin: 'notes', pluginTitle: '笔记', pluginTitleEn: 'Notes' }),
    pkg('@acme/export', 'acme-tools', { plugin: 'export', pluginTitle: '导出' })]
  const shown = zh => extensionGroups(plugins, zh).map(group => [group.title, group.business.map(unit => unit.title)])
  assert.deepEqual(shown(false), [['Sample tools', ['Notes', '导出']]])
  assert.deepEqual(shown(true), [['示例工具', ['笔记', '导出']]])
})

test('Extensions tab: a card says what it does in the page language (fig.summary / fig.summaryEn, else description)', () => {
  const both = [pkg('@a/x', 'g', { summary: '中文介绍', summaryEn: 'English line', description: 'Package description' })]
  assert.equal(unitSummary(both, true), '中文介绍')
  assert.equal(unitSummary(both, false), 'English line')
  assert.equal(unitSummary([pkg('@a/x', 'g', { summary: '中文介绍', description: 'Package description' })], false), 'Package description', 'English falls back to description')
  assert.equal(unitSummary([pkg('@a/x', 'g', { description: 'Package description' })], true), 'Package description')
  assert.equal(unitSummary([pkg('@a/x', 'g')], true), '', 'nothing declared: the page uses its own line')
})
