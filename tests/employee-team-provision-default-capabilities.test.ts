/**
 * 技能建团队时新员工默认协作工具自动加入（2026-11-26）。
 *
 * 口径：员工创建向导已默认勾选 8 项协作能力，但技能草案的模型只从权限矩阵挑工具，
 * 协作面不在矩阵里 —— 校验与落库两处都必须并入同一份真源，否则技能建出的员工
 * 汇报 / 求助 / 查单 / 群聊全断。
 *
 * 跑法：先 `node scripts/build-module-backends.mjs`，再 `node --test tests/employee-team-provision-default-capabilities.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateTeamDraft } from '../dasep-modules/dasep-employee/backend/dist/domain/team-provision/validate.js'
import {
  DEFAULT_COLLAB_CAPABILITIES,
  ALL_COLLAB_CAPABILITIES,
  withDefaultCollabCapabilities,
} from '../dasep-modules/dasep-employee/backend/dist/domain/collab-capabilities.js'
import {
  DEFAULT_EMPLOYEE_CAPABILITIES,
  withDefaultEmployeeCapabilities,
} from '../dasep-modules/dasep-employee/backend/dist/domain/capabilities.js'

const draftOf = (capabilities: string[]) => ({
  teamName: '测试团队',
  employees: [{ key: 'writer', name: '撰稿员', capabilities, sandboxMode: 'workspace-write' }],
})

test('技能草案即使模型给了显式能力，也并入 8 项默认协作能力且不重复', () => {
  const v = validateTeamDraft(draftOf(['read', 'write', 'web_fetch', 'task_report']))
  assert.equal(v.ok, true, v.errors.join('；'))
  const caps = v.draft?.employees[0]?.capabilities ?? []
  for (const tool of DEFAULT_COLLAB_CAPABILITIES) {
    assert.ok(caps.includes(tool), `缺少默认协作能力：${tool}`)
  }
  assert.equal(new Set(caps).size, caps.length, '能力白名单不应有重复项')
  // Lead 专属 10 项不进普通员工默认清单
  assert.equal(caps.includes('task_assign'), false)
})

test('能力留空时补齐完整默认集（基础工具 + 协作面）', () => {
  const v = validateTeamDraft(draftOf([]))
  assert.equal(v.ok, true, v.errors.join('；'))
  assert.deepEqual(v.draft?.employees[0]?.capabilities, [...DEFAULT_EMPLOYEE_CAPABILITIES])
})

test('模型漏写基础工具时自动补齐 read/grep/glob/write/edit + shell（2026-11-26 实报回归，2026-12-07 补 shell）', () => {
  // 实报：技能建的普通员工白名单只剩协作面 + web_fetch/editor 之类，
  // read/grep/glob/write/edit 全丢，员工连文件都读写不了。
  // 2026-12-07：默认集再加入 pwsh/bash —— 否则产出型员工接构建任务只能回「接不了」。
  const v = validateTeamDraft(draftOf(['web_fetch', 'task_report', 'task_complete']))
  assert.equal(v.ok, true, v.errors.join('；'))
  const caps = v.draft?.employees[0]?.capabilities ?? []
  for (const tool of ['read', 'read_image', 'grep', 'glob', 'write', 'edit', 'str_replace_editor', 'ask_user_question']) {
    assert.ok(caps.includes(tool), `缺少默认基础工具：${tool}`)
  }
  for (const tool of ['pwsh', 'bash']) {
    assert.ok(caps.includes(tool), `缺少默认 shell 工具：${tool}`)
  }
  for (const tool of DEFAULT_COLLAB_CAPABILITIES) {
    assert.ok(caps.includes(tool), `缺少默认协作能力：${tool}`)
  }
  assert.equal(new Set(caps).size, caps.length, '能力白名单不应有重复项')
})

test('withDefaultEmployeeCapabilities 以完整真源为底、去重保序，且不含 Lead 专属项', () => {
  // 用 run_code 作「额外能力」：bash 2026-12-07 起已在默认集里，不能再当外部项验证。
  const merged = withDefaultEmployeeCapabilities(['read', 'task_report', 'task_report', 'run_code'])
  assert.deepEqual(merged.slice(0, DEFAULT_EMPLOYEE_CAPABILITIES.length), [...DEFAULT_EMPLOYEE_CAPABILITIES])
  assert.equal(merged.filter((n) => n === 'task_report').length, 1)
  assert.equal(merged.includes('task_assign'), false)
  assert.equal(merged[merged.length - 1], 'run_code')
})

test('2026-12-09：新建员工默认集必须含 shell 双工具（手动向导与管家创建同一份真源）', () => {
  // 事故：员工白名单只留了 bash、漏了 pwsh，而这台 Windows 机器 DSH 只注册 pwsh →
  // 编辑页看着有 shell，实际 usableTools 里一个 shell 都没有，员工回报「没有 shell 权限」。
  // 手动向导的 DEFAULT_CAPABILITIES 与管家创建落库链（team-provision-store#prepareEmployeeRows
  // 的 withDefaultEmployeeCapabilities）都以此为底，两个工具必须同时在默认集里，
  // DSH 注册哪个就生效哪个。存量编辑绝不走这条补齐（用户手工取消的勾选必须保持）。
  assert.ok(DEFAULT_EMPLOYEE_CAPABILITIES.includes('pwsh'), '默认集缺 pwsh（Windows 侧 shell）')
  assert.ok(DEFAULT_EMPLOYEE_CAPABILITIES.includes('bash'), '默认集缺 bash（POSIX 侧 shell）')
  // 管家创建时模型只传了 bash（或传空）也必须补齐 pwsh。
  const merged = withDefaultEmployeeCapabilities(['bash'])
  assert.ok(merged.includes('pwsh'), '只传 bash 时默认补齐必须带上 pwsh')
  assert.ok(merged.includes('bash'))
  assert.equal(merged.filter((n) => n === 'bash').length, 1, '补齐不得产生重复项')
})

test('在册硬拒不受影响：编造的工具名仍被拒绝', () => {
  const v = validateTeamDraft(draftOf(['reed', 'web_fetch']))
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('reed')))
})

test('默认清单 = 9 项普通协作面，全集 = 9 + 11 项 Lead 专属（routine_manage 入列后修正）', () => {
  assert.equal(DEFAULT_COLLAB_CAPABILITIES.length, 9)
  assert.equal(ALL_COLLAB_CAPABILITIES.length, 20)
  const merged = withDefaultCollabCapabilities(['read', 'task_report', 'task_report'])
  assert.equal(merged.filter((n) => n === 'task_report').length, 1)
  assert.deepEqual(merged.slice(0, 9), [...DEFAULT_COLLAB_CAPABILITIES])
})
