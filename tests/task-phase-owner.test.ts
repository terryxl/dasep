/**
 * 任务状态口径回归（2026-12-05）：负责人列与状态必须自洽。
 *
 * 用户报的显示 bug：任务 owner 为空时列表回落显示「管家（调度）」，
 * 状态却写「待认领」——看起来像「已经分配了却说没人接」。
 * 现在：① 没 owner → 负责人列留空 + 状态「待认领」；
 *       ② 有 owner 但还没认领 → 状态「待开工」，不再混进「待认领」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { taskPhase, TASK_PHASE_LABEL } from '../dasep-modules/dasep-employee/frontend/workspaces/employees/task-status.ts'

const base = {
  cancelledAt: null,
  status: 'pending' as const,
  reviewState: null,
  dispatchState: null,
}

test('P1 没负责人 = 待认领（负责人列应留空）', () => {
  const phase = taskPhase({ ...base, ownerId: null, blockedBy: [] })
  assert.equal(phase, 'pending')
  assert.equal(TASK_PHASE_LABEL[phase], '待认领')
})

test('P2 有负责人、无前置、还没认领 = 待开工（不是待认领）', () => {
  const phase = taskPhase({ ...base, ownerId: 'emp-1', blockedBy: [] })
  assert.equal(phase, 'assigned')
  assert.equal(TASK_PHASE_LABEL[phase], '待开工')
})

test('P3 有负责人 + 有前置依赖 = 等待前置（优先级高于待开工）', () => {
  const phase = taskPhase({ ...base, ownerId: 'emp-1', blockedBy: ['dep-1'] })
  assert.equal(phase, 'blocked')
})

test('P4 待派发（草案）优先级最高，不受 owner 影响', () => {
  const phase = taskPhase({ ...base, ownerId: 'emp-1', dispatchState: 'proposed', blockedBy: [] })
  assert.equal(phase, 'dispatch')
})
