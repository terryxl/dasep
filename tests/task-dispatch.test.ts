/**
 * 派发确认（2026-11-01）回归测试。
 *
 * 为什么单独一套：这是「Lead 拆完活 ≠ 活就能开干」的落地。正确性不靠 UI，靠四条硬约定：
 *   ① 待派发时 `status` 必须仍是 pending，但**任何人都认不了领**（claim 守卫）；
 *   ② 批准只摘闸（`proposed → approved`），不能顺手把 status 翻成 in_progress ——
 *      有前置未完成的任务必须停在「已放行、等解锁」，否则串行链变并行；
 *   ③ 驳回是终态（completed + cancelled_at + dispatch_state='rejected'），不回 pending：
 *      留着 pending 会被候选池/看板当成「待开工」，看起来像员工迟不动手；
 *   ④ 解锁钩子必须跳过没点头的草案 —— 那里绕过闸是**静默**的，面板上看不出来。
 *
 * 跑法：`pnpm build:common && node --test tests/task-dispatch.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { parseEmployeeModuleSettings, DEFAULT_EMPLOYEE_MODULE_SETTINGS } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import {
    approveAndStart,
    rejectDispatchWithNote,
    unblockDependents,
    isAwaitingDispatch,
    type TaskSettleDeps,
} from '../dasep-modules/dasep-employee/backend/dist/employee-task-settle.js'
import { createAppDbAt } from '@dasep-ai/storage'

/** 临时库 + 一个团队 + lead / worker 两个员工 + 一个假 mailbox（记录投喂）。 */
async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-dispatch-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: '派发测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '派发测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '派发测试团队',
        leadEmployeeId: lead.id,
        members: [
            { memberType: 'employee', employeeId: worker.id },
            { memberType: 'employee', employeeId: lead.id },
        ],
    })
    /** 假投喂 + 假群聊：只记下发生了什么，不碰 DSH。 */
    const dispatched: { toId: string; fromId: string; taskId: string }[] = []
    const said: string[] = []
    const deps: TaskSettleDeps = {
        taskBoard: board,
        chat: {
            send: async (input: { content: string }) => {
                said.push(input.content)
                return { id: 'msg', teamId: team.id, senderKind: 'employee', senderId: 'x', senderName: 'x', content: input.content, taskIds: [], createdAt: Date.now() }
            },
        } as unknown as TaskSettleDeps['chat'],
        teams,
        employees,
        mailbox: {
            dispatchTask: async (toId: string, fromId: string, task: { id: string }) => {
                dispatched.push({ toId, fromId, taskId: task.id })
            },
        },
    }
    /** 建一条待派发的草案（模拟 Lead 在「派发确认」开着时 task_assign 的结果）。 */
    const draft = async (title = '草案任务', extra: { ownerId?: string | null; blockedBy?: string[] } = {}) => {
        return board.create({
            teamId: team.id,
            title,
            ownerId: extra.ownerId === undefined ? worker.id : extra.ownerId,
            dispatchState: 'proposed',
            ...(extra.blockedBy === undefined ? {} : { blockedBy: extra.blockedBy }),
        })
    }
    const cleanup = async () => {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
    return { db, board, employees, teams, lead, worker, team, deps, draft, dispatched, said, cleanup }
}

// ---------------------------------------------------------------------------
// 1. 闸门本体：认领被挡 / 状态不被批准顺手改掉
// ---------------------------------------------------------------------------

test('D1 待派发的任务认不了领（这是这道闸唯一的硬约束）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        assert.equal(t.status, 'pending')
        assert.equal(t.dispatchState, 'proposed')
        assert.equal(isAwaitingDispatch(t), true)
        await assert.rejects(
            () => h.board.claim(t.id, t.revision, h.worker.id),
            /等真人确认派发/,
            '没点头就能开工，等于没拦',
        )
    } finally {
        await h.cleanup()
    }
})

test('D2 批准只摘闸：status 仍是 pending（认领与投喂是下一步）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        const approved = await h.board.approveDispatch(t.id, t.revision)
        assert.equal(approved.dispatchState, 'approved')
        assert.equal(approved.status, 'pending', '批准不该顺手开工 —— 串行任务要等前置')
        assert.equal(isAwaitingDispatch(approved), false)
    } finally {
        await h.cleanup()
    }
})

test('D3 驳回是终态：completed + cancelled_at + rejected，且再也认不了领', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        const rejected = await h.board.rejectDispatch(t.id, t.revision, '方向不对，先别做')
        assert.equal(rejected.status, 'completed')
        assert.equal(rejected.dispatchState, 'rejected')
        assert.equal(typeof rejected.cancelledAt, 'number')
        assert.equal(rejected.checkpoint?.stage, 'dispatch-rejected')
        assert.match(rejected.lastError ?? '', /方向不对/)
        await assert.rejects(() => h.board.claim(t.id, rejected.revision, h.worker.id))
    } finally {
        await h.cleanup()
    }
})

