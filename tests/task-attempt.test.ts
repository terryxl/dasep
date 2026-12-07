/**
 * 任务执行历史 + 失败重试口径（2026-11-26 用户口径）回归测试。
 *
 * 用户原话：①「要根治」——任务派下去后员工轮次失败不能永久卡在 in_progress；
 *           ②「自动重试几次、失败后退回待认领」；
 *           ③「认领后，应该有每次的执行历史吧」。
 *
 * 这里守 store 层的四条契约（index.ts 的失败闭环依赖它们）：
 *   ① claim 即开工：认领成功后自动多一条 attempt（claim 来源，running 态）；
 *   ② finishAttempt 收口「最近一条未结束」的执行，且幂等（重复终态不会重复关）；
 *   ③ 认领 = 新一轮：claim 会把 retry_count / last_error 清零（否则退池再认领会「一失败就耗尽」）；
 *   ④ 重试执行：startAttempt(source='retry') 记新的一条，listAttempts 按开始时间升序返回全部。
 *
 * 跑法：先 `node node_modules/typescript/bin/tsc -p dasep-modules/dasep-employee/backend/tsconfig.json`，
 *      再 `node --test tests/task-attempt.test.ts`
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

async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-attempt-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const worker = await employees.upsert({ name: '执行历史员工', kind: 'worker', isBuiltin: false })
    const lead = await employees.upsert({ name: '执行历史Lead', kind: 'lead', isBuiltin: false })
    const team = await teams.upsert({
        name: '执行历史团队',
        leadEmployeeId: lead.id,
        members: [
            { memberType: 'employee', employeeId: worker.id },
            { memberType: 'employee', employeeId: lead.id },
        ],
    })
    const newTask = async (title = '执行历史任务') => {
        const created = await board.create({ teamId: team.id, title, ownerId: worker.id })
        const claimed = await board.claim(created.id, created.revision, worker.id)
        return claimed
    }
    return { dir, db, board, team, worker, lead, newTask, cleanup: async () => { await db.close?.(); rmSync(dir, { recursive: true, force: true }) } }
}

test('A1 认领即开工：claim 成功后自动落一条 claim 来源的 running 执行记录', async () => {
    const h = await harness()
    try {
        const t = await h.newTask()
        const rows = await h.board.listAttempts(t.id)
        assert.equal(rows.length, 1)
        assert.equal(rows[0]!.attemptNo, 1)
        assert.equal(rows[0]!.source, 'claim')
        assert.equal(rows[0]!.employeeId, h.worker.id)
        assert.equal(rows[0]!.outcome, null)
        assert.equal(rows[0]!.endedAt, null)
    } finally {
        await h.cleanup()
    }
})

test('A2 finishAttempt 收口最近一条未结束执行；重复调用幂等返回 false', async () => {
    const h = await harness()
    try {
        const t = await h.newTask()
        assert.equal(await h.board.finishAttempt({ taskId: t.id, outcome: 'ok' }), true)
        const rows = await h.board.listAttempts(t.id)
        assert.equal(rows[0]!.outcome, 'ok')
        assert.ok(rows[0]!.endedAt !== null)
        // 第二轮终态事件（例如 status 标记重复落库）不应再改任何东西
        assert.equal(await h.board.finishAttempt({ taskId: t.id, outcome: 'error', error: '迟到事件' }), false)
        const after = await h.board.listAttempts(t.id)
        assert.equal(after[0]!.outcome, 'ok')
        assert.equal(after[0]!.error, null)
    } finally {
        await h.cleanup()
    }
})

test('A3 认领=新一轮：retry_count / last_error 在 claim 时清零（退池再认领不会被旧计数压死）', async () => {
    const h = await harness()
    try {
        const t = await h.newTask()
        // 模拟三轮失败 → 退池 → 再认领
        let cur = t
        for (const reason of ['429 限流', '429 限流', '超时']) {
            cur = await h.board.progress(cur.id, cur.revision, { failed: { reason } })
            await h.board.finishAttempt({ taskId: cur.id, outcome: 'error', error: reason })
            // 复刻 index.ts 的失败闭环：每轮失败后开一条 retry 执行记录再重投喂。
            if (reason !== '超时') await h.board.startAttempt({ taskId: cur.id, employeeId: h.worker.id, source: 'retry' })
        }
        assert.equal(cur.retryCount, 3)
        assert.equal(cur.lastError, '超时')
        const released = await h.board.release(cur.id, cur.revision)
        assert.equal(released.status, 'pending')
        assert.equal(released.ownerId, null)
        const reclaimed = await h.board.claim(released.id, released.revision, h.worker.id)
        assert.equal(reclaimed.status, 'in_progress')
        assert.equal(reclaimed.retryCount, 0)
        assert.equal(reclaimed.lastError, null)
        // 历史不清：三次失败的执行记录仍在（认领又追加一条 claim）
        const rows = await h.board.listAttempts(t.id)
        assert.equal(rows.length, 4)
        assert.deepEqual(rows.map((r) => r.outcome), ['error', 'error', 'error', null])
    } finally {
        await h.cleanup()
    }
})

test('A4 重试执行：startAttempt(source=retry) 追加一条，attempt_no 递增且按时间升序', async () => {
    const h = await harness()
    try {
        const t = await h.newTask()
        await h.board.progress(t.id, t.revision, { failed: { reason: '429 限流' } })
        await h.board.finishAttempt({ taskId: t.id, outcome: 'error', error: '429 限流' })
        const retry = await h.board.startAttempt({ taskId: t.id, employeeId: h.worker.id, source: 'retry', sessionId: 'session-x' })
        assert.equal(retry.attemptNo, 2)
        assert.equal(retry.source, 'retry')
        assert.equal(retry.sessionId, 'session-x')
        // 收口这条重试（失败）→ 应只关掉第 2 条，第 1 条保持不变
        await h.board.finishAttempt({ taskId: t.id, outcome: 'error', error: '再次 429' })
        const rows = await h.board.listAttempts(t.id)
        assert.equal(rows.length, 2)
        assert.equal(rows[0]!.attemptNo, 1)
        assert.equal(rows[0]!.error, '429 限流')
        assert.equal(rows[1]!.attemptNo, 2)
        assert.equal(rows[1]!.error, '再次 429')
        assert.ok(rows[0]!.startedAt <= rows[1]!.startedAt)
    } finally {
        await h.cleanup()
    }
})

test('A5 不同任务的执行历史互不串（按 task_id 隔离）', async () => {
    const h = await harness()
    try {
        const a = await h.newTask('任务 A')
        const b = await h.newTask('任务 B')
        await h.board.finishAttempt({ taskId: a.id, outcome: 'ok' })
        const rowsA = await h.board.listAttempts(a.id)
        const rowsB = await h.board.listAttempts(b.id)
        assert.equal(rowsA.length, 1)
        assert.equal(rowsA[0]!.outcome, 'ok')
        assert.equal(rowsB.length, 1)
        assert.equal(rowsB[0]!.outcome, null)
    } finally {
        await h.cleanup()
    }
})

test('A6 批量执行次数：一次拿多个任务的次数，无记录的任务返回 0，空 id 忽略', async () => {
    const h = await harness()
    try {
        const a = await h.newTask('任务 A')
        const b = await h.newTask('任务 B')
        await h.board.startAttempt({ taskId: a.id, employeeId: h.worker.id, source: 'retry' })
        const counts = await h.board.countAttempts([a.id, b.id, a.id, '', a.id])
        assert.equal(counts[a.id], 2)
        assert.equal(counts[b.id], 1)
        assert.deepEqual(Object.keys(counts).sort(), [a.id, b.id].sort())
        assert.deepEqual(await h.board.countAttempts([]), {})
    } finally {
        await h.cleanup()
    }
})
