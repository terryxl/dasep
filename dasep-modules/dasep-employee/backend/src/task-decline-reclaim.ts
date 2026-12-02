/**
 * 员工明确拒接任务 → 立即回收 + 真人选人/建人闭环（2026-12-01）。
 *
 * ## 为什么单独一个模块
 * 拒接信号由回写链路（employee-reply，只有回复与窄 taskBoard 接口）产生，而处置需要
 * 任务板 release/claim、mailbox 投喂、员工/团队 store、建员工能力、用户问询通道 ——
 * 全在 index.ts 的 apply 里。用一个窄依赖的工厂把它们串起来：
 *  - index.ts 只负责把真依赖塞进来；
 *  - 本模块不 import 任何 store 实现，靠结构类型，**可脱离 DSH 直接冒烟**。
 *
 * ## 流程（拒接 → 人拍板，不再是「等 SLA 到期」）
 * 1. 校验任务仍是「该员工在飞的那条」（status=in_progress && owner=employeeId），否则不动；
 * 2. 立即 `release` 退回待认领（不用等 SLA 阈值，几十分钟的干等是这次事故的直接体感问题）；
 * 3. 群里以「助理」身份播报：谁拒了哪条、原话是什么、已退回待认领；
 * 4. 挂一条**选项式**问询（复用 `askUserQuestion` → 前端 QuestionOverlay）：
 *    现有可写成员 / ＋ 创建新员工 / 跳过（保持待认领）；
 * 5. 选现有成员 → claim + 投喂；选创建 → 二次确认岗位/沙箱 → 建人入群 → claim + 投喂；
 *    跳过 / 超时 → 保持待认领（群里已有播报，真人可去任务板处理）。
 *
 * ## 边界（故意不做的事）
 * - **不自动改派**：拒接往往是岗位不匹配，系统猜一个「最接近的人」正是这次连环事故的成因；
 * - **不阻塞回写**：调用方 fire-and-forget，问询最长 60s，绝不拖住员工这句话的落库；
 * - 任务 release 后 `owner_id=NULL`，`pendingNudge` 的「无 owner」分支会跳过它 —— 不会
 *   被自动重派回同一个只读员工（这正是我们修的死循环）。
 */
import type { UserQuestionAnswer, UserQuestionItem } from '@dasep-ai/common'
import type { TaskDeclineEvent } from './employee-reply.ts'
import type { TeamDraftEmployee } from './domain/team-provision/contract.ts'
import { draftAssigneeForTask } from './domain/assignee-draft.ts'

/** 可承接任务的在职成员（已按团队过滤；只读也列出但标注，交给真人判断）。 */
export interface DeclineCandidate {
    id: string
    name: string
    role: string
    readonly: boolean
}

/** 本模块需要的最小依赖面（index.ts 用真实 store/服务填）。 */
export interface TaskDeclineReclaimDeps {
    getTask(taskId: string): Promise<
        {
            id: string
            title: string
            status: string
            ownerId: string | null
            revision: number
            teamId: string
            /**
             * 指派来源（2026-12-01）：只有 `'employee'`（管家/数字员工派下来的）允许拒接改派；
             * 真人派的（human-direct / human-board）必须执行；NULL = 存量未知，按不许拒接处理。
             */
            assignSource: 'human-direct' | 'human-board' | 'employee' | null
        } | undefined
    >
    releaseTask(taskId: string, revision: number): Promise<{ revision: number }>
    claimTask(taskId: string, revision: number, ownerId: string): Promise<unknown>
    dispatchTask(ownerId: string, fromId: string, task: { id: string; title: string; teamId: string }): Promise<unknown>
    getEmployee(id: string): Promise<{ id: string; name: string; sandboxMode?: string | null } | undefined>
    /** 团队在职成员（调用方排除拒接者本人；含只读，由选项文案标注）。 */
    listCandidates(teamId: string): Promise<DeclineCandidate[]>
    teamName(teamId: string): Promise<string>
    teamLeadId(teamId: string): Promise<string | null>
    sendMessage(teamId: string, content: string): Promise<unknown>
    /** 建员工并入群（可选：未装配则只给「现有成员 / 跳过」）。 */
    provision?: (teamId: string, draft: TeamDraftEmployee) => Promise<{ id: string; name: string } | undefined>
    /** 选项式问询（默认 askUserQuestion；测试可注入假实现）。 */
    ask?: (input: {
        sessionId: string
        questions: readonly UserQuestionItem[]
        timeoutMs?: number
    }) => Promise<UserQuestionAnswer | null>
    log?: (event: string, fields: Record<string, unknown>) => void
    /** 问询超时（默认 60s；太长会让后台任务长期悬着）。 */
    timeoutMs?: number
}

const CREATE_LABEL = '＋ 创建新员工（加入本群）'
const SKIP_LABEL = '跳过（保持待认领）'
const CONFIRM_CREATE_LABEL = '确认创建并加入本群'
const QUESTION_ID = 'reassign-after-decline'
const CONFIRM_ID = 'confirm-create-after-decline'
const DEFAULT_TIMEOUT_MS = 60_000

