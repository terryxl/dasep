/**
 * 求助等待（2026-11-01）——「执行者卡住 → 任务挂起 → Lead/真人答复 → 恢复」的唯一实现。
 *
 * 为什么需要它：此前员工遇到问题只能 `teammate_message` 问 Lead，问完任务仍是 `in_progress`，
 * 他安静地等人回话，而 SLA 看门狗按 `updated_at` 判定停滞，60s 一轮照样催他「请回报进度」。
 * 于是出现一种最伤人的错：**催一个正在等指示的人**，还顺手把 `sla_state` 从 ok 翻成 stale，
 * 再久一点就 overdue 回收 —— 等人的代价被记在了等人的那个人头上。
 *
 * 所以等待必须是显式状态（`dasep_task.ask_state='waiting'`）：SLA 跳过它、答复时顺延计时、
 * 无人答复有超时兜底。三件事缺一件，这个态就变成「把任务藏起来」。
 *
 * 和 `employee-task-settle.ts` 同款安排：这是**唯一实现**，四个入口都调它 ——
 * 员工工具 `task_ask`、Lead 工具 `task_answer`、真人 RPC、以及 tick 里的超时兜底。
 * 复制到各处是最省事也最坏的做法：迟早有一处忘了顺延 `claimed_at`，或者忘了降级通知。
 */
import type { IChatMessageStore, IEmployeeStore, ITaskBoardStore, ITeamStore, TeamTask, TeamTaskAskTo } from './domain/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

/** 系统回执发件人（与 index.ts 的 `SYSTEM_SENDER_ID` 同值：`chatStore.send` 只认 `user:<uuid>`）。 */
const SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.task')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-task-ask.ts' }

/** 求助/答复所需的最小依赖面（四个调用方都能满足）。 */
export interface TaskAskDeps {
    /**
     * `update` 是「答复即改任务」要用的：答复前先把新要求写进任务说明。
     * 只挑这几个方法，是为了让四个调用方（工具 / RPC / tick）都能低成本满足。
     */
    taskBoard: Pick<ITaskBoardStore, 'get' | 'ask' | 'answerAsk' | 'listWaitingAsk' | 'update'>
    chat: Pick<IChatMessageStore, 'send'>
    teams: Pick<ITeamStore, 'get'>
    employees: Pick<IEmployeeStore, 'get'>
    /** 显式的一对一员工留言通道；求助/答复属于任务上下文，禁止再走这里进个人主线。 */
    mailbox: {
        send(fromId: string, toId: string, message: string): Promise<{ delivered: boolean }>
    }
    /**
     * 任务会话直投（2026-12-04 隔离口径）：求助投 Lead、答复投负责人、真人答复、超时兜底
     * 统一走这里。任务会话与员工个人私聊完全隔离，不共享上下文/工作空间/历史。
     *
     * 未注入 → 不降级投私聊：求助降级等真人，答复只在群里播报并如实说「未送达」。
     */
    sendToTaskChat?: (employeeId: string, taskId: string, text: string) => Promise<unknown>
}

/** 提问结果（工具/UI 用它决定文案：谁被问了、消息有没有真的送到）。 */
export interface AskResult {
    /** `lead` = 已投给团队 Lead（自动闭环）；`human` = 降级给真人（真人没答就真卡住）。 */
    askedTo: TeamTaskAskTo
    /** 被判定的 Lead 名字（askedTo='human' 时为 null）。 */
    leadName: string | null
    /** 是否已送进 Lead 的会话（false = 落在队列等重投，不是失败）。 */
    delivered: boolean
}

/** 答复结果。 */
export interface AnswerResult {
    /** 答复内容是否真的送到员工会话（false 时调用方要如实说明，别让人以为员工知道了）。 */
    notified: boolean
    /** 这次答复是否**顺带改掉了任务说明**（调用方据此告诉人「要求也更新了」）。 */
    revised: boolean
}

