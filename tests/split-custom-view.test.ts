/**
 * 分屏自定义视图通道回归（2026-12-05）：
 * 数字员工群聊/单聊的「任务列表」从浮动竖条改成右侧分屏 tab（`kind:'custom'`）。
 * 公共层不依赖业务模块，只认 key / label；本测试守住 tab 去重键与显示文案的口径，
 * 避免以后有人改坏 splitTabKeyOf 导致「任务列表」与工作目录 tab 串号或重复开。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  splitTabKeyOf,
  splitTabLabel,
  splitTabTitle,
  type SplitTarget,
} from '../dasep-component/src/chat-view/split/types.ts'

const taskTab: SplitTarget = { kind: 'custom', key: 'team-task-list', label: '任务列表 · 云栖软件交付团队' }
const folderTab: SplitTarget = { kind: 'folder', path: 'C:\\Users\\Administrator\\.dasep\\workspaces\\team-x' }

test('C1 custom tab 去重按 key：同一个任务列表反复点只开一个 tab', () => {
  assert.equal(splitTabKeyOf(taskTab), splitTabKeyOf({ ...taskTab }))
  assert.equal(splitTabKeyOf(taskTab), 'custom:team-task-list')
})

test('C2 custom 与 folder / url tab 不串号（工作目录与任务列表各占一个 tab）', () => {
  assert.notEqual(splitTabKeyOf(taskTab), splitTabKeyOf(folderTab))
  assert.notEqual(
    splitTabKeyOf(taskTab),
    splitTabKeyOf({ kind: 'url', url: 'https://example.com' }),
  )
})

test('C3 不同群聊的 key 不同 → 互不覆盖（群聊 A/B 各有自己的任务列表）', () => {
  const b: SplitTarget = { kind: 'custom', key: 'team-task-list-b', label: '任务列表 · B 群' }
  assert.notEqual(splitTabKeyOf(taskTab), splitTabKeyOf(b))
})

test('C4 tab 显示名 / 悬浮提示走宿主给的 label，不解析成路径', () => {
  assert.equal(splitTabLabel(taskTab), taskTab.label)
  assert.equal(splitTabTitle(taskTab), taskTab.label)
})
