/**
 * 任务收尾动作（2026-11-01）——交付播报 / 验收播报 / 依赖解锁。
 *
 * 为什么单独一个文件：这些动作原来只活在 `employee-collab-tools.ts` 的闭包里（员工调
 * `task_complete` 的路径）。加了验收之后，**「人点头」也会触发同一批收尾**，而那条路在
 * RPC 层，够不到那个闭包。复制一份到 RPC 是最省事的做法，也是最坏的：两边各自演化，
 * 迟早出现「员工打勾会解锁后继任务、人点通过不会」这种只在特定路径下才暴露的裂缝。
 *
 * 所以这里定成**唯一实现**，两条路都调它。依赖用窄接口（`Pick`），只要求用到的那几个方法，
 * 免得为了复用把一个巨型依赖表搬来搬去。
 */
import type { IChatMessageStore, IEmployeeStore, ITaskBoardStore, ITeamStore, TeamTask } from './domain/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
// 系统回执零 UUID（与 employee-rpc 同一份取值）：chatStore 对 employee 通道强制
// UUID + 在职员工，伪身份 'system' 两关都过不了，系统播报必须走 human 通道。
import { SYSTEM_USER_ID } from './employee-identity.ts'
// 汇总容器收口（2026-11-26）：子任务全部终态时，父容器自动完成。
import { isContainerTask } from './domain/task-container.ts'
import { hasChatBody, stripReasoningBlocks } from './chat-reasoning.ts'

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.task')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-task-settle.ts' }

/** 收尾所需的最小依赖面（两条调用路径都能满足）。 */
export interface TaskSettleDeps {
    taskBoard: Pick<
        ITaskBoardStore,
        // 'complete' 为汇总容器收口用（2026-11-26）：子任务全部终态 → 父容器自动完成。
        'listByTeam' | 'get' | 'claim' | 'approveDispatch' | 'rejectDispatch' | 'cancel' | 'complete'
    >
    chat: Pick<IChatMessageStore, 'send'>
    teams: Pick<ITeamStore, 'get'>
    employees: Pick<IEmployeeStore, 'get'>
    /** 派工投喂（任务认领后叫醒负责人）。 */
    mailbox: {
        dispatchTask(
            employeeId: string,
            fromId: string,
            task: { id: string; title: string; teamId?: string },
        ): Promise<unknown>
        /**
         * 收口投喂（2026-11-09，L1）：任务**结算**后叫醒管家去汇总结果。
         *
         * 群里的 `@Lead` 只是一段文本（`chat.send` 不走路由），管家根本不会因此开一轮；
         * 只有走 mailbox 的意图才真的把它叫起来。工具侧/只有在装了 mailbox 服务时才有这个方法，
         * 缺省时收口静默跳过（不阻断结算）。
         */
        notifyTaskIntent?(input: {
            toLeadId: string
            fromId: string
            teamId: string
            originalText: string
            senderName: string
            kind?: 'task' | 'collect' | 'approval'
        }): Promise<unknown>
    }
    /**
     * 2026-12-01：交付小结里出现【待确认】时，把「只写在文本里」的占位升级为结构化补问。
     * 可选装配：工单运行时没起来时不影响交付播报。
     */
    docConfirm?: (input: { taskId: string; teamId: string; question: string }) => void | Promise<void>
}

/** 播报失败一律吞掉：任务板状态已经落库了，聊天室少一条消息不该让它看起来没完成。 */
async function say(
    deps: TaskSettleDeps,
    task: TeamTask,
    sender: { id: string; name: string },
    content: string,
): Promise<void> {
    // 任务↔会话隔离（2026-11-04）：单聊/任务会话里派的活，交付/验收/打回播报**不进团队群**
    // （落群 = 「单聊的任务跑到群里」）。这些任务的收尾状态走来源单聊的任务列表与任务板；
    // 只有群里派的（originKind='team'）与旧数据（null）才落群。
    if (task.originKind !== undefined && task.originKind !== null && task.originKind !== 'team') {
        log().info('收尾播报跳过（非群聊来源，任务只归属来源会话）', {
            where: `${WHERE.file}#say()`,
            taskId: task.id,
            originKind: task.originKind,
        })
        return
    }
    // 系统身份（伪 id 'system'）不能走 employee 通道（2026-11-09 修复）：
    // chatStore 对 employee 要求「UUID + status=active 员工」，'system' 两关都过不了，
    // 消息会被整条拒掉，catch 又把异常吞成一条 warn —— 表现就是「任务看板的播报永远落不了群」。
    // 改走 human + 固定零 UUID：系统非人身份的既定表示，前端不会把它判成「我发的」。
    const isSystem = sender.id === 'system'
    try {
        await deps.chat.send({
            teamId: task.teamId,
            senderKind: isSystem ? 'human' : 'employee',
            senderId: isSystem ? SYSTEM_USER_ID : sender.id,
            senderName: sender.name,
            content,
        })
    } catch (err) {
        // 播报失败不影响落库（最佳努力）。
        log().warn('收尾播报失败（最佳努力，状态已落库）', {
            where: `${WHERE.file}#say()`,
            teamId: task.teamId,
            error: String(err),
        })
    }
}

