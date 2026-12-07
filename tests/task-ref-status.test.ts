/**
 * `#` 历史任务弹层状态标签回归（2026-12-05）。
 *
 * 需求：输入框 `#` 弹层每行原本只有「分配者→执行者」，要把状态也加上。
 * 口径必须和任务板/详情/任务列表完全一致 —— 统一走 task-status.ts，不另造文案。
 * taskRefPhase 对老数据（没有任何状态字段）按「待认领」兜底，不能崩。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  taskRefPhase, taskRefPhaseLabel, taskRefPhaseTone,
} from '../dasep-modules/dasep-employee/frontend/workspaces/employees/task-status.ts'

test('R1 老数据缺全部状态字段 → 兜底「待认领」(wait)', () => {
  assert.equal(taskRefPhase({}), 'pending')
  assert.equal(taskRefPhaseLabel({}), '待认领')
  assert.equal(taskRefPhaseTone({}), 'wait')
})

test('R2 已完成 → 「已完成」(done)，与任务板同文案', () => {
  const input = { status: 'completed' as const }
  assert.equal(taskRefPhase(input), 'completed')
  assert.equal(taskRefPhaseLabel(input), '已完成')
  assert.equal(taskRefPhaseTone(input), 'done')
})

test('R3 进行中 → 「进行中」(run)', () => {
  const input = { status: 'in_progress' as const }
  assert.equal(taskRefPhaseLabel(input), '进行中')
  assert.equal(taskRefPhaseTone(input), 'run')
})

test('R4 叠加态：待验收 / 待派发 / 返工中 / 等待前置 都能正确判定', () => {
  assert.equal(taskRefPhaseLabel({ status: 'in_progress', reviewState: 'submitted' }), '待验收')
  assert.equal(taskRefPhaseLabel({ status: 'pending', dispatchState: 'proposed' }), '待派发')
  assert.equal(taskRefPhaseTone({ status: 'in_progress', reviewState: 'rejected' }), 'run') // 返工中
  assert.equal(taskRefPhaseLabel({ status: 'pending', ownerId: 'e1', blockedBy: ['t0'] }), '等待前置')
})

test('R5 叫停 / 死信是终态 done；被叫停的旧库靠 cancelledAt 也认', () => {
  assert.equal(taskRefPhaseLabel({ status: 'cancelled' }), '已叫停')
  assert.equal(taskRefPhaseTone({ status: 'dead_letter' }), 'done')
  assert.equal(taskRefPhaseLabel({ status: 'pending', cancelledAt: 123 }), '已叫停')
})
