/**
 * 交付验收态（2026-11-01）回归测试。
 *
 * 为什么单独一套：这是**唯一一个**「员工说完了 ≠ 活完了」的落地。它的正确性不靠 UI，
 * 靠三条状态约定：
 *   ① 待验收时 `status` 必须仍是 in_progress（否则 SLA/统计的「进行中」会漏掉它）；
 *   ② 待验收必须**跳出 SLA 看门狗**（否则 60s 后就去催一个早已交付的员工）；
 *   ③ 打回必须刷新责任时钟（否则跑了 2 小时的任务打回后会立刻被判 overdue）。
 * 三条任何一条破了，症状都不报错 —— 只是行为慢慢变得奇怪，所以必须钉住。
 *
 * 跑法：`pnpm build:common && node --test tests/task-review.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { parseEmployeeModuleSettings, DEFAULT_EMPLOYEE_MODULE_SETTINGS } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { unblockDependents, isAwaitingReview, isSettled } from '../dasep-modules/dasep-employee/backend/dist/employee-task-settle.js'
import { createAppDbAt } from '@dasep-ai/storage'

/** 建一个临时库 + 一个团队 + 两个员工（lead / worker）。 */
async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-review-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: '验收测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '验收测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '验收测试团队',
        leadEmployeeId: lead.id,
        members: [
            { memberType: 'employee', employeeId: worker.id },
            { memberType: 'employee', employeeId: lead.id },
        ],
    })
    const cleanup = async () => {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
    /** 建一条正在执行的任务（pending → claim）。 */
    const running = async (title = '验收任务') => {
        const t = await board.create({ teamId: team.id, title, ownerId: worker.id })
        return board.claim(t.id, t.revision, worker.id)
    }
    return { db, board, employees, teams, lead, worker, team, running, cleanup }
}

// ---------------------------------------------------------------------------
// 1. 三态迁移
// ---------------------------------------------------------------------------

test('A1 交付：status 仍是 in_progress（待验收不是第四种 status）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const submitted = await h.board.submit(t.id, t.revision)
        assert.equal(submitted.status, 'in_progress', '交付后任务还在员工手上，status 不能翻成 completed')
        assert.equal(submitted.reviewState, 'submitted')
        assert.equal(typeof submitted.submittedAt, 'number')
        assert.equal(submitted.reviewedAt, null)
        assert.equal(isAwaitingReview(submitted), true)
        assert.equal(isSettled(submitted), false)
    } finally {
        await h.cleanup()
    }
})

test('A2 通过：completed + accepted，且验收人与时刻都留痕', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const submitted = await h.board.submit(t.id, t.revision)
        const accepted = await h.board.acceptReview(submitted.id, submitted.revision, 'user:boss', '干得不错')
        assert.equal(accepted.status, 'completed')
        assert.equal(accepted.reviewState, 'accepted')
        assert.equal(accepted.reviewedBy, 'user:boss')
        assert.equal(accepted.reviewNote, '干得不错')
        assert.equal(typeof accepted.reviewedAt, 'number')
        assert.equal(isSettled(accepted), true)
    } finally {
        await h.cleanup()
    }
})

test('A2b 待验收时走「完成」被拒（否则库里出现「已完成 + 待验收」，且下游永不解锁）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const submitted = await h.board.submit(t.id, t.revision)
        // 这是详情页那个「完成」按钮走的路径（真人手动点）。验收开着时必须被挡，
        // 否则它绕过 acceptReview → 下游解锁 / 验收播报 / 留痕全都不会发生，而且不报错。
        await assert.rejects(
            () => h.board.complete(submitted.id, submitted.revision),
            /待验收/,
            '待验收任务不能直接完成',
        )
        // 被拒后状态没被写坏：仍是「执行中 + 待验收」
        const after = await h.board.get(submitted.id)
        assert.equal(after!.status, 'in_progress')
        assert.equal(after!.reviewState, 'submitted')
        // 正常路径仍然通：打回后（review_state=rejected）「完成」不该被这条守卫误伤
        const rejected = await h.board.rejectReview(submitted.id, submitted.revision, 'user:boss', '数据来源没标注')
        const done = await h.board.complete(rejected.id, rejected.revision)
        assert.equal(done.status, 'completed')
    } finally {
        await h.cleanup()
    }
})

