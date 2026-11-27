/**
 * 2026-10-29 两处补强的回归测试：
 *
 * 1. **Lead 三件套契约**（task_assign / team_task_status / task_cancel）：
 *    - 参数校验纯函数（空 tasks / 超条数 / 缺 assignee）；
 *    - Lead 协议段：selfIsLead=true 才写出 task_assign 等动作纪律（否则会误导普通员工）；
 *    - 任务板 `cancel`：pending 直接叫停、in_progress 叫停、已结算再叫停被拒，
 *      且 cancelledAt 落地（区分「叫停」与「完成」）。
 *
 * 2. **审批归属校验**（approval-store#respondApproval）：
 *    - 带不匹配的 sessionId → `session-mismatch` 且**不消费**（ask 仍挂起）；
 *    - 带匹配的 sessionId → 消费并 settle 为 allowed-once；
 *    - 已消费后再回应 → `not-found`；
 *    - 不带 sessionId → 全局入口（管理台代批）仍可用。
 *
 * 跑法：`node --test tests/employee-lead-tools-and-approval.test.ts`
 * 前置：dasep-common / dasep-storage / dasep-employee-backend 已 `tsc`（本仓库约定：改源码必须重编 dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askForApproval, listPendingApprovals, respondApproval } from '@dasep-ai/common'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import {
  buildCollabProtocolSection,
  checkTaskAssignArgs,
  checkTaskCancelArgs,
  checkTeamTaskStatusArgs,
} from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

// ---------------------------------------------------------------------------
// 1. Lead 工具参数校验
// ---------------------------------------------------------------------------

test('task_assign：合法批次逐项清洗', () => {
  const r = checkTaskAssignArgs({
    tasks: [
      { assignee: ' 内容运营 ', title: ' 写 3 篇初稿 ', description: '  按大纲  ' },
      { assignee: '线下专员', title: '约 2 家门店', after: 'abc' },
    ],
  })
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.value.tasks.length, 2)
  assert.deepEqual(r.value.tasks[0], { assignee: '内容运营', title: '写 3 篇初稿', description: '按大纲', after: undefined })
  assert.equal(r.value.tasks[1]!.after, 'abc')
})

test('task_assign：空 tasks / 超条数 / 缺 assignee 都给出可行动错误', () => {
  assert.equal(checkTaskAssignArgs({ tasks: [] }).ok, false)
  assert.equal(checkTaskAssignArgs({}).ok, false)
  const tooMany = checkTaskAssignArgs({ tasks: Array.from({ length: 9 }, () => ({ assignee: 'A', title: 'T' })) })
  assert.equal(tooMany.ok, false)
  if (!tooMany.ok) assert.match(tooMany.error, /最多/)
  const noAssignee = checkTaskAssignArgs({ tasks: [{ title: 'T' }] })
  assert.equal(noAssignee.ok, false)
  if (!noAssignee.ok) assert.match(noAssignee.error, /assignee/)
})

test('team_task_status / task_cancel：边界值', () => {
  const s1 = checkTeamTaskStatusArgs({})
  assert.equal(s1.ok, true)
  if (s1.ok) {
    assert.equal(s1.value.limit, 40)
    assert.equal(s1.value.includeCompleted, false)
  }
  assert.equal(checkTeamTaskStatusArgs({ limit: 81 }).ok, false)
  assert.equal(checkTeamTaskStatusArgs({ limit: 0 }).ok, false)

  const c1 = checkTaskCancelArgs({ taskId: ' t-1 ', reason: ' 方向变了 ' })
  assert.equal(c1.ok, true)
  if (c1.ok) assert.deepEqual(c1.value, { taskId: 't-1', reason: '方向变了' })
  assert.equal(checkTaskCancelArgs({}).ok, false)
})

test('Lead 协议段：只有 selfIsLead 才出现派活/看板/叫停动作纪律', () => {
  const base = { teams: ['测试队'], teammates: [{ name: '小明', kind: 'employee' as const, isLead: false }] }
  const worker = buildCollabProtocolSection(base)
  assert.ok(!worker.text.includes('task_assign'))
  assert.ok(!worker.text.includes('team_task_status'))

  const lead = buildCollabProtocolSection({ ...base, selfIsLead: true })
  for (const tool of ['task_assign', 'team_task_status', 'task_cancel']) {
    assert.ok(lead.text.includes(tool), `Lead 协议段必须提到 ${tool}`)
  }
})

test('授权回灌：recentApprovalNotes 只进 Lead 协议段，空数组不追加', () => {
  const base = { teams: ['测试队'], teammates: [{ name: '小明', kind: 'employee' as const, isLead: false }] }
  const notes = ['14:05在「测试队」放行了 小明 的 write 操作（原因：任务目录内写）']
  // Lead + 有记录 → 追加，且带「已处理过，不要重复」的防重复提示。
  const lead = buildCollabProtocolSection({ ...base, selfIsLead: true, recentApprovalNotes: notes })
  assert.ok(lead.text.includes('已经处理过'))
  assert.ok(lead.text.includes('放行了 小明 的 write 操作'))
  // 普通员工即使误传记录也不追加（工具都没有，写了只会误导）。
  const worker = buildCollabProtocolSection({ ...base, recentApprovalNotes: notes })
  assert.ok(!worker.text.includes('已经处理过'))
  // Lead + 空数组 → 不追加（避免常驻噪音）。
  const leadEmpty = buildCollabProtocolSection({ ...base, selfIsLead: true, recentApprovalNotes: [] })
  assert.ok(!leadEmpty.text.includes('已经处理过'))
  // 不传字段 → 不追加（向后兼容）。
  const leadNoField = buildCollabProtocolSection({ ...base, selfIsLead: true })
  assert.ok(!leadNoField.text.includes('已经处理过'))
})

// ---------------------------------------------------------------------------
// 2. 任务板叫停
// ---------------------------------------------------------------------------

test('cancel：pending 与 in_progress 都能叫停，且落 cancelledAt + 原因', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-task-cancel-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)

    const lead = await employees.upsert({ name: '叫停测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '叫停测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
      name: '叫停测试团队',
      leadEmployeeId: lead.id,
      members: [{ memberType: 'employee', employeeId: worker.id }],
    })

    // ① pending 任务直接叫停
    const pending = await board.create({ teamId: team.id, title: '待认领任务', ownerId: worker.id })
    const cancelledPending = await board.cancel(pending.id, pending.revision, '需求取消')
    // 2026-11-07 终态分离：叫停落 'cancelled'，不再伪装成 completed
    assert.equal(cancelledPending.status, 'cancelled')
    assert.equal(typeof cancelledPending.cancelledAt, 'number')
    assert.equal(cancelledPending.checkpoint?.note, '需求取消')
    assert.equal(cancelledPending.checkpoint?.stage, 'cancelled')

    // ② in_progress 任务叫停
    const running = await board.create({ teamId: team.id, title: '进行中任务', ownerId: worker.id })
    const claimed = await board.claim(running.id, running.revision, worker.id)
    assert.equal(claimed.status, 'in_progress')
    const cancelledRunning = await board.cancel(claimed.id, claimed.revision, undefined)
    assert.equal(cancelledRunning.status, 'cancelled')
    assert.equal(cancelledRunning.cancelledAt !== null, true)
    assert.equal(cancelledRunning.ownerId, worker.id, 'owner 保留（叫停不抹执行痕迹）')

    // ③ 已结算任务再叫停 → 状态机拒绝（不是静默成功）
    await assert.rejects(() => board.cancel(cancelledRunning.id, cancelledRunning.revision), /不允许叫停|STALE/)
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cancel：陈旧 revision 被 CAS 拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-task-cancel2-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  try {
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: 'CAS测试Lead', kind: 'lead', isBuiltin: false })
    const team = await teams.upsert({ name: 'CAS测试团队', leadEmployeeId: lead.id, members: [{ memberType: 'employee', employeeId: lead.id }] })
    const task = await board.create({ teamId: team.id, title: 'CAS 任务' })
    await board.progress(task.id, task.revision, { checkpoint: { note: '中途', at: Date.now() } })
    // 用旧 revision 叫停 → 被拒（说明 revision 真的参与判定）
    await assert.rejects(() => board.cancel(task.id, task.revision), /STALE|不允许叫停/)
  } finally {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 3. 审批归属校验
// ---------------------------------------------------------------------------

test('respondApproval：会话不匹配不消费，匹配才生效', async () => {
  const sidA = 'session-owner-A'
  const waiting = askForApproval({ sessionId: sidA, toolName: 'write', reason: '归属校验测试' })
  const list = listPendingApprovals(sidA)
  assert.equal(list.length, 1)
  const id = list[0]!.id

  // 别的会话拿着 id 来批 → 拒绝且**不消费**（ask 仍挂起）
  assert.deepEqual(respondApproval(id, true, 'session-other-B'), { ok: false, reason: 'session-mismatch' })
  assert.equal(listPendingApprovals(sidA).length, 1, 'session-mismatch 不得把 ask 摘掉')

  // 本会话批 → 消费
  assert.deepEqual(respondApproval(id, true, sidA), { ok: true })
  assert.equal(await waiting, 'allowed-once')
  assert.equal(listPendingApprovals(sidA).length, 0)

  // 再批一次 → not-found（不重复 settle）
  assert.deepEqual(respondApproval(id, true, sidA), { ok: false, reason: 'not-found' })
})

test('respondApproval：不带 sessionId = 全局入口（管理台代批）仍然可用', async () => {
  const sid = 'session-global-entry'
  const waiting = askForApproval({ sessionId: sid, toolName: 'pwsh', reason: '全局入口' })
  const id = listPendingApprovals(sid)[0]!.id
  assert.deepEqual(respondApproval(id, false), { ok: true })
  assert.equal(await waiting, 'rejected')
})