/** 该发到群里的话要不要 @ Lead（Lead 本人交付时不 @ 自己）。 */
async function leadMention(deps: TaskSettleDeps, task: TeamTask, speakerId: string): Promise<string> {
    try {
        const team = await deps.teams.get(task.teamId)
        const leadId = team?.leadEmployeeId ?? null
        if (leadId === null || leadId === speakerId) return ''
        const lead = await deps.employees.get(leadId)
        return lead === undefined ? '' : `@${lead.name} `
    } catch (err) {
        log().warn('归属 Lead 解析失败（按无 @ 处理）', {
            where: `${WHERE.file}#leadMention()`,
            teamId: task.teamId,
            error: String(err),
        })
        return ''
    }
}

/**
 * 交付（待验收）播报：让群里看见「活交了，等人点头」，并 @ Lead。
 *
 * 措辞刻意不说「已完成」—— 这时候还没完。人被叫去看一眼，才是这道流程的意义。
 */
export async function announceSubmitted(
    deps: TaskSettleDeps,
    task: TeamTask,
    employee: { id: string; name: string },
    summary: string,
): Promise<void> {
    const clean = stripReasoningBlocks(summary)
    const mention = await leadMention(deps, task, employee.id)
    const tail = clean === '' ? '' : `：${clean}`
    // L9（2026-11-09）：带上 task id。一句「已交付任务「X」」在有多条同名任务/一串子任务时
    // 没人分得清是哪条 —— 管家与真人都要能凭这句话直接回任务板定位。
    await say(deps, task, employee, `${mention}${employee.name} 已交付任务「${task.title}」${tail}（待验收｜任务 ${task.id}）`)
    // 2026-12-01：交付里写「含 N 处【待确认】」却没有人能点、没有记录可查，闭环就断了。
    // 这里落成结构化补问（同一任务幂等），答复只补信息、不建工单。
    if (deps.docConfirm !== undefined && hasChatBody(clean) && /【待确认】|待确认|未确认/.test(clean)) {
        try {
            const count = (clean.match(/【待确认】|待确认|未确认/g) ?? []).length
            const question = [
                `任务「${task.title}」（${task.id}）的交付小结里还有 ${count} 处【待确认】／未确认信息：`,
                clean.length > 600 ? `${clean.slice(0, 600)}…` : clean,
                '',
                '请直接回复补充结果；回复「跳过」表示暂不补充。答复只记录信息，不会重新派活。',
            ].join('\n')
            await deps.docConfirm({ taskId: task.id, teamId: task.teamId, question })
        } catch (err) {
            log().warn('交付材料待确认转结构化问询失败（不影响交付）', {
                where: `${WHERE.file}#announceSubmitted()`,
                fields: { taskId: task.id, error: String(err) },
            })
        }
    }
    log().info('员工交付已播报（任务转入待验收）', {
        where: `${WHERE.file}#announceSubmitted()`,
        fields: { taskId: task.id, teamId: task.teamId, employeeId: employee.id, hasSummary: summary.trim() !== '' },
    })
}

/**
 * 验收结果播报：通过 / 打回。
 *
 * 打回时**必须带上原因**——员工下一轮只会看到这条消息，一句「没通过」等于让他猜。
 */
export async function announceReviewed(
    deps: TaskSettleDeps,
    task: TeamTask,
    decision: 'accepted' | 'rejected',
    by: string,
    note?: string,
): Promise<void> {
    const owner = task.ownerId === null ? undefined : await deps.employees.get(task.ownerId)
    const speaker = owner ?? { id: 'system', name: '任务看板' }
    const at = owner === undefined ? '' : `@${owner.name} `
    const why = typeof note === 'string' && note.trim() !== '' ? `：${note.trim()}` : ''
    const text =
        decision === 'accepted'
            ? `${at}任务「${task.title}」验收通过${why}`
            : `${at}任务「${task.title}」被打回，需要返工${why}`
    // 打回是给员工看的，用真人口吻发（系统身份发出去，员工下一轮未必把它当指令）。
    log().info('任务验收结果播报', {
        where: `${WHERE.file}#announceReviewed()`,
        taskId: task.id,
        decision,
        hasNote: typeof note === 'string' && note.trim() !== '',
    })
    await say(deps, task, speaker, `${text}（${by}｜任务 ${task.id}）`)
}