test('A3 打回：退回执行 + 原因落到 lastError + 交付时刻清空', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const submitted = await h.board.submit(t.id, t.revision)
        const rejected = await h.board.rejectReview(submitted.id, submitted.revision, 'user:boss', '第三章没数据支撑')
        assert.equal(rejected.status, 'in_progress')
        assert.equal(rejected.reviewState, 'rejected')
        assert.equal(rejected.submittedAt, null, '打回后必须清空交付时刻，否则超时自动通过会立刻命中它')
        assert.equal(rejected.reviewNote, '第三章没数据支撑')
        assert.equal(rejected.lastError, '第三章没数据支撑', '打回原因也要进失败归因（面板/SLA 都看这个）')
        // 不动 retry_count：返工不是「失败重试」，混进去会让「改了三版」直接进死信。
        assert.equal(rejected.retryCount, 0)
    } finally {
        await h.cleanup()
    }
})

test('A4 打回后可以再次交付（同一个动作，不是新流程）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const s1 = await h.board.submit(t.id, t.revision)
        const r1 = await h.board.rejectReview(s1.id, s1.revision, 'user:boss', '重做')
        const s2 = await h.board.submit(r1.id, r1.revision)
        assert.equal(s2.reviewState, 'submitted')
        assert.equal(s2.reviewNote, null, '新一轮交付要清掉上一轮的验收备注，否则看起来像已经有人看过了')
        assert.equal(s2.reviewedBy, null)
    } finally {
        await h.cleanup()
    }
})

test('A5 重复交付被拒（CAS 语义：状态机先拒，不静默覆盖）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const s1 = await h.board.submit(t.id, t.revision)
        await assert.rejects(() => h.board.submit(s1.id, s1.revision), /不允许交付/)
    } finally {
        await h.cleanup()
    }
})

test('A6 未交付就验收 → 拒（不能凭空通过）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        await assert.rejects(() => h.board.acceptReview(t.id, t.revision, 'user:boss'), /不允许验收通过/)
        await assert.rejects(() => h.board.rejectReview(t.id, t.revision, 'user:boss', 'x'), /不允许打回/)
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 2. 与 SLA 看门狗的关系（最容易出事的一条）
// ---------------------------------------------------------------------------

test('B1 待验收不进 SLA 扫描（否则会去催一个已交付的员工）', async () => {
    const h = await harness()
    try {
        const waiting = await h.running('待验收任务')
        const working = await h.running('在跑任务')
        await h.board.submit(waiting.id, waiting.revision)
        const list = await h.board.listInProgressForSla(50)
        assert.deepEqual(
            list.map((t) => t.id),
            [working.id],
            'SLA 只该看到真正在跑的那条',
        )
    } finally {
        await h.cleanup()
    }
})

test('B2 打回后重新进 SLA 扫描（返工中 = 员工在干活，该盯）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const s = await h.board.submit(t.id, t.revision)
        // 打回后必须重新盯：否则返工的活卡住了没人管
        const r = await h.board.rejectReview(s.id, s.revision, 'user:boss', '返工')
        const list = await h.board.listInProgressForSla(50)
        assert.ok(list.some((x) => x.id === r.id), '被打回的任务应回到 SLA 视野')
    } finally {
        await h.cleanup()
    }
})

test('B3 打回刷新责任时钟（否则跑了两小时的任务打回后立刻 overdue）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        // 模拟「已经跑了很久」：把 claimed_at 往前挪 3 小时
        await h.db.exec('UPDATE dasep_task SET claimed_at = ? WHERE id = ?', [Date.now() - 3 * 3600_000, t.id])
        const old = await h.board.get(t.id)
        const s = await h.board.submit(old!.id, old!.revision)
        const r = await h.board.rejectReview(s.id, s.revision, 'user:boss', '返工')
        assert.ok(r.claimedAt !== null && Date.now() - r.claimedAt < 60_000, `claimedAt 应刷新到现在，实际 ${r.claimedAt}`)
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 3. 待验收列表 / 释放与叫停的清理
// ---------------------------------------------------------------------------

test('C1 待验收列表按交付时刻升序（等最久的排最前）', async () => {
    const h = await harness()
    try {
        const a = await h.running('先交的')
        const b = await h.running('后交的')
        const sa = await h.board.submit(a.id, a.revision)
        const sb = await h.board.submit(b.id, b.revision)
        const list = await h.board.listPendingReview(10)
        assert.deepEqual(
            list.map((t) => t.id),
            [sa.id, sb.id],
        )
    } finally {
        await h.cleanup()
    }
})

test('C2 释放会作废交付记录（换人接手时不该看到「已交付待验收」）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const s = await h.board.submit(t.id, t.revision)
        const released = await h.board.release(s.id, s.revision)
        assert.equal(released.status, 'pending')
        assert.equal(released.reviewState, null)
        assert.equal(released.submittedAt, null)
    } finally {
        await h.cleanup()
    }
})