function clip(text: string, max: number): string {
    const t = text.trim()
    return t.length > max ? `${t.slice(0, max)}…` : t
}

/**
 * 造一个「拒接处置器」：返回的函数可直接交给 `setTaskDeclineHook`。
 * 内部自己吞异常（回写链路绝不因它失败），调用方也可以再包一层 catch。
 */
export function createTaskDeclineReclaimer(deps: TaskDeclineReclaimDeps): (event: TaskDeclineEvent) => Promise<void> {
    const log = deps.log ?? (() => {})
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS

    /** 选完人之后的统一收尾：claim + 投喂 + 播报。 */
    async function handOff(task: { id: string; title: string; teamId: string }, ownerId: string, ownerName: string): Promise<void> {
        // claim 需要最新 revision（release 后已 +1；问询期间真人可能又改过它）。
        const cur = await deps.getTask(task.id)
        if (cur === undefined) throw new Error('任务已不存在')
        const leadId = (await deps.teamLeadId(task.teamId)) ?? ownerId
        await deps.claimTask(task.id, cur.revision, ownerId)
        await deps.dispatchTask(ownerId, leadId, { id: task.id, title: task.title, teamId: task.teamId })
        await deps.sendMessage(task.teamId, `已把任务「${task.title}」改派给 @${ownerName}，请用 task_report 回报进展。`)
        log('拒接任务已改派', { taskId: task.id, ownerId, ownerName })
    }

    return async (event: TaskDeclineEvent): Promise<void> => {
        try {
            const task = await deps.getTask(event.taskId)
            if (task === undefined) {
                log('拒接处置跳过：任务不存在', { taskId: event.taskId })
                return
            }
            // 只处置「这条任务仍由拒接者本人持有、且在进行中」的情形 —— release 有 CAS，
            // 但先判一次能避免把刚被人验收/换人的任务误伤。
            if (task.status !== 'in_progress' || task.ownerId !== event.employeeId) {
                log('拒接处置跳过：任务已不在该员工名下或已非进行中', {
                    taskId: task.id, status: task.status, ownerId: task.ownerId, employeeId: event.employeeId,
                })
                return
            }
            const decliner = await deps.getEmployee(event.employeeId)
            const declinerName = decliner?.name ?? '员工'

            // ⓪ 指派来源闸（2026-12-01，用户口径）：
            //   · 真人指派（群聊 @ / 任务板）= 明确授权，**即使不擅长也必须执行**，拒接不受理；
            //   · 只有管家 / 数字员工派的活才允许「接不了 → 回收 + 换人」。
            //   存量任务 assignSource=NULL（加列前建的）按「不许拒接」处理 —— 历史数据不动。
            //   这里只播报复述，不改任务状态：任务仍在员工名下，SLA 到点仍会兜底回收。
            if (task.assignSource !== 'employee') {
                await deps
                    .sendMessage(
                        task.teamId,
                        `${declinerName} 表示接不了任务「${task.title}」，但这条是**真人指派**的，不能拒接改派。` +
                            `请按要求执行；确有卡点（缺权限/缺资料/岗位确实不会）就在群里说明具体是哪一步，由真人决定换不换人。`,
                    )
                    .catch((err) => log('拒接不受理播报失败（不影响任务状态）', { taskId: task.id, error: String(err) }))
                log('拒接处置跳过：真人指派的任务不允许拒接', {
                    taskId: task.id,
                    assignSource: task.assignSource,
                    employeeId: event.employeeId,
                })
                return
            }

            // ① 立即回收（不等 SLA）。失败说明并发改了状态，直接放弃，交给既有兜底。
            try {
                await deps.releaseTask(task.id, task.revision)
            } catch (err) {
                log('拒接处置：回收失败（任务可能刚被他人处理），不再改派', { taskId: task.id, error: String(err) })
                return
            }

            // ② 群播报：谁拒了哪条、原话、当前状态。原话如实展示，便于真人判断是否正则误判。
            await deps.sendMessage(
                task.teamId,
                `⚠️ ${declinerName} 拒接了任务「${task.title}」：${clip(event.text, 80) || '（未说明原因）'}\n已退回「待认领」。请选择改派给现有成员、创建新员工，或自行到任务板处理。`,
            ).catch((err) => log('拒接回收播报失败（不影响后续问询）', { taskId: task.id, error: String(err) }))

            // ③ 没有问询通道 → 停在待认领（群里已播报），不硬改派。
            if (deps.ask === undefined) {
                log('拒接处置：无问询通道，任务保持待认领', { taskId: task.id })
                return
            }

            // ④ 选项式问询：现有成员（排除拒接者）+ 创建新员工 + 跳过。
            const candidates = (await deps.listCandidates(task.teamId)).filter((c) => c.id !== event.employeeId)
            const options: UserQuestionItem['options'] = candidates.map((c) => ({
                label: `${c.name}（${c.role}${c.readonly ? ' · 只读不可写' : ''}）`,
                description: c.readonly ? '只读岗位写不出文件，建议优先选可写成员或创建新员工' : '可承接该任务',
            }))
            if (deps.provision !== undefined) {
                options.push({ label: CREATE_LABEL, description: '按任务内容预填岗位与权限，确认后创建并加入本群' })
            }
            options.push({ label: SKIP_LABEL, description: '保持待认领，稍后自行在任务板指派' })
            const question: UserQuestionItem = {
                id: QUESTION_ID,
                question: `任务「${task.title}」需要重新指派，请选择负责人：`,
                header: '重新指派',
                // 抬头点明「管家」：这张卡是后端确定性挂出来的，不是模型主动问的，
                // 但真人在群里看到的应当是「管家在问我」，否则不知道回给谁。
                detail: `管家已把任务退回待认领：原负责人 ${declinerName} 拒接。只读岗位无法产出代码/文件，建议选可写成员或创建新员工。`,
                options,
            }
            const answer = await deps.ask({ sessionId: task.teamId, questions: [question], timeoutMs })
            const picked = answer?.answers.find((a) => a.id === QUESTION_ID)
            const label = picked?.selected[0]
            if (answer === null || answer === undefined || label === undefined) {
                await deps.sendMessage(task.teamId, `任务「${task.title}」仍待认领（未在有效期内选择负责人）。`).catch(() => undefined)
                log('拒接处置：问询未作答，任务保持待认领', { taskId: task.id })
                return
            }
            if (label === SKIP_LABEL) {
                await deps.sendMessage(task.teamId, `任务「${task.title}」保持待认领，可在任务板随时指派。`).catch(() => undefined)
                log('拒接处置：真人选择跳过', { taskId: task.id })
                return
            }

            // ⑤a 创建新员工：持久写入必须先过一次明确确认（岗位/沙箱可见），再落库。
            if (label === CREATE_LABEL) {
                if (deps.provision === undefined) return
                const draft = draftAssigneeForTask([task.title], await deps.teamName(task.teamId), picked?.custom ?? '')
                const confirmQ: UserQuestionItem = {
                    id: CONFIRM_ID,
                    question: `确认创建员工「${draft.name}」并加入团队？`,
                    header: '创建员工',
                    detail: `岗位：${draft.role}\n沙箱：${draft.sandboxMode}（workspace-write 才能写代码/文件）\n创建后立即加入本群，并承接任务「${task.title}」。`,
                    options: [
                        { label: CONFIRM_CREATE_LABEL, description: '按上面的岗位与权限创建，立即可派活' },
                        { label: '取消创建', description: '不创建，任务保持待认领' },
                    ],
                }
                const confirmAns = await deps.ask({ sessionId: task.teamId, questions: [confirmQ], timeoutMs })
                const ok = confirmAns?.answers.find((a) => a.id === CONFIRM_ID)?.selected.includes(CONFIRM_CREATE_LABEL) ?? false
                if (!ok) {
                    await deps.sendMessage(task.teamId, `未创建员工，任务「${task.title}」保持待认领。`).catch(() => undefined)
                    log('拒接处置：创建员工未确认', { taskId: task.id })
                    return
                }
                const created = await deps.provision(task.teamId, draft)
                if (created === undefined) {
                    await deps.sendMessage(task.teamId, `创建员工失败，任务「${task.title}」保持待认领，请手动处理。`).catch(() => undefined)
                    log('拒接处置：创建员工未返回结果', { taskId: task.id })
                    return
                }
                await handOff(task, created.id, created.name).catch(async (err) => {
                    log('拒接处置：新建员工后改派失败（任务仍待认领）', { taskId: task.id, employeeId: created.id, error: String(err) })
                    await deps.sendMessage(task.teamId, `已创建 ${created.name}，但自动改派失败，请在任务板手动指派。`).catch(() => undefined)
                })
                return
            }

            // ⑤b 选现有成员：label 以 name 开头（问询层单选回传的是完整 label）。
            const hit = candidates.find((c) => label.startsWith(c.name))
            if (hit === undefined) {
                log('拒接处置：选项无法匹配成员，任务保持待认领', { taskId: task.id, label })
                return
            }
            if (hit.readonly) {
                // 真人明知只读仍选了它：尊重选择，但播报里说清「它可能还会拒绝」。
                await deps.sendMessage(task.teamId, `已按你的选择把任务「${task.title}」改派给 ${hit.name}（只读岗位，可能无法产出代码/文件）。`).catch(() => undefined)
            }
            await handOff(task, hit.id, hit.name).catch(async (err) => {
                log('拒接处置：改派失败（任务仍待认领）', { taskId: task.id, employeeId: hit.id, error: String(err) })
                await deps.sendMessage(task.teamId, `改派给 ${hit.name} 失败，任务「${task.title}」保持待认领。`).catch(() => undefined)
            })
        } catch (err) {
            log('拒接处置异常（已吞，不影响回复落库）', { taskId: event.taskId, error: String(err) })
        }
    }
}
