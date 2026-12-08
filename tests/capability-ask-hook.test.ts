/**
 * 「补 Shell 权限确认框」自动落库回归（2026-12-08 用户口径）。
 *
 * 跑法：`node --test tests/capability-ask-hook.test.ts`
 *      （依赖 common + backend/dist，改完源码先真编译）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
    askUserQuestion, respondUserQuestion, setUserQuestionSettledHook,
    skippedUserQuestionAnswer, type UserQuestionSettledEvent,
} from '@dasep-ai/common'
import { createAppDbAt } from '@dasep-ai/storage'
import { createEmployeeStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { installCapabilityAskHook } from '../dasep-modules/dasep-employee/backend/dist/employee-capability-ask-hook.js'

const SHELL_Q = {
    id: 'q-perm',
    question: '构建任务卡点：前端开发工程师缺终端工具，如何处理？',
    header: '构建任务卡点决策',
    options: [
        { label: '添加权限（Shell）', description: '为前端开发工程师补上 bash 终端工具' },
        { label: '换一个员工', description: '改派给别的成员' },
    ],
}

async function withHook(run: (events: UserQuestionSettledEvent[], off: () => void, db: ReturnType<typeof createAppDbAt>) => Promise<void>) {
    const events: UserQuestionSettledEvent[] = []
    const off = setUserQuestionSettledHook((ev) => { events.push(ev) })
    const dir = mkdtempSync(join(tmpdir(), 'dasep-cap-ask-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    try {
        await db.open()
        await ensureDigitalEmployeeSchema(db)
        await run(events, off, db)
    } finally {
        off()
        await db.close()
    }
}

test('settle hook：回答 / 超时 / abort 三条路径都触发，且 only-once', async () => {
    const events: UserQuestionSettledEvent[] = []
    const off = setUserQuestionSettledHook((ev) => { events.push(ev) })
    try {
        // 真人回答
        const p1 = askUserQuestion({ sessionId: 's1', questions: [SHELL_Q] })
        // 用 pending 表真实 id
        const pending1 = (await import('@dasep-ai/common')).listPendingUserQuestions('s1')
        const id1 = pending1[0]!.id
        respondUserQuestion(id1, { answers: [{ id: 'q-perm', selected: ['添加权限（Shell）'] }] }, 's1')
        await p1

        // 超时（headless 窗口太长，显式 20ms）
        const p2 = askUserQuestion({ sessionId: 's2', questions: [SHELL_Q], timeoutMs: 20 })
        await p2

        // abort
        const ac = new AbortController()
        const p3 = askUserQuestion({ sessionId: 's3', questions: [SHELL_Q], signal: ac.signal })
        ac.abort()
        await p3

        assert.equal(events.length, 3)
        assert.equal(events[0]!.viaTimeout, false)
        assert.deepEqual(events[0]!.answer?.answers[0]?.selected, ['添加权限（Shell）'])
        assert.equal(events[1]!.viaTimeout, true)
        assert.equal(events[2]!.answer, null)
    } finally {
        off()
    }
})

test('选「添加权限（Shell）」→ bash/pwsh 并入白名单；无关题不动；幂等', async () => {
    await withHook(async (_events, off, db) => {
        const employees = createEmployeeStore(db)
        const emp = await employees.upsert({
            name: '前端开发工程师',
            capabilityAllowlist: ['read', 'write', 'edit'],
            sandboxMode: 'workspace-write',
        })
        const posted: string[] = []
        const offHook = installCapabilityAskHook({
            employees,
            chat: { send: async (input) => { posted.push(input.content); return {} as never } },
            audit: () => {},
            teamIdOf: async () => 't1',
            log: () => {},
        })

        const p = askUserQuestion({ sessionId: 's-hook', questions: [SHELL_Q] })
        const pend = (await import('@dasep-ai/common')).listPendingUserQuestions('s-hook')
        respondUserQuestion(pend[0]!.id, { answers: [{ id: 'q-perm', selected: ['添加权限（Shell）'] }] }, 's-hook')
        await p
        // hook 是 fire-and-forget：等一轮微任务落库
        await new Promise((r) => setTimeout(r, 30))

        const after = await employees.get(emp.id)
        assert.ok(after!.capabilityAllowlist.includes('bash'))
        assert.ok(after!.capabilityAllowlist.includes('pwsh'))
        assert.ok(after!.capabilityAllowlist.includes('read'))
        assert.equal(posted.length, 1)

        // 幂等：再来一次不重复播报
        const p2 = askUserQuestion({ sessionId: 's-hook2', questions: [SHELL_Q] })
        const pend2 = (await import('@dasep-ai/common')).listPendingUserQuestions('s-hook2')
        respondUserQuestion(pend2[0]!.id, { answers: [{ id: 'q-perm', selected: ['添加权限（Shell）'] }] }, 's-hook2')
        await p2
        await new Promise((r) => setTimeout(r, 30))
        assert.equal(posted.length, 1)

        offHook()
        off()
    })
})

test('超时未答 → 默认补权限；选「换一个员工」→ 不写库', async () => {
    await withHook(async (_events, off, db) => {
        const employees = createEmployeeStore(db)
        const emp = await employees.upsert({
            name: '前端开发工程师',
            capabilityAllowlist: ['read'],
            sandboxMode: 'workspace-write',
        })
        const offHook = installCapabilityAskHook({
            employees,
            chat: { send: async () => ({} as never) },
            audit: () => {},
            teamIdOf: async () => null,
            log: () => {},
        })
        // 超时（20ms）
        await askUserQuestion({ sessionId: 's-timeout', questions: [SHELL_Q], timeoutMs: 20 })
        await new Promise((r) => setTimeout(r, 30))
        assert.ok((await employees.get(emp.id))!.capabilityAllowlist.includes('bash'))

        // 另一个员工：选「换一个员工」→ 不动
        const emp2 = await employees.upsert({ name: '运维工程师', capabilityAllowlist: ['read'], sandboxMode: 'workspace-write' })
        const p = askUserQuestion({ sessionId: 's-decline', questions: [SHELL_Q] })
        const pend = (await import('@dasep-ai/common')).listPendingUserQuestions('s-decline')
        respondUserQuestion(pend[0]!.id, { answers: [{ id: 'q-perm', selected: ['换一个员工'] }] }, 's-decline')
        await p
        await new Promise((r) => setTimeout(r, 30))
        assert.deepEqual((await employees.get(emp2.id))!.capabilityAllowlist, ['read'])

        offHook()
        off()
    })
})

test('多义员工名 / 无关问询 → 不写库', async () => {
    await withHook(async (_events, off, db) => {
        const employees = createEmployeeStore(db)
        await employees.upsert({ name: '前端开发工程师', capabilityAllowlist: ['read'], sandboxMode: 'workspace-write' })
        await employees.upsert({ name: '前端开发工程师助理', capabilityAllowlist: ['read'], sandboxMode: 'workspace-write' })
        const offHook = installCapabilityAskHook({
            employees,
            chat: { send: async () => ({} as never) },
            audit: () => {},
            teamIdOf: async () => null,
            log: () => {},
        })
        // 题干同时含两个名字 → 多义，不动
        const ambiguous = {
            id: 'q-amb', question: '前端开发工程师 和 前端开发工程师助理 谁缺 Shell 权限？',
            options: [{ label: '添加权限（Shell）' }],
        }
        const p = askUserQuestion({ sessionId: 's-amb', questions: [ambiguous] })
        const pend = (await import('@dasep-ai/common')).listPendingUserQuestions('s-amb')
        respondUserQuestion(pend[0]!.id, { answers: [{ id: 'q-amb', selected: ['添加权限（Shell）'] }] }, 's-amb')
        await p
        await new Promise((r) => setTimeout(r, 30))
        for (const e of await employees.list()) {
            assert.deepEqual(e.capabilityAllowlist, ['read'])
        }
        offHook()
        off()
    })
})
