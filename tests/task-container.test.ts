/**
 * 汇总容器（2026-11-26 用户口径）回归测试。
 *
 * 用户原话：任务板里一次派发应该是**一个任务 + 5 个子任务**，而不是 5 条平级行；
 * 父行可展开、展开就是它的全部子任务；父任务要落库（真实记录，不是前端临时分组）。
 *
 * 这里守三条： 
 *   ① 一次派 ≥2 条时，容器父任务落库、脱离 pending（否则「待开工老化」会把它重新投喂；
 *      SLA 会隔一段时间催 Lead 一次「你负责的任务停滞」—— 而它根本没有可交付的东西）；
 *   ② 子任务用 parentTaskId 挂在容器下，且**串行子任务也归同一个父**（前端按 parentTaskId 分组）；
 *   ③ 子任务全部到终态后，父容器自动 completed；但不是容器的父任务（旧 assist 语义）一律不碰。
 *
 * 跑法：先 `node node_modules/typescript/bin/tsc -p dasep-modules/dasep-employee/backend/tsconfig.json`，
 *      再 `node --test tests/task-container.test.ts`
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
import { unblockDependents, type TaskSettleDeps } from '../dasep-modules/dasep-employee/backend/dist/employee-task-settle.js'
import { TASK_CONTAINER_STAGE, isContainerTask } from '../dasep-modules/dasep-employee/backend/dist/domain/task-container.js'

async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-container-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: '容器测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '容器测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '容器测试团队',
        leadEmployeeId: lead.id,
        members: [
            { memberType: 'employee', employeeId: worker.id },
            { memberType: 'employee', employeeId: lead.id },
        ],
    })
    const deps: TaskSettleDeps = {
        taskBoard: board,
        chat: {
            send: async (input: { content: string }) => ({
                id: 'msg',
                teamId: team.id,
                senderKind: 'employee' as const,
                senderId: 'x',
                senderName: 'x',
                content: input.content,
                taskIds: [],
                createdAt: Date.now(),
            }),
        },
        teams,
        employees,
        mailbox: { dispatchTask: async () => {} },
    } as unknown as TaskSettleDeps
    /** 复刻 task_assign 的容器建法：create → claim（脱离 pending 扫描）→ progress 打 stage。 */
    const container = async (title = '本次派发 2 项') => {
        const created = await board.create({ teamId: team.id, title, ownerId: lead.id })
        const claimed = await board.claim(created.id, created.revision, lead.id)
        return board.progress(claimed.id, claimed.revision, {
            checkpoint: { note: '汇总任务：子任务全部结束后自动收口', stage: TASK_CONTAINER_STAGE, at: Date.now() },
        })
    }
    const cleanup = async () => {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
    return { db, board, deps, team, lead, worker, container, cleanup }
}

test('K1 容器落库即脱离 pending（不会被「待开工老化」重新投喂）', async () => {
    const h = await harness()
    try {
        const parent = await h.container()
        assert.equal(parent.status, 'in_progress', '容器必须不在 pending：pending + owner 会被待开工巡检当成漏投喂')
        assert.equal(isContainerTask(parent), true)
        assert.equal(parent.ownerId, h.lead.id)
    } finally {
        await h.cleanup()
    }
})

test('K2 子任务挂 parentTaskId，串行子任务也归同一个父', async () => {
    const h = await harness()
    try {
        const parent = await h.container()
        const a = await h.board.create({ teamId: h.team.id, title: '子任务 A', ownerId: h.worker.id, parentTaskId: parent.id })
        const b = await h.board.create({ teamId: h.team.id, title: '子任务 B', ownerId: h.worker.id, parentTaskId: parent.id, blockedBy: [a.id] })
        assert.equal(a.parentTaskId, parent.id)
        assert.equal(b.parentTaskId, parent.id, '串行子任务仍要挂在父上：否则展开父只看得见一部分')
        const children = (await h.board.listByTeam(h.team.id)).filter((t) => t.parentTaskId === parent.id)
        assert.equal(children.length, 2)
    } finally {
        await h.cleanup()
    }
})

test('K3 子任务全部完成后父容器自动收口；中途完成不收口', async () => {
    const h = await harness()
    try {
        const parent = await h.container()
        const a = await h.board.create({ teamId: h.team.id, title: '子任务 A', ownerId: h.worker.id, parentTaskId: parent.id })
        const b = await h.board.create({ teamId: h.team.id, title: '子任务 B', ownerId: h.worker.id, parentTaskId: parent.id })
        const claimedA = await h.board.claim(a.id, a.revision, h.worker.id)
        const doneA = await h.board.complete(claimedA.id, claimedA.revision)
        await unblockDependents(h.deps, doneA, null)
        assert.equal((await h.board.get(parent.id))!.status, 'in_progress', '还有一个子任务没完，父不能收口')

        const claimedB = await h.board.claim(b.id, b.revision, h.worker.id)
        const doneB = await h.board.complete(claimedB.id, claimedB.revision)
        await unblockDependents(h.deps, doneB, null)
        assert.equal((await h.board.get(parent.id))!.status, 'completed', '子任务全终态 → 父自动 completed')
    } finally {
        await h.cleanup()
    }
})

test('K4 叫停的子任务算终态（不会把父永远卡在进行中）', async () => {
    const h = await harness()
    try {
        const parent = await h.container()
        const a = await h.board.create({ teamId: h.team.id, title: '子任务 A', ownerId: h.worker.id, parentTaskId: parent.id })
        const b = await h.board.create({ teamId: h.team.id, title: '子任务 B', ownerId: h.worker.id, parentTaskId: parent.id })
        const claimedA = await h.board.claim(a.id, a.revision, h.worker.id)
        const doneA = await h.board.complete(claimedA.id, claimedA.revision)
        await h.board.cancel(b.id, b.revision, '人决定不做了')
        await unblockDependents(h.deps, doneA, null)
        assert.equal((await h.board.get(parent.id))!.status, 'completed', '叫停 = 终态，父应当收口')
    } finally {
        await h.cleanup()
    }
})

test('K5 不是容器的父任务（旧 assist 语义）绝不被替它收口', async () => {
    const h = await harness()
    try {
        // 旧语义：协办子任务指向「原任务」—— 原任务是真正在跑的活，不能因为子任务完成就算完成。
        const origin = await h.board.create({ teamId: h.team.id, title: '原任务', ownerId: h.lead.id })
        const claimedOrigin = await h.board.claim(origin.id, origin.revision, h.lead.id)
        const assist = await h.board.create({ teamId: h.team.id, title: '协办子任务', ownerId: h.worker.id, parentTaskId: claimedOrigin.id })
        const claimedAssist = await h.board.claim(assist.id, assist.revision, h.worker.id)
        const doneAssist = await h.board.complete(claimedAssist.id, claimedAssist.revision)
        await unblockDependents(h.deps, doneAssist, null)
        assert.equal((await h.board.get(claimedOrigin.id))!.status, 'in_progress', '原任务该怎么跑还是怎么跑')
    } finally {
        await h.cleanup()
    }
})
