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

/** 日志器（惰性取，避免顶层缓存 console 兜底导致不落盘）。 */
const log = () => getDefaultLogger('dasep-employee.task')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-task-settle.ts' }

/** 收尾所需的最小依赖面（两条调用路径都能满足）。 */
export interface TaskSettleDeps {
    taskBoard: Pick<
        ITaskBoardStore,
        'listByTeam' | 'get' | 'claim' | 'approveDispatch' | 'rejectDispatch'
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
    }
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
    const mention = await leadMention(deps, task, employee.id)
    const tail = summary.trim() === '' ? '' : `：${summary.trim()}`
    await say(deps, task, employee, `${mention}${employee.name} 已交付任务「${task.title}」${tail}（待验收）`)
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
    await say(deps, task, speaker, `${text}（${by}）`)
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
    actorEmployeeId: string,
): Promise<void> {
    try {
        const all = await deps.taskBoard.listByTeam(completed.teamId)
        for (const succ of all) {
            if (succ.id === completed.id) continue
            // 2026-11-07：cancelled / dead_letter 同样是终态，别尝试给它们解锁。
            if (succ.status === 'completed' || succ.status === 'cancelled' || succ.status === 'dead_letter' || succ.cancelledAt !== null) continue
            if (!succ.blockedBy.includes(completed.id)) continue
            // 只有 pending 才需要「解锁」：in_progress 早就在跑，completed / 叫停上面已排掉。
            if (succ.status !== 'pending') continue
            // 派发确认没点头的下游不许开工（2026-11-01）：批准前它连「可认领」都不算，
            // 这里抢先 claim 就等于绕过那道闸 —— 而且是**静默**绕过（人在面板上完全看不出来）。
            if (succ.dispatchState === 'proposed') continue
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
            if (!ready) continue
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
                    completedTaskId: completed.id,
                    unlockedTaskId: succ.id,
                })
                continue
            }
            try {
                const claimed = await deps.taskBoard.claim(succ.id, succ.revision, succ.ownerId)
                await deps.mailbox.dispatchTask(succ.ownerId, actorEmployeeId, {
                    id: claimed.id,
                    title: claimed.title,
                    teamId: completed.teamId,
                })
                log().info('验收通过：已解锁后继任务', {
                    where: `${WHERE.file}#unblockDependents()`,
                    completedTaskId: completed.id,
                    unlockedTaskId: succ.id,
                })
            } catch (err) {
                // 单条解锁失败不阻断其余（最佳努力）。
                log().warn('后继任务解锁失败（不阻断其余）', {
                    where: `${WHERE.file}#unblockDependents()`,
                    completedTaskId: completed.id,
                    successorTaskId: succ.id,
                    error: String(err),
                })
            }
        }
    } catch (err) {
        // 列表失败不阻断收尾（最佳努力）。
        log().warn('后继任务列表失败（不阻断收尾）', {
            where: `${WHERE.file}#unblockDependents()`,
            completedTaskId: completed.id,
            error: String(err),
        })
    }
}

/** 任务是否「待验收」（`status` 仍是 in_progress，靠 reviewState 区分）。 */
export function isAwaitingReview(task: Pick<TeamTask, 'reviewState'>): boolean {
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
    return rejected
}

/** 任务是否「已结算」（2026-11-07：完成 / 叫停 / 死信三种终态都算）。 */
export function isSettled(task: Pick<TeamTask, 'status' | 'cancelledAt'>): boolean {
    return task.status === 'completed' || task.status === 'cancelled' || task.status === 'dead_letter' || task.cancelledAt !== null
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
    await unblockDependents(deps, task, actorId)
    await announceReviewed(deps, task, 'accepted', by, note)
}