/** 播报失败一律吞掉：任务板状态已经落库，聊天室少一条消息不该让整个动作看起来失败。 */
async function say(
    deps: TaskAskDeps,
    task: TeamTask,
    sender: { kind: 'employee' | 'human'; id: string; name: string },
    content: string,
): Promise<void> {
    try {
        await deps.chat.send({
            teamId: task.teamId,
            senderKind: sender.kind,
            senderId: sender.id,
            senderName: sender.name,
            content,
        })
    } catch (err) {
        // 播报失败不影响落库（最佳努力：状态已落库，少一条消息不该让动作看起来失败）。
        log().warn('任务播报失败（最佳努力，状态已落库）', {
            where: `${WHERE.file}#say()`,
            teamId: task.teamId,
            error: String(err),
        })
    }
}

/**
 * 该去找谁：团队 Lead，且不能是提问者自己（Lead 自己卡住时只能问真人）。
 *
 * 只认 active 的 Lead —— 停用的 Lead 收不到消息（`mailbox.send` 会抛），
 * 先判一遍能把「降级给真人」这条路径的触发条件说清楚，而不是靠异常兜。
 */
async function resolveLeadId(deps: TaskAskDeps, task: TeamTask, askerId: string): Promise<string | null> {
    try {
        const team = await deps.teams.get(task.teamId)
        const leadId = team?.leadEmployeeId ?? null
        if (leadId === null || leadId === askerId) return null
        const lead = await deps.employees.get(leadId)
        if (lead === undefined || lead.status !== 'active') return null
        return leadId
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'resolveLeadId' }, err, { teamId: task.teamId, askerId })
        return null
    }
}

/**
 * 发起求助：任务挂起 + 把问题投给 Lead（投不出去就降级给真人）+ 群聊留痕。
 *
 * 顺序是刻意的：**先落库再投递**。反过来的话，消息已经到了 Lead 手上、任务却还挂着
 * `in_progress`，SLA 会一边催员工一边等答复；而落库了投递失败，还能降级通知真人。
 */
export async function askForHelp(
    deps: TaskAskDeps,
    task: TeamTask,
    question: string,
    asker: { id: string; name: string },
): Promise<AskResult> {
    const leadId = await resolveLeadId(deps, task, asker.id)
    const asked = await deps.taskBoard.ask(task.id, task.revision, question, leadId === null ? 'human' : 'lead')
    log().info('任务已挂起等待答复（SLA 已暂停）', {
        where: `${WHERE.file}#askForHelp()`,
        taskId: asked.id,
        employeeId: asker.id,
        askedTo: leadId === null ? 'human' : 'lead',
    })

    if (leadId === null) {
        await say(
            deps,
            asked,
            { kind: 'employee', id: asker.id, name: asker.name },
            `${asker.name} 在任务「${asked.title}」上卡住了：${question}\n（任务已挂起，等真人给方向；SLA 暂停计时）`,
        )
        return { askedTo: 'human', leadName: null, delivered: false }
    }

    let leadName: string | null = null
    try {
        const lead = await deps.employees.get(leadId)
        leadName = lead?.name ?? null
        if (deps.sendToTaskChat === undefined) {
            throw new Error('sendToTaskChat 未装配：求助不得投进员工私聊')
        }
        await deps.sendToTaskChat(
            leadId,
            asked.id,
            `[求助·等你答复] 任务「${asked.title}」（taskId ${asked.id}）我卡住了：\n${question}\n\n` +
                '请用 task_answer 回答（任务已挂起，SLA 暂停；你也可以用 task_update 直接改任务要求）。',
        )
        await say(
            deps,
            asked,
            { kind: 'employee', id: asker.id, name: asker.name },
            `@${leadName ?? 'Lead'} ${asker.name} 在任务「${asked.title}」上卡住了：${question}\n（任务已挂起等答复，SLA 暂停计时）`,
        )
        return { askedTo: 'lead', leadName, delivered: true }
    } catch (err) {
        // 投不出去（Lead 刚被停用 / 会话服务没就绪）→ 降级给真人。
        // 不降级的话任务会静默停在 waiting：角标不亮、群聊没声音，谁也不知道有活卡着。
        log().warn('求助投送失败，降级为等真人答复（状态不一致回退）', {
            where: `${WHERE.file}#askForHelp()`,
            taskId: asked.id,
            employeeId: asker.id,
            error: String(err),
        })
        const downgraded = await deps.taskBoard.ask(asked.id, asked.revision, question, 'human')
        await say(
            deps,
            downgraded,
            { kind: 'employee', id: asker.id, name: asker.name },
            `${asker.name} 在任务「${downgraded.title}」上卡住了：${question}\n（联系不上 Lead，已转为等真人答复；任务挂起，SLA 暂停计时）`,
        )
        return { askedTo: 'human', leadName, delivered: false }
    }
}