/**
 * 解锁后继串行任务：本任务的全部前置都已完成 → 认领 + 投喂负责人。
 *
 * 无负责人的人工任务不认领（`claim` 需要 owner），改为群内 @Lead 提示认领 ——
 * 旧实现直接跳过，串行链到这一环就静默停死（见函数内注释）。
 *
 * 只在**任务真的结算**（验收通过 / 无需验收的完成）时调用 —— 交付时不能解锁，
 * 否则上游还没验收，下游已经开跑，串行链的形状就没了。
 */
export async function unblockDependents(
    deps: TaskSettleDeps,
    completed: TeamTask,
    actorEmployeeId: string | null,
): Promise<void> {
    try {
        const all = await deps.taskBoard.listByTeam(completed.teamId)
        // 统计口径：一次收尾扫描到底动了什么、为什么没动 —— 「下游没反应」时要靠这几条回答。
        const stats = { unblocked: 0, manual: 0, proposedSkip: 0, stillBlocked: 0, skipped: 0 }
        for (const succ of all) {
            if (succ.id === completed.id) continue
            // 2026-11-07：cancelled / dead_letter 同样是终态，别尝试给它们解锁。
            if (succ.status === 'completed' || succ.status === 'cancelled' || succ.status === 'dead_letter' || succ.cancelledAt !== null) continue
            if (!succ.blockedBy.includes(completed.id)) continue
            // 只有 pending 才需要「解锁」：in_progress 早就在跑，completed / 叫停上面已排掉。
            if (succ.status !== 'pending') {
                stats.skipped += 1
                continue
            }
            // 派发确认没点头的下游不许开工（2026-11-01）：批准前它连「可认领」都不算，
            // 这里抢先 claim 就等于绕过那道闸 —— 而且是**静默**绕过（人在面板上完全看不出来）。
            if (succ.dispatchState === 'proposed') {
                stats.proposedSkip += 1
                log().info('后继已就绪但停在「待派发确认」，不抢先开工', {
                    where: `${WHERE.file}#unblockDependents()`,
                    fields: { completedTaskId: completed.id, successorTaskId: succ.id },
                })
                continue
            }
            let ready = true
            for (const depId of succ.blockedBy) {
                const dep = await deps.taskBoard.get(depId)
                // 前置必须**真完成**：叫停 / 死信都不算（新 status 值天然不满足 !== 'completed'），
                // cancelledAt 是旧库兼容判据。终止的前置不该放行下游。
                if (dep === undefined || dep.status !== 'completed' || dep.cancelledAt !== null) {
                    ready = false
                    break
                }
            }
            if (!ready) {
                stats.stillBlocked += 1
                continue
            }
            // 人工任务（没负责人）：**认领不了**，但也绝不能静默跳过。
            // 旧实现在这里 `continue`，于是串行链走到「没人负责的那一环」就彻底停住 ——
            // 库里没人催、群里没声响，谁也不知道该谁开工。改为群内点名提示（@Lead），
            // 把「该人接棒」这件事变成可见的一句话；派发确认闸仍在上面守着，不会绕过。
            if (succ.ownerId === null) {
                const mention = await leadMention(deps, succ, 'system')
                await say(
                    deps,
                    succ,
                    { id: 'system', name: '任务看板' },
                    `${mention}任务「${succ.title}」的前置已完成，现在可以开工了` +
                        '（该任务还没有负责人：请在任务板认领或指派）',
                )
                log().info('验收通过：后继人工任务已就绪（无负责人，已群内提示认领）', {
                    where: `${WHERE.file}#unblockDependents()`,
                    fields: { completedTaskId: completed.id, unlockedTaskId: succ.id },
                })
                stats.manual += 1
                continue
            }
            try {
                const claimed = await deps.taskBoard.claim(succ.id, succ.revision, succ.ownerId)
                // `dispatchTask` 要求 fromId 是**在职员工**：人工结案（没有 owner）时退到后继负责人自己，
                // 否则投喂会因「发件人不是员工」失败，后继看着被解锁却收不到派工消息。
                await deps.mailbox.dispatchTask(succ.ownerId, actorEmployeeId ?? succ.ownerId, {
                    id: claimed.id,
                    title: claimed.title,
                    teamId: completed.teamId,
                })
                log().info('验收通过：已解锁后继任务', {
                    where: `${WHERE.file}#unblockDependents()`,
                    fields: { completedTaskId: completed.id, unlockedTaskId: succ.id },
                })
                stats.unblocked += 1
            } catch (err) {
                // 单条解锁失败不阻断其余（最佳努力）。
                log().warn('后继任务解锁失败（不阻断其余）', {
                    where: `${WHERE.file}#unblockDependents()`,
                    fields: { completedTaskId: completed.id, successorTaskId: succ.id, error: String(err) },
                })
            }
        }
        if (stats.unblocked + stats.manual + stats.proposedSkip + stats.stillBlocked + stats.skipped > 0) {
            // 一次收尾的汇总：串行链「断在哪一环」直接看这三个数字（stillBlocked = 前置未完成，
            // proposedSkip = 等人点头，skipped = 下游已非 pending，无需解锁）。
            log().info('后继解锁扫描完成', {
                where: `${WHERE.file}#unblockDependents()`,
                fields: { completedTaskId: completed.id, ...stats },
            })
        }
        // 汇总容器收口（2026-11-26）：这条任务挂在父容器下时，看看兄弟是不是都到终态了。
        await settleContainerIfDone(deps, completed, all)
    } catch (err) {
        // 列表失败不阻断收尾（最佳努力）。
        log().warn('后继任务列表失败（不阻断收尾）', {
            where: `${WHERE.file}#unblockDependents()`,
            fields: { completedTaskId: completed.id, error: String(err) },
        })
    }
}

