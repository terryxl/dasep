/**
 * S13 共享任务板 DAO 测试（临时库）。
 * 验收口径：陈旧副本被拒（CAS stale）；owner 可释放；DAG 跨团队拒；上限 256。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createTaskBoardStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import { TEAM_TASK_STALE_REVISION } from '../../dasep-modules/dasep-employee/backend/dist/domain/index.js'

const EMP1 = '11111111-1111-4111-8111-111111111111'
const EMP2 = '22222222-2222-4222-8222-222222222222'
const TEAM_A = '33333333-3333-4333-8333-333333333333'
const TEAM_B = '44444444-4444-4444-8444-444444444444'

function cleanup(dir: string): void {
    rmSync(dir, { recursive: true, force: true })
}

async function setup(dbPath: string): Promise<{
    db: ReturnType<typeof createAppDbAt>
    taskBoard: ReturnType<typeof createTaskBoardStore>
}> {
    const db = createAppDbAt(dbPath)
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employeeStore = createEmployeeStore(db)
    const teamStore = createTeamStore(db)
    const taskBoard = createTaskBoardStore(db)
    await employeeStore.upsert({ id: EMP1, name: '员工一', capabilityAllowlist: [] })
    await employeeStore.upsert({ id: EMP2, name: '员工二', capabilityAllowlist: [] })
    await teamStore.upsert({
        id: TEAM_A,
        name: '团队A',
        members: [
            { memberType: 'employee', employeeId: EMP1, teamRole: '角色一' },
            { memberType: 'employee', employeeId: EMP2, teamRole: '角色二' },
        ],
    })
    await teamStore.upsert({ id: TEAM_B, name: '团队B' })
    return { db, taskBoard }
}

async function withDb<T>(dir: string, fn: (ctx: { db: ReturnType<typeof createAppDbAt>; taskBoard: ReturnType<typeof createTaskBoardStore> }) => Promise<T>): Promise<T> {
    const { db, taskBoard } = await setup(join(dir, 'test.db'))
    try {
        return await fn({ db, taskBoard })
    } finally {
        await db.close()
    }
}

describe('S13 共享任务板', () => {
    test('创建：UUID 主键 + revision=1 + pending 无 owner；title 空/团队不存在被拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-create-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const t = await taskBoard.create({ teamId: TEAM_A, title: '写方案' })
                assert.match(t.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
                assert.equal(t.teamId, TEAM_A)
                assert.equal(t.status, 'pending')
                assert.equal(t.ownerId, null)
                assert.equal(t.revision, 1)
                assert.deepEqual(t.blockedBy, [])

                await assert.rejects(taskBoard.create({ teamId: TEAM_A, title: '  ' }), /title 不能为空/)
                await assert.rejects(taskBoard.create({ teamId: '99999999-9999-4999-8999-999999999999', title: 'x' }), /团队不存在/)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('owner 校验：停用员工不能作为 owner', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-owner-disabled-'))
        try {
            const db = createAppDbAt(join(dir, 'test.db'))
            await db.open()
            await ensureDigitalEmployeeSchema(db)
            const employeeStore = createEmployeeStore(db)
            const teamStore = createTeamStore(db)
            const taskBoard = createTaskBoardStore(db)
            await employeeStore.upsert({ id: EMP1, name: '员工一', capabilityAllowlist: [] })
            await employeeStore.setStatus(EMP1, 'disabled')
            await teamStore.upsert({ id: TEAM_A, name: '团队A' })
            await assert.rejects(taskBoard.create({ teamId: TEAM_A, title: 'x', ownerId: EMP1 }), /owner 不存在或未启用/)
            await db.close()
        } finally {
            cleanup(dir)
        }
    })

    test('blockedBy DAG：同团队依赖通过；跨团队/不存在依赖被拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-dag-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const a = await taskBoard.create({ teamId: TEAM_A, title: '前置任务' })
                const b = await taskBoard.create({ teamId: TEAM_A, title: '后置任务', blockedBy: [a.id] })
                assert.deepEqual(b.blockedBy, [a.id])

                await assert.rejects(
                    taskBoard.create({ teamId: TEAM_A, title: '跨团队依赖', blockedBy: ['55555555-5555-4555-8555-555555555555'] }),
                    /不存在或跨团队/,
                )
                const bTask = await taskBoard.create({ teamId: TEAM_B, title: 'B任务' })
                await assert.rejects(taskBoard.create({ teamId: TEAM_A, title: 'x', blockedBy: [bTask.id] }), /不存在或跨团队/)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('CAS：陈旧 revision 更新被拒（TEAM_TASK_STALE_REVISION）；成功更新后 revision+1', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-cas-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const t = await taskBoard.create({ teamId: TEAM_A, title: '任务' })
                const updated = await taskBoard.update(t.id, 1, { description: 'v2' })
                assert.equal(updated.revision, 2)
                assert.equal(updated.description, 'v2')
                await assert.rejects(taskBoard.update(t.id, 1, { title: '并发覆盖' }), new RegExp(TEAM_TASK_STALE_REVISION))
                await assert.rejects(taskBoard.update(t.id, 1, { title: '并发覆盖' }), /expected revision 1，actual 2/)
                const again = await taskBoard.update(t.id, 2, { title: '并发覆盖' })
                assert.equal(again.revision, 3)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('claim/release：pending→in_progress 带 owner（CAS）；已被持有/重复 claim 拒；release 清 owner', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-owner-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const t = await taskBoard.create({ teamId: TEAM_A, title: '任务' })
                const claimed = await taskBoard.claim(t.id, 1, EMP1)
                assert.equal(claimed.status, 'in_progress')
                assert.equal(claimed.ownerId, EMP1)
                assert.equal(claimed.revision, 2)

                await assert.rejects(taskBoard.claim(t.id, 2, EMP2), /不允许/)
                await assert.rejects(taskBoard.claim(t.id, 1, EMP2), new RegExp(TEAM_TASK_STALE_REVISION))

                const released = await taskBoard.release(t.id, 2)
                assert.equal(released.status, 'pending')
                assert.equal(released.ownerId, null)
                await assert.rejects(taskBoard.release(t.id, 3), /不允许/)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('complete：in_progress/pending → completed（owner 保留作完成记录）；completed 不可再 claim/release', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-complete-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const a = await taskBoard.create({ teamId: TEAM_A, title: '直接完成' })
                const doneA = await taskBoard.complete(a.id, 1)
                assert.equal(doneA.status, 'completed')

                const b = await taskBoard.create({ teamId: TEAM_A, title: '认领后完成' })
                await taskBoard.claim(b.id, 1, EMP1)
                const doneB = await taskBoard.complete(b.id, 2)
                assert.equal(doneB.status, 'completed')
                assert.equal(doneB.ownerId, EMP1)

                await assert.rejects(taskBoard.claim(a.id, 2, EMP2), /不允许/)
                await assert.rejects(taskBoard.release(a.id, 2), /不允许/)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('上限 256：同团队任务数超限被拒；remove 后释放额度', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-limit-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                for (let i = 0; i < 256; i += 1) {
                    await taskBoard.create({ teamId: TEAM_A, title: `任务${i}` })
                }
                await assert.rejects(taskBoard.create({ teamId: TEAM_A, title: '第257个' }), /已达上限 256/)
                const first = (await taskBoard.listByTeam(TEAM_A))[0]!
                assert.equal(await taskBoard.remove(first.id), true)
                const t = await taskBoard.create({ teamId: TEAM_A, title: '释放额度后' })
                assert.equal(t.revision, 1)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('listByTeam 按创建序；remove 不存在返回 false', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-list-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const a = await taskBoard.create({ teamId: TEAM_A, title: '甲' })
                const b = await taskBoard.create({ teamId: TEAM_A, title: '乙' })
                const rows = await taskBoard.listByTeam(TEAM_A)
                assert.deepEqual(rows.map((r) => r.title), ['甲', '乙'])
                assert.equal(rows[0]!.id, a.id)
                assert.equal(rows[1]!.id, b.id)
                assert.equal(await taskBoard.remove('99999999-9999-4999-8999-999999999999'), false)
            })
        } finally {
            cleanup(dir)
        }
    })

    // ---------- S16：任务执行检查点（进度/失败/重试，CAS 保护） ----------

    test('S16 progress：checkpoint 写入（CAS revision 递增）；空补丁幂等；stale 被拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-progress-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const a = await taskBoard.create({ teamId: TEAM_A, title: '做推广物料' })
                await taskBoard.claim(a.id, 1, EMP1)

                const p1 = await taskBoard.progress(a.id, 2, {
                    checkpoint: { note: '已产出 3/10 份物料清单', stage: 'step:3', at: 1000 },
                })
                assert.equal(p1.revision, 3)
                assert.equal(p1.checkpoint?.note, '已产出 3/10 份物料清单')
                assert.equal(p1.checkpoint?.stage, 'step:3')
                assert.equal(p1.status, 'in_progress') // 进度不迁移状态
                assert.equal(p1.retryCount, 0)
                assert.equal(p1.lastError, null)

                // 空补丁：幂等返回当前快照（不递增 revision）
                const same = await taskBoard.progress(a.id, 3, {})
                assert.equal(same.revision, 3)

                // 陈旧副本被拒（CAS）
                await assert.rejects(
                    taskBoard.progress(a.id, 2, { checkpoint: { note: '过期写入', at: 2000 } }),
                    (err: Error) => err.message.includes(TEAM_TASK_STALE_REVISION),
                )
            })
        } finally {
            cleanup(dir)
        }
    })

    test('S16 progress：failed 归因 → retry_count+1 + last_error（状态不动可继续重试）；completed 后记录被拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-task-failed-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const a = await taskBoard.create({ teamId: TEAM_A, title: '预约门店' })
                await taskBoard.claim(a.id, 1, EMP1)

                const f1 = await taskBoard.progress(a.id, 2, { failed: { reason: '连接器超时（瞬态，可重试）' } })
                assert.equal(f1.retryCount, 1)
                assert.equal(f1.lastError, '连接器超时（瞬态，可重试）')
                assert.equal(f1.status, 'in_progress')

                const f2 = await taskBoard.progress(a.id, 3, { failed: { reason: '门店接口 4xx（业务失败）' } })
                assert.equal(f2.retryCount, 2)
                assert.equal(f2.lastError, '门店接口 4xx（业务失败）')

                // 失败后仍可完成（重试语义：失败不是终态）
                const done = await taskBoard.complete(a.id, 4)
                assert.equal(done.status, 'completed')
                // completed 后不能再记录进度（状态机拒绝，revision 匹配时）
                await assert.rejects(
                    taskBoard.progress(a.id, 5, { checkpoint: { note: '迟到进度', at: 3000 } }),
                    /已结算/,
                )
                // 空 reason 被拒
                await assert.rejects(
                    taskBoard.progress(a.id, 4, { failed: { reason: '  ' } }),
                    /reason 不能为空/,
                )
            })
        } finally {
            cleanup(dir)
        }
    })
})

// ---------------------------------------------------------------------------
// S24 团队配额：maxTasks 未完成任务上限（completed 释放额度）
// ---------------------------------------------------------------------------

describe('S24 配额 maxTasks', () => {
    test('创建超 maxTasks 拒（open 计数）；completed 后额度释放可再建', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-quota-tasks-'))
        try {
            const { db, taskBoard } = await setup(join(dir, 'test.db'))
            try {
                // TEAM_A 配额 maxTasks=2（setup 已建 TEAM_A，此处 upsert 补配额）
                const teamStore = createTeamStore(db)
                await teamStore.upsert({
                    id: TEAM_A,
                    name: '团队A',
                    quota: { maxTasks: 2 },
                    members: [{ memberType: 'employee', employeeId: EMP1 }],
                })

                const t1 = await taskBoard.create({ teamId: TEAM_A, title: '任务一' })
                const t2 = await taskBoard.create({ teamId: TEAM_A, title: '任务二' })
                // 第 3 个 open 任务 → 拒
                await assert.rejects(
                    taskBoard.create({ teamId: TEAM_A, title: '任务三' }),
                    /团队配额超限.*maxTasks/,
                )
                // complete t1 释放额度 → 可再建
                await taskBoard.complete(t1.id, 1)
                const t3 = await taskBoard.create({ teamId: TEAM_A, title: '任务三（续）' })
                assert.ok(t3)
                // 再第 3 个（t2+t3 open=2）→ 拒
                await assert.rejects(
                    taskBoard.create({ teamId: TEAM_A, title: '任务四' }),
                    /团队配额超限.*maxTasks/,
                )
                void t2
            } finally {
                await db.close()
                cleanup(dir)
            }
        } finally {
            cleanup(dir)
        }
    })
})

// ---------------------------------------------------------------------------
// S34 SLA 看门狗数据层：claimed_at 生命周期 + setSlaState + listInProgressForSla
// ---------------------------------------------------------------------------

describe('S34 SLA 看门狗数据层', () => {
    test('claim 写入 claimedAt；release 清 NULL；rowToTask 解析 slaState', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-sla-claimed-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const t = await taskBoard.create({ teamId: TEAM_A, title: '任务' })
                assert.equal(t.claimedAt, null)
                assert.equal(t.slaState, null)
                const claimed = await taskBoard.claim(t.id, 1, EMP1)
                assert.ok(claimed.claimedAt !== null && claimed.claimedAt > 0)
                const released = await taskBoard.release(t.id, 2)
                assert.equal(released.claimedAt, null)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('setSlaState 写评级且不刷新 updatedAt（不污染心跳）；对 completed 任务无效', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-sla-state-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const t = await taskBoard.create({ teamId: TEAM_A, title: '任务' })
                await taskBoard.claim(t.id, 1, EMP1)
                const before = (await taskBoard.get(t.id))!.updatedAt
                const ok = await taskBoard.setSlaState(t.id, 'stale')
                assert.equal(ok, true)
                const after = await taskBoard.get(t.id)
                assert.equal(after!.slaState, 'stale')
                assert.equal(after!.updatedAt, before) // 看门狗写评级不能刷新 updated_at
                // 已结算 → 无效（仅 pending/in_progress 可写）
                await taskBoard.complete(t.id, 2)
                const noop = await taskBoard.setSlaState(t.id, 'overdue')
                assert.equal(noop, false)
                assert.equal((await taskBoard.get(t.id))!.slaState, 'stale')
            })
        } finally {
            cleanup(dir)
        }
    })

    test('listInProgressForSla 只返回 in_progress+有 owner，按 updated_at 升序（最久未动优先）', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-sla-list-'))
        try {
            await withDb(dir, async ({ taskBoard }) => {
                const pending = await taskBoard.create({ teamId: TEAM_A, title: '待认领' })
                const a = await taskBoard.create({ teamId: TEAM_A, title: '甲' })
                await taskBoard.claim(a.id, 1, EMP1)
                const b = await taskBoard.create({ teamId: TEAM_A, title: '乙' })
                await taskBoard.claim(b.id, 1, EMP2)
                const c = await taskBoard.create({ teamId: TEAM_A, title: '丙' })
                await taskBoard.claim(c.id, 1, EMP1)
                await taskBoard.complete(c.id, 2) // completed 不进候选
                const list = await taskBoard.listInProgressForSla(50)
                // 同秒认领时 updated_at 精度为秒 → 相等顺序不定；只断言集合与过滤语义（丙已结算排除）。
                assert.deepEqual(new Set(list.map((x) => x.title)), new Set(['甲', '乙']))
                assert.equal(list.length, 2)
                assert.equal(list.every((x) => x.status === 'in_progress' && x.ownerId !== null), true)
                void pending
            })
        } finally {
            cleanup(dir)
        }
    })

    test('S35 markDeadLetter：置死信并覆盖 last_error；completed 任务不可写', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-dead-letter-'))
        try {
            await withDb(dir, async ({ db, taskBoard }) => {
                const employeeStore = createEmployeeStore(db)
                const emp = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
                await employeeStore.upsert({ id: emp, name: '员工', capabilityAllowlist: [] })
                const t = await taskBoard.create({ teamId: TEAM_A, title: '失败任务' })
                await taskBoard.claim(t.id, 1, emp)
                await taskBoard.progress(t.id, 2, { failed: { reason: 'connection timeout' } })
                assert.equal((await taskBoard.get(t.id))!.retryCount, 1)
                assert.equal((await taskBoard.get(t.id))!.deadLetter, 0)
                const ok = await taskBoard.markDeadLetter(t.id, '最终原因：网络不可达')
                assert.equal(ok, true)
                const after = (await taskBoard.get(t.id))!
                assert.equal(after.deadLetter, 1)
                assert.equal(after.lastError, '最终原因：网络不可达') // 覆盖原始 last_error
                assert.equal(after.status, 'in_progress')
                // completed 不可写（仅 pending/in_progress 可写）
                await taskBoard.complete(t.id, after.revision)
                const noop = await taskBoard.markDeadLetter(t.id, 'x')
                assert.equal(noop, false)
                assert.equal((await taskBoard.get(t.id))!.deadLetter, 1)
            })
        } finally {
            cleanup(dir)
        }
    })

    test('S35 listForFaultLoop：仅返回 in_progress + 有 last_error + 未死信', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'dasep-fault-loop-'))
        try {
            await withDb(dir, async ({ db, taskBoard }) => {
                const employeeStore = createEmployeeStore(db)
                const emp = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
                await employeeStore.upsert({ id: emp, name: '员工', capabilityAllowlist: [] })
                const a = await taskBoard.create({ teamId: TEAM_A, title: '甲失败' })
                await taskBoard.claim(a.id, 1, emp)
                await taskBoard.progress(a.id, 2, { failed: { reason: 'timeout' } })
                const b = await taskBoard.create({ teamId: TEAM_A, title: '乙失败' })
                await taskBoard.claim(b.id, 1, emp)
                await taskBoard.progress(b.id, 2, { failed: { reason: 'bad param' } })
                await taskBoard.markDeadLetter(b.id, '业务错误')
                const list = await taskBoard.listForFaultLoop(50)
                assert.deepEqual(list.map((x) => x.title), ['甲失败']) // 乙已死信排除
                assert.equal(list[0]!.deadLetter, 0)
                assert.equal(list[0]!.lastError, 'timeout')
            })
        } finally {
            cleanup(dir)
        }
    })
})
