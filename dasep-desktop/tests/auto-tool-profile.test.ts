import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildNotFoundReason,
  filterAssemblySections,
  filterAssemblyTools,
  MAX_CONSECUTIVE_NOT_FOUND,
  NOT_FOUND_SENTINEL,
  USER_BANNER_TEXT,
} from '../host/dasep-auto-tool-profile.ts'

test('buildNotFoundReason: 未达上限 → 提示工具未启用（轻量隐藏）+ 可用工具清单', () => {
  const r = buildNotFoundReason('shell', ['read', 'write', 'edit', 'glob', 'grep'], false)
  assert.equal(r.includes('工具 shell 在当前会话未启用'), true)
  assert.equal(r.includes('read, write, edit, glob, grep'), true)
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
  // 旧文案「工具 X 不存在」已废弃：工具本身存在，只是被 light 档隐藏——避免误导
  assert.equal(r.includes('工具 shell 不存在'), false)
})

test('buildNotFoundReason: 达到上限 → 要求直接自然语言回答，仍是哨兵前缀', () => {
  const r = buildNotFoundReason('shell', ['read', 'write', 'edit', 'glob', 'grep'], true)
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
  assert.equal(r.includes('请停止调用工具'), true)
  assert.equal(r.includes('直接用自然语言回答'), true)
  // 达上限时不应再出现「工具 X 不存在」措辞
  assert.equal(r.includes('不存在，当前会话'), false)
})

test('buildNotFoundReason: 可用工具清单为空也不抛', () => {
  const r = buildNotFoundReason('x', [], false)
  assert.equal(typeof r, 'string')
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
})

test('MAX_CONSECUTIVE_NOT_FOUND 阈值常量合理', () => {
  assert.equal(typeof MAX_CONSECUTIVE_NOT_FOUND, 'number')
  assert.ok(MAX_CONSECUTIVE_NOT_FOUND >= 1, '阈值至少为 1')
})

test('USER_BANNER_TEXT 已润色且非空，不指向不存在的「高级推理」控件', () => {
  assert.equal(typeof USER_BANNER_TEXT, 'string')
  assert.ok(USER_BANNER_TEXT.length > 0)
  // #5 修复：旧文案指向不存在的「高级推理」控件（死胡同），已改为真实可操作项（权限档 / 模型）。
  assert.equal(USER_BANNER_TEXT.includes('高级推理'), false)
  assert.ok(
    USER_BANNER_TEXT.includes('权限') || USER_BANNER_TEXT.includes('模型'),
    '文案应指向真实操作（权限档 / 模型），不能指向不存在的控件',
  )
})

test('NOT_FOUND_SENTINEL 稳定且可被前端剥离', () => {
  const r = buildNotFoundReason('shell', ['read'], false)
  assert.equal(r.startsWith(NOT_FOUND_SENTINEL), true)
  // 前端剥离哨兵后的纯展示文案不应再含哨兵
  const display = r.slice(NOT_FOUND_SENTINEL.length).trimStart()
  assert.equal(display.startsWith('['), false)
})

/** 构造一份与 DSH wireSchemas 同形的工具 schema（name 在顶层）。 */
function tool(name: string): { name: string; description: string; parameters: object } {
  return { name, description: `${name} desc`, parameters: {} }
}

test('filterAssemblyTools: light 档裁掉非核心工具，保留 read/write/edit/glob/grep', () => {
  const all = [
    'workflow', 'pwsh', 'edit', 'subagent_fork', 'update_goal', 'todo_write', 'write',
    'glob', 'grep', 'list_agents', 'read_image', 'read', 'web_search',
  ].map(tool)
  const kept = filterAssemblyTools(all, 'light') as { name: string }[]
  assert.deepEqual(
    kept.map((t) => t.name).sort(),
    ['edit', 'glob', 'grep', 'read', 'write'].sort(),
  )
})

test('filterAssemblyTools: 绝不裁 run_code（ptc 模式下它是唯一工具，裁了=空工具集）', () => {
  const all = ['run_code', 'pwsh', 'workflow'].map(tool)
  const kept = filterAssemblyTools(all, 'light') as { name: string }[]
  assert.deepEqual(kept.map((t) => t.name).sort(), ['run_code'])
})

test('filterAssemblySections: 裁掉被隐藏工具自带的段落（tool:<name>），保留其它段', () => {
  const sections = [
    { name: 'tool:workflow', text: 'use workflow…' },
    { name: 'tool:read', text: 'use read…' },
    { name: 'sandbox-policy', text: 'policy…' },
    { name: 'tool:lsp', text: 'lsp…' },
  ]
  const kept = filterAssemblySections(sections, new Set(['workflow', 'lsp'])) as { name: string }[]
  assert.deepEqual(kept.map((s) => s.name), ['tool:read', 'sandbox-policy'])
})

test('filterAssemblySections: 没有隐藏工具时原样返回副本', () => {
  const sections = [{ name: 'tool:workflow' }, { name: 'x' }]
  const kept = filterAssemblySections(sections, new Set())
  assert.equal(kept.length, 2)
  assert.notEqual(kept, sections)
})

test('filterAssemblyTools: strong 档原样全保留', () => {
  const all = ['workflow', 'pwsh', 'read'].map(tool)
  const kept = filterAssemblyTools(all, 'strong')
  assert.equal(kept.length, 3)
})

test('filterAssemblyTools: 缺 name / 非 object 的项不误删', () => {
  const weird = [tool('read'), { nope: 1 }, null, 42, tool('pwsh')] as unknown[]
  const kept = filterAssemblyTools(weird, 'light')
  // read 保留；pwsh 被 light 摘除；无 name 的三项原样保留
  const names = kept.filter((t): t is { name: string } => t !== null && typeof t === 'object' && 'name' in (t as object))
    .map((t) => t.name)
  assert.deepEqual(names.sort(), ['read'])
  assert.equal(kept.length, 4)
})

test('filterAssemblyTools: 全是核心工具时返回等价副本（不改动入参）', () => {
  const all = ['read', 'write'].map(tool)
  const kept = filterAssemblyTools(all, 'light')
  assert.equal(kept.length, 2)
  assert.notEqual(kept, all)
})