/**
 * 汇总容器收口（2026-11-26 用户口径：「一句话派 5 件事」在任务板里是一个任务 + 5 个子任务）。
 *
 * 容器本身不会被谁去 `task_complete`（它不开工、没有负责人去交付），所以「什么时候算完」
 * 必须由代码判定：**挂在自己名下的子任务全部到终态**（completed / cancelled / dead_letter）。
 *
 * 三个克制的点：
 * ① 只认 `checkpoint.stage='container'` 的父任务 —— `parentTaskId` 在旧语义里还表示
 *    「协办子任务指向原任务」，那种父任务是真正在跑的活，绝不能替它收口；
 * ② 父任务已不在 in_progress 就跳过（并发下两条子任务同时收尾，各自都会判「都完成了」，
 *    靠这条幂等，而不是靠事务）；
 * ③ 一条子任务都没挂上就跳过 —— 空容器是脏数据，交给人工处理，不在这里猜。
 */
async function settleContainerIfDone(deps: TaskSettleDeps, completed: TeamTask, all: TeamTask[]): Promise<void> {
    const parentId = completed.parentTaskId
    if (parentId === null) return
    try {
        const parent = all.find((t) => t.id === parentId) ?? (await deps.taskBoard.get(parentId))
        if (parent === undefined || !isContainerTask(parent)) return
        if (parent.status !== 'in_progress') return
        const siblings = all.filter((t) => t.parentTaskId === parentId)
        if (siblings.length === 0) return
        const open = siblings.filter((t) => {
            // 刚结算的这条：listByTeam 的快照可能还是它完成前的状态，直接按已完成算。
            if (t.id === completed.id) return false
            return !(t.status === 'completed' || t.status === 'cancelled' || t.status === 'dead_letter' || t.cancelledAt !== null)
        })
        if (open.length > 0) return
        await deps.taskBoard.complete(parent.id, parent.revision)
        log().info('汇总容器已收口（全部子任务到终态）', {
            where: `${WHERE.file}#settleContainerIfDone()`,
            fields: { parentTaskId: parent.id, parentTitle: parent.title, children: siblings.length },
        })
    } catch (err) {
        // 收口失败不阻断子任务的收尾（父任务会留在进行中，任务板上一眼能看出来）。
        log().warn('汇总容器收口失败（父任务留在进行中，不阻断子任务收尾）', {
            where: `${WHERE.file}#settleContainerIfDone()`,
            fields: { parentTaskId: parentId, completedTaskId: completed.id, error: String(err) },
        })
    }
}

/** 任务是否「待验收」（`status` 仍是 in_progress，靠 reviewState 区分）。 */export function isAwaitingReview(task: Pick<TeamTask, 'reviewState'>): boolean {
    return task.reviewState === 'submitted'
}

/**
 * 任务是否「待派发」（2026-11-01）：`dispatch_state='proposed'` —— Lead 提了草案、真人还没点头。
 *
 * 与「待验收」成对：一道在活之前，一道在活之后。两者都要求 `status` 保持 pending/in_progress
 * 原样，靠列叠加标注（理由见 `TeamTask.dispatchState`）。
 */
export function isAwaitingDispatch(task: Pick<TeamTask, 'dispatchState'>): boolean {
    return task.dispatchState === 'proposed'
}

