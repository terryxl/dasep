/**
 * 「答复即改任务」（2026-11-01）回归测试。
 *
 * 为什么值得单测：这个功能只是给 `answerAsk` 加了一个可选参数，但它改的是**两件事的顺序**
 * （先改说明、再恢复任务），而顺序错了不会有异常、只会在几天后验收时暴露：
 *   - 先答复后改说明 → 答复正文里贴的是旧说明（员工按旧要求执行），或者正文说「已更新」而
 *     任务板上还写着旧的 → 验收时扯皮（他说「你让我这么做的」，面板上是另一套）；
 *   - 说明没变也写库 → revision 白涨，前端拿着旧 revision 的按钮全失效，人只会看到
 *     「任务已被别人修改」，于是不敢再点。
 *
 * 跑法：`pnpm build:employee && node --test tests/task-answer-revise.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { answerAsk, askForHelp, type TaskAskDeps } from '../dasep-modules/dasep-employee/backend/dist/employee-task-ask.js'
import { createAppDbAt } from '@dasep-ai/storage'

/** 临时库 + 团队 + lead/worker + 一条「已挂起等答复」的任务 + 假 mailbox/群聊/会话直投。 */
async function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-answer-revise-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const lead = await employees.upsert({ name: '改任务测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '改任务测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '改任务测试团队',
        leadEmployeeId: lead.id,
        members: [
            { memberType: 'employee', employeeId: worker.id },
            { memberType: 'employee', employeeId: lead.id },
        ],
    })
    const sent: { fromId: string; toId: string; message: string }[] = []
    const pushed: { employeeId: string; taskId: string; text: string }[] = []
    const said: string[] = []
    const deps: TaskAskDeps = {
        taskBoard: board,
        chat: {
            send: async (input: { content: string }) => {
                said.push(input.content)
                return { id: 'msg', teamId: team.id, senderKind: 'employee', senderId: 'x', senderName: 'x', content: input.content, taskIds: [], createdAt: Date.now() }
            },
        } as unknown as TaskAskDeps['chat'],
        teams,
        employees,
        mailbox: {
            send: async (fromId: string, toId: string, message: string) => {
                sent.push({ fromId, toId, message })
                return { delivered: true }
            },
        },
        sendToTaskChat: async (employeeId: string, taskId: string, text: string) => {
            pushed.push({ employeeId, taskId, text })
        },
    }
    /** 建一条「正在执行、已发起求助」的任务，返回挂起态快照。 */
    const waiting = async (description: string, title = '改任务测试任务') => {
        const created = await board.create({ teamId: team.id, title, ownerId: worker.id, description })
        const claimed = await board.claim(created.id, created.revision, worker.id)
        await askForHelp(deps, claimed, '这段要求我按哪个口径做？', { id: worker.id, name: worker.name })
        return (await board.get(claimed.id))!
    }
    const cleanup = async () => {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
    return { db, board, employees, teams, lead, worker, team, deps, waiting, sent, pushed, said, cleanup }
}

// ---------------------------------------------------------------------------
// 1. 不传就完全等同旧行为
// ---------------------------------------------------------------------------

