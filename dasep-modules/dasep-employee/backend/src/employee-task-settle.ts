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

/** 收尾所需的最小依赖面（两条调用路径都能满足）。 */
export interface TaskSettleDeps {
    taskBoard: Pick<ITaskBoardStore, 'listByTeam' | 'get' | 'claim'>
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
    try {
        await deps.chat.send({
            teamId: task.teamId,
            senderKind: 'employee',
            senderId: sender.id,
            senderName: sender.name,
            content,
        })
    } catch {
        /* 播报失败不影响落库 */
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
    } catch {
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
    await say(deps, task, speaker, `${text}（${by}）`)
}

/**
 * 解锁后继串行任务：本任务的全部前置都已完成 → 认领 + 投喂负责人。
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
            if (succ.status === 'completed' || succ.cancelledAt !== null) continue
            if (!succ.blockedBy.includes(completed.id)) continue
            if (succ.ownerId === null || succ.status !== 'pending') continue
            let ready = true
            for (const depId of succ.blockedBy) {
                const dep = await deps.taskBoard.get(depId)
                if (dep === undefined || dep.status !== 'completed' || dep.cancelledAt !== null) {
                    ready = false
                    break
                }
            }
            if (!ready) continue
            try {
                const claimed = await deps.taskBoard.claim(succ.id, succ.revision, succ.ownerId)
                await deps.mailbox.dispatchTask(succ.ownerId, actorEmployeeId, {
                    id: claimed.id,
                    title: claimed.title,
                    teamId: completed.teamId,
                })
            } catch {
                /* 单条解锁失败不阻断其余 */
            }
        }
    } catch {
        /* 列表失败不阻断收尾 */
    }
}

/** 任务是否「待验收」（`status` 仍是 in_progress，靠 reviewState 区分）。 */
export function isAwaitingReview(task: Pick<TeamTask, 'reviewState'>): boolean {
    return task.reviewState === 'submitted'
}

/** 任务是否「已结算」（完成或叫停）—— 用于判断下游能不能开跑。 */
export function isSettled(task: Pick<TeamTask, 'status' | 'cancelledAt'>): boolean {
    return task.status === 'completed' || task.cancelledAt !== null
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
