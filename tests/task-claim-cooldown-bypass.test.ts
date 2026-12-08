/**
 * 回收冷却的 per-call 豁免（2026-12-07 用户拍板）。
 *
 * 背景：SLA 回收后原负责人在冷却窗口内不能自己再认领（F5，防「认领→超时→回收→
 * 立刻又自动认领」死循环）。但 Lead **主动改派**回原负责人 / 改派意图超时兜底退回
 * 原负责人是明确决策，不该被这道防自动死循环的闸门拦死 —— 否则「团队里只有这一个
 * 人能干」的任务会在待认领池里永远挂死（2026-12-07 实报：管家 429 限流没改派，
 * 兜底又没机制退回原负责人）。
 *
 * 口径：claim(id, rev, ownerId, { bypassReclaimCooldown: true }) 豁免冷却；
 * 不传（默认）行为不变 —— 原负责人冷却期内仍被拦。
 *
 * 跑法：`node --test tests/task-claim-cooldown-bypass.test.ts`
 * 前置：backend 改动已 tsc 重编 dist。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'

const COOLDOWN_MS = 10 * 60_000

async function makeEnv() {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-claim-cooldown-'))
  const db = createAppDbAt(join(dir, 'dasep.db'))
  await db.open()
  await ensureDigitalEmployeeSchema(db)
  const employees = createEmployeeStore(db)
  const teams = createTeamStore(db)
  const board = createTaskBoardStore(db, { reclaimCooldownMs: () => COOLDOWN_MS })
  const lead = await employees.upsert({ name: '冷却测试Lead', kind: 'lead', isBuiltin: false })
  const worker = await employees.upsert({ name: '冷却测试员工', kind: 'worker', isBuiltin: false })
  const team = await teams.upsert({
    name: '冷却测试团队',
    leadEmployeeId: lead.id,
    members: [{ memberType: 'employee', employeeId: worker.id }],
  })
  return { dir, db, employees, teams, board, lead, worker, team }
}

/** 建任务 → 认领 → SLA 回收记账（退回待认领 + 记 last_reclaim_owner_id）。 */
async function makeRecycledTask(env: Awaited<ReturnType<typeof makeEnv>>) {
  const task = await env.board.create({ teamId: env.team.id, title: 'H5 官网 dist 交付', ownerId: env.worker.id })
  const claimed = await env.board.claim(task.id, task.revision, env.worker.id)
  const reclaimed = await env.board.recordReclaim(claimed.id, claimed.revision)
  assert.equal(reclaimed.status, 'pending', '回收后退回待认领')
  assert.equal(reclaimed.lastReclaimOwnerId, env.worker.id, '回收记账原负责人')
  return reclaimed
}

test('默认行为不变：原负责人冷却期内 claim 被拦（报错含剩余分钟）', async () => {
  const env = await makeEnv()
  try {
    const reclaimed = await makeRecycledTask(env)
    await assert.rejects(
      () => env.board.claim(reclaimed.id, reclaimed.revision, env.worker.id),
      /冷却中还需约/,
    )
  } finally {
    await env.db.close()
    rmSync(env.dir, { recursive: true, force: true })
  }
})

test('bypassReclaimCooldown=true：原负责人冷却期内可被改派回（Lead 改派 / 超时兜底退回口径）', async () => {
  const env = await makeEnv()
  try {
    const reclaimed = await makeRecycledTask(env)
    const claimed = await env.board.claim(reclaimed.id, reclaimed.revision, env.worker.id, { bypassReclaimCooldown: true })
    assert.equal(claimed.status, 'in_progress')
    assert.equal(claimed.ownerId, env.worker.id)
    // 认领 = 新一轮开始：失败计数清零（与普通认领同口径，冷却豁免不改这条）
    assert.equal(claimed.retryCount, 0)
  } finally {
    await env.db.close()
    rmSync(env.dir, { recursive: true, force: true })
  }
})

test('冷却只拦原负责人：他人认领不受影响（既有口径回归）', async () => {
  const env = await makeEnv()
  try {
    const other = await env.employees.upsert({ name: '冷却测试同事', kind: 'worker', isBuiltin: false })
    await env.teams.addMember(env.team.id, { memberType: 'employee', employeeId: other.id })
    const reclaimed = await makeRecycledTask(env)
    const claimed = await env.board.claim(reclaimed.id, reclaimed.revision, other.id)
    assert.equal(claimed.ownerId, other.id)
  } finally {
    await env.db.close()
    rmSync(env.dir, { recursive: true, force: true })
  }
})
