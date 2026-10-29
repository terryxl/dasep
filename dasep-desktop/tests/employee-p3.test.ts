/**
 * P3 增量测试：
 *  - U2 毒丸隔离（lead_intent attempts 计数 + ≥3 不再被取出 + failed 终态）；
 *  - M6 个人任务状态机（create→claim→progress→complete + 已结算拒绝）；
 *  - S31 回写通道（员工回复 → 团队聊天室；含防双发与跳过分支）。
 * 直读模块 employee-reply.ts 源码（node 22 原生 TS 类型剥离；该文件仅 type-only import）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { ensureDigitalEmployeeSchema, createEmployeeStore, createTeamStore, createChatStore, createAuditStore, createEmployeeSessionStore, createLeadIntentStore, createPersonalTaskStore } from '../../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt, type IAppDb } from '@dasep-ai/storage'
import { flushEmployeeReplyToChat } from '../../dasep-modules/dasep-employee/backend/dist/employee-reply.js'

/** 建临时库（每用例独立；用完关闭并删目录）。 */
async function withDb(fn: (db: IAppDb) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-p3-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    try {
        await db.open()
        await ensureDigitalEmployeeSchema(db)
        await fn(db)
    } finally {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
}

// ---------------------------------------------------------------------------
// U2 · 毒丸隔离
// ---------------------------------------------------------------------------

test('U2：attempts 计数；≥3 后 takePending 不再取出（毒丸不阻塞队列）', async () => {
    await withDb(async (db) => {
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const leadIntents = createLeadIntentStore(db)
        const emp = await employees.upsert({ name: 'U2 Lead', role: 'lead' })
        const team = await teams.upsert({ name: 'U2 团队', members: [{ memberType: 'employee', employeeId: emp.id }] })

        const intent = await leadIntents.createAwaiting({
            sessionId: 'sess-u2',
            teamId: team.id,
            leadEmployeeId: emp.id,
            originalText: '做个方案',
            senderName: '真人',
        })
        assert.equal(intent.attempts, 0, '新建意图 attempts 应为 0')
        await leadIntents.markReplied(intent.id, '这是回复')

        const taken = await leadIntents.takePending()
        assert.ok(taken !== undefined, 'pending 意图应可被取出')
        assert.equal(taken!.attempts, 0)

        // 模拟消费连续失败（每次取到即 +1）
        await leadIntents.incAttempt(taken!.id)
        await leadIntents.incAttempt(taken!.id)
        const still = await leadIntents.takePending()
        assert.ok(still !== undefined, 'attempts=2 时仍应可重试')

        await leadIntents.incAttempt(taken!.id)
        const blocked = await leadIntents.takePending()
        assert.equal(blocked, undefined, 'attempts≥3 必须从队列排除（毒丸隔离）')

        await leadIntents.markFailed(taken!.id)
        const awaiting = await leadIntents.getAwaitingBySession('sess-u2')
        assert.equal(awaiting, undefined, '置终态后不再是 awaiting')
    })
})

test('U2：成功消费 markDone 后不再被取出；listAwaitingOlderThan 受 attempts 上限保护', async () => {
    await withDb(async (db) => {
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const leadIntents = createLeadIntentStore(db)
        const emp = await employees.upsert({ name: 'U2 Lead2', role: 'lead' })
        const team = await teams.upsert({ name: 'U2 团队2', members: [{ memberType: 'employee', employeeId: emp.id }] })

        const i1 = await leadIntents.createAwaiting({
            sessionId: 'sess-a',
            teamId: team.id,
            leadEmployeeId: emp.id,
            originalText: '甲',
        })
        const i2 = await leadIntents.createAwaiting({
            sessionId: 'sess-b',
            teamId: team.id,
            leadEmployeeId: emp.id,
            originalText: '乙',
        })
        // 只把 i1 置 pending 并 markDone
        await leadIntents.markReplied(i1.id, '回复甲')
        const taken = await leadIntents.takePending()
        assert.equal(taken!.id, i1.id)
        await leadIntents.markDone(i1.id)
        const after = await leadIntents.takePending()
        assert.equal(after, undefined, 'i2 仍是 awaiting（未 markReplied），不应被取出')

        // 巡检：超时但未 markReplied 的 awaiting 会被扫到；attempts 打满后不再扫（防重复回执刷屏）
        const stale = await leadIntents.listAwaitingOlderThan(Date.now() + 1000, 20)
        assert.equal(stale.length, 1)
        assert.equal(stale[0]!.id, i2.id)
        for (let n = 0; n < 3; n += 1) await leadIntents.incAttempt(i2.id)
        const afterExhausted = await leadIntents.listAwaitingOlderThan(Date.now() + 1000, 20)
        assert.equal(afterExhausted.length, 0, 'attempts≥3 后巡检也不再重复捞取')
    })
})

// ---------------------------------------------------------------------------
// M6 · 个人任务
// ---------------------------------------------------------------------------

test('M6：个人任务状态机 create→claim→progress→complete；已结算拒绝再操作', async () => {
    await withDb(async (db) => {
        const employees = createEmployeeStore(db)
        const personal = createPersonalTaskStore(db)
        const emp = await employees.upsert({ name: 'M6 员工', role: 'worker' })

        const t = await personal.create({ employeeId: emp.id, title: '写周报' })
        assert.equal(t.status, 'pending')
        assert.equal(t.retryCount, 0)

        const claimed = await personal.claim(t.id)
        assert.equal(claimed.status, 'in_progress')

        const p = await personal.progress(t.id, { checkpoint: JSON.stringify({ note: '收集中', at: Date.now() }) })
        assert.ok(p.checkpoint !== null && p.checkpoint.includes('收集中'))

        // 失败归因：retry_count+1 且记 last_error；显式传 null 清失败不加计数
        const f = await personal.progress(t.id, { failed: '数据源不可用' })
        assert.equal(f.retryCount, 1)
        assert.equal(f.lastError, '数据源不可用')
        const cleared = await personal.progress(t.id, { failed: null })
        assert.equal(cleared.retryCount, 1, '清失败不增计数')
        assert.equal(cleared.lastError, null)

        const done = await personal.complete(t.id, '周报已交付')
        assert.equal(done.status, 'completed')

        // 已结算：progress/complete 一律拒绝（状态机，不静默）
        await assert.rejects(() => personal.progress(t.id, { checkpoint: 'x' }))
        await assert.rejects(() => personal.complete(t.id))

        // listByEmployee 只返回未结算
        const open = await personal.listByEmployee(emp.id)
        assert.equal(open.length, 0)
        const t2 = await personal.create({ employeeId: emp.id, title: '第二件事' })
        const open2 = await personal.listByEmployee(emp.id)
        assert.equal(open2.length, 1)
        assert.equal(open2[0]!.id, t2.id)

        // 个人任务不进 dasep_task（团队任务表）：两者互不干扰
        const taskRows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_task')
        assert.equal(taskRows[0]!.n, 0)
    })
})

// ---------------------------------------------------------------------------
// S31 · 回写通道
// ---------------------------------------------------------------------------

test('S31：员工回复回写所属团队聊天室；非员工会话/无团队/空文本跳过', async () => {
    await withDb(async (db) => {
        const sessionStore = createEmployeeSessionStore(db)
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const chat = createChatStore(db)
        const audit = createAuditStore(db)
        const leadIntents = createLeadIntentStore(db)
        const deps = { sessionStore, employees, teams, chat, audit, leadIntents }

        const emp = await employees.upsert({ name: 'S31 员工', role: 'worker' })
        const team = await teams.upsert({ name: 'S31 团队', members: [{ memberType: 'employee', employeeId: emp.id }] })
        await sessionStore.record(emp.id, 'sess-s31')

        // ① 正常回写
        const r1 = await flushEmployeeReplyToChat(deps, 'sess-s31', '这是员工的回答')
        assert.equal(r1.written, true, `应回写，实际：${r1.reason ?? ''}`)
        const msgs = await chat.listByTeam(team.id)
        assert.equal(msgs.length, 1)
        assert.equal(msgs[0]!.senderKind, 'employee')
        assert.equal(msgs[0]!.senderId, emp.id)
        assert.equal(msgs[0]!.content, '这是员工的回答')

        // ② 空文本 / 非员工会话 → 跳过
        assert.equal((await flushEmployeeReplyToChat(deps, 'sess-s31', '   ')).written, false)
        assert.equal((await flushEmployeeReplyToChat(deps, 'sess-none', 'x')).written, false)

        // ③ 停用员工 → 跳过（不把停用员工的输出刷进群）
        await employees.setStatus(emp.id, 'disabled')
        assert.equal((await flushEmployeeReplyToChat(deps, 'sess-s31', 'again')).written, false)
        await employees.setStatus(emp.id, 'active')

        // ④ 不属于任何团队的员工 → 跳过
        const solo = await employees.upsert({ name: 'S31 游离员工', role: 'worker' })
        await sessionStore.record(solo.id, 'sess-solo')
        const r4 = await flushEmployeeReplyToChat(deps, 'sess-solo', '我该发到哪')
        assert.equal(r4.written, false)
        assert.equal(r4.reason, '员工不属于任何团队')
    })
})

test('S31：防双发——Lead 意图会话的回复不回写（交消费者以 Lead 身份回发）', async () => {
    await withDb(async (db) => {
        const sessionStore = createEmployeeSessionStore(db)
        const employees = createEmployeeStore(db)
        const teams = createTeamStore(db)
        const chat = createChatStore(db)
        const audit = createAuditStore(db)
        const leadIntents = createLeadIntentStore(db)
        const deps = { sessionStore, employees, teams, chat, audit, leadIntents }

        const lead = await employees.upsert({ name: 'S31 Lead', role: 'lead' })
        const team = await teams.upsert({ name: 'S31 团队2', members: [{ memberType: 'employee', employeeId: lead.id }] })
        await sessionStore.record(lead.id, 'sess-lead')
        // 该会话存在 awaiting 意图 → 判定为 Lead 意图回复
        await leadIntents.createAwaiting({
            sessionId: 'sess-lead',
            teamId: team.id,
            leadEmployeeId: lead.id,
            originalText: '分析一下',
        })

        const r = await flushEmployeeReplyToChat(deps, 'sess-lead', '我觉得这是任务，交给 @专员')
        assert.equal(r.written, false, 'Lead 意图回复必须跳过，避免同句进群两次')
        assert.ok(r.reason !== undefined && r.reason.includes('Lead 意图'), `reason 应说明跳过原因，实际：${r.reason}`)

        const msgs = await chat.listByTeam(team.id)
        assert.equal(msgs.length, 0, '本函数不应写入；回发由意图消费者负责')
    })
})
