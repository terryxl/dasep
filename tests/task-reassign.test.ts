/**
 * 改派（2026-11-01）回归测试。
 *
 * 为什么单独一套：改派是这套流程里**唯一带破坏性**的人工动作 —— `in_progress` 时会打断
 * 别人正在跑的一轮。正确性靠四条硬约定，每条都对应一种「看着成功、其实出事了」：
 *   ① `pending` 只是换人：不该投喂、不该打断（还没开工，没什么可停的）；
 *   ② 草案（`proposed`）**不投喂** —— 投了就是绕过派发确认闸（§22 白做）；
 *   ③ `in_progress` = 交接：计时从接手那刻重算（否则新人一接手就 overdue 被回收），
 *      等待态清空（那条求助问的是前任），**先告知前负责人再打断**（反了投喂会被叫停闸拦成 queued）；
 *   ④ 待验收 / 已完成 / 非本团队一律拒绝 —— 这三种改派出去都是「接了个不该接的活」。
 *
 * 跑法：`pnpm build:common && pnpm build:storage && node --test tests/task-reassign.test.ts`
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
import { reassignTask, type TaskReassignDeps } from '../dasep-modules/dasep-employee/backend/dist/employee-task-reassign.js'

/** 临时库 + 一个团队（lead / A / B 三人）+ 假的会话投喂与打断记录。 */
async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-reassign-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)

    const lead = await employees.upsert({ name: '改派测试Lead', kind: 'lead', isBuiltin: false })
    const a = await employees.upsert({ name: '甲', kind: 'worker', isBuiltin: false })
    const b = await employees.upsert({ name: '乙', kind: 'worker', isBuiltin: false })
    const outsider = await employees.upsert({ name: '外部员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '改派测试团队',
        leadEmployeeId: lead.id,
        members: [
            { memberType: 'employee', employeeId: a.id },
            { memberType: 'employee', employeeId: b.id },
            { memberType: 'employee', employeeId: lead.id },
        ],
    })

    /** 投喂记录（顺序有意义：给前负责人的那条必须出现在打断之前）。 */
    const events: { kind: 'say' | 'interrupt'; to: string; text?: string }[] = []
    const said: string[] = []
    const deps: TaskReassignDeps = {
        taskBoard: board,
        teams,
        employees,
        chat: {
            send: async (input: { content: string }) => {
                said.push(input.content)
                return {
                    id: 'msg',
                    teamId: team.id,
                    senderKind: 'human',
                    senderId: 'user:x',
                    senderName: '任务看板',
                    content: input.content,
                    taskIds: [],
                    createdAt: Date.now(),
                }
            },
        } as unknown as TaskReassignDeps['chat'],
        sendToTaskChat: async (employeeId: string, _taskId: string, text: string) => {
            events.push({ kind: 'say', to: employeeId, text })
        },
        interruptTaskChat: async (employeeId: string) => {
            events.push({ kind: 'interrupt', to: employeeId })
        },
    }

    return {
        dir,
        db,
        board,
        employees,
        teams,
        team,
        lead,
        a,
        b,
        outsider,
        deps,
        events,
        said,
        close: async () => {
            await db.close()
            rmSync(dir, { recursive: true, force: true })
        },
    }
}

test('无人认领的任务改派：不打断、不投「停手」，只通知新负责人', async () => {
    const h = await harness()
    try {
        const task = await h.board.create({ teamId: h.team.id, title: '没人接的活', createdBy: h.lead.id })
        // release 过 / 从没认领：ownerId 为 null，没有「前负责人」可停
        const r = await reassignTask(h.deps, task, h.b.id, '真人')
        assert.equal(r.task.ownerId, h.b.id)
        assert.equal(r.fromOwnerId, null)
        assert.equal(r.interrupted, false)
        assert.equal(h.events.filter((e) => e.kind === 'interrupt').length, 0)
        assert.equal(h.events.length, 1)
        assert.equal(h.events[0]!.to, h.b.id)
    } finally {
        await h.close()
    }
})

test('pending 已放行（无草案）：投喂新负责人一句话，但不打断任何人', async () => {
    const h = await harness()
    try {
        const task = await h.board.create({ teamId: h.team.id, title: '已放行的活', createdBy: h.lead.id, ownerId: h.a.id })
        const r = await reassignTask(h.deps, task, h.b.id, '真人')
        assert.equal(r.notified, true)
        assert.equal(r.interrupted, false)
        assert.equal(h.events.length, 1)
        assert.deepEqual(h.events[0]!.kind, 'say')
        assert.equal(h.events[0]!.to, h.b.id)
        // 新负责人要知道「先认领再开工」，否则他会对着 pending 任务直接动手
        assert.match(String(h.events[0]!.text), /task_claim/)
        // 前负责人没在跑，不该收到「停手」消息
        assert.equal(h.events.some((e) => e.kind === 'say' && e.to === h.a.id), false)
    } finally {
        await h.close()
    }
})

test('草案（proposed）不投喂：投了就是绕过派发确认闸', async () => {
    const h = await harness()
    try {
        const proposed = await h.board.create({
            teamId: h.team.id,
            title: '草案活',
            createdBy: h.lead.id,
            ownerId: h.a.id,
            dispatchState: 'proposed',
        })
        const r = await reassignTask(h.deps, proposed, h.b.id, '真人')
        assert.equal(r.task.ownerId, h.b.id)
        assert.equal(r.task.dispatchState, 'proposed')
        assert.equal(r.notified, false)
        assert.deepEqual(h.events, [])
        // 群里要说清「还是草案」，否则人以为已经开工了
        assert.ok(h.said.some((s) => s.includes('草案')))
    } finally {
        await h.close()
    }
})