test('C3 叫停同样清掉验收痕迹（叫停 ≠ 验收通过）', async () => {
    const h = await harness()
    try {
        const t = await h.running()
        const s = await h.board.submit(t.id, t.revision)
        const cancelled = await h.board.cancel(s.id, s.revision, '需求取消')
        assert.equal(cancelled.status, 'completed')
        assert.notEqual(cancelled.cancelledAt, null)
        assert.equal(cancelled.reviewState, null, '叫停后不能残留 submitted，否则会显示成「待验收」')
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 4. 依赖解锁：只在结算时发生，交付时不解锁
// ---------------------------------------------------------------------------

test('D1 交付不解锁下游；验收通过才解锁（串行链的形状不能被交付打乱）', async () => {
    const h = await harness()
    const dispatched: string[] = []
    try {
        const first = await h.running('第一步')
        const second = await h.board.create({ teamId: h.team.id, title: '第二步', ownerId: h.worker.id, blockedBy: [first.id] })
        const deps = {
            taskBoard: h.board,
            chat: { send: async () => undefined },
            teams: h.teams,
            employees: h.employees,
            mailbox: {
                dispatchTask: async (employeeId: string, _from: string, task: { id: string }) => {
                    dispatched.push(`${employeeId}:${task.id}`)
                },
            },
        }
        const submitted = await h.board.submit(first.id, first.revision)
        // 交付阶段没有任何解锁动作（真实链路里 submit 之后也不会调 unblock）
        await unblockDependents(deps, { ...submitted, status: 'in_progress' } as never, h.worker.id)
        assert.deepEqual(dispatched, [], '前置未结算，下游不能开工')

        const accepted = await h.board.acceptReview(submitted.id, submitted.revision, 'user:boss')
        await unblockDependents(deps, accepted, h.worker.id)
        assert.deepEqual(dispatched, [`${h.worker.id}:${second.id}`])
        const after = await h.board.get(second.id)
        assert.equal(after?.status, 'in_progress', '下游应被认领并开工')
    } finally {
        await h.cleanup()
    }
})

// ---------------------------------------------------------------------------
// 5. 设置：默认开、非法值留在安全侧
// ---------------------------------------------------------------------------

test('E1 默认开启验收 + 72h 自动通过（人忘了还有救）', () => {
    const d = parseEmployeeModuleSettings(undefined)
    assert.equal(d.task.reviewMode, 'on')
    assert.equal(d.task.autoAcceptHours, 72)
    assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.task.reviewMode, 'on')
})

test('E2 只有字面 off 才关；写错（false/OFF/0）一律留在 on', () => {
    for (const bad of [false, 'OFF', 'false', 0, null]) {
        assert.equal(parseEmployeeModuleSettings({ task: { reviewMode: bad } }).task.reviewMode, 'on', `非法值 ${String(bad)} 不该关掉验收`)
    }
    assert.equal(parseEmployeeModuleSettings({ task: { reviewMode: 'off' } }).task.reviewMode, 'off')
})

test('E3 autoAcceptHours 越界回落（0 合法 = 不自动；负数/超上限回落默认）', () => {
    assert.equal(parseEmployeeModuleSettings({ task: { autoAcceptHours: 0 } }).task.autoAcceptHours, 0)
    assert.equal(parseEmployeeModuleSettings({ task: { autoAcceptHours: -1 } }).task.autoAcceptHours, 72)
    assert.equal(parseEmployeeModuleSettings({ task: { autoAcceptHours: 24 * 60 } }).task.autoAcceptHours, 72)
})

// ---------------------------------------------------------------------------
// 6. 迁移：老库补列后，schema 再跑一次是空操作
// ---------------------------------------------------------------------------

test('F1 老库补列幂等：两次 ensure 只第一次改结构', async () => {
    const h = await harness()
    try {
        const cols = await h.db.query<{ name: string }>('PRAGMA table_info(dasep_task)')
        const names = cols.map((c) => c.name)
        for (const need of ['review_state', 'submitted_at', 'reviewed_at', 'reviewed_by', 'review_note']) {
            assert.ok(names.includes(need), `缺列 ${need}`)
        }
        const again = await ensureDigitalEmployeeSchema(h.db)
        assert.equal(again, false, '第二次 ensure 应报「无改动」')
    } finally {
        await h.cleanup()
    }
})
