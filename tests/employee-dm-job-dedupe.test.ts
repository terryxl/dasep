/**
 * 单聊后台任务「同参去重」回归测试（2026-11-14）。
 *
 * 用户实报：同一业务描述连发两条 → 起了两个重复任务、两条一样的「正在按你的业务生成团队方案…」。
 * 口径（runner.ts#start）：
 *   - 同员工 + 同档位 + 同类型 + 同原话，最近一条仍为 pending / done → 复用已有行返回（不落新行）；
 *   - failed（报错后重发同文本是正常操作）/ consumed（结果已确认或取消，允许再跑一轮）→ 不去重；
 *   - 不同原话 → 不去重。
 * store 用内存版（语义对齐 SQLite 版的 findLatestActiveDuplicate），runner 走 dist 产物。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDmJobRunner } from '../dasep-modules/dasep-employee/backend/dist/domain/dm-jobs/runner.js'
import type { DmJobSpec, DmJobStartInput } from '../dasep-modules/dasep-employee/backend/dist/domain/dm-jobs/runner.js'
import type { DmReply, IDmReplyStore } from '../dasep-modules/dasep-employee/backend/dist/db/dm-reply-store.js'

/** 最小内存版 IDmReplyStore：findLatestActiveDuplicate 与 SQLite 版同判据（只认 pending/done）。 */
function memoryStore() {
    const rows = new Map<string, DmReply>()
    let seq = 0
    const store: IDmReplyStore = {
        async append(input) {
            seq += 1
            const row: DmReply = {
                id: `job-${seq}`,
                employeeId: input.employeeId,
                chatKind: input.chatKind === 'task' ? 'task' : 'dm',
                taskId: input.taskId ?? null,
                intent: input.intent,
                userText: input.userText,
                replyText: input.replyText,
                createdAt: Date.now() + seq,
                jobKind: input.jobKind ?? '',
                jobStatus: input.jobStatus ?? 'done',
                resultJson: input.resultJson ?? null,
                errorDetail: input.errorDetail ?? null,
                updatedAt: null,
            }
            rows.set(row.id, row)
            return row
        },
        async update(id, patch) {
            const row = rows.get(id)
            if (row === undefined) return null
            const next: DmReply = { ...row, ...patch }
            rows.set(id, next)
            return next
        },
        async list(employeeId, options) {
            const chatKind = options?.chatKind === 'task' ? 'task' : 'dm'
            return [...rows.values()].filter((r) => r.employeeId === employeeId && r.chatKind === chatKind)
        },
        async listPending() {
            return [...rows.values()].filter((r) => r.jobStatus === 'pending')
        },
        async findLatestActiveDuplicate(input) {
            const chatKind = input.chatKind === 'task' ? 'task' : 'dm'
            const matches = [...rows.values()]
                .filter((r) => r.employeeId === input.employeeId
                    && r.chatKind === chatKind
                    && r.jobKind === input.jobKind
                    && r.userText === input.userText
                    && (r.jobStatus === 'pending' || r.jobStatus === 'done'))
                .sort((a, b) => b.createdAt - a.createdAt)
            return matches[0] ?? null
        },
    }
    return { store, rows }
}

const SPEC: DmJobSpec = {
    jobKind: 'team-draft',
    intent: 'createTeam',
    pendingReplyText: '正在按你的业务生成团队方案…',
    run: async () => ({ replyText: '草案完成' }),
}

function inputOf(userText: string, employeeId = 'e1'): DmJobStartInput {
    return { employeeId, chatKind: 'dm', jobKind: 'team-draft', userText }
}

test('同参任务在 pending/done 时去重：start 复用已有行，不再落第二条', async () => {
    const { store, rows } = memoryStore()
    const runner = createDmJobRunner(store)
    runner.register(SPEC)
    const first = await runner.start(inputOf('我经营「巷口小馆」…'))
    const second = await runner.start(inputOf('我经营「巷口小馆」…'))
    assert.equal(second.id, first.id, '重复提交必须返回同一条已有任务行')
    assert.equal(rows.size, 1, '库里只应有一条任务行')
})

test('failed 的任务不去重：报错后重发同文本会起一个新任务', async () => {
    const { store, rows } = memoryStore()
    const runner = createDmJobRunner(store)
    runner.register(SPEC)
    const first = await runner.start(inputOf('我经营「巷口小馆」…'))
    await runner.update(first.id, { jobStatus: 'failed', replyText: '模型生成失败（终止原因：aborted）' })
    const second = await runner.start(inputOf('我经营「巷口小馆」…'))
    assert.notEqual(second.id, first.id, '失败后重发同文本必须起新任务')
    assert.equal(rows.size, 2)
})

test('consumed 的任务不去重：结果处理完允许再跑一轮', async () => {
    const { store, rows } = memoryStore()
    const runner = createDmJobRunner(store)
    runner.register(SPEC)
    const first = await runner.start(inputOf('我经营「巷口小馆」…'))
    await runner.consume(first.id, '已创建团队')
    const second = await runner.start(inputOf('我经营「巷口小馆」…'))
    assert.notEqual(second.id, first.id, '结果已处理（确认/取消）后同文本应起新任务')
    assert.equal(rows.size, 2)
})

test('不同原话不去重；不同员工互不影响', async () => {
    const { store, rows } = memoryStore()
    const runner = createDmJobRunner(store)
    runner.register(SPEC)
    const a = await runner.start(inputOf('业务描述 A'))
    const b = await runner.start(inputOf('业务描述 B'))
    const c = await runner.start(inputOf('业务描述 A', 'e2'))
    assert.equal(rows.size, 3, '不同原话 / 不同员工各自起任务')
    assert.notEqual(b.id, a.id)
    assert.notEqual(c.id, a.id)
})