test('in_progress 交接：计时重置 + 清等待态 + 先告知前负责人再打断', async () => {
    const h = await harness()
    try {
        const task = await h.board.create({ teamId: h.team.id, title: '跑到一半的活', createdBy: h.lead.id, ownerId: h.a.id })
        const claimed = await h.board.claim(task.id, task.revision, h.a.id)
        const asked = await h.board.ask(claimed.id, claimed.revision, '这个接口要不要改？', 'human')
        assert.equal(asked.askState, 'waiting')

        const r = await reassignTask(h.deps, asked, h.b.id, '真人')
        assert.equal(r.task.status, 'in_progress')
        assert.equal(r.task.ownerId, h.b.id)
        // 那条求助是甲问的：换人后没人会去答，留着会让任务带着「等待回答」进 SLA 跳过名单
        assert.equal(r.task.askState, null)
        assert.equal(r.task.askQuestion, null)
        assert.equal(r.task.askedTo, null)
        // 交接不能背前任的账：计时从接手那刻起（甲 claim 的 claimedAt 已作废）
        assert.ok((r.task.claimedAt ?? 0) >= (asked.claimedAt ?? 0))
        assert.equal(r.notified, true)
        assert.equal(r.interrupted, true)

        // 顺序硬约束：先「告知甲」，再「打断甲」。反过来的话投喂会被叫停闸拦成 queued。
        const interruptAt = h.events.findIndex((e) => e.kind === 'interrupt')
        const tellOldAt = h.events.findIndex((e) => e.kind === 'say' && e.to === h.a.id)
        const tellNewAt = h.events.findIndex((e) => e.kind === 'say' && e.to === h.b.id)
        assert.ok(tellOldAt >= 0 && interruptAt > tellOldAt, '前负责人必须先被告知再被打断')
        assert.ok(tellNewAt >= 0, '新负责人必须收到接手说明')
        // 新负责人要被告知「前任做过一部分」，否则他会当成从零开始再改一遍
        const toNew = h.events.find((e) => e.kind === 'say' && e.to === h.b.id)
        assert.match(String(toNew?.text), /先看现场/)
    } finally {
        await h.close()
    }
})

test('改派给同一个人：幂等返回，不投喂不打断', async () => {
    const h = await harness()
    try {
        const task = await h.board.create({ teamId: h.team.id, title: '原地不动', createdBy: h.lead.id, ownerId: h.a.id })
        const claimed = await h.board.claim(task.id, task.revision, h.a.id)
        const r = await reassignTask(h.deps, claimed, h.a.id, '真人')
        assert.equal(r.task.revision, claimed.revision)
        assert.equal(r.notified, false)
        assert.equal(r.interrupted, false)
        assert.deepEqual(h.events, [])
    } finally {
        await h.close()
    }
})

test('待验收拒绝改派：活已交完，要换先打回', async () => {
    const h = await harness()
    try {
        const task = await h.board.create({ teamId: h.team.id, title: '已交付', createdBy: h.lead.id, ownerId: h.a.id })
        const claimed = await h.board.claim(task.id, task.revision, h.a.id)
        const submitted = await h.board.submit(claimed.id, claimed.revision)
        await assert.rejects(() => reassignTask(h.deps, submitted, h.b.id, '真人'), /待验收/)
        assert.deepEqual(h.events, [])
    } finally {
        await h.close()
    }
})

test('已完成 / 已叫停拒绝改派', async () => {
    const h = await harness()
    try {
        const done = await h.board.create({ teamId: h.team.id, title: '做完了', createdBy: h.lead.id, ownerId: h.a.id })
        const completed = await h.board.complete(done.id, done.revision)
        await assert.rejects(() => reassignTask(h.deps, completed, h.b.id, '真人'), /已完成/)

        const stopped = await h.board.create({ teamId: h.team.id, title: '叫停了', createdBy: h.lead.id, ownerId: h.a.id })
        const cancelled = await h.board.cancel(stopped.id, stopped.revision, '不做了')
        await assert.rejects(() => reassignTask(h.deps, cancelled, h.b.id, '真人'), /叫停/)
        assert.deepEqual(h.events, [])
    } finally {
        await h.close()
    }
})

test('非本团队成员拒绝：跨团队的人接不了这条活', async () => {
    const h = await harness()
    try {
        const task = await h.board.create({ teamId: h.team.id, title: '不许外派', createdBy: h.lead.id, ownerId: h.a.id })
        await assert.rejects(() => reassignTask(h.deps, task, h.outsider.id, '真人'), /不在该团队/)
        // 拒绝时不能留下半点痕迹：owner 没变、没投喂
        const after = await h.board.get(task.id)
        assert.equal(after?.ownerId, h.a.id)
        assert.deepEqual(h.events, [])
    } finally {
        await h.close()
    }
})

test('前置未完成时不投喂（串行闸：投了就把串行链变并行）', async () => {
    const h = await harness()
    try {
        const first = await h.board.create({ teamId: h.team.id, title: '前置', createdBy: h.lead.id, ownerId: h.a.id })
        const second = await h.board.create({
            teamId: h.team.id,
            title: '后继',
            createdBy: h.lead.id,
            ownerId: h.a.id,
            blockedBy: [first.id],
        })
        const r = await reassignTask(h.deps, second, h.b.id, '真人')
        assert.equal(r.task.ownerId, h.b.id)
        assert.equal(r.notified, false)
        assert.deepEqual(h.events, [])
        assert.ok(h.said.some((s) => s.includes('等前置')))
    } finally {
        await h.close()
    }
})