test('R1 只答复不改说明：说明原样保留，revised=false，正文不提更新', async () => {
    const h = await harness()
    const task = await h.waiting('把周报整理成三段。')
    const result = await answerAsk(h.deps, task, '按三段写就行。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name })
    assert.equal(result.revised, false)
    assert.equal(result.notified, true)
    const after = (await h.board.get(task.id))!
    assert.equal(after.description, '把周报整理成三段。')
    assert.equal(after.askState, null)
    // 只有 answerAsk 推进了一次 revision（没白改说明）
    assert.equal(after.revision, task.revision + 1)
    assert.doesNotMatch(h.sent.at(-1)!.message, /任务要求已更新/)
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 2. 核心：答复 + 改说明
// ---------------------------------------------------------------------------

test('R2 答复同时改说明：说明落库、正文附新版全文、revised=true', async () => {
    const h = await harness()
    const task = await h.waiting('把周报整理成三段。')
    const next = '把周报整理成三段，每段不超过 100 字，并附一句本周结论。'
    const result = await answerAsk(
        h.deps,
        task,
        '范围缩小一点，按新要求写。',
        { kind: 'lead', employeeId: h.lead.id, name: h.lead.name },
        next,
    )
    assert.equal(result.revised, true)
    assert.equal(result.notified, true)

    const after = (await h.board.get(task.id))!
    assert.equal(after.description, next)
    // 两次 CAS：改说明 + 恢复任务（各自 revision+1）
    assert.equal(after.revision, task.revision + 2)
    assert.equal(after.askState, null)

    const body = h.sent.at(-1)!.message
    assert.match(body, /范围缩小一点/)
    assert.match(body, /任务要求已更新/)
    // 新版说明要**整段出现在正文里**：员工照着这句话干活，别指望他再去任务板上查一次
    assert.match(body, /每段不超过 100 字/)
    // 还要告诉他旧产出怎么处理，否则会把两套要求的产物混着交
    assert.match(body, /以新要求为准|冲突/)
    await h.cleanup()
})

test('R3 说明与原文一致（仅首尾空白差异）不写库：revision 只涨一次', async () => {
    const h = await harness()
    const task = await h.waiting('照旧做。')
    const result = await answerAsk(
        h.deps,
        task,
        '继续。',
        { kind: 'lead', employeeId: h.lead.id, name: h.lead.name },
        '  照旧做。  ',
    )
    assert.equal(result.revised, false)
    const after = (await h.board.get(task.id))!
    assert.equal(after.revision, task.revision + 1)
    assert.doesNotMatch(h.sent.at(-1)!.message, /任务要求已更新/)
    await h.cleanup()
})

test('R4 空串/纯空白的 revisedDescription 等同没给（不把「清空说明」藏在答复里）', async () => {
    const h = await harness()
    const task = await h.waiting('有内容的说明。')
    const result = await answerAsk(h.deps, task, '答复。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name }, '   ')
    assert.equal(result.revised, false)
    const after = (await h.board.get(task.id))!
    assert.equal(after.description, '有内容的说明。')
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 3. 群播报与真人通道
// ---------------------------------------------------------------------------

test('R5 改过说明时群播报写明「并已更新任务要求」（不写的话团队还以为只有口头答复）', async () => {
    const h = await harness()
    const task = await h.waiting('旧说明。')
    h.said.length = 0
    await answerAsk(h.deps, task, '按新的来。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name }, '新说明。')
    assert.equal(h.said.length, 1)
    assert.match(h.said[0]!, /并已更新任务要求/)
    // 没改说明时不该出现这句（否则「更新了」变成套话，人就不看了）
    h.said.length = 0
    const second = await h.waiting('另一条旧说明。', '另一条任务')
    await answerAsk(h.deps, second, '按原样来。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name })
    assert.doesNotMatch(h.said.at(-1)!, /并已更新任务要求/)
    await h.cleanup()
})

test('R6 真人通道同样生效：直投正文里带新版说明', async () => {
    const h = await harness()
    const task = await h.waiting('旧要求。')
    const result = await answerAsk(h.deps, task, '按新要求做。', { kind: 'human', employeeId: null, name: '真人' }, '新要求：只做首页。')
    assert.equal(result.revised, true)
    assert.equal(h.pushed.length, 1)
    assert.equal(h.pushed[0]!.employeeId, h.worker.id)
    assert.match(h.pushed[0]!.text, /新要求：只做首页/)
    assert.match(h.pushed[0]!.text, /任务要求已更新/)
    const after = (await h.board.get(task.id))!
    assert.equal(after.description, '新要求：只做首页。')
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 4. 失败必须是「整体失败」，不能半成功
// ---------------------------------------------------------------------------

test('R7 revision 过期（任务刚被改过）：抛错且任务仍在等待答复，说明不被偷改', async () => {
    const h = await harness()
    const stale = await h.waiting('原始说明。')
    // 别人先改了一次（例如真人改派/另一轮 Lead 改说明），stale.revision 就此过期
    await h.board.update(stale.id, stale.revision, { description: '别人刚改的说明。' })

    await assert.rejects(
        () => answerAsk(h.deps, stale, '按我的来。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name }, '我要写入的说明。'),
    )
    const after = (await h.board.get(stale.id))!
    // 整体失败：说明还是别人的版本，任务仍在等人答（没有「答复了但没答完」的中间态）
    assert.equal(after.description, '别人刚改的说明。')
    assert.equal(after.askState, 'waiting')
    assert.equal(h.sent.filter((m) => m.fromId === h.lead.id).length, 0)
    await h.cleanup()
})