/** 答复正文（投给员工的那一段）——措辞要让员工知道「可以继续」，也知道「还能再问」。 */
function answerBody(task: TeamTask, answer: string, byName: string, revised: boolean): string {
    // 改过要求时**必须把新版说明整段贴进正文**：员工照着这句话干活，而任务说明是另一处，
    // 让他自己再去查一次，就一定有人不查（上下文被压缩过之后尤其如此）。
    const revisedBlock = revised
        ? '\n\n【任务要求已更新，以下面这段为准（整段覆盖原说明）】\n' +
          (task.description ?? '') +
          '\n\n你此前按旧要求做过的部分，先判断哪些还有效：与新要求冲突的一律按新要求改掉，' +
          '别把两套要求的产物混在一起交上来。'
        : ''
    return (
        `[答复·${byName}] 任务「${task.title}」的疑问已有答复：\n${answer}${revisedBlock}\n\n` +
        '按这个方向继续推进即可；仍有不清楚的地方可以再 task_ask 一次（任务会重新挂起等你问的人）。'
    )
}

/**
 * 答复并恢复任务（可选：顺带改掉任务要求）。
 *
 * 恢复（`answerAsk`）与通知（投递）是两件事，顺序还是**先落库**：任务从「等人」回到「在跑」
 * 是事实，消息晚一点送到不影响这个事实；反过来会造出「员工已经收到指示、任务却还挂着等人」
 * 的错位（SLA 继续暂停，没人催，直到超时兜底把它唤醒）。
 *
 * 投递通道统一是 `sendToTaskChat`（任务会话）：无论 Lead 还是真人都**不再走员工间消息**，
 * 否则任务上下文会落进员工个人私聊，和群聊/任务工作空间串味。
 *
 * **答复即改任务（2026-11-01）**：`revisedDescription` 给了且与当前说明不同 → 先 `update` 再答复。
 * 两处顺序不可换：答复正文要贴新版说明，而「员工已按新要求做、任务板上还写着旧要求」会在验收时
 * 变成扯皮。`update` 抛错（revision 变了）就直接失败 —— 半成功的答复比没答复更坏。
 * 只改说明、不动标题：标题是任务身份的锚（群聊卡片、依赖链都引用它），在答复里偷偷改掉没人找得到它。
 */
export async function answerAsk(
    deps: TaskAskDeps,
    task: TeamTask,
    answer: string,
    by: { kind: 'lead' | 'human'; employeeId: string | null; name: string },
    revisedDescription?: string,
): Promise<AnswerResult> {
    let current = task
    let revised = false
    if (revisedDescription !== undefined) {
        const next = revisedDescription.trim()
        // 与当前说明一致（含只有首尾空白差异）就不写库：无意义地推高 revision 会让
        // 前端拿着旧 revision 的按钮全部失效，人只会看到「任务已被别人修改」。
        if (next !== '' && next !== (task.description ?? '').trim()) {
            current = await deps.taskBoard.update(task.id, task.revision, { description: next })
            revised = true
            log().info('答复即改任务（整段替换任务说明）', {
                where: `${WHERE.file}#answerAsk()`,
                taskId: task.id,
                employeeId: by.employeeId,
                hasRevisedDescription: true,
            })
        }
    }

    const restored = await deps.taskBoard.answerAsk(current.id, current.revision)
    const ownerId = restored.ownerId
    log().info('求助已答复，任务恢复执行', {
        where: `${WHERE.file}#answerAsk()`,
        taskId: restored.id,
        employeeId: ownerId,
        by: by.name,
        kind: by.kind,
        revised,
    })
    const body = answerBody(restored, answer, by.name, revised)

    let notified = false
    if (ownerId !== null) {
        try {
            if (deps.sendToTaskChat !== undefined) {
                await deps.sendToTaskChat(ownerId, restored.id, body)
                notified = true
            } else {
                log().warn('答复不投私聊：sendToTaskChat 未装配（只播报，如实报未送达）', {
                    where: `${WHERE.file}#answerAsk()`,
                    taskId: restored.id,
                    employeeId: ownerId,
                })
            }
        } catch (err) {
            // 送达失败最佳努力：任务已恢复执行，消息晚到/不到由恢复循环重投，不算没通知。
            log().warn('答复投递员工会话失败（最佳努力）', {
                where: `${WHERE.file}#answerAsk()`,
                taskId: restored.id,
                employeeId: ownerId,
                error: String(err),
            })
            notified = false
        }
    }

    const owner = ownerId === null ? undefined : await deps.employees.get(ownerId)
    const at = owner === undefined ? '' : `@${owner.name} `
    // 群里一定留一条：方案是给整个团队看的，不只是给卡住的那个人。
    // 没送达时**明说**没送达 —— 否则 Lead 以为答完了，实际上员工下一轮什么都没收到。
    const tail = notified ? '' : '（消息未能送到该员工会话，请在任务板或单聊里补一句）'
    await say(
        deps,
        restored,
        { kind: by.kind === 'lead' ? 'employee' : 'human', id: by.kind === 'lead' ? (by.employeeId ?? SYSTEM_SENDER_ID) : SYSTEM_SENDER_ID, name: by.name },
        `${at}任务「${restored.title}」的疑问已答复：${answer}（${by.name}）${revised ? '【并已更新任务要求】' : ''}${tail}`,
    )
    return { notified, revised }
}

