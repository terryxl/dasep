/**
 * 员工协作工具集（P2/S30）—— 员工会话里注册进 DSH `ctx.tools` 的协作必需面。
 *
 * ## 为什么放模块 backend
 * dasep-module-backend 装配器已把 DSH `tools` 服务透传给模块 backend（backendCtx.tools，
 * dasep-business 先例），且模块 backend 与 DSH 同进程 —— 工具定义/execute/审计全在本模块，
 * dasep-desktop 零新增文件（架构约束 2026-10-29：主要代码归模块，desktop 只留通用装配）。
 *
 * ## 身份解析（安全边界，绝不信任入参）
 * vendor `ToolExecutionInput.agent`（"The agent on whose behalf the call runs"）随 execute 传入
 * → `agent.id`（DSH SessionId，见 host/dasep-capability.ts sessionIdOf 同款判定）→
 * `sessionStore.getBySession` → `employeeStore.get` → status==='active' 才放行。
 * 非员工会话调用（幻觉/普通聊天）→ 返回明确错误文本，不抛（避免污染工具结果通道）。
 *
 * ## 数据面（全部走 DAO，不裸 SQL）
 * task_report/task_complete/task_list_mine → taskBoardStore（CAS 以 get 回读 revision，
 * 模型不给 revision——陈旧冲突时回错误让它重试）；teammate_message → mailboxService.send；
 * team_chat_say → chatStore.send(senderKind='employee')。所有写入双记审计（S22 口径）。
 */
import type { EmployeeDetail, IEmployeeStore, ITeamStore, ITaskBoardStore, IChatMessageStore, IAuditStore, AuditEntry, TeamTask } from './domain/index.ts'
import type { IEmployeeSessionStore } from './domain/index.ts'
import {
    EMPLOYEE_COLLAB_TOOL_IDS,
    EMPLOYEE_LEAD_TOOL_IDS,
    checkApprovalDecideArgs,
    checkTaskAssignArgs,
    checkTaskCancelArgs,
    checkTaskCompleteArgs,
    checkTaskReportArgs,
    checkTeamChatSayArgs,
    checkTeamChatReadArgs,
    checkTeamPendingApprovalsArgs,
    checkTeamTaskStatusArgs,
    checkTeammateMessageArgs,
    checkTeamFormArgs,
} from './collab-contract.js'
import type { EmployeeMailboxService } from './employee-mailbox-service.js'
import type { EmployeeApprovalService } from './employee-approvals.js'
import type { EmployeeSessionService } from './employee-session-service.js'
import { matchEmployeesForGoal, type EmployeeMatcherDeps } from './employee-matcher.js'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { announceSubmitted, unblockDependents, type TaskSettleDeps } from './employee-task-settle.ts'

/** 团队行（`ITeamStore.list()` 元素；Lead 工具复用）。 */
type TeamRow = Awaited<ReturnType<ITeamStore['list']>>[number]

/** DSH `ctx.tools` 的最小注册面（同 dasep-office-tools 契约：register 即注册入口）。 */
export interface CollabToolRegistry {
    register(tool: EmployeeCollabToolDefinition): unknown
}

/** JSON schema 最小节点（不 import vendor 类型）。 */
interface JsonSchemaNode {
    type?: string
    properties?: Record<string, JsonSchemaNode>
    required?: string[]
    items?: JsonSchemaNode
    additionalProperties?: boolean
    description?: string
    default?: unknown
    [key: string]: unknown
}

/** 工具执行上下文（vendor ToolRunContext 的最小面：signal / agent —— 身份真源）。 */
export interface CollabToolExec {
    signal?: AbortSignal
    callId?: string
    agent?: unknown
}

/** 协作工具定义（DSH ToolDefinition 的最小面）。 */
export interface EmployeeCollabToolDefinition {
    name: string
    description: string
    parameters: JsonSchemaNode
    output: { schema: JsonSchemaNode; render(args: unknown, value: unknown): unknown[] }
    execute(args: unknown, exec: CollabToolExec): Promise<unknown>
    timeoutMs?: number
}

/** agent → DSH SessionId（与 host/dasep-capability.ts sessionIdOf 同款判定，模块侧自持一份）。 */
export function collabSessionIdOf(agent: unknown): string {
    if (agent === null || typeof agent !== 'object') return ''
    const a = agent as { id?: unknown; session?: { id?: unknown } }
    if (typeof a.id === 'string' && a.id !== '') return a.id
    return typeof a.session?.id === 'string' ? a.session.id : ''
}

/** 文本输出渲染（DSH 接受 {type:'text',text} 块）。 */
function textOutput(): EmployeeCollabToolDefinition['output'] {
    return {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    }
}

/** 工具失败结果（不抛：结构化错误回灌模型，让它可纠正重试）。 */
function toolError(error: string): { ok: false; error: string } {
    return { ok: false, error }
}

/** 依赖注入（模块 backend apply 时组装：全部现成单例，不新开库）。 */
export interface EmployeeCollabToolsDeps {
    employees: IEmployeeStore
    teams: ITeamStore
    sessionStore: IEmployeeSessionStore
    taskBoard: ITaskBoardStore
    chat: IChatMessageStore
    mailbox: EmployeeMailboxService
    audit: IAuditStore
    /** 员工授权聚合（Lead 代批 + 任务板共用同一份策略判定）。 */
    approvals: EmployeeApprovalService
    /**
     * 会话服务（可选）：`task_cancel` 要**真的打断**负责人的活跃轮（只置任务状态 = 只到状态层，
     * 模型还在跑）。未注入 → 叫停退化为「只置终态 + 通知」。
     */
    sessions?: EmployeeSessionService
    /** 审计发起真人占位（工具链路无 RPC userId，固定 user:local，与 Lead 意图消费者同口径）。 */
    callerUserId?: string
}