/**
 * 批准派发 → 能开就立刻开跑。
 *
 * 两步分开是刻意的：批准只摘闸（`proposed → approved`），开跑要再看 `blockedBy`。
 * 串行任务的前置还没完成时，只该放行不该认领 —— 否则串行链会变成并行（和 `unblockDependents`
 * 守的是同一条线）。
 *
 * 返回 `'started'` = 已认领并投喂；`'approved-waiting'` = 已放行，等前置完成由解锁钩子接棒
 * （或等待被认领 —— ownerId 为空的人工任务）。
 */
export async function approveAndStart(
    deps: TaskSettleDeps,
    task: TeamTask,
    actorEmployeeId: string,
    by?: string,
): Promise<'started' | 'approved-waiting'> {
    const approved = await deps.taskBoard.approveDispatch(task.id, task.revision)
    const owner = approved.ownerId === null ? undefined : await deps.employees.get(approved.ownerId)
    const at = owner === undefined ? '' : `@${owner.name} `
    const who = typeof by === 'string' && by.trim() !== '' ? `（${by.trim()}）` : ''
    if (approved.ownerId === null) {
        await say(deps, approved, { id: 'system', name: '任务看板' }, `任务「${approved.title}」已确认派发${who}`)
        return 'approved-waiting'
    }
    for (const depId of approved.blockedBy) {
        const dep = await deps.taskBoard.get(depId)
        // 同 unblockDependents：前置只有真 completed 才算解锁条件。
        if (dep === undefined || dep.status !== 'completed' || dep.cancelledAt !== null) {
            // 放行了但前面还没完：群里要说清「已批准、等前置」，否则人会以为它已经在跑。
            await say(
                deps,
                approved,
                { id: 'system', name: '任务看板' },
                `${at}任务「${approved.title}」已确认派发，等前置任务完成后自动开工${who}`,
            )
            return 'approved-waiting'
        }
    }
    const claimed = await deps.taskBoard.claim(approved.id, approved.revision, approved.ownerId)
    await deps.mailbox.dispatchTask(approved.ownerId, actorEmployeeId, {
        id: claimed.id,
        title: claimed.title,
        teamId: claimed.teamId,
    })
    await say(deps, claimed, { id: 'system', name: '任务看板' }, `${at}任务「${claimed.title}」已确认派发，请开工${who}`)
    log().info('派发确认已批准并开工', {
        where: `${WHERE.file}#approveAndStart()`,
        fields: { taskId: claimed.id, ownerId: claimed.ownerId, by: by ?? null, result: 'started' },
    })
    return 'started'
}

/**
 * 驳回派发：草案作废（终态复用「叫停」形状），并在群聊说明原因。
 *
 * 为什么必须播报：驳回是**对着 Lead 说的话**——它拆完活以为派出去了，群里不响一声，
 * 它下一轮只会看到「这些任务不见了」，然后重新派一遍一模一样的草案。
 */
export async function rejectDispatchWithNote(
    deps: TaskSettleDeps,
    task: TeamTask,
    byName: string,
    reason?: string,
): Promise<TeamTask> {
    const rejected = await deps.taskBoard.rejectDispatch(task.id, task.revision, reason)
    const owner = rejected.ownerId === null ? undefined : await deps.employees.get(rejected.ownerId)
    const at = owner === undefined ? '' : `@${owner.name} `
    const why = typeof reason === 'string' && reason.trim() !== '' ? `：${reason.trim()}` : ''
    await say(deps, rejected, { id: 'system', name: '任务看板' }, `${at}任务「${rejected.title}」未通过派发确认，已作废${why}（${byName}）`)
    log().info('派发确认已驳回（草案作废并已群播报）', {
        where: `${WHERE.file}#rejectDispatchWithNote()`,
        fields: { taskId: rejected.id, by: byName, hasReason: why !== '', ownerId: rejected.ownerId },
    })
    return rejected
}

/**
 * 终止一条任务时**连带终止它的后继**（L4，2026-11-09）。
 *
 * `unblockDependents` 明确不认 cancelled/dead_letter 前置 —— 也就是说：前置一旦被叫停，
 * 它的后继**永远解不开**，会以 pending 形态躺在任务板里（而且任何扫描都不会替它收尾）。
 * 所以终止动作必须往下走一步：把传递依赖一起落 cancelled，并在群里说清「哪些一并停了」。
 *
 * 只在**真终止**（人工叫停 / 自动死信 / 派发驳回）时调用；完成/验收通过走 unblockDependents。
 */
