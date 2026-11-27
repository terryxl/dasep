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

test('模型漏写基础工具时自动补齐 read/grep/glob/write/edit（2026-11-26 实报回归）', () => {
  // 实报：技能建的普通员工白名单只剩 8 项协作 + web_fetch/editor 之类，
  // read/grep/glob/write/edit 全丢，员工连文件都读写不了。
  const v = validateTeamDraft(draftOf(['web_fetch', 'task_report', 'task_complete']))
  assert.equal(v.ok, true, v.errors.join('；'))
  const caps = v.draft?.employees[0]?.capabilities ?? []
  for (const tool of ['read', 'read_image', 'grep', 'glob', 'write', 'edit', 'str_replace_editor', 'ask_user_question']) {
    assert.ok(caps.includes(tool), `缺少默认基础工具：${tool}`)
  }
  for (const tool of DEFAULT_COLLAB_CAPABILITIES) {
    assert.ok(caps.includes(tool), `缺少默认协作能力：${tool}`)
  }
  assert.equal(new Set(caps).size, caps.length, '能力白名单不应有重复项')
})

test('withDefaultEmployeeCapabilities 以完整真源为底、去重保序，且不含 Lead 专属项', () => {
  const merged = withDefaultEmployeeCapabilities(['read', 'task_report', 'task_report', 'bash'])
  assert.deepEqual(merged.slice(0, DEFAULT_EMPLOYEE_CAPABILITIES.length), [...DEFAULT_EMPLOYEE_CAPABILITIES])
  assert.equal(merged.filter((n) => n === 'task_report').length, 1)
  assert.equal(merged.includes('task_assign'), false)
  assert.equal(merged[merged.length - 1], 'bash')
})

test('在册硬拒不受影响：编造的工具名仍被拒绝', () => {
  const v = validateTeamDraft(draftOf(['reed', 'web_fetch']))
  assert.equal(v.ok, false)
  assert.ok(v.errors.some((e) => e.includes('reed')))
})

test('默认清单 = 8 项普通协作面，全集 = 8 + 10 项 Lead 专属', () => {
  assert.equal(DEFAULT_COLLAB_CAPABILITIES.length, 8)
  assert.equal(ALL_COLLAB_CAPABILITIES.length, 18)
  const merged = withDefaultCollabCapabilities(['read', 'task_report', 'task_report'])
  assert.equal(merged.filter((n) => n === 'task_report').length, 1)
  assert.deepEqual(merged.slice(0, 8), [...DEFAULT_COLLAB_CAPABILITIES])
})
