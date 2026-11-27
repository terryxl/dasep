/**
 * 运行中轮次登记表（2026-11-26 修：终态必须清账）
 *
 * 事故：16:38 管家回「回复失败：模型限流（429）」之后，群里仍挂着「已接手·处理中 2m23s」，
 * 且 16:40 真人重发同一段需求时被 teamChatSend 误判为「还在执行」→ 走 steer 分支，
 * 回了一句「已打断「管家」正在执行的工作，这条需求立即处理」的假回执。
 *
 * 根因两条：① `clear()` 从来没被调用过（只有 10 分钟 TTL 自然失效）；
 *          ② 登记表在 RPC 实例创建、清账要发生在 assembly 实例，模块级单例会分裂。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEmployeeRunningTurns } from '../dasep-modules/dasep-employee/backend/dist/employee-running-turns.js'

test('getEmployeeRunningTurns 是进程级单例（跨插件实例共享同一份）', () => {
  const a = getEmployeeRunningTurns()
  const b = getEmployeeRunningTurns()
  assert.equal(a, b)
})

test('登记 → 查询可见 → 按 sessionId 摘除后不可见', () => {
  const reg = getEmployeeRunningTurns()
  reg.markRunning({ teamId: 'team-1', employeeId: 'emp-1', sessionId: 'sess-1' })
  assert.equal(reg.find('team-1', 'emp-1')?.sessionId, 'sess-1')
  assert.equal(reg.listByTeam('team-1').length >= 1, true)

  reg.clear('emp-1', 'sess-1')
  assert.equal(reg.find('team-1', 'emp-1'), undefined)
})

test('sessionId 不匹配时不清（防误清新一轮）', () => {
  const reg = getEmployeeRunningTurns()
  reg.markRunning({ teamId: 'team-2', employeeId: 'emp-2', sessionId: 'sess-old' })
  reg.markRunning({ teamId: 'team-2', employeeId: 'emp-2', sessionId: 'sess-new' })
  reg.clear('emp-2', 'sess-old')
  assert.equal(reg.find('team-2', 'emp-2')?.sessionId, 'sess-new')
  reg.clearByEmployee('emp-2')
  assert.equal(reg.find('team-2', 'emp-2'), undefined)
})