export async function cancelDependentsOf(
    deps: TaskSettleDeps,
    task: TeamTask,
    reason: string,
): Promise<TeamTask[]> {
    try {
        const all = await deps.taskBoard.listByTeam(task.teamId)
        const doomed: TeamTask[] = []
        const seen = new Set<string>([task.id])
        let frontier = [task.id]
        // 传递闭包：A 停 → B 停 → C 停（一轮只向下走一层）。
        while (frontier.length > 0) {
            const next = all.filter(
                (t) => !seen.has(t.id) && !isSettled(t) && (t.blockedBy ?? []).some((p) => frontier.includes(p)),
            )
            if (next.length === 0) break
            for (const t of next) {
                seen.add(t.id)
                doomed.push(t)
            }
            frontier = next.map((t) => t.id)
        }
        if (doomed.length === 0) return []
        const done: TeamTask[] = []
        for (const dep of doomed) {
            try {
                done.push(await deps.taskBoard.cancel(dep.id, dep.revision, `前置任务「${task.title}」已终止（${reason}），无法继续`))
            } catch (err) {
                // 单条失败（并发已被别人结算）不阻断其余；残留的那条会由看板/人工收尾。
                log().warn('连带叫停后继任务失败（继续处理其余）', {
                    where: `${WHERE.file}#cancelDependentsOf()`,
                    fields: { taskId: task.id, dependentId: dep.id, error: String(err) },
                })
            }
        }
        if (done.length > 0) {
            await say(
                deps,
                task,
                { id: 'system', name: '任务看板' },
                `任务「${task.title}」已终止（${reason}）：依赖它的 ${done.length} 条后续任务一并叫停 —— ${done.map((t) => `「${t.title}」`).join('、')}`,
            )
            log().info('终止任务已连带叫停后继', {
                where: `${WHERE.file}#cancelDependentsOf()`,
                fields: {
                    taskId: task.id,
                    reason,
                    cancelled: done.length,
                    dependentIds: done.map((t) => t.id),
                    // proposed/等派发的后继也会被叫停：留下它们的原状态，便于解释「草案怎么也停了」。
                    dependentKinds: done.map((t) => ({ id: t.id, status: t.status, dispatchState: t.dispatchState ?? null })),
                },
            })
        } else {
            // 没有后继是常态（大多数任务不在串行链上），用 info 留一条，便于回答「为什么没看到连带播报」。
            log().info('终止任务无需连带叫停（无未结算后继）', {
                where: `${WHERE.file}#cancelDependentsOf()`,
                fields: { taskId: task.id, reason },
            })
        }
        return done
    } catch (err) {
        log().warn('后继任务连带叫停扫描失败（不阻断终止本身）', {
            where: `${WHERE.file}#cancelDependentsOf()`,
            fields: { taskId: task.id, error: String(err) },
        })
        return []
    }
}

/** 任务是否「已结算」（2026-11-07：完成 / 叫停 / 死信三种终态都算）。 */
export function isSettled(task: Pick<TeamTask, 'status' | 'cancelledAt'>): boolean {
    return task.status === 'completed' || task.status === 'cancelled' || task.status === 'dead_letter' || task.cancelledAt !== null
}

/** 收口投喂的去重窗口（同一批/同一任务 60s 内只叫一次管家）。 */
const COLLECT_DEDUP_MS = 60_000
const collectSentAt = new Map<string, number>()

/** 任务终态的中文标签（收口文案用）。 */
function settledLabel(task: Pick<TeamTask, 'status'>): string {
    if (task.status === 'completed') return '已完成'
    if (task.status === 'cancelled') return '已叫停'
    if (task.status === 'dead_letter') return '已转死信（重试耗尽/业务失败）'
    return '未结算'
}

/** 单条任务的一句话收口素材（标题 + 结论 + 小结/原因）。 */
function renderTaskLine(task: TeamTask): string {
    const summary = typeof task.resultSummary === 'string' && task.resultSummary.trim() !== '' ? `｜交付小结：${task.resultSummary.trim()}` : ''
    const reason =
        task.status === 'cancelled' || task.status === 'dead_letter'
            ? (task.checkpoint !== null && task.checkpoint.note.trim() !== '' ? task.checkpoint.note.trim() : (task.lastError ?? ''))
            : ''
    const why = reason === '' ? '' : `｜原因：${reason}`
    return `「${task.title}」${settledLabel(task)}${summary}${why}`
}

