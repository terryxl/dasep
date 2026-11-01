/**
 * `task_update`（Lead 改草案，2026-11-01）回归测试。
 *
 * 为什么需要这套：在此之前「改派/改要求」只有一条路 —— `task_cancel` 再 `task_assign`，
 * 代价是 taskId 变了（群聊那张任务卡的对锚失效）、`blockedBy` 依赖链断、任务板历史出现
 * 两条互不相干的行。补 `task_update` 就是为了**原地改**。
 *
 * 四条硬约定（错了都不会报错，只会静默出错）：
 *   ① 改完 **status 与 dispatch_state 都不能动** —— 改草案不等于替真人点头；
 *   ② 换人写 `owner_id`，且新负责人必须是在职员工（不在职 = 派了也没人接）；
 *   ③ CAS：revision 过期必须失败（两个人同时改，后到的不能覆盖）；
 *   ④ 参数至少给一项，空调用要在契约层就被拦住（否则模型会拿它当「读任务」用）。
 *
 * 跑法：`node --test tests/task-update.test.ts`
 * 前置：`dasep-employee` backend 已 `tsc`（本仓库约定：改源码必须重编 dist）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { createAppDbAt } from '@dasep-ai/storage'
import {
    EMPLOYEE_LEAD_TOOL_IDS,
    EMPLOYEE_LEAD_TOOL_SET,
    buildCollabProtocolSection,
    checkTaskUpdateArgs,
} from '../dasep-modules/dasep-employee/backend/dist/collab-contract.js'

// ---------------------------------------------------------------------------
// 1. 契约：参数校验
// ---------------------------------------------------------------------------

test('task_update：三项都 trim，未给的不出现在结果里', () => {
    const r = checkTaskUpdateArgs({ taskId: '  abc ', title: ' 新标题 ', assignee: ' 小李 ' })
    assert.equal(r.ok, true)
    if (!r.ok) return
    assert.equal(r.value.taskId, 'abc')
    assert.equal(r.value.title, '新标题')
    assert.equal(r.value.assignee, '小李')
    assert.equal(r.value.description, undefined)
})

test('task_update：空调用 / 只给空串 → 拒绝（它的语义是「改」，不是「读」）', () => {
    const empty = checkTaskUpdateArgs({ taskId: 'abc' })
    assert.equal(empty.ok, false)
    if (!empty.ok) assert.match(empty.error, /至少/)
    const blank = checkTaskUpdateArgs({ taskId: 'abc', title: '   ', description: '  ' })
    assert.equal(blank.ok, false)
})

test('task_update：缺 taskId → 给可行动提示', () => {
    const r = checkTaskUpdateArgs({ title: 'x' })
    assert.equal(r.ok, false)
    if (!r.ok) assert.match(r.error, /taskId/)
})

test('task_update 是 Lead 专属工具，且写进了 Lead 协议段', () => {
    assert.equal(EMPLOYEE_LEAD_TOOL_SET.has('task_update'), true)
    assert.equal(EMPLOYEE_LEAD_TOOL_IDS.includes('task_update'), true)
    const section = buildCollabProtocolSection({ teams: ['T'], teammates: [], selfIsLead: true })
    assert.match(section.text, /task_update/)
    // 普通员工不该看到派活/改派纪律（否则会去调它没有的工具）。
    const worker = buildCollabProtocolSection({ teams: ['T'], teammates: [], selfIsLead: false })
    assert.doesNotMatch(worker.text, /task_update/)
})

// ---------------------------------------------------------------------------
// 2. 仓储：原地改
// ---------------------------------------------------------------------------

async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-update-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: '改派测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '改派测试员工', kind: 'worker', isBuiltin: false })
    const other = await employees.upsert({ name: '改派测试替补', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({ name: '改派测试团队', leadEmployeeId: lead.id, members: [] })
    /** 建一条待派发草案（模拟派发确认开着时 task_assign 的结果）。 */
    const draft = async (title = '草案任务') =>
        board.create({ teamId: team.id, title, ownerId: worker.id, dispatchState: 'proposed' })
    const cleanup = async () => {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
    return { db, board, employees, team, lead, worker, other, draft, cleanup }
}

test('task_update：改标题/说明后仍是「待派发」，status 与 dispatch_state 一个都不动', async () => {
    const h = await harness()
    try {
        const t = await h.draft('旧标题')
        const updated = await h.board.update(t.id, t.revision, { title: '新标题', description: '新说明' })
        assert.equal(updated.title, '新标题')
        assert.equal(updated.description, '新说明')
        // ① 关键：改草案不等于替真人点头。
        assert.equal(updated.status, 'pending')
        assert.equal(updated.dispatchState, 'proposed')
        assert.equal(updated.revision, t.revision + 1)
        // 仍不可认领（闸还在）。
        await assert.rejects(() => h.board.claim(updated.id, updated.revision, h.worker.id), /等真人确认/)
    } finally {
        await h.cleanup()
    }
})

test('task_update：换负责人写 owner_id，闸同样不被摘掉', async () => {
    const h = await harness()
    try {
        const t = await h.draft('待换人')
        const updated = await h.board.update(t.id, t.revision, { ownerId: h.other.id })
        assert.equal(updated.ownerId, h.other.id)
        assert.equal(updated.dispatchState, 'proposed')
        assert.equal(updated.status, 'pending')
    } finally {
        await h.cleanup()
    }
})

test('task_update：换给不存在的员工 → 抛错（不静默写入脏 owner）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        await assert.rejects(
            () => h.board.update(t.id, t.revision, { ownerId: '00000000-0000-4000-8000-0000000000ff' }),
            /不存在或未启用/,
        )
        // 失败后原值不变。
        const after = await h.board.get(t.id)
        assert.equal(after?.ownerId, h.worker.id)
    } finally {
        await h.cleanup()
    }
})

test('task_update：空补丁幂等返回当前快照（不涨 revision）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        const same = await h.board.update(t.id, t.revision, {})
        assert.equal(same.revision, t.revision)
        assert.equal(same.title, t.title)
    } finally {
        await h.cleanup()
    }
})

test('task_update：CAS —— 旧 revision 改不上去（两人同时改，后到的不能覆盖）', async () => {
    const h = await harness()
    try {
        const t = await h.draft()
        await h.board.update(t.id, t.revision, { title: '第一个人改的' })
        // 第二个人手里还是旧 revision
        await assert.rejects(() => h.board.update(t.id, t.revision, { title: '第二个人改的' }), /revision|冲突|已被/)
        const after = await h.board.get(t.id)
        assert.equal(after?.title, '第一个人改的')
    } finally {
        await h.cleanup()
    }
})
