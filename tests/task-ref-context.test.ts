/**
 * 2026-12-03「# 历史任务引用」回归测试。
 *
 * 守三条口径：
 *   ① 引用只提 taskId，不再产生「@ 执行者」路由（路由函数本身不再存在）；
 *   ② 任务_assign 的 sourceTaskIds 能解析，脏 id 被丢弃；
 *   ③ 新建任务能落 sourceRefTaskIds（材料溯源），跨团队 / 非法 id 不污染。
 *
 * 跑法：先 `node node_modules/typescript/bin/tsc -p dasep-modules/dasep-employee/backend/tsconfig.json`，
 *      再 `node --test tests/task-ref-context.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt } from '@dasep-ai/storage'
import {
  createEmployeeStore,
  createTaskBoardStore,
  createTeamStore,
  ensureDigitalEmployeeSchema,
} from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { taskRefsOf } from '../dasep-modules/dasep-employee/backend/dist/domain/task-ref-routing.js'
import { checkTaskAssignArgs } from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-task-ref-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  const employees = createEmployeeStore(db)
  const teams = createTeamStore(db)
  const board = createTaskBoardStore(db)
  const lead = await employees.upsert({ name: '引用测试Lead', kind: 'lead', isBuiltin: false })
  const worker = await employees.upsert({ name: '引用测试员工', kind: 'worker', isBuiltin: false })
  const teamA = await teams.upsert({
    name: '引用测试团队A', leadEmployeeId: lead.id,
    members: [{ memberType: 'employee', employeeId: lead.id }, { memberType: 'employee', employeeId: worker.id }],
  })
  const teamB = await teams.upsert({
    name: '引用测试团队B', leadEmployeeId: lead.id,
    members: [{ memberType: 'employee', employeeId: lead.id }],
  })
  const cleanup = async () => {
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { board, teamA, teamB, lead, worker, cleanup }
}

test('taskRefsOf 只取 task-ref 的 taskId，并去重', () => {
  const quotes = [
    { data: { kind: 'task-ref', taskId: 'a' } },
    { data: { kind: 'task-ref', taskId: 'a' } },
    { data: { kind: 'task-ref', taskId: 'b' } },
    { data: { kind: 'other', taskId: 'c' } },
    { data: null },
  ] as unknown as Parameters<typeof taskRefsOf>[0]
  assert.deepEqual(taskRefsOf(quotes), ['a', 'b'])
})

test('task_assign 解析 sourceTaskIds：去重、丢弃非法 UUID', () => {
  const parsed = checkTaskAssignArgs({
    tasks: [{ assignee: '引用测试员工', title: '实现 H5 主页' }],
    sourceTaskIds: [
      '72f5a6d8-b98e-4a5e-8815-02d8eae9866c',
      '72f5a6d8-b98e-4a5e-8815-02d8eae9866c',
      'not-a-uuid',
    ],
  })
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.ok && parsed.value.sourceTaskIds, ['72f5a6d8-b98e-4a5e-8815-02d8eae9866c'])
})

test('任务落库保存 sourceRefTaskIds；跨团队/非法 id 被静默丢弃', async () => {
  const h = await harness()
  try {
    const ref = await h.board.create({ teamId: h.teamA.id, title: '方案文档' })
    const otherTeam = await h.board.create({ teamId: h.teamB.id, title: '别组的材料' })
    const created = await h.board.create({
      teamId: h.teamA.id,
      title: '依据方案实现主页',
      ownerId: h.worker.id,
      sourceRefTaskIds: [ref.id, otherTeam.id, 'not-a-uuid', ref.id],
    })
    assert.deepEqual(created.sourceRefTaskIds, [ref.id])
    const reread = await h.board.get(created.id)
    assert.deepEqual(reread?.sourceRefTaskIds, [ref.id])
  } finally {
    await h.cleanup()
  }
})
