/**
 * 求助等待（2026-11-01）回归测试。
 *
 * 这套流程的价值全在三个「不这么做就出错、而且不报错」的点上：
 *   ① 挂起期间 `status` 必须仍是 `in_progress`（人还在岗），但 **SLA 必须跳过它** ——
 *      不跳的话员工一边等人回话、一边被催「请回报进度」，催的正是等人的那件事；
 *   ② 恢复时要**顺延 `claimed_at`** —— 不补这段，等了两天的任务一恢复就被判 overdue 回收，
 *      等于「等人等来了惩罚」；
 *   ③ 无人答复必须有兜底（恢复 + 如实说没人答），否则「暂停 SLA」= 「永久藏起来」。
 *
 * 跑法：`pnpm build:common && node --test tests/task-ask.test.ts`
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmployeeStore, createTaskBoardStore, createTeamStore, ensureDigitalEmployeeSchema } from '../dasep-modules/dasep-employee/backend/dist/db/index.js'
import { DEFAULT_EMPLOYEE_MODULE_SETTINGS, parseEmployeeModuleSettings } from '../dasep-modules/dasep-employee/backend/dist/domain/index.js'
import { answerAsk, askForHelp, recoverExpiredAsks, type TaskAskDeps } from '../dasep-modules/dasep-employee/backend/dist/employee-task-ask.js'
import { isForbiddenPrivatePayload } from '../dasep-modules/dasep-employee/backend/dist/employee-mailbox-service.js'
import { createAppDbAt } from '@dasep-ai/storage'

/** 临时库 + 一个团队 + lead / worker（worker 已在执行一条任务）+ 假 mailbox / 假群聊。 */
async function harness(options: { lead?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'dasep-task-ask-'))
    const db = createAppDbAt(join(dir, 'dasep.db'))
    await db.open()
    await ensureDigitalEmployeeSchema(db)
    const employees = createEmployeeStore(db)
    const teams = createTeamStore(db)
    const board = createTaskBoardStore(db)
    const withLead = options.lead !== false
    const lead = await employees.upsert({ name: '求助测试Lead', kind: 'lead', isBuiltin: false })
    const worker = await employees.upsert({ name: '求助测试员工', kind: 'worker', isBuiltin: false })
    const team = await teams.upsert({
        name: '求助测试团队',
        leadEmployeeId: withLead ? lead.id : null,
        members: [
            { memberType: 'employee', employeeId: worker.id },
            ...(withLead ? [{ memberType: 'employee' as const, employeeId: lead.id }] : []),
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
                return {
                    id: 'msg',
                    teamId: team.id,
                    senderKind: 'employee',
                    senderId: 'x',
                    senderName: 'x',
                    content: input.content,
                    taskIds: [],
                    createdAt: Date.now(),
                }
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
    /** 建一条「已在执行」的任务（claim 之后才可能发起求助）。 */
    const running = async (title = '求助测试任务') => {
        const created = await board.create({ teamId: team.id, title, ownerId: worker.id })
        return board.claim(created.id, created.revision, worker.id)
    }
    /** 把 asked_at 挪到过去（模拟「已经等了两小时」）——ask 用的是库内 now，没法注入时钟。 */
    const ageAsk = async (taskId: string, ms: number) => {
        await db.exec('UPDATE dasep_task SET asked_at = asked_at - ? WHERE id = ?', [ms, taskId])
    }
    const cleanup = async () => {
        await db.close()
        rmSync(dir, { recursive: true, force: true })
    }
    return { db, board, employees, teams, lead, worker, team, deps, running, ageAsk, sent, pushed, said, cleanup }
}

// ---------------------------------------------------------------------------
// 1. 挂起：状态不动，只叠一层等待
// ---------------------------------------------------------------------------

test('A1 挂起后 status 仍是 in_progress（人还在岗），只是 ask_state 变成 waiting', async () => {
    const h = await harness()
    const task = await h.running()
    const result = await askForHelp(h.deps, task, '这个目录能不能覆盖写？', { id: h.worker.id, name: h.worker.name })
    assert.equal(result.askedTo, 'lead')
    const after = (await h.board.get(task.id))!
    assert.equal(after.status, 'in_progress')
    assert.equal(after.askState, 'waiting')
    assert.equal(after.askQuestion, '这个目录能不能覆盖写？')
    assert.equal(after.askedTo, 'lead')
    assert.notEqual(after.askedAt, null)
    // 顺延只发生在答复时：挂起这一刻不能动 claimed_at（否则等于偷偷给员工减负）
    assert.equal(after.claimedAt, task.claimedAt)
    await h.cleanup()
})

test('A2 挂起时把问题投给 Lead 的任务会话（不进私聊），群里也留一条', async () => {
    const h = await harness()
    const task = await h.running()
    await askForHelp(h.deps, task, '要不要先发内测？', { id: h.worker.id, name: h.worker.name })
    assert.equal(h.sent.length, 0, '求助不得走 mailbox 落 Lead 个人私聊')
    assert.equal(h.pushed.length, 1)
    assert.equal(h.pushed[0]!.employeeId, h.lead.id)
    assert.equal(h.pushed[0]!.taskId, task.id)
    assert.match(h.pushed[0]!.text, /要不要先发内测/)
    assert.match(h.pushed[0]!.text, /task_answer/)
    assert.equal(h.said.length, 1)
    assert.match(h.said[0]!, /等待|挂起/)
    await h.cleanup()
})

test('A3 团队没有 Lead → 降级成等真人（askedTo=human），不能静默停住', async () => {
    const h = await harness({ lead: false })
    const task = await h.running()
    const result = await askForHelp(h.deps, task, '这活还做吗？', { id: h.worker.id, name: h.worker.name })
    assert.equal(result.askedTo, 'human')
    const after = (await h.board.get(task.id))!
    assert.equal(after.askedTo, 'human')
    assert.equal(h.sent.length, 0)
    // 群里必须说清「等真人」，否则没人知道有活卡着
    assert.match(h.said[0]!, /真人/)
    await h.cleanup()
})

test('A4 投递抛错 → 改判成等真人（不能停在「已投给 Lead」但其实谁也没收到）', async () => {
    const h = await harness()
    const failing: TaskAskDeps = {
        ...h.deps,
        // 即使 mailbox 可用，也不能作为求助的降级通道；只有任务会话失败才降级真人。
        sendToTaskChat: async () => {
            throw new Error('Lead 任务会话不可用')
        },
    }
    const task = await h.running()
    const result = await askForHelp(failing, task, '要不要停？', { id: h.worker.id, name: h.worker.name })
    assert.equal(result.askedTo, 'human')
    const after = (await h.board.get(task.id))!
    assert.equal(after.askedTo, 'human')
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 2. 答复：恢复 + 顺延计时 + 通知到人
// ---------------------------------------------------------------------------

test('A5 答复清掉等待态，并把等待时长从 claimed_at 里剔除', async () => {
    const h = await harness()
    const task = await h.running()
    const asked = await askForHelp(h.deps, task, '目录能覆盖吗？', { id: h.worker.id, name: h.worker.name })
    assert.equal(asked.askedTo, 'lead')
    const waiting = (await h.board.get(task.id))!
    await h.ageAsk(task.id, 3_600_000)

    await answerAsk(h.deps, waiting, '可以覆盖，记得先备份。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name })

    const after = (await h.board.get(task.id))!
    assert.equal(after.askState, null)
    assert.equal(after.askQuestion, null)
    assert.equal(after.askedTo, null)
    assert.equal(after.askedAt, null)
    assert.equal(after.status, 'in_progress')
    // 顺延 ≈ 1 小时（允许几秒误差）：等人那段不该算在员工头上
    const pushedMs = (after.claimedAt ?? 0) - (waiting.claimedAt ?? 0)
    assert.ok(pushedMs >= 3_500_000 && pushedMs <= 3_700_000, `claimed_at 未按等待时长顺延：${pushedMs}ms`)
    await h.cleanup()
})

test('A6 答复一律走任务会话：Lead 与真人都不得进员工私聊', async () => {
    const h = await harness()
    const task = await h.running()
    const asked = await askForHelp(h.deps, task, '要不要发？', { id: h.worker.id, name: h.worker.name })
    assert.equal(asked.askedTo, 'lead')
    const waiting = (await h.board.get(task.id))!
    const leadResult = await answerAsk(h.deps, waiting, '先发内测。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name })
    assert.equal(leadResult.notified, true)
    assert.equal(h.sent.length, 0, '答复不得走 mailbox 落负责人私聊')
    assert.equal(h.pushed.length, 2) // 1 = 求助给 Lead，2 = 答复给负责人
    assert.equal(h.pushed[0]!.employeeId, h.lead.id)
    assert.equal(h.pushed[1]!.employeeId, h.worker.id)
    assert.match(h.pushed[1]!.text, /先发内测/)

    const again = (await h.board.get(task.id))!
    await h.board.ask(again.id, again.revision, '还要不要改文案？', 'human')
    const waiting2 = (await h.board.get(task.id))!
    const humanResult = await answerAsk(h.deps, waiting2, '不用改。', { kind: 'human', employeeId: null, name: '真人' })
    assert.equal(humanResult.notified, true)
    assert.equal(h.pushed.length, 3)
    assert.equal(h.pushed[2]!.employeeId, h.worker.id)
    await h.cleanup()
})

test('A7 不在等待的任务答复会被拒（CAS 条件，不是「静默成功」）', async () => {
    const h = await harness()
    const task = await h.running()
    await assert.rejects(() => h.board.answerAsk(task.id, task.revision), /不允许答复/)
    await h.cleanup()
})

test('A8 交付会清掉等待态（不留「待验收 + 等待答复」的矛盾态）', async () => {
    const h = await harness()
    const task = await h.running()
    await askForHelp(h.deps, task, '还差一步，能交吗？', { id: h.worker.id, name: h.worker.name })
    const waiting = (await h.board.get(task.id))!
    const submitted = await h.board.submit(waiting.id, waiting.revision)
    assert.equal(submitted.reviewState, 'submitted')
    assert.equal(submitted.askState, null)
    assert.equal(submitted.askQuestion, null)
    await h.cleanup()
})

test('A9 叫停也会清等待态（终态不带着「还在等人」的标注）', async () => {
    const h = await harness()
    const task = await h.running()
    await askForHelp(h.deps, task, '要不要继续？', { id: h.worker.id, name: h.worker.name })
    const waiting = (await h.board.get(task.id))!
    const cancelled = await h.board.cancel(waiting.id, waiting.revision, '不做了')
    assert.equal(cancelled.status, 'cancelled') // 9 态任务板：叫停是独立终态，不是 completed
    assert.equal(cancelled.askState, null)
    assert.equal(cancelled.askedTo, null)
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 3. SLA：等答复的任务不进看门狗（否则就是「催一个在等指示的人」）
// ---------------------------------------------------------------------------

test('A10 SLA 扫描跳过等待答复的任务，恢复后重新进来', async () => {
    const h = await harness()
    const task = await h.running()
    assert.equal((await h.board.listInProgressForSla()).length, 1)
    await askForHelp(h.deps, task, '停一下，先确认方案。', { id: h.worker.id, name: h.worker.name })
    assert.equal((await h.board.listInProgressForSla()).length, 0, '等待答复的任务不该被 SLA 催办')
    const waiting = (await h.board.get(task.id))!
    await answerAsk(h.deps, waiting, '按原方案做。', { kind: 'lead', employeeId: h.lead.id, name: h.lead.name })
    assert.equal((await h.board.listInProgressForSla()).length, 1, '答复后应回到 SLA 视野')
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 4. 超时兜底：不替人拍板，但必须有人管
// ---------------------------------------------------------------------------

test('A11 超过 askTimeoutHours 未答复 → 恢复执行并如实告知（不假装有人答复过）', async () => {
    const h = await harness()
    const task = await h.running()
    await askForHelp(h.deps, task, '这条要不要并进上一批？', { id: h.worker.id, name: h.worker.name })
    await h.ageAsk(task.id, 25 * 3_600_000)

    const handled = await recoverExpiredAsks(h.deps, 24)
    assert.equal(handled, 1)
    const after = (await h.board.get(task.id))!
    assert.equal(after.askState, null, '兜底后不能再挂在等待态（否则就是永久藏起来）')
    assert.equal(after.status, 'in_progress')
    assert.equal(h.pushed.length, 2) // 1 = 求助给 Lead，2 = 超时兜底给负责人
    assert.match(h.pushed[1]!.text, /没有人答复|没有答复|自行/)
    assert.ok(h.said.some((s) => /无人答复|没有人答复/.test(s)), '群里要留痕')
    await h.cleanup()
})

test('A12 没到点不动；0 小时 = 不兜底（显式选择「宁可等」）', async () => {
    const h = await harness()
    const task = await h.running()
    await askForHelp(h.deps, task, '再等等。', { id: h.worker.id, name: h.worker.name })
    await h.ageAsk(task.id, 25 * 3_600_000)

    assert.equal(await recoverExpiredAsks(h.deps, 0), 0)
    assert.equal((await h.board.get(task.id))!.askState, 'waiting', '0 = 不兜底，不许偷偷恢复')

    await h.ageAsk(task.id, -25 * 3_600_000) // 把时间挪回刚刚
    assert.equal(await recoverExpiredAsks(h.deps, 24), 0, '没超时的不该被动')
    await h.cleanup()
})

// ---------------------------------------------------------------------------
// 5. 列表与设置口径
// ---------------------------------------------------------------------------

test('A13 listWaitingAsk 只收等待中且未叫停的任务，按提出时间升序', async () => {
    const h = await harness()
    const first = await h.running('先问的')
    const second = await h.running('后问的')
    await askForHelp(h.deps, first, '问题一', { id: h.worker.id, name: h.worker.name })
    const secondNow = (await h.board.get(second.id))!
    await askForHelp(h.deps, secondNow, '问题二', { id: h.worker.id, name: h.worker.name })
    const listed = await h.board.listWaitingAsk()
    assert.equal(listed.length, 2)
    assert.equal(listed[0]!.id, first.id)

    const cancelled = await h.board.cancel(second.id, (await h.board.get(second.id))!.revision, '不做了')
    assert.equal(cancelled.askState, null)
    assert.equal((await h.board.listWaitingAsk()).length, 1)
    await h.cleanup()
})

test('A14 设置项 askTimeoutHours 默认 24，越界回落默认而不是被 clamp', () => {
    assert.equal(DEFAULT_EMPLOYEE_MODULE_SETTINGS.task.askTimeoutHours, 24)
    // 0 是明确的「不兜底」，必须原样保留
    assert.equal(parseEmployeeModuleSettings({ task: { askTimeoutHours: 0 } }).task.askTimeoutHours, 0)
    // 笔误的负数 / 超大值 → 回落默认（clamp 会把 999 静默夹成上限，等于把兜底改成别的语义）
    assert.equal(parseEmployeeModuleSettings({ task: { askTimeoutHours: -1 } }).task.askTimeoutHours, 24)
    assert.equal(parseEmployeeModuleSettings({ task: { askTimeoutHours: 100_000 } }).task.askTimeoutHours, 24)
})

// ---------------------------------------------------------------------------
// 6. 私聊隔离（2026-12-04）
// ---------------------------------------------------------------------------

test('A15 团队/任务历史 payload 禁止在恢复投递时降级进员工私聊', () => {
    for (const text of [
        '[团队讨论·管家] 【真人已拍板·无需再拆派】任务「X」已派出去了',
        '【真人已拍板·无需再拆派】任务「X」已派出去了',
        '[求助·等你答复] 任务「X」我卡住了',
        '[答复·管家] 任务「X」的疑问已有答复',
        '[任务意图·真人] 团队内收到一条消息',
        '[任务收口·系统] 团队这批任务已全部结束',
        '[授权请求·系统] 请判断',
        '[任务改派·系统] 请分析后 @ 一位合适的成员',
    ]) {
        assert.equal(isForbiddenPrivatePayload(text), true, text)
    }
    assert.equal(isForbiddenPrivatePayload('这是一条显式的个人留言'), false)
    assert.equal(isForbiddenPrivatePayload(''), false)
})