/** 创建协作工具集（index.ts apply 时调用一次并逐个 register）。 */
export function createEmployeeCollabTools(deps: EmployeeCollabToolsDeps): EmployeeCollabToolDefinition[] {
    /** 收尾动作的窄依赖（见 employee-task-settle.ts：RPC 的验收路径用的是同一个实现）。 */
    const settleDeps: TaskSettleDeps = {
        taskBoard: deps.taskBoard,
        chat: deps.chat,
        teams: deps.teams,
        employees: deps.employees,
        mailbox: deps.mailbox,
    }
    const auditLog = (entry: AuditEntry): void => {
        deps.audit.record(entry).catch(() => {
            /* 审计失败不阻断工具（附带责任），静默同 office-tools 口径 */
        })
    }
    const userId = deps.callerUserId ?? 'user:local'
    /** 运行时日志（工具调用）：每次 execute 落一条 info，便于还原「员工调了哪些工具」。 */
    const log = () => getDefaultLogger('dasep-employee.collab-tools')

    /** 身份反查：exec.agent → 员工（active）。失败返回 null（调用方回错误文本）。 */
    async function identityOf(exec: CollabToolExec): Promise<EmployeeDetail | null> {
        const sessionId = collabSessionIdOf(exec.agent)
        if (sessionId === '') return null
        const sess = await deps.sessionStore.getBySession(sessionId)
        if (sess === undefined) return null
        const emp = await deps.employees.get(sess.employeeId)
        if (emp === undefined || emp.status !== 'active') return null
        return emp
    }

    /**
     * 叫停闸门（2026-10-29）：本会话被叫停 → 返回拒执行文案；未叫停 → null。
     *
     * 这是 `interrupted_at` 的**执行侧**消费者。此前它只被 UI 读（画一个「已叫停」徽标），
     * 模型该跑还是跑、工具该调还是调 —— 叫停是装饰。现在：被叫停的员工就算还在循环里，
     * 调写类工具一律被挡回去，只能收尾。配合会话服务的 DSH `session/cancel`（打断活跃轮）
     * 与投喂闸门，叫停才算真正生效。
     *
     * 只拦**写类**工具（见 `WRITE_TOOL_SET`）：`team_chat_read` / `team_task_status` /
     * `team_pending_approvals` 是只读观察，被叫停的员工仍需要能看前文，拦了只会让它编。
     */
    async function interruptedBlock(exec: CollabToolExec): Promise<string | null> {
        const sessionId = collabSessionIdOf(exec.agent)
        if (sessionId === '') return null
        const sess = await deps.sessionStore.getBySession(sessionId)
        if (sess === undefined || sess.interruptedAt === null) return null
        const at = new Date(sess.interruptedAt).toLocaleString('zh-CN', { hour12: false })
        return `你的会话已于 ${at} 被叫停：本轮不再接受工具调用。请停止执行，用一句话说明当前进度（已做的事任务板会保留）。`
    }

    /**
     * 写类工具（会改团队/任务/会话状态的那些）—— 只有这些被叫停拦。
     * 新增协作工具时**必须**在这里登记，否则它就是「叫停之后还能用」的口子。
     */
    const WRITE_TOOL_SET: ReadonlySet<string> = new Set([
        'task_report',
        'task_complete',
        'teammate_message',
        'team_chat_say',
        'task_assign',
        'task_cancel',
        'team_form',
        'approval_decide',
    ])

    /** 员工所属团队（员工型成员行）。 */
    async function teamsOf(employeeId: string): Promise<Awaited<ReturnType<ITeamStore['list']>>> {
        const all = await deps.teams.list()
        return all.filter((t) => t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId))
    }

    /** 按名字解析收件同事（全库 active 员工精确匹配；同名取第一个，名字全局唯一由 roster 保证）。 */
    async function resolveTeammate(name: string): Promise<EmployeeDetail | undefined> {
        const all = await deps.employees.list()
        return all.find((e) => e.name === name && e.status === 'active' && e.id !== undefined)
    }

    /**
     * 从「我所属的团队」里选一个（team_chat_say / team_chat_read 共用）。
     *
     * 多团队时必须显式 teamName：默认挑第一个会让员工在 A 群的发言落到 B 群。
     * 返回 `{ error }` 而非抛异常 —— 让模型收到可行动的中文提示（列出它实际所在的团队）。
     */
    async function pickTeam(
        emp: EmployeeDetail,
        teamName?: string,
    ): Promise<{ team: Awaited<ReturnType<ITeamStore['list']>>[number] } | { error: string }> {
        const myTeams = await teamsOf(emp.id)
        if (myTeams.length === 0) {
            return { error: '你还没有加入任何团队，无法使用团队聊天室。请联系真人把你加入团队。' }
        }
        if (teamName !== undefined) {
            const hit = myTeams.find((t) => t.name === teamName)
            if (hit === undefined) {
                return { error: `你不属于团队「${teamName}」。你所在的团队：${myTeams.map((t) => t.name).join('、')}。` }
            }
            return { team: hit }
        }
        if (myTeams.length > 1) {
            return { error: `你属于多个团队（${myTeams.map((t) => t.name).join('、')}），请用 teamName 指定要操作的团队。` }
        }
        return { team: myTeams[0]! }
    }

    /**
     * Lead 身份闸门 + 选团队（task_assign / team_task_status / task_cancel 共用）。
     *
     * 两道关：
     *  ① `kind === 'lead'` —— 装配层已按 kind 把工具从 wire 摘掉，这里兜底防幻觉调用；
     *  ② 目标团队的 `leadEmployeeId` 必须是自己 —— 一个员工可能在 A 队是 Lead、在 B 队只是
     *     成员（pickTeam 只看「我是成员」），B 队的活不许它派/停。
     */
    /**
     * 我担任 Lead 的团队 —— **按 `leadEmployeeId` 判定，不看成员行**。
     *
     * ⚠️ `dasep_team.upsert` 不会把 Lead 自动写进 `members`（两处独立字段）。此前
     * `leadTeamOf` 复用「我所属团队」（只看成员行），导致「我明明是这队的 Lead，工具却报
     * 『你不属于任何团队』」—— Lead 的全部工具在真实数据下等于不可用（2026-10-29 修）。
     */
    async function myLeadTeamsOf(employeeId: string): Promise<Awaited<ReturnType<ITeamStore['list']>>> {
        const all = await deps.teams.list()
        return all.filter((t) => t.leadEmployeeId === employeeId)
    }

    /**
     * Lead 身份闸门：必须是 lead，且必须是**目标团队**的 leadEmployeeId
     * （一个人可以在 A 队是 Lead、在 B 队只是成员，B 队的活不许它派）。
     */
    async function leadTeamOf(emp: EmployeeDetail, teamName?: string): Promise<{ team: TeamRow } | { error: string }> {
        if (emp.kind !== 'lead') {
            return { error: '只有团队 Lead 可以使用这个工具。你是普通员工：需要派活/叫停请在团队聊天室 @ Lead 说明，或请真人调整。' }
        }
        const mine = await myLeadTeamsOf(emp.id)
        if (mine.length === 0) {
            return { error: '你现在不是任何团队的 Lead（Lead 身份由团队设置里的「负责人」决定）。请让真人把你设为某个团队的 Lead。' }
        }
        const wanted = typeof teamName === 'string' ? teamName.trim() : ''
        if (wanted !== '') {
            const hit = mine.find((t) => t.name === wanted)
            if (hit === undefined) {
                return { error: `你不是团队「${wanted}」的 Lead。你担任 Lead 的团队：${mine.map((t) => t.name).join('、')}。` }
            }
            return { team: hit }
        }
        if (mine.length > 1) {
            return { error: `你担任多个团队的 Lead（${mine.map((t) => t.name).join('、')}），请用 teamName 指定。` }
        }
        return { team: mine[0]! }
    }

    /** 队名去重（roster 名字永久不复用）：已占用则加「 2」「 3」…。 */
    async function uniqueTeamName(wanted: string): Promise<string> {
        const taken = new Set((await deps.teams.list()).map((t) => t.name))
        if (!taken.has(wanted)) return wanted
        let n = 2
        while (taken.has(`${wanted} ${n}`)) n += 1
        return `${wanted} ${n}`
    }

    /**
     * 完成钩子（S30+）：员工标记任务完成后——
     *  ① 在团队聊天室播报结果并 @ Lead，让 Lead 与全队实时看到产出（不再只能靠任务板轮询 team_task_status）；
     *  ② 自动解锁依赖本任务的后继串行任务：该后继的全部前置都已完成 → 认领（claim）并投喂给负责人，
     *     串行链因此能「前置完成→下一个自动启动」，而非一次性全部开工。
     * 两部分都失败不阻断完成落库（仅记录，不抛）。
     */
    async function announceAndUnblock(completed: TeamTask, summaryText: string, completer: EmployeeDetail): Promise<void> {
      // ① 团队聊天室播报 + @ Lead
      try {
        const team = await deps.teams.get(completed.teamId)
        let leadName: string | undefined
        if (team?.leadEmployeeId !== undefined && team.leadEmployeeId !== null && team.leadEmployeeId !== completer.id) {
          leadName = (await deps.employees.get(team.leadEmployeeId))?.name
        }
        const mention = leadName !== undefined ? `@${leadName} ` : ''
        await deps.chat.send({
          teamId: completed.teamId,
          senderKind: 'employee',
          senderId: completer.id,
          senderName: completer.name,
          content: `${mention}${completer.name} 已完成任务「${completed.title}」：${summaryText}`,
        })
      } catch {
        /* 播报失败不影响完成落库 */
      }
      // ② 自动解锁后继串行任务（实现在 employee-task-settle.ts：验收通过走的是同一段，
      //    两条路各写一份迟早会走岔）
      await unblockDependents(settleDeps, completed, completer.id)
    }

    const taskWire = (t: TeamTask): Record<string, unknown> => ({
        id: t.id,
        title: t.title,
        teamId: t.teamId,
        status: t.status,
        ownerId: t.ownerId,
        revision: t.revision,
        checkpoint: t.checkpoint ?? null,
        lastError: t.lastError ?? null,
        retryCount: t.retryCount,
        // 叫停标记（status 仍是 completed，本字段区分「做完」与「被叫停」）。
        cancelledAt: t.cancelledAt,
        // 交付验收：员工要能看见「上次被打回的原因」，否则只知道失败了不知道改哪。
        reviewState: t.reviewState,
        reviewNote: t.reviewNote,
        submittedAt: t.submittedAt,
    })

    const defs: EmployeeCollabToolDefinition[] = [
        {
            name: 'task_report',
            description:
                '【协作必需】向团队任务板汇报任务进展。接到任务后、每完成一个重要节点都必须调用；' +
                '遇到失败/受阻时同样调用并填 error 说明原因。不回报 = Lead 和真人认为你没有在干活。',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '任务 id（task_list_mine 可查）' },
                    note: { type: 'string', description: '一句话进展说明（做了什么/到哪一步）' },
                    stage: { type: 'string', description: '可选：当前阶段名（如 调研/初稿/评审/交付）' },
                    error: { type: 'string', description: '可选：失败或受阻原因（正常进展不填）' },
                },
                required: ['taskId', 'note'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTaskReportArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { taskId, note, stage, error } = parsed.value
                const task = await deps.taskBoard.get(taskId)
                if (task === undefined) return toolError(`任务不存在：${taskId}。用 task_list_mine 查看你名下的任务。`)
                if (task.ownerId !== emp.id) return toolError(`任务「${task.title}」不属于你（当前 owner 见任务板），请只汇报自己名下的任务。`)
                if (task.status === 'completed') return toolError(`任务「${task.title}」已完成，无需再汇报。`)
                const at = Date.now()
                const updated = await deps.taskBoard.progress(taskId, task.revision, {
                    checkpoint: { note, stage, at },
                    ...(error !== undefined ? { failed: { reason: error } } : {}),
                })
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: updated.teamId,
                    action: 'task/report-tool',
                    target: taskId,
                    detailJson: JSON.stringify({ title: updated.title, stage: stage ?? null, failed: error ?? null, chars: note.length }),
                })
                const failedHint = error !== undefined ? '（已记录失败归因，Lead/真人会看到）' : ''
                return `已汇报：${updated.title} — ${note}${failedHint}`
            },
        },
        {
            name: 'task_complete',
            description:
                '【协作必需】交付任务并写总结。任务真正做完（产出已交付/结论已形成）才调用；' +
                '做完不交付 = 任务永久挂在「进行中」。' +
                '交付后通常还要等真人验收：验收通过才真正结算（并解锁后继任务），被打回会带原因让你返工。' +
                '总结会展示给 Lead 与真人。',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '已完成的任务 id' },
                    summary: { type: 'string', description: '完成小结（1-3 句：产出物/结论/交付位置）' },
                },
                required: ['taskId', 'summary'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTaskCompleteArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { taskId, summary } = parsed.value
                const task = await deps.taskBoard.get(taskId)
                if (task === undefined) return toolError(`任务不存在：${taskId}。`)
                if (task.ownerId !== emp.id) return toolError(`任务「${task.title}」不属于你，无法标记完成。`)
                if (task.status === 'completed') return `任务「${task.title}」此前已完成。`
                if (task.reviewState === 'submitted') {
                    return `任务「${task.title}」已交付，正在等待真人验收；验收通过后会自动结算，无需重复提交。`
                }
                const at = Date.now()
                // 先落小结作检查点（两种模式都要：打回后员工得知道自己上次交的是什么）。
                await deps.taskBoard.progress(taskId, task.revision, { checkpoint: { note: summary, stage: 'done', at } })
                const fresh = await deps.taskBoard.get(taskId)
                // 验收开（默认）→ **只交付，不结算**：什么时候算完由人点头决定。
                // 关掉验收 → 完全回到旧行为（打勾即完成），旧用户不会有任何感知差异。
                const reviewOn = getEmployeeModuleSettings().task.reviewMode === 'on'
                const done = reviewOn
                    ? await deps.taskBoard.submit(taskId, (fresh ?? task).revision)
                    : await deps.taskBoard.complete(taskId, (fresh ?? task).revision)
                // P0-4：主线会话的「完成任务」计数 +1（按任务数重构会话的触发依据；旁路失败不阻断）。
                // 计数记在**交付**而不是验收通过上：验收是人的动作，可能隔天才点，
                // 而会话重建看的是「这个员工这段时间干了多少活」。
                void deps.sessions?.bumpTaskCount(emp.id)
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: done.teamId,
                    action: reviewOn ? 'task/submit-tool' : 'task/complete-tool',
                    target: taskId,
                    detailJson: JSON.stringify({ title: done.title, chars: summary.length, reviewMode: reviewOn }),
                })
                if (reviewOn) {
                    // 交付播报（不说「已完成」—— 这时候还没完，说完了就是骗人）
                    await announceSubmitted(settleDeps, done, emp, summary)
                    return `任务「${done.title}」已交付，等待真人验收；验收通过才结算并解锁后继任务，被打回会带原因通知你返工。`
                }
                // 完成钩子：团队聊天室播报结果并 @ Lead；自动解锁依赖本任务的后继串行任务。
                await announceAndUnblock(done, summary, emp)
                return `任务「${done.title}」已完成并记录小结。`
            },
        },
        {
            name: 'task_list_mine',
            description: '【协作必需】查看分配给你、尚未完成的任务（含状态与最近进展）。不确定 taskId 时先查这里。',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (_args, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const myTeams = await teamsOf(emp.id)
                const mine: Record<string, unknown>[] = []
                for (const t of myTeams) {
                    const tasks = await deps.taskBoard.listByTeam(t.id)
                    for (const task of tasks) {
                        if (task.ownerId === emp.id && task.status !== 'completed') mine.push({ ...taskWire(task), teamName: t.name })
                    }
                }
                if (mine.length === 0) return '你名下暂无未完成任务。'
                return JSON.stringify({ count: mine.length, tasks: mine }, null, 0)
            },
        },
        {
            name: 'teammate_message',
            description:
                '【协作必需】给同队的数字员工同事发消息（需要配合、交接、请教时用）。' +
                '对方会在其会话里收到「[同事消息·你的名字] 正文」。',
            parameters: {
                type: 'object',
                properties: {
                    toName: { type: 'string', description: '同事的员工名（与花名册一致，如「内容运营」）' },
                    content: { type: 'string', description: '要对方知道或做的事' },
                },
                required: ['toName', 'content'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTeammateMessageArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { toName, content } = parsed.value
                const to = await resolveTeammate(toName)
                if (to === undefined) return toolError(`找不到名为「${toName}」的在职员工。用花名册上的准确员工名重试。`)
                if (to.id === emp.id) return toolError('不能给自己发消息。')
                const result = await deps.mailbox.send(emp.id, to.id, content)
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    action: 'mailbox/send-tool',
                    target: to.name,
                    detailJson: JSON.stringify({ delivered: result.delivered, chars: content.length }),
                })
                return result.delivered
                    ? `消息已送达「${to.name}」。`
                    : `消息已保存，将自动重投给「${to.name}」（对方暂不可达）。`
            },
        },
        {
            name: 'team_chat_say',
            description:
                '【协作必需】在团队聊天室发言（讨论、同步进展、提问）。同队成员与真人都能看到。' +
                '你只属于一个团队时无需填 teamName。',
            parameters: {
                type: 'object',
                properties: {
                    content: { type: 'string', description: '要在团队聊天室说的话' },
                    teamName: { type: 'string', description: '可选：团队名（只属于一个团队时可省）' },
                },
                required: ['content'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTeamChatSayArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { content, teamName } = parsed.value
                const picked = await pickTeam(emp, teamName)
                if ('error' in picked) return toolError(picked.error)
                const team = picked.team
                const msg = await deps.chat.send({ teamId: team.id, senderKind: 'employee', senderId: emp.id, senderName: emp.name, content })
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: team.id,
                    action: 'chat/employee-say',
                    target: emp.name,
                    detailJson: JSON.stringify({ messageId: msg.id, chars: content.length }),
                })
                return `已在「${team.name}」聊天室发言。`
            },
        },
        {
            name: 'team_chat_read',
            description:
                '【协作必需】读团队聊天室最近的讨论（真人的指令、Lead 的分派、同事的发言都在这里）。' +
                '被 @ 进来接手任务、不清楚前文、或要判断「这件事是不是已经有人在做」时，先读这里再动手。' +
                '只读，且只能读你自己所属的团队。',
            parameters: {
                type: 'object',
                properties: {
                    teamName: { type: 'string', description: '可选：团队名（只属于一个团队时可省）' },
                    limit: { type: 'number', description: '可选：取最近多少条（1-50，默认 20）' },
                },
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTeamChatReadArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { teamName, limit } = parsed.value
                const picked = await pickTeam(emp, teamName)
                if ('error' in picked) return toolError(picked.error)
                const team = picked.team
                // listByTeam 返回时间线升序（最近的在后）；limit 由 DAO 取「最近 N 条」。
                const msgs = await deps.chat.listByTeam(team.id, { limit })
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: team.id,
                    action: 'chat/employee-read',
                    target: team.name,
                    detailJson: JSON.stringify({ count: msgs.length, limit }),
                })
                if (msgs.length === 0) return `团队「${team.name}」聊天室还没有消息。`
                const lines = msgs.map((m) => {
                    const d = new Date(m.createdAt)
                    const hh = String(d.getHours()).padStart(2, '0')
                    const mm = String(d.getMinutes()).padStart(2, '0')
                    const self = m.senderId === emp.id ? '（你）' : ''
                    return `${hh}:${mm} ${m.senderName}${self}：${m.content}`
                })
                return `[团队「${team.name}」最近 ${msgs.length} 条]\n${lines.join('\n')}`
            },
        },
        {
            name: 'team_form',
            description:
                '【仅团队 Lead】为目标组建团队：按语义标签/职责关键词/当前负载自动挑最合适的在职员工，' +
                '建群、拉人并在团队聊天室播报分工。普通员工调用会被拒绝（需要加人请在聊天室 @ Lead 或联系真人）。',
            parameters: {
                type: 'object',
                properties: {
                    goal: { type: 'string', description: '这个团队要完成的目标（越具体选人越准）' },
                    teamName: { type: 'string', description: '可选：团队名（缺省按「目标摘要-日期」自动生成）' },
                    maxMembers: { type: 'number', description: '可选：人数上限 1-32（缺省 3）' },
                    workspacePath: {
                        type: 'string',
                        description:
                            '可选：团队工作空间绝对路径（如 D:\\work\\team-a）。成员的任务会话以它为工作目录，' +
                            '文件默认读写在这里；不传 = 不限定（用运行时默认目录）。只在建团队时设置一次。',
                    },
                },
                required: ['goal'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 60_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                // S33 身份闸门：只有 Lead 能组群（普通员工看到此工具已是装配层漏放，这里兜底拒）。
                if (emp.kind !== 'lead') {
                    return toolError('只有团队 Lead 可以组建团队。你当前是普通员工，需要加人请在团队聊天室 @ Lead 说明，或请真人调整团队。')
                }
                const parsed = checkTeamFormArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { goal, teamName, maxMembers, workspacePath } = parsed.value
                const matcherDeps: EmployeeMatcherDeps = { employees: deps.employees, teams: deps.teams, taskBoard: deps.taskBoard }
                const picks = await matchEmployeesForGoal(matcherDeps, goal, { excludeIds: [emp.id], maxMembers })
                if (picks.length === 0) {
                    return toolError('没有可加入团队的在职员工（可能全员停用或都被排除）。请真人先在员工页启用/新建员工。')
                }
                // 队名：显式优先；否则「目标摘要-日期」。名字永久不复用 → 冲突自动加序号。
                const wanted = teamName ?? `${goal.slice(0, 12)}-${mmddOf(Date.now())}`
                const name = await uniqueTeamName(wanted)
                const team = await deps.teams.upsert({
                    name,
                    leadEmployeeId: emp.id,
                    members: picks.map((p) => ({ memberType: 'employee' as const, employeeId: p.id })),
                    // 工作空间（2026-10-29）：只在建团队时落一次；成员后续的任务会话以它为 cwd。
                    ...(workspacePath === undefined ? {} : { workspacePath }),
                })
                const rosterText = picks.map((p) => `${p.name}（${p.reasons[0] ?? ''}）`).join('、')
                await deps.chat.send({
                    teamId: team.id,
                    senderKind: 'employee',
                    senderId: emp.id,
                    senderName: emp.name,
                    content: `已组建团队「${name}」。目标：${goal}。成员：${rosterText}。请各成员在任务板认领任务，进展用 task_report 回报。`,
                })
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: team.id,
                    action: 'team/auto-form',
                    target: name,
                    detailJson: JSON.stringify({ goal: goal.slice(0, 200), members: picks.map((p) => ({ id: p.id, name: p.name, score: p.score })) }),
                })
                return `已组建团队「${name}」：${rosterText}。${workspacePath === undefined ? '' : `工作空间：${workspacePath}。`}已在团队聊天室播报分工，可继续创建任务并派发。`
            },
        },
        /* ── Lead 三件套（2026-10-29）：派活 / 看板 / 叫停 ──────────────────────────
         * 共同点：① 只有 `kind='lead'` 且是该团队 leadEmployeeId 的人能用（两层校验）；
         *        ② 全部按「我担任 Lead 的团队」边界，跨团队一律拒；
         *        ③ 派活与叫停都落审计 + 聊天室播报，真人在群里看得见动作。
         * ---------------------------------------------------------------------- */
        {
            name: 'task_assign',
            description:
                '【仅团队 Lead】把目标拆成具体任务、派给具体的人。一次可派多条，每条写清 assignee（员工名）与 title（可验收的交付物）。' +
                '派发即落地：任务进任务板并置「进行中」，被指派员工在独立任务会话里收到派工消息（含团队最近讨论）。' +
                '被指派人不在团队里 → 自动拉进来。派完请用 team_chat_say 在团队聊天室播报分工。',
            parameters: {
                type: 'object',
                properties: {
                    tasks: {
                        type: 'array',
                        description: '要派的任务（1-8 条）',
                        items: {
                            type: 'object',
                            properties: {
                                assignee: { type: 'string', description: '员工名（与花名册一致）' },
                                title: { type: 'string', description: '任务标题（一句话说清交付什么）' },
                                description: { type: 'string', description: '可选：细节 / 验收标准 / 参考资料' },
                                after: { type: 'string', description: '可选：前置任务 id（须同团队），用于串行依赖' },
                            },
                            required: ['assignee', 'title'],
                            additionalProperties: false,
                        },
                    },
                    teamName: { type: 'string', description: '可选：团队名（你担任 Lead 的团队只有一个时可省）' },
                },
                required: ['tasks'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 60_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTaskAssignArgs((rawArgs ?? {}) as Record<string, unknown>, getEmployeeModuleSettings().assign.maxItemsPerCall)
                if (!parsed.ok) return toolError(parsed.error)
                const gate = await leadTeamOf(emp, parsed.value.teamName)
                if ('error' in gate) return toolError(gate.error)
                const team = gate.team
                // 成员缓存：同一批里重复派给同一个人时不再重复 addMember。
                const memberIds = new Set<string>(
                    team.members.filter((m) => m.memberType === 'employee' && m.employeeId !== null).map((m) => m.employeeId as string),
                )
                const done: { id: string; title: string; assignee: string; notified: boolean | 'deferred' }[] = []
                const failures: { assignee: string; title: string; reason: string }[] = []
                const pulled: string[] = []
                for (const item of parsed.value.tasks) {
                    const assignee = await resolveTeammate(item.assignee)
                    if (assignee === undefined) {
                        failures.push({ assignee: item.assignee, title: item.title, reason: `找不到名为「${item.assignee}」的在职员工` })
                        continue
                    }
                    let blockedBy: string[] | undefined
                    if (item.after !== undefined) {
                        // get() 对非 UUID 直接抛（assertValidTaskId）→ 必须包起来，否则整个批次中断。
                        let dep: TeamTask | undefined
                        try {
                            dep = await deps.taskBoard.get(item.after)
                        } catch {
                            failures.push({ assignee: assignee.name, title: item.title, reason: `前置任务 id 非法：${item.after}` })
                            continue
                        }
                        if (dep === undefined) {
                            failures.push({ assignee: assignee.name, title: item.title, reason: `前置任务不存在：${item.after}` })
                            continue
                        }
                        if (dep.teamId !== team.id) {
                            failures.push({ assignee: assignee.name, title: item.title, reason: `前置任务不属于团队「${team.name}」` })
                            continue
                        }
                        blockedBy = [dep.id]
                    }
                    try {
                        if (!memberIds.has(assignee.id)) {
                            await deps.teams.addMember(team.id, { memberType: 'employee', employeeId: assignee.id })
                            memberIds.add(assignee.id)
                            pulled.push(assignee.name)
                        }
                        const task = await deps.taskBoard.create({
                            teamId: team.id,
                            title: item.title,
                            description: item.description ?? undefined,
                            ownerId: assignee.id,
                            ...(blockedBy === undefined ? {} : { blockedBy }),
                        })
                        // 串行依赖（after → blockedBy）任务：暂不认领/投喂，等前置完成由「完成钩子」自动解锁并投喂，
                        // 否则串行任务会同时开工，blockedBy 退化成装饰。非阻塞任务：立即认领并投喂给负责人。
                        let claimed = task
                        let notified: boolean | 'deferred' = true
                        if (blockedBy === undefined) {
                            claimed = task.status === 'pending' ? await deps.taskBoard.claim(task.id, task.revision, assignee.id) : task
                            try {
                                await deps.mailbox.dispatchTask(assignee.id, emp.id, { id: claimed.id, title: claimed.title, teamId: team.id })
                            } catch {
                                notified = false
                            }
                        } else {
                            notified = 'deferred'
                        }
                        auditLog({
                            actorKind: 'employee',
                            employeeId: emp.id,
                            userId,
                            teamId: team.id,
                            action: 'task/assign-tool',
                            target: claimed.id,
                            detailJson: JSON.stringify({ title: claimed.title, assignee: assignee.name, after: item.after ?? null, notified }),
                        })
                        done.push({ id: claimed.id, title: claimed.title, assignee: assignee.name, notified })
                    } catch (err) {
                        failures.push({ assignee: assignee.name, title: item.title, reason: err instanceof Error ? err.message : String(err) })
                    }
                }
                let chatNote = ''
                if (done.length > 0) {
                    const lines = done.map((t) => `「${t.title}」→ ${t.assignee}`).join('；')
                    const pulledText = pulled.length > 0 ? `（已把 ${pulled.join('、')} 拉进团队）` : ''
                    try {
                        await deps.chat.send({
                            teamId: team.id,
                            senderKind: 'employee',
                            senderId: emp.id,
                            senderName: emp.name,
                            content: `已派发 ${done.length} 个任务：${lines}${pulledText}。请各自用 task_report 回报进展。`,
                            // 本条播报就是「这次拆了哪几条」的锚点：群聊窗口据此渲染本次任务卡片
                            taskIds: done.map((t) => t.id),
                        })
                    } catch (err) {
                        chatNote = `（聊天室播报失败：${err instanceof Error ? err.message : String(err)}）`
                    }
                }
                const head = done.length > 0
                    ? `已在团队「${team.name}」派发 ${done.length} 个任务：\n${done
                        .map((t) => `- ${t.title} → ${t.assignee}（taskId ${t.id}${t.notified === true ? '' : t.notified === 'deferred' ? '，⏳ 串行依赖，前置完成后自动启动' : '，⚠️ 任务会话投喂失败，对方可能没收到，可用 teammate_message 补一条'}）`)
                        .join('\n')}${pulled.length > 0 ? `\n已拉进团队：${pulled.join('、')}` : ''}${chatNote}`
                    : `没有任务被派发（团队「${team.name}」）。`
                const failText = failures.length > 0
                    ? `\n未派成功 ${failures.length} 条：${failures.map((f) => `${f.assignee}/${f.title}（${f.reason}）`).join('；')}`
                    : ''
                return head + failText
            },
        },
        {
            name: 'team_task_status',
            description:
                '【仅团队 Lead】查看团队任务板的真实状态：谁在做、进行到哪、失败原因、是否已叫停。只读，不改任何状态。' +
                '有人问「任务怎么样了 / 谁在做 X / 完成了没」时先调它，不要凭印象回答。',
            parameters: {
                type: 'object',
                properties: {
                    teamName: { type: 'string', description: '可选：团队名（你担任 Lead 的团队只有一个时可省）' },
                    includeCompleted: { type: 'boolean', description: '可选：是否包含已结算任务（已完成/已叫停），默认 false' },
                    limit: { type: 'number', description: '可选：最多返回多少条（1-80，默认 40）' },
                },
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTeamTaskStatusArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { teamName, includeCompleted, limit } = parsed.value
                const gate = await leadTeamOf(emp, teamName)
                if ('error' in gate) return toolError(gate.error)
                const team = gate.team
                // 名字一次性取（任务最多 256 条，逐条 get 会打出一串查询）。
                const nameById = new Map<string, string>()
                for (const e of await deps.employees.list()) nameById.set(e.id, e.name)
                const all = await deps.taskBoard.listByTeam(team.id)
                const counts = { pending: 0, in_progress: 0, completed: 0, cancelled: 0 }
                for (const t of all) {
                    if (t.cancelledAt !== null) counts.cancelled += 1
                    else if (t.status === 'completed') counts.completed += 1
                    else counts[t.status] += 1
                }
                const rank = (t: TeamTask): number => (t.status === 'in_progress' ? 0 : t.status === 'pending' ? 1 : 2)
                const pickedTasks = all
                    .filter((t) => includeCompleted || t.status !== 'completed')
                    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)
                    .slice(0, limit)
                    .map((t) => ({
                        id: t.id,
                        title: t.title,
                        status: t.cancelledAt !== null ? 'cancelled' : t.status,
                        owner: t.ownerId === null ? null : nameById.get(t.ownerId) ?? t.ownerId,
                        progress: t.checkpoint === null ? null : t.checkpoint.note,
                        stage: t.checkpoint?.stage ?? null,
                        lastError: t.lastError,
                        retryCount: t.retryCount,
                        blockedBy: t.blockedBy,
                        updatedAt: t.updatedAt,
                    }))
                if (pickedTasks.length === 0) {
                    const scope = includeCompleted ? '' : '未结算的'
                    return `团队「${team.name}」任务板上没有${scope}任务。可用 task_assign 派活。`
                }
                return JSON.stringify({ team: team.name, counts, total: pickedTasks.length, tasks: pickedTasks })
            },
        },
        {
            name: 'task_cancel',
            description:
                '【仅团队 Lead】叫停任务：置终态并标记「已叫停」，同时给负责人发停止通知（他下一条消息会看到）。' +
                '已叫停/已完成的任务不会重复处理。叫停后请在团队聊天室说明原因，避免其他人继续按旧计划推进。',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '任务 id（team_task_status 可查）' },
                    reason: { type: 'string', description: '可选：叫停原因（写进任务检查点，负责人能看到）' },
                },
                required: ['taskId'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTaskCancelArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                if (emp.kind !== 'lead') {
                    return toolError('只有团队 Lead 可以叫停任务。你是普通员工：请在团队聊天室 @ Lead 说明原因。')
                }
                const { taskId, reason } = parsed.value
                let task: TeamTask | undefined
                try {
                    task = await deps.taskBoard.get(taskId)
                } catch {
                    return toolError(`任务 id 非法：${taskId}。用 team_task_status 查准确 id。`)
                }
                if (task === undefined) return toolError(`任务不存在：${taskId}。用 team_task_status 查准确 id。`)
                // 只能叫停「我担任 Lead 的团队」里的任务（按 leadEmployeeId 判，不看成员行）。
                const myLeadTeams = await myLeadTeamsOf(emp.id)
                const team = myLeadTeams.find((t) => t.id === task.teamId)
                if (team === undefined) {
                    return toolError(`任务「${task.title}」不在你担任 Lead 的团队里，无权叫停。`)
                }
                if (task.cancelledAt !== null) return `任务「${task.title}」此前已叫停，无需重复处理。`
                if (task.status === 'completed') return `任务「${task.title}」已完成，无需叫停。`
                const cancelled = await deps.taskBoard.cancel(task.id, task.revision, reason)
                // 通知负责人（他自己叫停自己的任务时不发，避免无意义消息）。
                // ⚠️ 顺序不可倒：先把「为什么停」投进负责人的任务会话，再打断 —— 反过来的话
                // 投喂会被叫停闸门拦成 queued，人永远看不到原因。
                let notified = false
                if (cancelled.ownerId !== null && cancelled.ownerId !== emp.id) {
                    const notice = `[任务叫停·${emp.name}] 「${cancelled.title}」已叫停。${reason === undefined ? '' : `原因：${reason}。`}请停止执行；已完成的部分在任务板上写一句说明即可。`
                    if (deps.sessions !== undefined) {
                        // 优先投进**任务会话**（执行现场）—— 发到单聊主线只会另开一个话题。
                        try {
                            await deps.sessions.sendTaskChat(cancelled.ownerId, cancelled.id, notice)
                            notified = true
                        } catch {
                            /* 任务会话没建过 / 服务未就绪 → 回落 mailbox */
                        }
                    }
                    if (!notified) {
                        try {
                            await deps.mailbox.send(emp.id, cancelled.ownerId, notice)
                            notified = true
                        } catch {
                            /* 负责人已停用/不可达 → 不阻断叫停（投递失败不影响终态） */
                        }
                    }
                }
                // 真的打断（2026-10-29）：只置终态是「状态层叫停」—— 负责人那条会话还在跑，
                // 还会继续调工具。这里打断活跃轮 + 落 interrupted_at（后续投喂也会被拦）。
                // 会话没建过（还没开始干）→ undefined，无需打断。
                let cancelledTurn = false
                if (cancelled.ownerId !== null && cancelled.ownerId !== emp.id && deps.sessions !== undefined) {
                    try {
                        const r = await deps.sessions.interruptTaskChat(cancelled.ownerId, cancelled.id)
                        cancelledTurn = r?.cancelledTurn === true
                    } catch {
                        /* 打断失败不阻断叫停（终态已落，投喂闸门仍在） */
                    }
                }
                try {
                    await deps.chat.send({
                        teamId: cancelled.teamId,
                        senderKind: 'employee',
                        senderId: emp.id,
                        senderName: emp.name,
                        content: `已叫停任务「${cancelled.title}」${reason === undefined ? '' : `（原因：${reason}）`}。相关工作停止推进。`,
                    })
                } catch {
                    /* 播报失败不影响叫停 */
                }
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: cancelled.teamId,
                    action: 'task/cancel-tool',
                    target: cancelled.id,
                    detailJson: JSON.stringify({ title: cancelled.title, reason: reason ?? null, notified, cancelledTurn }),
                })
                const turnNote = cancelledTurn ? '，已打断他正在跑的这一轮' : notified ? '，已通知他停止执行' : ''
                return `任务「${cancelled.title}」已叫停${reason === undefined ? '' : `（原因：${reason}）`}${turnNote}。`
            },
        },
        {
            name: 'team_pending_approvals',
            description:
                '【仅团队 Lead】查看团队成员**卡在「需要授权」上**的操作（工具被安全策略拦下、等人点头才能继续）。只读。' +
                '成员长时间没动静、或有人问「他怎么不动了」时先调它：标「可代批」的你可以用 approval_decide 直接放行/拒绝；' +
                '标「必须真人确认」的（提权/命令/网络类）不要碰，去聊天室 @ 真人。',
            parameters: {
                type: 'object',
                properties: {
                    teamName: { type: 'string', description: '可选：团队名（你担任 Lead 的团队只有一个时可省）' },
                },
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTeamPendingApprovalsArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const gate = await leadTeamOf(emp, parsed.value.teamName)
                if ('error' in gate) return toolError(gate.error)
                const team = gate.team
                const items = await deps.approvals.list({ teamId: team.id })
                if (items.length === 0) {
                    return `团队「${team.name}」当前没有待授权的操作。成员都在正常执行。`
                }
                const lines = items.map((it) => {
                    const who = it.employeeName ?? '未知员工'
                    const where = it.taskTitle === null ? '' : `，任务「${it.taskTitle}」`
                    const badge = it.autoDecidable ? '✅可代批' : `⛔${it.blockedReason ?? '需真人'}`
                    return `- [${it.id}] ${who} 想执行 ${it.toolName}${where}（已等 ${waitedText(Date.now() - it.askedAt)}，${badge}）原因：${it.reason}`
                })
                const decidable = items.filter((it) => it.autoDecidable).length
                return (
                    `团队「${team.name}」有 ${items.length} 条待授权（其中 ${decidable} 条你可代批）：\n${lines.join('\n')}\n` +
                    '处理方式：approval_decide({askId, allow, reason})。不处理的会在 30 分钟后按「拒绝」自动结束。'
                )
            },
        },
        {
            name: 'approval_decide',
            description:
                '【仅团队 Lead】对团队成员的授权请求做决定（true=允许这次操作，false=拒绝）。' +
                '只能处理标「可代批」的低危文件写入；提权/命令/网络类会被拒绝并要求交真人——遇到这种请在聊天室 @ 真人说明卡点，不要反复尝试。',
            parameters: {
                type: 'object',
                properties: {
                    askId: { type: 'string', description: '授权请求 id（team_pending_approvals 返回）' },
                    allow: { type: 'boolean', description: 'true=允许这次操作；false=拒绝' },
                    reason: { type: 'string', description: '可选：决定原因（写进审计并向团队播报，成员能看到）' },
                },
                required: ['askId', 'allow'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkApprovalDecideArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                if (emp.kind !== 'lead') {
                    return toolError('只有团队 Lead 可以代批授权请求。你是普通员工：卡住时请在团队聊天室 @ Lead 说明。')
                }
                const { askId, allow, reason } = parsed.value
                const item = await deps.approvals.get(askId)
                if (item === undefined) {
                    return toolError('该授权请求已失效（已超时或已处理）。用 team_pending_approvals 看当前还挂着哪些。')
                }
                // 归属闸门：只能批「我担任 Lead 的团队」里的请求（不是成员也算，只要我是该队 Lead）。
                const myLeadTeams = await myLeadTeamsOf(emp.id)
                const team = item.teamId === null ? undefined : myLeadTeams.find((t) => t.id === item.teamId)
                if (team === undefined) {
                    return toolError('这条授权请求不属于你担任 Lead 的团队，无权处理。')
                }
                const res = await deps.approvals.decide({
                    askId,
                    allow,
                    by: { kind: 'employee', employeeId: emp.id, employeeName: emp.name },
                })
                if (!res.ok) return toolError(res.error)
                const target = res.item
                const who = target.employeeName ?? '成员'
                const where = target.taskTitle === null ? '' : `（任务「${target.taskTitle}」）`
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: team.id,
                    action: 'approval/decide-tool',
                    target: askId,
                    detailJson: JSON.stringify({
                        allow,
                        reason: reason ?? null,
                        subjectEmployeeId: target.employeeId,
                        toolName: target.toolName,
                    }),
                })
                try {
                    await deps.chat.send({
                        teamId: team.id,
                        senderKind: 'employee',
                        senderId: emp.id,
                        senderName: emp.name,
                        content:
                            `${allow ? '已放行' : '已拒绝'}${who} 的 ${target.toolName} 操作${where}` +
                            `${reason === undefined ? '。' : `（原因：${reason}）。`}`,
                    })
                } catch {
                    /* 播报失败不影响决定 */
                }
                return (
                    `已${allow ? '允许' : '拒绝'}${who} 的 ${target.toolName} 操作${where}` +
                    `${reason === undefined ? '。' : `（原因：${reason}）`}。${allow ? '该成员会继续执行。' : '该成员会收到拒绝并调整做法。'}`
                )
            },
        },
    ]

    /**
     * 统一挂叫停闸门（写类工具）。包在 `createEmployeeCollabTools` 内、而不是 index.ts 装配处：
     * ① 闸门是业务规则，不是装配细节；② 测试可直接构造工具集验证「被叫停后写类被拒 /
     * 读类仍可用」，不必起 DSH。
     *
     * 失败口径：闸门自己查库出错 → **放行**（fail-open）。叫停是「别继续乱动」的增强项，
     * 不能因为它查不到会话就把员工的所有工具一并打死。
     */
    return defs.map((tool) => {
        const toolExec = tool.execute
        // 第一层：**所有**工具都记一条「工具调用」info（tool + 会话），异常兜底记 error 并回错误结果。
        const loggedTool: EmployeeCollabToolDefinition = {
            ...tool,
            execute: async (args: unknown, exec: CollabToolExec): Promise<unknown> => {
                const sessionId = collabSessionIdOf(exec.agent)
                log().info('员工协作工具调用', {
                    where: 'dasep-employee/employee-collab-tools#execute',
                    fields: { tool: tool.name, sessionId },
                })
                try {
                    return await toolExec(args, exec)
                } catch (err) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-collab-tools.ts', fn: `tool:${tool.name}` }, err, { tool: tool.name, sessionId })
                    return toolError(`工具执行异常：${err instanceof Error ? err.message : String(err)}`)
                }
            },
        }
        // 第二层：写类工具再挂叫停闸门（fail-open）。
        if (!WRITE_TOOL_SET.has(tool.name)) return loggedTool
        const inner = loggedTool.execute
        return {
            ...loggedTool,
            execute: async (args: unknown, exec: CollabToolExec): Promise<unknown> => {
                try {
                    const blocked = await interruptedBlock(exec)
                    if (blocked !== null) return toolError(blocked)
                } catch {
                    /* 查不到叫停状态 → 放行（fail-open，见上） */
                }
                return inner(args, exec)
            },
        }
    })
}

/** 「已等 3 分钟 / 1 小时 2 分」—— 授权请求的等待时长。 */
function waitedText(ms: number): string {
    const sec = Math.max(0, Math.floor(ms / 1000))
    if (sec < 60) return `${sec} 秒`
    const min = Math.floor(sec / 60)
    if (min < 60) return `${min} 分钟`
    const hour = Math.floor(min / 60)
    return `${hour} 小时 ${min % 60} 分`
}

/** 「MMDD」日期后缀（本地时区）。 */
function mmddOf(ts: number): string {
    const d = new Date(ts)
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${m}${day}`
}

/** 工具名常量 re-export（真源在 collab-contract.ts；此处仅为模块内对账）。 */
export const COLLAB_TOOL_NAMES: readonly string[] = [...EMPLOYEE_COLLAB_TOOL_IDS, ...EMPLOYEE_LEAD_TOOL_IDS]