test('D4 驳回不能写进验收字段（review_* 是验收的语义位，混用会显示成「验收过又被驳回」）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        const rejected = await h.board.rejectDispatch(t.id, t.revision, '重复了')
        assert.equal(rejected.reviewState, null)
        assert.equal(rejected.reviewNote, null)
        assert.equal(rejected.reviewedBy, null)
    } finally {
        await h.cleanup()
    }
})

test('D5 已批准的任务不能再批准一次（CAS 语义：状态机先拒，不静默通过）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        const approved = await h.board.approveDispatch(t.id, t.revision)
        await assert.rejects(() => h.board.approveDispatch(approved.id, approved.revision))
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 2. 列表：只收 proposed、按提出时间排队
// ---------------------------------------------------------------------------

test('D6 待派发列表只含 proposed，按创建时间升序（先提的先被看到）', async () => {
    const h = await harness()
    try {
        const first = await h.draft('第一条')
        const second = await h.draft('第二条')
        const approved = await h.draft('已批准')
        await h.board.approveDispatch(approved.id, approved.revision)
        const list = await h.board.listPendingDispatch()
        assert.equal(list.length, 2, '批准过的不该还留在待派发里')
        assert.deepEqual(list.map((t) => t.id), [first.id, second.id])
    } finally {
        await h.cleanup()
    }
})

test('D7 无草稿时列表为空（派发确认关掉后这条查询不会被用到，但也不能报错）', async () => {
    const h = await harness()
    try {
        assert.deepEqual(await h.board.listPendingDispatch(), [])
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 3. 批准后的开工判定：无阻塞才真正开跑
// ---------------------------------------------------------------------------

test('D8 approveAndStart：无前置 → 认领 + 投喂，群里响一声', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        const outcome = await approveAndStart(h.deps, t, h.lead.id, 'user:boss')
        assert.equal(outcome, 'started')
        const after = await h.board.get(t.id)
        assert.equal(after?.status, 'in_progress')
        assert.equal(after?.ownerId, h.worker.id)
        assert.equal(h.dispatched.length, 1)
        assert.equal(h.dispatched[0]!.taskId, t.id)
        assert.equal(h.dispatched[0]!.fromId, h.lead.id, '投喂发起方应是 Lead（与「谁派的活」一致）')
        assert.ok(h.said.some((s) => s.includes('已确认派发')), '群里要有回执，否则人不知道点成功了')
    } finally {
        await h.cleanup()
    }
})

test('D9 approveAndStart：前置未完成 → 只放行不认领（不能把串行链跑成并行）', async () => {
    const h = await harness()
    try {
        const upstream = await h.board.create({ teamId: h.team.id, title: '前置任务', ownerId: h.worker.id })
        const t = await h.draft('后继任务', { blockedBy: [upstream.id] })
        const outcome = await approveAndStart(h.deps, t, h.lead.id)
        assert.equal(outcome, 'approved-waiting')
        const after = await h.board.get(t.id)
        assert.equal(after?.dispatchState, 'approved', '闸要摘（否则前置完成后解锁钩子会跳过它）')
        assert.equal(after?.status, 'pending', '前置没完成就不许开工')
        assert.equal(h.dispatched.length, 0, '不该投喂')
        assert.ok(h.said.some((s) => s.includes('等前置任务完成')), '要说清「已批准、在等前置」，否则看起来像没批')
    } finally {
        await h.cleanup()
    }
})

test('D10 approveAndStart：没有负责人（人工建的无主任务）→ 只放行，等被认领', async () => {
    const h = await harness()
    try {
        const t = await h.draft('无主草案', { ownerId: null })
        const outcome = await approveAndStart(h.deps, t, h.lead.id)
        assert.equal(outcome, 'approved-waiting')
        assert.equal((await h.board.get(t.id))?.status, 'pending')
        assert.equal(h.dispatched.length, 0)
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 4. 解锁钩子：静默绕过是最危险的一种
// ---------------------------------------------------------------------------

test('D11 解锁钩子跳过没点头的下游（这里绕过闸是静默的，面板上看不出来）', async () => {
    const h = await harness()
    try {
        const upstream = await h.board.create({ teamId: h.team.id, title: '上游', ownerId: h.worker.id })
        const downstream = await h.draft('下游草案', { blockedBy: [upstream.id] })
        const done = await h.board.claim(upstream.id, upstream.revision, h.worker.id)
        const finished = await h.board.complete(done.id, done.revision)
        await unblockDependents(h.deps, finished, h.worker.id)
        const after = await h.board.get(downstream.id)
        assert.equal(after?.status, 'pending', '下游还没被批准，不该被解锁钩子抢跑')
        assert.equal(after?.dispatchState, 'proposed')
        assert.equal(h.dispatched.length, 0)
    } finally {
        await h.cleanup()
    }
})

test('D12 解锁钩子照常放行已批准的下游（闸关了不能把串行链一起关死）', async () => {
    const h = await harness()
    try {
        const upstream = await h.board.create({ teamId: h.team.id, title: '上游2', ownerId: h.worker.id })
        const downstream = await h.draft('下游已批', { blockedBy: [upstream.id] })
        await h.board.approveDispatch(downstream.id, downstream.revision)
        const done = await h.board.claim(upstream.id, upstream.revision, h.worker.id)
        const finished = await h.board.complete(done.id, done.revision)
        await unblockDependents(h.deps, finished, h.worker.id)
        const after = await h.board.get(downstream.id)
        assert.equal(after?.status, 'in_progress')
        assert.equal(h.dispatched.some((d) => d.taskId === downstream.id), true)
    } finally {
        await h.cleanup()
    }
})

test('D13 rejectDispatchWithNote：驳回要播报原因（Lead 只看得见这句话）', async () => {
    const h = await harness()
    try {
        const t = await h.draft('会被驳回的草案')
        const rejected = await rejectDispatchWithNote(h.deps, t, 'user:boss', '这个方向不对')
        assert.equal(rejected.dispatchState, 'rejected')
        assert.ok(h.said.some((s) => s.includes('未通过派发确认') && s.includes('这个方向不对')))
        assert.ok(h.said.some((s) => s.includes('@派发测试员工')), '要 @ 到被指派的人，否则他不知道这条单没了')
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 5. 设置：默认拦、默认不替人拍板
// ---------------------------------------------------------------------------

test('D14 默认开启派发确认（用户口径：默认要真人确认，也可以关）', () => {
    assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.assign.assignReviewEnabled, true)
    assert.equal(parseEmployeeModuleSettings({}).assign.assignReviewEnabled, true)
})

test('D15 只有字面 false 才关（写错一律留在开 —— 拦是安全侧）', () => {
    assert.equal(parseEmployeeModuleSettings({ assign: { assignReviewEnabled: false } }).assign.assignReviewEnabled, false)
    assert.equal(parseEmployeeModuleSettings({ assign: { assignReviewEnabled: 'false' } }).assign.assignReviewEnabled, true)
    assert.equal(parseEmployeeModuleSettings({ assign: { assignReviewEnabled: 0 } }).assign.assignReviewEnabled, true)
})

test('D16 超时动作默认 escalate（不替真人决定该不该派）', () => {
    const s = parseEmployeeModuleSettings({})
    assert.equal(s.assign.reviewTimeoutAction, 'escalate')
    assert.equal(parseEmployeeModuleSettings({ assign: { reviewTimeoutAction: 'auto-approve' } }).assign.reviewTimeoutAction, 'auto-approve')
    assert.equal(parseEmployeeModuleSettings({ assign: { reviewTimeoutAction: '乱写' } }).assign.reviewTimeoutAction, 'escalate')
})

test('D17 超时分钟越界回落默认（0 不是合法值：0 分钟等于立刻动作）', () => {
    const d = DEFAULT_EMPLOYEE_MODULE_SETTINGS.assign.reviewTimeoutMinutes
    assert.equal(parseEmployeeModuleSettings({ assign: { reviewTimeoutMinutes: 0 } }).assign.reviewTimeoutMinutes, d)
    assert.equal(parseEmployeeModuleSettings({ assign: { reviewTimeoutMinutes: 120 } }).assign.reviewTimeoutMinutes, 120)
})

// ---------------------------------------------------------------------------
// 6. 历史库：补列幂等 + 老数据不被翻成「待批准」
// ---------------------------------------------------------------------------

test('D18 老库补列幂等，且既有任务 dispatch_state 为 NULL（保持旧行为）', async () => {
    const h = await harness()
    try {
        // 不传 dispatchState 建的任务 = 老路径（@员工 / 人工发布 / 关闸时派活）。
        const legacy = await h.board.create({ teamId: h.team.id, title: '老任务', ownerId: h.worker.id })
        assert.equal(legacy.dispatchState, null)
        const claimed = await h.board.claim(legacy.id, legacy.revision, h.worker.id)
        assert.equal(claimed.status, 'in_progress', 'NULL 的老任务必须能照常认领')
        // 再跑一次 schema 初始化：不能抛错、不能改结构。
        await ensureDigitalEmployeeSchema(h.db)
        const again = await h.board.get(legacy.id)
        assert.equal(again?.status, 'in_progress')
    } finally {
        await h.cleanup()
    }
})