/**
 * 任务结算后**叫醒管家收口**（2026-11-09，L1）。
 *
 * 用户口径：「员工工作做完要在群里发出来，并通知管家最终收集任务结果」。
 * 交付/验收/叫停/死信此前都只在群里发一条文本（`@Lead` 只是装饰），管家不会被唤醒，
 * 所谓「收集结果、输出总结」只能靠人再 @ 它一次。
 *
 * 批量语义：Lead 拆出来的子任务带 `source_key = lead-intent:<intentId>:<序号>`，
 * 这批活**全部结算**后才收口一次（否则 5 个子任务会叫醒管家 5 次，每次都看不到全貌）。
 * 单条任务（人工建单/工具直派）结算即收口。
 *
 * 失败只 warn：收口是附加动作，不能反过来阻断结算。
 */
export async function notifyLeadCollect(deps: TaskSettleDeps, task: TeamTask, trigger: string): Promise<void> {
    // 2026-12-01：不再依赖 mailbox.notifyTaskIntent 是否注入 —— 收口汇总改助理零模型直发
    //（deps.chat.send），即使 mailbox 没装配也照样能把结论发到群里，不该再静默跳过。
    // 任务↔会话隔离：单聊/任务会话里派的活不进群，也不占用管家的收口轮次。
    if (task.originKind !== undefined && task.originKind !== null && task.originKind !== 'team') {
        log().info('管家收口跳过：任务不属于群聊来源（单聊/任务会话自闭环）', {
            where: `${WHERE.file}#notifyLeadCollect()`,
            fields: { taskId: task.id, trigger, originKind: task.originKind },
        })
        return
    }
    try {
        const team = await deps.teams.get(task.teamId)
        const leadId = team?.leadEmployeeId ?? null
        if (leadId === null) {
            // 团队没配 Lead（或团队已删除）→ 没人可收口。这不是错误，但「为什么没总结」要靠这条回答。
            log().info('管家收口跳过：团队无 Lead（或团队已不存在）', {
                where: `${WHERE.file}#notifyLeadCollect()`,
                fields: { taskId: task.id, trigger, teamId: task.teamId, teamFound: team !== undefined },
            })
            return
        }
        const sourceKey = task.sourceKey ?? ''
        const batch = /^lead-intent:([^:]+):\d+$/.exec(sourceKey)
        let text: string
        let dedupKey: string
        if (batch !== null) {
            const prefix = `lead-intent:${batch[1]}:`
            const all = (await deps.taskBoard.listByTeam(task.teamId)).filter((t) => (t.sourceKey ?? '').startsWith(prefix))
            if (all.length === 0) {
                // sourceKey 认得出批次，但库里一条都没有 → 数据不一致（被清理/换库），不要静默。
                log().warn('管家收口跳过：批次键命中的任务为 0（批次数据不一致）', {
                    where: `${WHERE.file}#notifyLeadCollect()`,
                    fields: { taskId: task.id, trigger, intentId: batch[1] },
                })
                return
            }
            // 这批还有没结束的 → 等最后一个结算时再叫（否则管家拿到的是半截结果）。
            const pending = all.filter((t) => !isSettled(t))
            if (pending.length > 0) {
                log().info('管家收口暂缓：同批任务尚未全部结束', {
                    where: `${WHERE.file}#notifyLeadCollect()`,
                    fields: { taskId: task.id, trigger, intentId: batch[1], batchSize: all.length, pendingIds: pending.map((t) => t.id) },
                })
                return
            }
            const done = all.filter((t) => t.status === 'completed').length
            const stopped = all.filter((t) => t.status === 'cancelled' || t.status === 'dead_letter').length
            const lines = all.map((t, i) => `${i + 1}) ${renderTaskLine(t)}`).join('\n')
            text = `本批共 ${all.length} 条任务已全部结束（完成 ${done} / 终止 ${stopped}）。\n${lines}`
            dedupKey = `${task.teamId}:${prefix}`
        } else {
            text = renderTaskLine(task)
            dedupKey = `${task.teamId}:${task.id}`
        }
        const now = Date.now()
        const last = collectSentAt.get(dedupKey)
        if (last !== undefined && now - last < COLLECT_DEDUP_MS) {
            log().info('管家收口跳过：60s 去重窗口内已投喂过', {
                where: `${WHERE.file}#notifyLeadCollect()`,
                fields: { taskId: task.id, trigger, dedupKey, sinceMs: now - last },
            })
            return
        }
        collectSentAt.set(dedupKey, now)
        // 2026-12-01：收口汇总改**助理零模型直发**，不再投喂管家走模型。
        // 旧链路 notifyTaskIntent(kind:'collect') 把「请汇总」塞进管家群会话（长历史，
        // 10:14~10:24 同会话已跑 4 轮）→ 模型要么 end 聚合为空、要么 context overflow，
        // 4 分钟超时后由巡检以管家身份发「暂无汇总结果」，看起来像管家答非所问。
        // 本批/单条的结论文本上面已由 renderTaskLine 拼全（含状态、产出、终止原因），
        //不需要模型再「总结一遍」——由助理以系统身份直发即可，零延迟、零溢出。
        // text 首行在批次分支已写明「本批共 N 条任务已全部结束（完成 x / 终止 y）」，
        // 单条分支就是 renderTaskLine 的一行结论 —— 不再套一层「请管家汇总」。
        const collectLine = `📋 任务收口小结：\n${text}`
        await say(deps, task, { id: 'system', name: '助理' }, collectLine)
        log().info('任务结算后已由助理直发收口小结（不再投喂管家）', {
            where: `${WHERE.file}#notifyLeadCollect()`,
            fields: { taskId: task.id, trigger, batch: batch !== null, chars: collectLine.length, leadId },
        })
    } catch (err) {
        log().warn('管家收口投喂失败（不阻断结算）', {
            where: `${WHERE.file}#notifyLeadCollect()`,
            fields: { taskId: task.id, trigger, error: String(err) },
        })
    }
}