/**
 * 超时兜底：挂了太久没人答的任务**必须**有人管，否则「暂停 SLA」就等于「永久藏起来」。
 *
 * 处理方式是**恢复 + 如实说明无人答复**，不是悄悄替人拿主意：
 * 员工会收到「一直没人回复，请你自己按最合理的方式推进，并在 task_report 里写清你的判断」。
 * 这样最坏结果是员工自己做了个决定（可复盘），而不是任务静默死在那里。
 *
 * `timeoutHours <= 0` = 不兜底（显式选择「宁可等」）。
 * 返回本次处理条数，供 tick 打日志。
 */
export async function recoverExpiredAsks(
    deps: TaskAskDeps,
    timeoutHours: number,
    now = Date.now(),
): Promise<number> {
    if (!(timeoutHours > 0)) return 0
    const deadline = now - timeoutHours * 3_600_000
    let handled = 0
    for (const task of await deps.taskBoard.listWaitingAsk(200)) {
        if (task.askedAt === null || task.askedAt > deadline) continue
        try {
            const restored = await deps.taskBoard.answerAsk(task.id, task.revision)
            const ownerId = restored.ownerId
            log().warn('求助超时无人答复，已兜底恢复任务（按拒绝结案）', {
                where: `${WHERE.file}#recoverExpiredAsks()`,
                taskId: task.id,
                timeoutHours,
            })
            const body =
                `[求助超时] 任务「${restored.title}」的疑问已挂起 ${timeoutHours} 小时，没有人答复。\n` +
                '请你自己按最合理的方式推进（写文件前先确认边界），并在 task_report 里把这次判断写清楚；' +
                '仍未解决就用 task_ask 重新提问。'
            if (ownerId !== null) {
                try {
                    if (deps.sendToTaskChat !== undefined) await deps.sendToTaskChat(ownerId, restored.id, body)
                } catch (err) {
                    // 送达失败不阻断恢复（任务已回到在跑状态，看门狗会接手）。
                    log().warn('超时兜底恢复后投递失败（最佳努力）', {
                        where: `${WHERE.file}#recoverExpiredAsks()`,
                        taskId: restored.id,
                        employeeId: ownerId,
                        error: String(err),
                    })
                }
            }
            await say(
                deps,
                restored,
                { kind: 'human', id: SYSTEM_SENDER_ID, name: '任务看板' },
                `⏰ 任务「${restored.title}」的求助挂起超过 ${timeoutHours} 小时无人答复，已恢复执行并请该员工自行判断推进。`,
            )
            handled += 1
        } catch (err) {
            // 单条失败（并发答复 / revision 变了）不阻断其余。
            logCatch(log(), { ...WHERE, fn: 'recoverExpiredAsks' }, err, { taskId: task.id })
        }
    }
    return handled
}
