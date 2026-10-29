/**
 * S22 审计双记 + 合规测试：`createAuditStore`（dasep_audit 表）。
 *
 * 合规语义：
 *   - 员工动作必须同时记录 `employeeId` + 发起人 `userId`（数字员工代表真人执行，责任可追溯）；
 *   - 员工删除后审计行**保留**（不设 FK 级联——离职追溯/责任界定不能因删员工而消失）；
 *   - audit/list 按 employeeId/userId/teamId/action 过滤 + created_at 降序 + before 游标；
 *   - record 只记元信息（detailJson 为 JSON 字符串），不落正文与敏感值。
 *
 * 跑在**临时库**（os.tmpdir 下唯一目录），不碰真实 ~/.dasep/storage/dasep.db。
 * 跑法：`node --test dasep-desktop/tests/audit-store.test.ts`（需先 build:common + build:storage）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createAuditStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'

/** Windows 上 SQLite WAL 的 -wal/-shm 句柄在 db.close() 后可能延迟释放 → rmSync 偶发 EBUSY。 */
function cleanup(dir: string): void {
  const nap = new Int32Array(new SharedArrayBuffer(4))
  for (let i = 0; i < 8; i += 1) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      Atomics.wait(nap, 0, 0, 60)
    }
  }
}

test('audit record：员工动作双记（employeeId + userId）写读回；detailJson 只存元信息', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-audit-rw-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const audit = createAuditStore(db)

    const emp = await audit.record({
      actorKind: 'employee',
      employeeId: '11111111-1111-4111-8111-111111111111',
      userId: 'user:44444444-4444-4444-8444-444444444444',
      teamId: '33333333-3333-4333-8333-333333333333',
      action: 'chat/send',
      target: 'session-a',
      detailJson: JSON.stringify({ accepted: true, chars: 12 }),
    })
    assert.equal(emp.actorKind, 'employee')
    assert.equal(emp.employeeId, '11111111-1111-4111-8111-111111111111')
    assert.equal(emp.userId, 'user:44444444-4444-4444-8444-444444444444')
    assert.equal(emp.action, 'chat/send')
    assert.ok(emp.created_at > 0)
    assert.equal(emp.detailJson, JSON.stringify({ accepted: true, chars: 12 }))

    const rows = await audit.list({ employeeId: '11111111-1111-4111-8111-111111111111' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, emp.id)

    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('audit record：human 动作 employeeId 为空；真人 userId 双记维度可查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-audit-human-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const audit = createAuditStore(db)

    await audit.record({ actorKind: 'human', employeeId: null, userId: 'user:44444444-4444-4444-8444-444444444444', action: 'meeting/create', target: '市场周会' })
    await audit.record({ actorKind: 'human', employeeId: null, userId: 'user:44444444-4444-4444-8444-444444444444', action: 'interrupt', employeeId: null, target: 'session-a' })

    const rows = await audit.list({ userId: 'user:44444444-4444-4444-8444-444444444444' })
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.employeeId === null))
    const meetingOnly = await audit.list({ action: 'meeting/create' })
    assert.equal(meetingOnly.length, 1)
    assert.equal(meetingOnly[0]?.target, '市场周会')

    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('audit 合规：员工/团队删除后审计行保留（不级联）；list 仍可按 employeeId 查历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-audit-retain-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)
    const audit = createAuditStore(db)

    await employeeStore.upsert({ id: '11111111-1111-4111-8111-111111111111', name: '线下推广专员', capabilityAllowlist: [] })
    const team = await teamStore.upsert({ id: '33333333-3333-4333-8333-333333333333', name: '市场团队', leadEmployeeId: '11111111-1111-4111-8111-111111111111' })
    await audit.record({
      actorKind: 'employee',
      employeeId: '11111111-1111-4111-8111-111111111111',
      userId: 'user:local',
      teamId: team.id,
      action: 'task/complete',
      target: 'task-1',
    })
    // 删除员工（级联删会话/成员等），但审计行不受影响
    await employeeStore.remove('11111111-1111-4111-8111-111111111111')
    const rows = await audit.list({ employeeId: '11111111-1111-4111-8111-111111111111' })
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.action, 'task/complete')
    assert.equal(rows[0]?.teamId, team.id)

    // 团队删除后，按 teamId 过滤仍能查到历史
    await teamStore.remove(team.id)
    const byTeam = await audit.list({ teamId: team.id })
    assert.equal(byTeam.length, 1)

    await db.close()
  } finally {
    cleanup(dir)
  }
})

test('audit list：created_at 降序 + before 游标分页 + limit 上限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dasep-audit-page-'))
  try {
    const db = createAppDbAt(join(dir, 'test.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const audit = createAuditStore(db)

    for (let i = 0; i < 5; i += 1) {
      await audit.record({ actorKind: 'human', employeeId: null, userId: 'user:local', action: `probe/${i}`, target: String(i) })
      await new Promise((r) => setTimeout(r, 3))
    }

    const page1 = await audit.list({ limit: 2 })
    assert.equal(page1.length, 2)
    // 降序：新记录在前
    assert.equal(page1[0]?.target, '4')
    assert.equal(page1[1]?.target, '3')
    // 游标：before = 上一页最后一条 created_at → 取更早记录（不重复）
    const page2 = await audit.list({ limit: 2, before: page1[1]!.created_at })
    assert.equal(page2.length, 2)
    assert.equal(page2[0]?.target, '2')
    assert.equal(page2[1]?.target, '1')
    const page3 = await audit.list({ limit: 2, before: page2[1]!.created_at })
    assert.equal(page3.length, 1)
    assert.equal(page3[0]?.target, '0')
    // limit 超上限钳制到 200；下限钳制到 1
    assert.equal((await audit.list({ limit: 999 })).length, 5)
    assert.equal((await audit.list({ limit: 0 })).length, 1)

    await db.close()
  } finally {
    cleanup(dir)
  }
})