/**
 * 验收通过之后**必须做**的两件事，打包成一个入口：解锁后继 + 播报。
 *
 * 单独暴露是刻意的：`acceptReview` 只改库，解锁和播报在调用方。而调用方现在有三个
 * （真人 RPC、超时自动通过、将来的 Lead 工具），漏一个就会出现「验收了但下游没动」——
 * 这种 bug 不会报错，只会让人以为串行链坏了。所以留一个名字明确的函数，调用点必须写它。
 *
 * `actorId` 是投喂时的发起人（解锁后继任务用它当 fromId），超时自动通过时传任务负责人。
 */
export async function afterAccept(
    deps: TaskSettleDeps,
    task: TeamTask,
    actorId: string,
    by: string,
    note?: string,
): Promise<void> {
    // 收尾三件事（解锁 → 播报 → 叫醒管家）任一失败都不该静默，入口先留一条，便于串起整条链。
    log().info('验收通过收尾开始（解锁后继 / 播报 / 叫醒管家）', {
        where: `${WHERE.file}#afterAccept()`,
        fields: { taskId: task.id, teamId: task.teamId, actorId, by, hasNote: typeof note === 'string' && note.trim() !== '' },
    })
    await unblockDependents(deps, task, actorId)
    await announceReviewed(deps, task, 'accepted', by, note)
    // L1：验收通过 = 真正结算 → 叫醒管家收口（批次由 notifyLeadCollect 内部判定）。
    await notifyLeadCollect(deps, task, 'accept')
}

/**
 * **人工直接结案**（任务详情页「完成」按钮）后的两件事，与 `afterAccept` 同一形状。
 *
 * 为什么必须有这个函数（2026-11-09，L2）：`employee/taskComplete` 此前只落库 —— 群里没有
 * 「已完成」的播报，`blockedBy` 引用它的后继任务也永远停在 pending（`unblockDependents`
 * 只认 completed 前置，而唯一的触发点在员工工具链与验收通过两条路上）。
 * 结果就是串行链在「人替员工点了完成」这一环静默断掉：不报错、不催办、没人知道。
 *
 * 与 `afterAccept` 的区别只在**播报口径**：这条没有验收结论，写「已完成」而不是「验收通过」。
 * 依赖解锁完全复用同一份实现，避免再长出一条「人工结案不解锁下游」的岔路。
 */
export async function afterComplete(
    deps: TaskSettleDeps,
    task: TeamTask,
    by?: string,
): Promise<void> {
    log().info('人工结案收尾开始（播报 / 解锁后继 / 叫醒管家）', {
        where: `${WHERE.file}#afterComplete()`,
        fields: { taskId: task.id, teamId: task.teamId, by: by ?? null, hasSummary: typeof task.resultSummary === 'string' && task.resultSummary.trim() !== '' },
    })
    const mention = await leadMention(deps, task, 'system')
    const summary = typeof task.resultSummary === 'string' ? task.resultSummary.trim() : ''
    const tail = summary === '' ? '' : `：${summary}`
    const who = typeof by === 'string' && by.trim() !== '' ? `（${by.trim()}）` : ''
    await say(deps, task, { id: 'system', name: '任务看板' }, `${mention}任务「${task.title}」已完成${tail}${who}`)
    // 人工结案时任务可能没有负责人（pending 直接完成），投喂发起人由 unblockDependents 内部退到后继负责人。
    await unblockDependents(deps, task, task.ownerId)
    // L1：人工结案同样要叫醒管家收口（与验收通过同一条路）。
    await notifyLeadCollect(deps, task, 'complete')
}
