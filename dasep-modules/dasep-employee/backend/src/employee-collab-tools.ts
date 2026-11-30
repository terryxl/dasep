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
import type { EmployeeChatKind, EmployeeDetail, IEmployeeStore, ITeamStore, ITaskBoardStore, IChatMessageStore, IAuditStore, AuditEntry, TeamTask, IEmployeeRoutineStore } from './domain/index.ts'
import type { IEmployeeSessionStore } from './domain/index.ts'
import { EMPLOYEE_ROUTINE_MAX_PER_EMPLOYEE, checkRoutineManageArgs, type RoutineManageArgs } from './collab-contract.js'
import { validateFrequency } from '@dasep-ai/common'
import type { Frequency, Validity } from '@dasep-ai/common'
import {
    EMPLOYEE_COLLAB_TOOL_IDS,
    EMPLOYEE_LEAD_TOOL_IDS,
    checkApprovalDecideArgs,
    checkTaskAssignArgs,
    checkTaskCancelArgs,
    checkTaskDelegateArgs,
    checkTaskUpdateArgs,
    checkTaskCompleteArgs,
    checkDeliverableSnapshot,
    checkTaskAskArgs,
    checkTaskAnswerArgs,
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
import { announceSubmitted, notifyLeadCollect, unblockDependents, type TaskSettleDeps } from './employee-task-settle.ts'
import { answerAsk, askForHelp, type TaskAskDeps } from './employee-task-ask.ts'
// 汇总容器标记（2026-11-26）：一次派 ≥2 条时建父任务，任务板据此渲染「一个任务 + N 子任务」。
import { TASK_CONTAINER_STAGE } from './domain/task-container.ts'

/** 团队行（`ITeamStore.list()` 元素；Lead 工具复用）。 */
type TeamRow = Awaited<ReturnType<ITeamStore['list']>>[number]

/** 系统回执发件人（与 index.ts / employee-task-ask.ts 的 SYSTEM_SENDER_ID 同值）。 */
const DELIVERABLE_SYSTEM_SENDER_ID = 'user:00000000-0000-4000-8000-000000000000'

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

/**
 * 文本输出渲染（DSH 接受 {type:'text',text} 块）。
 *
 * ⚠️ 2026-11-27 修「value must be an object」：协作工具的 `execute` 绝大多数返回**字符串**
 * （`已汇报：…` / `已派发 5 个任务…`），只有 `toolError()` 返回对象。此前 schema 写死
 * `{type:'object'}`，DSH `pipeline.ts#createSuccessResult` 会用 `output.schema` 校验
 * **execute 的返回值**（不是 render 的输出），字符串一律命中 `json-schema.ts` 的
 * `"value" must be an object` → `contracts.ts#ToolOutputError` 包装成
 * `tool "X" returned invalid output` 回灌模型。工具其实执行成功了，模型却以为全挂了，
 * 于是反复重试 `task_assign`（一次请求建出两套汇总主任务）、用文件工具兜底、向人索要数据。
 *
 * 修法：`oneOf` 同时放行 string 与 object。vendor 的 schema 校验器明确支持 `oneOf`
 * （`json-schema.ts` 关键词子集 type/oneOf/… ；运行时 `matches === 1` 判据）。
 * `render` 本来就能处理两种值，所以模型看到的文本**完全不变**，也不动 vendor（只读）。
 * 注意：不能用 `type: ['string','object']` —— vendor 明确拒绝 type 数组。
 */
function textOutput(): EmployeeCollabToolDefinition['output'] {
    return {
        schema: {
            oneOf: [
                { type: 'string' },
                { type: 'object', additionalProperties: true },
            ],
        },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    }
}

/** 工具失败结果（不抛：结构化错误回灌模型，让它可纠正重试）。 */
function toolError(error: string): { ok: false; error: string } {
    return { ok: false, error }
}

/**
 * 2026-11-07 终态分离：completed / cancelled / dead_letter 都是「不再执行」的终态。
 * 之前全仓只判 `status === 'completed'`，叫停与死信会被当成「还能继续汇报/改派」的活。
 * 所有工具入口统一走这里，别再各写一份。
 */
function isTerminalTask(t: TeamTask): boolean {
    return t.status === 'completed' || t.status === 'cancelled' || t.status === 'dead_letter' || t.cancelledAt !== null
}

/** 终态的中文说法（错误文案里要说清是哪一种停法，别一律说「已完成」）。 */
function terminalLabel(t: TeamTask): string {
    if (t.status === 'cancelled' || t.cancelledAt !== null) return '已叫停'
    if (t.status === 'dead_letter') return '已转死信（需人工介入）'
    return '已完成'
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
    /**
     * 常驻职责 DAO（2026-11-27 routine_manage）：未装配时工具仍注册但返回明确错误，
     * 不静默假装成功（与 employee-rpc.ts 的 requireRoutineStore 同口径）。
     */
    routines?: IEmployeeRoutineStore
    /**
     * 2026-11-09：一句话建团队（可选装配）。preview 只出草案不写库，commit 内部再做一次
     * 服务端校验并在单事务里落库；工具层不知道 DB，也不自己校验，避免两套口径漂移。
     */
    teamProvision?: {
        /** 第二参 = 当前员工 id（2026-11-13：草案模型跟随该员工设置，管家同样适用）。 */
        preview(business: string, employeeId?: string): Promise<import('./domain/team-provision/contract.ts').TeamDraft>
        commit(draft: unknown): Promise<import('./domain/team-provision/contract.ts').TeamProvisionResult>
    }
}

/** 创建协作工具集（index.ts apply 时调用一次并逐个 register）。 */
export function createEmployeeCollabTools(deps: EmployeeCollabToolsDeps): EmployeeCollabToolDefinition[] {
    /**
     * 派活幂等窗口（2026-11-27）：同会话 + 完全相同 tasks 的 `task_assign` 在窗口内只生效一次。
     *
     * 起因：`textOutput()` 输出契约坏掉时，工具其实建了任务，模型却收到「输出非法」错误回执 →
     * 反复重试 `task_assign`，一次真人请求建出两套一模一样的汇总主任务 + 一堆重复子任务。
     * 契约已修，但这里是**第二道防线**：任何原因（模型重试 / 传输重投 / 会话回放）造成的
     * 同参数重复调用都不再重复落板。用进程内时间窗而非 DB `sourceKey` 永久幂等 —— 周期活
     * 本就该走 routine_manage，不该让「以后再派同样标题」被永久挡住。
     */
    const ASSIGN_DEDUP_WINDOW_MS = 5 * 60 * 1000
    const recentAssigns = new Map<string, { at: number; text: string }>()
    /**
     * 生成指纹 + 顺手清理过期条目（防内存缓涨）。
     * 2026-11-27：指纹只取「标题 + 负责人 + 目标」，不取 description —— 模型重试时
     * 同一批活的描述常会换个说法，连描述一起 hash 会让幂等形同虚设（实测过一次真人
     * 请求落两套父任务：父标题一字不差，5 个子任务描述全被改写）。
     */
    const assignFingerprint = (parts: { sid: string; teamId: string; goal: string; tasks: { title: string; assignee: string }[] }): string => {
        const now = Date.now()
        for (const [k, v] of recentAssigns) if (now - v.at >= ASSIGN_DEDUP_WINDOW_MS) recentAssigns.delete(k)
        return JSON.stringify({
            ...parts,
            tasks: parts.tasks.map((t) => `${t.title}|${t.assignee}`),
        })
    }
    /** 收尾动作的窄依赖（见 employee-task-settle.ts：RPC 的验收路径用的是同一个实现）。 */
    const settleDeps: TaskSettleDeps = {
        taskBoard: deps.taskBoard,
        chat: deps.chat,
        teams: deps.teams,
        employees: deps.employees,
        mailbox: deps.mailbox,
    }
    /** 求助/答复的窄依赖（见 employee-task-ask.ts：RPC 与 tick 用的是同一个实现）。 */
    const askDeps: TaskAskDeps = {
        taskBoard: deps.taskBoard,
        chat: deps.chat,
        teams: deps.teams,
        employees: deps.employees,
        mailbox: deps.mailbox,
        // 员工会话直投给真人答复用；工具侧（Lead 答复）走 mailbox，这里可以不给。
        ...(deps.sessions === undefined
            ? {}
            : { sendToTaskChat: (employeeId: string, taskId: string, text: string) => deps.sessions!.sendTaskChat(employeeId, taskId, text) }),
    }
    const auditLog = (entry: AuditEntry): void => {
        deps.audit.record(entry).catch((err) => {
            // 审计失败不阻断工具（附带责任），降级记 warn（排查「动作发生了但审计缺失」）。
            log().warn('审计落库失败（降级，不阻断工具）', {
                where: `${WHERE.file}#auditLog()`,
                fields: { action: entry.action, actorKind: entry.actorKind, employeeId: entry.employeeId, error: err instanceof Error ? err.message : String(err) },
            })
        })
    }
    const userId = deps.callerUserId ?? 'user:local'
    /** 运行时日志（工具调用）：每次 execute 落一条 info，便于还原「员工调了哪些工具」。 */
    const log = () => getDefaultLogger('dasep-employee.collab-tools')
    /** 日志定位常量（与 logCatch 同口径，避免散落字符串）。 */
    const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-collab-tools.ts' }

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
     * 会话维度反查（任务↔会话隔离，2026-11-04）：exec → 来源会话的种类/键/归属员工。
     * `task_assign` 用它给新建任务盖 `origin` 章——之后这个任务的播报、列表归属
     * 都以「它从哪个会话派出来的」为准，不再一律落团队群。
     */
    async function sessionDimOf(exec: CollabToolExec): Promise<{ chatKind: EmployeeChatKind; sessionKey: string; employeeId: string } | null> {
        const sessionId = collabSessionIdOf(exec.agent)
        if (sessionId === '') return null
        const sess = await deps.sessionStore.getBySession(sessionId)
        if (sess === undefined) return null
        return { chatKind: sess.chatKind, sessionKey: sess.sessionKey ?? '', employeeId: sess.employeeId }
    }

    /** 会话维度 → 任务来源绑定（见 TeamTask.originKind）。识别不了的维度返回 null（无来源）。 */
    function originOf(dim: { chatKind: EmployeeChatKind; sessionKey: string; employeeId: string }): { originKind: 'chat' | 'team' | 'task'; originKey: string } | null {
        switch (dim.chatKind) {
            case 'team':
                return dim.sessionKey !== '' ? { originKind: 'team', originKey: dim.sessionKey } : null
            case 'chat':
            case 'test':
                // 单聊/试聊没有子键，来源键 = 归属员工（单聊任务列表按它过滤）。
                return { originKind: 'chat', originKey: dim.employeeId }
            case 'task':
                return dim.sessionKey !== '' ? { originKind: 'task', originKey: dim.sessionKey } : null
            default:
                return null
        }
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
        'task_update',
        'task_cancel',
        'task_ask',
        'task_answer',
        'team_form',
        'approval_decide',
        'task_delegate',
        'routine_manage',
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
      // 任务↔会话隔离（2026-11-04）：单聊/任务会话里派的活**不进群**——完成播报落群 =
      // 「单聊的任务跑到群里」。这类任务的进度走来源单聊的任务列表与任务板，群里保持安静。
      if (completed.originKind === 'team' || completed.originKind === null) {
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
        } catch (err) {
          // 播报失败不影响完成落库，但降级记 warn（排查「任务完成但群里没看到播报」）。
          log().warn('任务完成播报失败（降级，不影响完成落库）', {
              where: `${WHERE.file}#announceAndUnblock()`,
              fields: { taskId: completed.id, completerId: completer.id, error: err instanceof Error ? err.message : String(err) },
          })
        }
      }
      // ② 自动解锁后继串行任务（实现在 employee-task-settle.ts：验收通过走的是同一段，
      //    两条路各写一份迟早会走岔）
      await unblockDependents(settleDeps, completed, completer.id)
      // ③ L1（2026-11-09）：结算后叫醒管家收口。此前群里的「@Lead」只是文本，管家不会被唤醒 ——
      //    「收集结果、输出总结」这半段职责没有触发点。批次（lead-intent:<id>:<n>）全结束后才叫一次。
      await notifyLeadCollect(settleDeps, completed, 'complete-tool')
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
        // 叫停时刻（2026-11-07 起 status 直接是 cancelled；本列记时刻 + 兼容旧数据）。
        cancelledAt: t.cancelledAt,
        // 最近真实活动时刻（员工回话 / 进度 / 交付都刷；SLA 盯它）。
        activityAt: t.activityAt,
        // 交付验收：员工要能看见「上次被打回的原因」，否则只知道失败了不知道改哪。
        reviewState: t.reviewState,
        reviewNote: t.reviewNote,
        // 交付小结（2026-11-09）：独立列，员工可确认「我上一次交的是什么」。
        resultSummary: t.resultSummary,
        submittedAt: t.submittedAt,
        // 求助等待：自己要能看见「还挂着等答复」，否则会重复 task_ask 或误以为卡住没人管。
        askState: t.askState,
        askQuestion: t.askState === 'waiting' ? t.askQuestion : null,
        askedTo: t.askState === 'waiting' ? t.askedTo : null,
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
                if (task.dispatchState === 'proposed') return toolError(`任务「${task.title}」还在等真人确认派发，尚未开工，无需汇报。`)
                if (isTerminalTask(task)) return toolError(`任务「${task.title}」${terminalLabel(task)}，无需再汇报。`)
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
                    detailJson: JSON.stringify({ taskId: updated.id, title: updated.title, stage: stage ?? null, failed: error ?? null, chars: note.length }),
                })
                const failedHint = error !== undefined ? '（已记录失败归因，Lead/真人会看到）' : ''
                // 等待答复中照记进度（人确实在动），但要提醒他「汇报 ≠ 答复已到」，
                // 否则他会以为 Lead 已经答了、继续按自己的猜测做下去。
                const askHint =
                    task.askState === 'waiting'
                        ? '（注意：这条任务仍在等待答复，SLA 保持暂停。若你已不等答案、自行定下方向继续做，直接在 task_complete 交付即可解除挂起。）'
                        : ''
                return `已汇报：${updated.title} — ${note}${failedHint}${askHint}`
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
                if (task.dispatchState === 'proposed') return toolError(`任务「${task.title}」还在等真人确认派发，尚未开工，不能交付。`)
                if (isTerminalTask(task)) return `任务「${task.title}」此前${terminalLabel(task)}，无需重复交付。`
                if (task.reviewState === 'submitted') {
                    return `任务「${task.title}」已交付，正在等待真人验收；验收通过后会自动结算，无需重复提交。`
                }
                // 2026-11-07 交付物快照断言：必须在写 stage='done' 检查点**之前**读当前
                // 快照，否则刚写下的检查点会自己给自己作证（等于没校验）。
                const verifyMode = getEmployeeModuleSettings().task.deliverableCheck
                if (verifyMode !== 'off') {
                    const verdict = checkDeliverableSnapshot({
                        checkpoint: task.checkpoint,
                        reviewState: task.reviewState,
                        retryCount: task.retryCount,
                        summary,
                    })
                    auditLog({
                        actorKind: 'employee',
                        employeeId: emp.id,
                        userId,
                        teamId: task.teamId,
                        action: 'task/deliverable-check',
                        target: taskId,
                        detailJson: JSON.stringify({
                            mode: verifyMode,
                            ok: verdict.ok,
                            violations: verdict.violations,
                            hints: verdict.hints,
                            chars: summary.length,
                        }),
                    })
                    if (!verdict.ok) {
                        log().warn('任务交付物快照校验未通过', {
                            where: `${WHERE.file}#task_complete.deliverable`,
                            fields: { taskId, employeeId: emp.id, mode: verifyMode, violations: verdict.violations },
                        })
                        if (verifyMode === 'strict') {
                            // 校验失败也必须以回复形式在群里可见（本模块既有口径），不能只落日志。
                            await deps.chat.send({
                                teamId: task.teamId,
                                senderKind: 'human',
                                senderId: DELIVERABLE_SYSTEM_SENDER_ID,
                                senderName: '任务看板',
                                content: `⚠️ 任务「${task.title}」的交付被拦下：${verdict.violations.join('；')}。请先汇报实际进展、并在完成小结里写清产出物/结论/交付位置后重新交付。`,
                            })
                            return toolError(
                                `交付未通过校验：${verdict.violations.join('；')}。请先调用 task_report 汇报实际进展，再在 summary 里写清产出物/结论/交付位置，然后重试 task_complete。`,
                            )
                        }
                        // soft（默认）：只留审计 + 日志，不打断交付流程。
                    }
                }
                const at = Date.now()
                // 先落小结作检查点（两种模式都要：打回后员工得知道自己上次交的是什么）。
                await deps.taskBoard.progress(taskId, task.revision, { checkpoint: { note: summary, stage: 'done', at } })
                const fresh = await deps.taskBoard.get(taskId)
                // 验收开（默认）→ **只交付，不结算**：什么时候算完由人点头决定。
                // 关掉验收 → 完全回到旧行为（打勾即完成），旧用户不会有任何感知差异。
                const reviewOn = getEmployeeModuleSettings().task.reviewMode === 'on'
                const done = reviewOn
                    ? await deps.taskBoard.submit(taskId, (fresh ?? task).revision, summary)
                    : await deps.taskBoard.complete(taskId, (fresh ?? task).revision, summary)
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
                    // 交付即出口：submit 的 SQL 已经清掉等待态，这里如实告诉员工，
                    // 否则他会以为「问出去的问题还在等」，下一轮又去等一个不会来的答复。
                    const askNote = task.askState === 'waiting' ? '（此前挂起的求助已随交付撤销）' : ''
                    return `任务「${done.title}」已交付，等待真人验收；验收通过才结算并解锁后继任务，被打回会带原因通知你返工。${askNote}`
                }
                // 完成钩子：团队聊天室播报结果并 @ Lead；自动解锁依赖本任务的后继串行任务。
                await announceAndUnblock(done, summary, emp)
                const askNote = task.askState === 'waiting' ? '（此前挂起的求助已随交付撤销）' : ''
                return `任务「${done.title}」已完成并记录小结。${askNote}`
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
                        // 待派发（还没被真人确认）的不给员工看：他既不能开工也不该回报，
                        // 列出来只会让他对着一条动不了的任务反复试 task_report。
                        if (task.dispatchState === 'proposed') continue
                        if (task.ownerId === emp.id && !isTerminalTask(task)) mine.push({ ...taskWire(task), teamName: t.name })
                    }
                }
                if (mine.length === 0) return '你名下暂无未完成任务。'
                return JSON.stringify({ count: mine.length, tasks: mine }, null, 0)
            },
        },
        {
            name: 'task_ask',
            description:
                '【协作必需】手上的任务卡住了（缺信息、方案拿不准、要动别人的东西、边界不清）→ 用这个提问，别硬猜。' +
                '任务会立即**挂起**：SLA 暂停计时，不会因为你「没进展」被催办或超时回收；问题直接投给团队 Lead。' +
                'Lead 或真人答复后任务自动恢复，答复会出现在你的会话里。' +
                '不要用 teammate_message 代替它来求助 —— 那条只发消息，任务仍在计时，你会一边等人一边被催。',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '你名下的任务 id（不确定用 task_list_mine 查）' },
                    question: { type: 'string', description: '卡在哪 + 需要对方决定什么（写具体，越具体越快有答案）' },
                },
                required: ['taskId', 'question'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const blocked = await interruptedBlock(exec)
                if (blocked !== null) return toolError(blocked)
                const parsed = checkTaskAskArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { taskId, question } = parsed.value
                const task = await deps.taskBoard.get(taskId)
                if (task === undefined) return toolError(`任务不存在：${taskId}`)
                if (task.ownerId !== emp.id) return toolError(`任务「${task.title}」不属于你（负责人见任务板），只有负责人能发起求助。`)
                // 待验收时说「我卡住了」是最常见的一种误用：活已经交了，该等的是验收结果，
                // 这时候挂起只会让「等人点头」和「等人答复」两种等待叠在一起。
                if (task.reviewState === 'submitted') {
                    return toolError(`任务「${task.title}」已交付待验收，不需要求助。等验收结果；要做改动等验收打回后再继续。`)
                }
                if (task.status !== 'in_progress') {
                    return toolError(`任务「${task.title}」当前不是执行中（${task.status === 'pending' ? '还没开工' : '已结算'}），无需求助。`)
                }
                const result = await askForHelp(askDeps, task, question, { id: emp.id, name: emp.name })
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: task.teamId,
                    action: 'task/ask',
                    target: task.title,
                    detailJson: JSON.stringify({ taskId: task.id, askedTo: result.askedTo, delivered: result.delivered }),
                })
                if (result.askedTo === 'lead') {
                    const who = result.leadName ?? 'Lead'
                    return (
                        `已挂起任务「${task.title}」，问题投给 ${who}${result.delivered ? '' : '（对方暂不可达，消息在队列里会自动重投）'}。\n` +
                        '等答复期间**不要再硬做**（做错要返工），也不要用 task_report 假装有进展。答复到了会出现在你的会话里，任务随之恢复计时。'
                    )
                }
                return (
                    `已挂起任务「${task.title}」，问题已发到团队聊天室，等真人给方向。\n` +
                    '等答复期间先别继续做（会白做）。若一直没人回应，超时后系统会恢复任务并让你自行判断推进。'
                )
            },
        },
        {
            name: 'teammate_message',
            description:
                '【协作必需】给同队的数字员工同事发消息（需要配合、交接、请教时用）。' +
                '协作内容会同步到团队群里并在群里唤醒对方，对方回复也进群，不在私聊里。',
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
                // 2026-11-27 用户口径「员工在群里 → 协作都在群里」：与群提示词同源，
                // 按**当前会话维度**动态解析团队，多群不串群。此前 teammate_message 一律走
                // 单聊主线 → 协作消息 + 对方整轮思考/回复全落在某个员工的私聊面板，群里看不到。
                let teamId: string | undefined
                const dim = await sessionDimOf(exec)
                if (dim !== null) {
                    if (dim.chatKind === 'team' && dim.sessionKey !== '') {
                        teamId = dim.sessionKey
                    } else if (dim.chatKind === 'task' && dim.sessionKey !== '') {
                        // task 会话子键是 taskId —— 反查任务所属团队，别拿目录名当团队 id。
                        try {
                            const owner = await deps.taskBoard.get(dim.sessionKey)
                            if (owner !== undefined) teamId = owner.teamId
                        } catch {
                            /* 非 UUID / 任务已删：落到下面的共同团队兜底 */
                        }
                    }
                }
                if (teamId === undefined) {
                    // 单聊/试聊会话没有群上下文：取双方**唯一**共同团队；多个则不猜（交回单聊）。
                    const [mine, theirs] = [await teamsOf(emp.id), await teamsOf(to.id)]
                    const common = mine.filter((m) => theirs.some((x) => x.id === m.id))
                    if (common.length === 1) teamId = common[0]!.id
                }
                const result = await deps.mailbox.send(emp.id, to.id, content, teamId)
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    action: 'mailbox/send-tool',
                    target: to.name,
                    detailJson: JSON.stringify({ delivered: result.delivered, chars: content.length, teamId: teamId ?? null }),
                })
                return result.delivered
                    ? `消息已送达「${to.name}」。`
                    : `消息已保存，将自动重投给「${to.name}」（对方暂不可达）。`
            },
        },
        {
            name: 'task_delegate',
            description:
                '【协作必需】把你自己手上的任务转给同事，或请同事协办。' +
                'forward=转派：该任务负责人换成对方；assist=协办：另建一条协办子任务给对方，原任务仍归你。' +
                '只能转/协办你本人名下的任务；对方必须已是本团队成员。',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '你名下的任务 id（task_list_mine 可查）' },
                    toName: { type: 'string', description: '接手同事的员工名（与花名册一致）' },
                    mode: { type: 'string', enum: ['forward', 'assist'], description: 'forward=转派负责人；assist=协办子任务（默认）' },
                    note: { type: 'string', description: '可选：交接 / 协办说明，写清要对方做什么、参考什么' },
                },
                required: ['taskId', 'toName'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTaskDelegateArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { taskId, toName, mode, note } = parsed.value

                let task: TeamTask | undefined
                try {
                    task = await deps.taskBoard.get(taskId)
                } catch (err) {
                    log().warn('task_delegate 任务 id 非法', {
                        where: `${WHERE.file}#tool:task_delegate()`,
                        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
                    })
                    return toolError(`任务 id 非法：${taskId}。用 task_list_mine 查准确 id。`)
                }
                if (task === undefined) return toolError(`任务不存在：${taskId}。`)
                if (task.ownerId !== emp.id) {
                    return toolError(`任务「${task.title}」不是你名下的任务，只能转派/协办自己负责的任务。`)
                }
                if (isTerminalTask(task)) {
                    return toolError(`任务「${task.title}」已是终态（${terminalLabel(task)}），不能再转派或协办。`)
                }
                const target = await resolveTeammate(toName)
                if (target === undefined) return toolError(`找不到名为「${toName}」的在职员工。用花名册上的准确员工名重试。`)
                if (target.id === emp.id) return toolError('不能把任务转派给自己。')

                const myTeams = await teamsOf(emp.id)
                const team = myTeams.find((t) => t.id === task.teamId)
                if (team === undefined) return toolError(`任务「${task.title}」不在你所属的团队里，无权转派。`)
                const isMember = team.members.some((m) => m.memberType === 'employee' && m.employeeId === target.id)
                if (!isMember) {
                    return toolError(`「${target.name}」不在本团队。请先让 Lead 把他拉进团队，再转派/协办。`)
                }

                const dispatch = async (targetId: string, taskRef: { id: string; title: string }): Promise<boolean> => {
                    try {
                        await deps.mailbox.dispatchTask(targetId, emp.id, { id: taskRef.id, title: taskRef.title, teamId: team.id })
                        return true
                    } catch (err) {
                        log().warn('task_delegate 派工投喂失败（降级，对方可能没收到）', {
                            where: `${WHERE.file}#tool:task_delegate()`,
                            fields: { taskId: taskRef.id, target: target.name, error: err instanceof Error ? err.message : String(err) },
                        })
                        return false
                    }
                }

                let resultText: string
                if (mode === 'forward') {
                    const updated = await deps.taskBoard.update(task.id, task.revision, {
                        ownerId: target.id,
                        delegateKind: 'forward',
                        delegatedFromOwnerId: emp.id,
                    })
                    // 待开工任务：认领给新负责人；已开工的只换负责人，不重复认领。
                    if (updated.status === 'pending') {
                        try {
                            await deps.taskBoard.claim(updated.id, updated.revision, target.id)
                        } catch {
                            // 认领失败不阻断换派：任务已改挂新负责人，投喂仍照常。
                        }
                    }
                    await dispatch(target.id, updated)
                    resultText = `任务「${updated.title}」已转派给 ${target.name}。`
                } else {
                    const created = await deps.taskBoard.create({
                        teamId: team.id,
                        title: `协办：${task.title}`,
                        description: note ?? undefined,
                        ownerId: target.id,
                        originKind: task.originKind ?? undefined,
                        originKey: task.originKey ?? undefined,
                        delegateKind: 'assist',
                        parentTaskId: task.id,
                        delegatedFromOwnerId: emp.id,
                    })
                    try {
                        await deps.taskBoard.claim(created.id, created.revision, target.id)
                    } catch {
                        // 同上：认领失败不阻断协办建单。
                    }
                    await dispatch(target.id, created)
                    resultText = `已请 ${target.name} 协办任务「${task.title}」（协办任务 ${created.id}）。`
                }

                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: team.id,
                    action: 'task/delegate-tool',
                    target: target.name,
                    detailJson: JSON.stringify({ taskId, mode, to: target.name, note: note ?? null }),
                })

                // 群播报（与 task_assign 同口径：仅群聊来源进群，单聊/任务会话不往群里发）。
                const dim = await sessionDimOf(exec)
                if (dim !== null && dim.chatKind === 'team') {
                    try {
                        await deps.chat.send({
                            teamId: team.id,
                            senderKind: 'employee',
                            senderId: emp.id,
                            senderName: emp.name,
                            content: resultText,
                        })
                    } catch (err) {
                        log().warn('task_delegate 群播报失败（降级）', {
                            where: `${WHERE.file}#tool:task_delegate()`,
                            fields: { teamId: team.id, error: err instanceof Error ? err.message : String(err) },
                        })
                    }
                }
                return resultText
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
        /* ── 一句话建团队（2026-11-09）：先出草案给人过目，确认后才写库 ──────────────
         * 与内置技能 dasep-employee-team-builder 配套：技能正文是说明书，这两个工具才是执行体。
         * 不直接调 RPC、不循环 upsert —— commit 走 team-provision-store 的单事务。
         * ---------------------------------------------------------------------- */
        {
            name: 'team_provision_preview',
            description:
                '【仅团队管家 Lead】根据用户的一句业务描述，生成数字员工团队草案：团队名、岗位清单、' +
                '每个员工的人设 / 技能 / 能力白名单 / 权限档。只生成草案，**不会创建任何员工或团队**。' +
                '把草案复述给真人并等待明确确认；确认后才能调用 team_provision_commit。',
            parameters: {
                type: 'object',
                properties: {
                    business: { type: 'string', description: '用户的业务自述原文（行业、日常环节、想自动化的事）' },
                },
                required: ['business'],
                additionalProperties: false,
            },
            output: textOutput(),
            // 草案生成最坏 = 两轮模型调用（首轮不合格会带反馈重试并放大预算），
            // 30s 会在重试前把工具掐断；与 commit 同量级留足余量。
            timeoutMs: 70_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                if (emp.kind !== 'lead') return toolError('只有团队管家（Lead）可以创建团队。')
                if (deps.teamProvision === undefined) return toolError('团队构建能力未装配，请在桌面客户端的管家聊天窗口操作。')
                const args = (rawArgs ?? {}) as Record<string, unknown>
                const business = typeof args.business === 'string' ? args.business.trim() : ''
                if (business === '') return toolError('参数 business 必须为非空字符串：请给出业务描述。')
                try {
                    // 带当前 Lead 员工 id：草案生成按管家自己的模型跑，没设置才用主模型。
                    const draft = await deps.teamProvision.preview(business, emp.id)
                    auditLog({
                        actorKind: 'employee', employeeId: emp.id, userId,
                        action: 'team-provision/preview', target: draft.teamName,
                        detailJson: JSON.stringify({ employees: draft.employees.length }),
                    })
                    const roster = draft.employees.map((e) => `${e.name}（${e.role}）`).join('、')
                    return [
                        `【团队草案 · 尚未创建】「${draft.teamName}」，共 ${draft.employees.length} 人：${roster}。`,
                        '内置管家会自动进群并担任协调者。请把这份方案复述给真人并等待明确确认，',
                        '确认后再调用 team_provision_commit 提交下面的草案原文。',
                        `草案 JSON：${JSON.stringify(draft)}`,
                    ].join('\n')
                } catch (err) {
                    return toolError(`生成团队草案失败：${err instanceof Error ? err.message : String(err)}`)
                }
            },
        },
        {
            name: 'team_provision_commit',
            description:
                '【仅团队管家 Lead】提交已由真人确认过的团队草案，一次性创建员工、绑定技能与能力白名单、' +
                '创建团队群并把员工与内置管家拉进群。**调用前必须已用 team_provision_preview 出过草案并得到真人明确确认。**',
            parameters: {
                type: 'object',
                properties: {
                    draft: { type: 'object', description: 'preview 返回的 TeamDraft 原文（可含真人要求的小修改）', additionalProperties: true },
                },
                required: ['draft'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 60_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                if (emp.kind !== 'lead') return toolError('只有团队管家（Lead）可以创建团队。')
                if (deps.teamProvision === undefined) return toolError('团队构建能力未装配，请在桌面客户端的管家聊天窗口操作。')
                const args = (rawArgs ?? {}) as Record<string, unknown>
                const draft = args.draft
                if (draft === null || typeof draft !== 'object' || Array.isArray(draft)) {
                    return toolError('参数 draft 必须是 preview 返回的 TeamDraft 对象。')
                }
                try {
                    const result = await deps.teamProvision.commit(draft)
                    auditLog({
                        actorKind: 'employee', employeeId: emp.id, userId,
                        action: 'team-provision/commit', target: result.teamName,
                        teamId: result.teamId,
                        detailJson: JSON.stringify({ teamId: result.teamId, employees: result.employees.length, memberCount: result.memberCount }),
                    })
                    return [
                        `团队「${result.teamName}」已创建（id=${result.teamId}），共 ${result.memberCount} 名成员（含内置管家，担任协调者）。`,
                        `员工：${result.employees.map((e) => `${e.name}[技能 ${e.skills.length} / 能力 ${e.capabilities.length}]`).join('、')}。`,
                        '群聊会话与 TEAM.md 会在首次群聊时自动生成。',
                    ].join('\n')
                } catch (err) {
                    return toolError(`创建团队失败：${err instanceof Error ? err.message : String(err)}`)
                }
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
                '派发是否立即落地取决于「派发确认」设置：默认关闭，派发即落地（任务进任务板并置「进行中」，被指派员工立刻收到派工消息）；' +
                '开启时任务先进「待派发」，真人在任务板点头后才认领并叫醒员工。' +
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
                    // 2026-11-26 用户口径：一次派 ≥2 条时，任务板里是一条父任务 + N 个子任务。
                    // goal 就是那条父任务的标题（真人那句话要达成什么），不填则回落「首条标题 等 N 项」。
                    goal: { type: 'string', description: '可选（派 2 条以上建议填）：本批任务合起来要达成的目标，会成为任务板上的父任务标题' },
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
                // 派活幂等（2026-11-27）：同会话 + 完全相同 tasks 在窗口内只落板一次。
                // 命中即返回首次结果（含各 taskId / 父任务 id）——模型据此判定「已派发」，不再重试。
                const sid = collabSessionIdOf(exec.agent)
                const fp = assignFingerprint({
                    sid,
                    teamId: team.id,
                    goal: parsed.value.goal ?? '',
                    tasks: parsed.value.tasks,
                })
                const cached = recentAssigns.get(fp)
                if (cached !== undefined && Date.now() - cached.at < ASSIGN_DEDUP_WINDOW_MS) {
                    log().info('task_assign 幂等命中：同会话同参数重复调用，直接返回首次结果（不重复建任务）', {
                        where: `${WHERE.file}#tool:task_assign()`,
                        fields: { teamId: team.id, taskCount: parsed.value.tasks.length, withinMs: Date.now() - cached.at },
                    })
                    return cached.text
                }
                // 任务↔会话隔离（2026-11-04）：按发起会话盖来源章。单聊/试聊里派的任务
                // 不进任何群（播报跳过），任务列表只在来源单聊出现；群里派的照旧进群。
                const dim = await sessionDimOf(exec)
                const origin = dim !== null ? originOf(dim) : null
                const fromTeamChat = origin?.originKind === 'team'
                // DB 近因兜底（2026-11-27）：进程内 recentAssigns 在 DSH 重启后清空，
                // 且模型把子任务描述改写后连放宽后的指纹也可能漏。以「同团队 + 同来源会话 +
                // 同批标题 + 5 分钟」查任务板，确认已经落过一套就原地返回，绝不重建第二套。
                // 只查未完结的根任务：用户真要重派同一批活，可先关掉旧的再派（或用 routine）。
                const batchTitle = parsed.value.goal ?? `${parsed.value.tasks[0]!.title} 等 ${parsed.value.tasks.length} 项`
                const dupRoot = (await deps.taskBoard.listByTeams([team.id])).find(
                    (t) =>
                        t.parentTaskId === null &&
                        t.status !== 'completed' &&
                        t.status !== 'cancelled' &&
                        t.status !== 'dead_letter' &&
                        t.title === batchTitle &&
                        Date.now() - t.createdAt < ASSIGN_DEDUP_WINDOW_MS &&
                        t.originKind === (origin?.originKind ?? null) &&
                        t.originKey === (origin?.originKey ?? null),
                )
                if (dupRoot !== undefined) {
                    const dupText = `这批任务已经在任务板上了（父任务「${dupRoot.title}」，taskId ${dupRoot.id}），没有重复创建。要推进请直接查看任务板，不要重新派发。`
                    log().info('task_assign 幂等命中（DB 近因）：同会话同批标题 5 分钟内已有父任务，跳过重建', {
                        where: `${WHERE.file}#tool:task_assign()`,
                        fields: { teamId: team.id, taskCount: parsed.value.tasks.length, existingRootId: dupRoot.id, ageMs: Date.now() - dupRoot.createdAt },
                    })
                    return dupText
                }
                // 成员缓存：同一批里重复派给同一个人时不再重复 addMember。
                const memberIds = new Set<string>(
                    team.members.filter((m) => m.memberType === 'employee' && m.employeeId !== null).map((m) => m.employeeId as string),
                )
                const done: { id: string; title: string; assignee: string; notified: boolean | 'deferred' | 'awaiting-approval' }[] = []
                const failures: { assignee: string; title: string; reason: string }[] = []
                const pulled: string[] = []
                // 派发确认闸（2026-11-01，2026-11-09 默认改关）：整批统一口径 —— 播报与返回文案都要据此改口，
                // 否则 Lead 会以为「已派发」而员工根本没收到（最容易出的一类假象）。
                const reviewGate = getEmployeeModuleSettings().assign.assignReviewEnabled
                // 汇总容器（2026-11-26 用户口径）：一次派 ≥2 条 → 先建一条父任务，子任务挂 parentTaskId。
                // 任务板据此把「一句话派 5 件事」渲染成**一个任务 + 展开看 5 个子任务**，
                // 而不是 5 条互不相干的平级行（那个样子像「真人提了 5 个需求」）。
                // 单条派发不建：它自己就是一个任务，再套一层壳只是多一层噪音。
                // 建失败不连累派活：容器只是展示分组，退化成旧行为（平级）也比派不出去强。
                let containerTask: TeamTask | undefined
                if (parsed.value.tasks.length >= 2) {
                    const firstItem = parsed.value.tasks[0]!
                    const containerTitle =
                        parsed.value.goal ?? `${firstItem.title} 等 ${parsed.value.tasks.length} 项`
                    try {
                        const created = await deps.taskBoard.create({
                            teamId: team.id,
                            title: containerTitle,
                            description: `本次一共派发 ${parsed.value.tasks.length} 项任务，本行是它们的汇总。子任务全部结束后自动收口，不用手工关。`,
                            ownerId: emp.id,
                            ...(origin ?? {}),
                        })
                        // 立刻认领成 in_progress：容器本身不开工，但留在 pending 会被「待开工老化」
                        // 当成「派下去了没人接」→ 重新认领并投喂给 Lead，凭空多一条假派工。
                        const claimedContainer = await deps.taskBoard.claim(created.id, created.revision, emp.id)
                        // stage='container' 是容器的唯一标识：SLA 巡检据此跳过 ——
                        // 容器没有可交付物，催它只会给 Lead 刷无意义噪音。
                        containerTask = await deps.taskBoard.progress(claimedContainer.id, claimedContainer.revision, {
                            checkpoint: {
                                note: `汇总任务：子任务全部结束后自动收口（共 ${parsed.value.tasks.length} 项）`,
                                stage: TASK_CONTAINER_STAGE,
                                at: Date.now(),
                            },
                        })
                    } catch (err) {
                        containerTask = undefined
                        log().warn('task_assign 汇总容器创建失败（降级为平级任务，不影响派活）', {
                            where: `${WHERE.file}#tool:task_assign()`,
                            fields: { teamId: team.id, taskCount: parsed.value.tasks.length, error: err instanceof Error ? err.message : String(err) },
                        })
                    }
                }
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
                        } catch (err) {
                            // get() 对非 UUID 直接抛：属预期内的参数校验失败，记 warn 后按本条失败处理。
                            log().warn('task_assign 前置任务 id 非法（参数校验失败）', {
                                where: `${WHERE.file}#tool:task_assign()`,
                                fields: { after: item.after, assignee: assignee.name, error: err instanceof Error ? err.message : String(err) },
                            })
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
                        // 派发确认闸（2026-11-01，2026-11-09 默认改关）：打开时 Lead 拆出来的任务先停在「待派发」，
                        // 真人点头后才认领并投喂。**建单时就把 ownerId 写上** —— 草案要能说清
                        // 「这活打算给谁」，批准的人才有依据；只是暂时不许他去认领（claim 有守卫）。
                        const task = await deps.taskBoard.create({
                            teamId: team.id,
                            title: item.title,
                            description: item.description ?? undefined,
                            ownerId: assignee.id,
                            ...(blockedBy === undefined ? {} : { blockedBy }),
                            ...(reviewGate ? { dispatchState: 'proposed' as const } : {}),
                            // 挂到汇总容器下（2026-11-26）：任务板按 parentTaskId 分组、父行可展开。
                            ...(containerTask === undefined ? {} : { parentTaskId: containerTask.id }),
                            ...(origin ?? {}),
                        })
                        // 串行依赖（after → blockedBy）任务：暂不认领/投喂，等前置完成由「完成钩子」自动解锁并投喂，
                        // 否则串行任务会同时开工，blockedBy 退化成装饰。非阻塞任务：立即认领并投喂给负责人。
                        // 派发确认开着时三件事都不做（不认领 / 不投喂 / 不标记串行）—— 先等人。
                        let claimed = task
                        let notified: boolean | 'deferred' | 'awaiting-approval' = true
                        if (reviewGate) {
                            notified = 'awaiting-approval'
                        } else if (blockedBy === undefined) {
                            claimed = task.status === 'pending' ? await deps.taskBoard.claim(task.id, task.revision, assignee.id) : task
                            try {
                                await deps.mailbox.dispatchTask(assignee.id, emp.id, { id: claimed.id, title: claimed.title, teamId: team.id })
                            } catch (err) {
                                // 任务会话投喂失败：降级为未通知（员工可能没收到派工），记 warn。
                                log().warn('task_assign 派工投喂失败（降级，员工可能未收到）', {
                                    where: `${WHERE.file}#tool:task_assign()`,
                                    fields: { taskId: task.id, assignee: assignee.name, error: err instanceof Error ? err.message : String(err) },
                                })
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
                            detailJson: JSON.stringify({ taskId: claimed.id, title: claimed.title, assignee: assignee.name, after: item.after ?? null, notified }),
                        })
                        done.push({ id: claimed.id, title: claimed.title, assignee: assignee.name, notified })
                    } catch (err) {
                        // 建单/拉人/认领等环节抛出的非预期异常：记 logCatch（error+stack）后按本条失败处理。
                        logCatch(log(), { ...WHERE, fn: 'tool:task_assign' }, err, { assignee: assignee.name, title: item.title })
                        failures.push({ assignee: assignee.name, title: item.title, reason: err instanceof Error ? err.message : String(err) })
                    }
                }
                let chatNote = ''
                if (done.length > 0) {
                    const lines = done.map((t) => `「${t.title}」→ ${t.assignee}`).join('；')
                    const pulledText = pulled.length > 0 ? `（已把 ${pulled.join('、')} 拉进团队）` : ''
                    // 播报口径必须跟着闸走：确认开着就说「已提出待确认」，说了「已派发」而员工没收到，
                    // 是最容易出来的一种假象（Lead 以为在跑，人以为在等）。
                    const content = reviewGate
                        ? `已提出 ${done.length} 个任务待确认：${lines}${pulledText}。真人确认派发后才会开工，请等确认。`
                        : `已派发 ${done.length} 个任务：${lines}${pulledText}。请各自用 task_report 回报进展。`
                    // 任务↔会话隔离（2026-11-04）：单聊/试聊/任务会话里派的活**不进团队群**——
                    // 派发播报落群 = 「单聊的任务跑到群里」。这些会话里 Lead 的回复本身就带着
                    // 派发结果（上面 content 也会回进工具结果），任务列表走来源单聊过滤。
                    if (fromTeamChat) {
                        try {
                            await deps.chat.send({
                                teamId: team.id,
                                senderKind: 'employee',
                                senderId: emp.id,
                                senderName: emp.name,
                                content,
                                // 本条播报就是「这次拆了哪几条」的锚点：群聊窗口据此渲染本次任务卡片
                                taskIds: done.map((t) => t.id),
                            })
                        } catch (err) {
                            // 派发播报失败：降级（任务已落库），记 warn 便于排查「群里没看到派发」。
                            log().warn('task_assign 团队聊天室播报失败（降级）', {
                                where: `${WHERE.file}#tool:task_assign()`,
                                fields: { teamId: team.id, taskCount: done.length, error: err instanceof Error ? err.message : String(err) },
                            })
                            chatNote = `（聊天室播报失败：${err instanceof Error ? err.message : String(err)}）`
                        }
                    } else {
                        log().info('task_assign 跳过团队群播报（非群聊来源，任务只归属来源会话）', {
                            where: `${WHERE.file}#tool:task_assign()`,
                            fields: { teamId: team.id, taskCount: done.length, originKind: origin?.originKind ?? null },
                        })
                    }
                }
                // 一条子任务都没建成功 → 容器变孤儿行（展开后空列表）。直接叫停，别在任务板留空壳。
                if (containerTask !== undefined && done.length === 0) {
                    const containerId = containerTask.id
                    try {
                        await deps.taskBoard.cancel(containerTask.id, containerTask.revision, '本次派发全部失败，汇总任务没有子任务')
                        containerTask = undefined
                    } catch (err) {
                        // 叫停失败也只是留一条空壳（可人工删），不阻断返回文案。
                        log().warn('task_assign 空汇总容器叫停失败（留空壳，可人工清理）', {
                            where: `${WHERE.file}#tool:task_assign()`,
                            fields: { taskId: containerId, error: err instanceof Error ? err.message : String(err) },
                        })
                    }
                }
                // 父任务的 id 必须回给 Lead：任务板里它是一条独立行，Lead 之后要引用/叫停它时得有 id。
                const containerNote =
                    containerTask === undefined
                        ? ''
                        : `\n（任务板会把这一批汇总成一条父任务「${containerTask.title}」（taskId ${containerTask.id}），上面 ${done.length} 条是它的子任务；子任务全部结束后父任务自动收口，不用你手工关。）`
                const head = done.length > 0
                    ? `${reviewGate ? `已在团队「${team.name}」提出 ${done.length} 个任务，等真人确认派发` : `已在团队「${team.name}」派发 ${done.length} 个任务`}：\n${done
                        .map((t) => `- ${t.title} → ${t.assignee}（taskId ${t.id}${t.notified === true ? '' : t.notified === 'deferred' ? '，⏳ 串行依赖，前置完成后自动启动' : t.notified === 'awaiting-approval' ? '，⏳ 待真人确认派发（确认后自动开工，不用你重派）' : '，⚠️ 任务会话投喂失败，对方可能没收到，可用 teammate_message 补一条'}）`)
                        .join('\n')}${pulled.length > 0 ? `\n已拉进团队：${pulled.join('、')}` : ''}${chatNote}${containerNote}${
                            done.length >= 2
                                ? // 串并行口径要让 Lead 一眼看到：任务板不会替你推断顺序，它只按 blockedBy 执行。
                                  `\n（这 ${done.length} 项**并行**执行：每项各自一条独立任务会话、各自独立工作目录，互不干扰。有严格先后顺序的，删掉相关的重派时必须带 after 指明前置任务 —— 系统不会自己推断顺序。）`
                                : ''
                        }`
                    : `没有任务被派发（团队「${team.name}」）。`
                const failText = failures.length > 0
                    ? `\n未派成功 ${failures.length} 条：${failures.map((f) => `${f.assignee}/${f.title}（${f.reason}）`).join('；')}`
                    : ''
                // 一次拆活的总账：Lead 到底提了几条、几条真的叫醒了人、几条在等确认、几条失败。
                log().info('task_assign 执行完成', {
                    where: `${WHERE.file}#tool:task_assign()`,
                    fields: {
                        teamId: team.id,
                        leadId: emp.id,
                        created: done.length,
                        failed: failures.length,
                        pulledIntoTeam: pulled.length,
                        awaitingApproval: done.filter((t) => t.notified === 'awaiting-approval').length,
                        deferred: done.filter((t) => t.notified === 'deferred').length,
                        undelivered: done.filter((t) => t.notified === false).length,
                        gate: reviewGate,
                        fromTeamChat,
                    },
                })
                const resultText = head + failText
                // 只在整批成功时缓存：部分失败时允许重试补齐，不把半截结果钉死在去重窗口内。
                if (failures.length === 0 && done.length > 0) {
                    recentAssigns.set(fp, { at: Date.now(), text: resultText })
                }
                return resultText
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
                // 2026-11-07：叫停与死信单独计，绝不混进 completed。
                const counts = { pending: 0, in_progress: 0, completed: 0, cancelled: 0, dead_letter: 0 }
                for (const t of all) {
                    if (t.status === 'cancelled' || t.cancelledAt !== null) counts.cancelled += 1
                    else if (t.status === 'dead_letter') counts.dead_letter += 1
                    else if (t.status === 'completed') counts.completed += 1
                    else counts[t.status] += 1
                }
                const rank = (t: TeamTask): number => (t.status === 'in_progress' ? 0 : t.status === 'pending' ? 1 : 2)
                const pickedTasks = all
                    .filter((t) => includeCompleted || !isTerminalTask(t))
                    .sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt)
                    .slice(0, limit)
                    .map((t) => ({
                        id: t.id,
                        title: t.title,
                        status: t.status === 'cancelled' || t.cancelledAt !== null ? 'cancelled' : t.status,
                        owner: t.ownerId === null ? null : nameById.get(t.ownerId) ?? t.ownerId,
                        progress: t.checkpoint === null ? null : t.checkpoint.note,
                        stage: t.checkpoint?.stage ?? null,
                        lastError: t.lastError,
                        retryCount: t.retryCount,
                        blockedBy: t.blockedBy,
                        updatedAt: t.updatedAt,
                        activityAt: t.activityAt,
                    }))
                if (pickedTasks.length === 0) {
                    const scope = includeCompleted ? '' : '未结算的'
                    return `团队「${team.name}」任务板上没有${scope}任务。可用 task_assign 派活。`
                }
                return JSON.stringify({ team: team.name, counts, total: pickedTasks.length, tasks: pickedTasks })
            },
        },
        {
            name: 'task_update',
            description:
                '【仅团队 Lead】改一条**还没开工**的任务：标题 / 说明 / 换负责人。' +
                '为什么要有它：批准前想调整方案，此前只能 task_cancel 再 task_assign —— 任务 id 会变，群聊里那张任务卡和 blockedBy 依赖链都会断。' +
                '只能改待派发/待开工的任务（员工还没动手）；已经开工的请用 teammate_message 追加指示，不要改标题。' +
                '改完仍是原来的状态（派发确认开着 → 仍等真人点头）。',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '任务 id（team_task_status 可查）' },
                    title: { type: 'string', description: '新标题（写清可验收的交付物）' },
                    description: { type: 'string', description: '新的详细说明（整段替换，不是追加）' },
                    assignee: { type: 'string', description: '换成谁（员工名）。不在团队里会自动拉进来' },
                },
                required: ['taskId'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const parsed = checkTaskUpdateArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                if (emp.kind !== 'lead') {
                    return toolError('只有团队 Lead 可以改任务。发现方案有问题：请在团队聊天室 @ Lead 说明，或给它 teammate_message。')
                }
                const { taskId, title, description, assignee } = parsed.value
                let task: TeamTask | undefined
                try {
                    task = await deps.taskBoard.get(taskId)
                } catch (err) {
                    // get() 对非 UUID 抛：预期内参数校验失败，记 warn 后返回友好错误。
                    log().warn('task_update 任务 id 非法（参数校验失败）', {
                        where: `${WHERE.file}#tool:task_update()`,
                        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
                    })
                    return toolError(`任务 id 非法：${taskId}。用 team_task_status 查准确 id。`)
                }
                if (task === undefined) return toolError(`任务不存在：${taskId}。用 team_task_status 查准确 id。`)
                const myLeadTeams = await myLeadTeamsOf(emp.id)
                const team = myLeadTeams.find((t) => t.id === task.teamId)
                if (team === undefined) return toolError(`任务「${task.title}」不在你担任 Lead 的团队里，无权修改。`)
                if (isTerminalTask(task)) {
                    return toolError(`任务「${task.title}」${terminalLabel(task)}（终态），不能再改。要重做请用 task_assign 新建。`)
                }
                // 只许改没开工的：开工后换人 = 前任还在写文件、后任也去写同一目录；改标题则让
                // 负责人手里的说明与任务板对不上。
                if (task.status !== 'pending') {
                    return toolError(
                        `任务「${task.title}」已经开工（${task.status}），不能改派或改标题。` +
                            '要补要求就用 teammate_message 发给负责人；要停就 task_cancel。',
                    )
                }
                let newOwnerId: string | undefined
                let pulled: string | null = null
                if (assignee !== undefined) {
                    const target = await resolveTeammate(assignee)
                    if (target === undefined) return toolError(`找不到名为「${assignee}」的在职员工。`)
                    newOwnerId = target.id
                    const memberIds = new Set(
                        team.members
                            .filter((m) => m.memberType === 'employee' && m.employeeId !== null)
                            .map((m) => m.employeeId as string),
                    )
                    if (!memberIds.has(target.id)) {
                        await deps.teams.addMember(team.id, { memberType: 'employee', employeeId: target.id })
                        pulled = target.name
                    }
                }
                const updated = await deps.taskBoard.update(task.id, task.revision, {
                    ...(title === undefined ? {} : { title }),
                    ...(description === undefined ? {} : { description }),
                    ...(newOwnerId === undefined ? {} : { ownerId: newOwnerId }),
                })
                // 播报：只在「换人」时发。改标题/说明发生在开工前，没人需要被打断；
                // 换人则要让人看见「这活现在归谁」，否则群里那张卡还写着旧名字。
                let chatNote = ''
                if (newOwnerId !== undefined) {
                    const ownerName = assignee ?? '新负责人'
                    try {
                        await deps.chat.send({
                            teamId: updated.teamId,
                            senderKind: 'employee',
                            senderId: emp.id,
                            senderName: emp.name,
                            content: `任务「${updated.title}」改由 ${ownerName} 负责${pulled === null ? '' : `（已把 ${pulled} 拉进团队）`}。`,
                        })
                    } catch (err) {
                        // 改派播报失败：降级（任务已更新），记 warn 便于排查「群里没看到换人」。
                        log().warn('task_update 团队聊天室播报失败（降级）', {
                            where: `${WHERE.file}#tool:task_update()`,
                            fields: { taskId: updated.id, error: err instanceof Error ? err.message : String(err) },
                        })
                        chatNote = `（聊天室播报失败：${err instanceof Error ? err.message : String(err)}）`
                    }
                }
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: updated.teamId,
                    action: 'task/update-tool',
                    target: updated.id,
                    detailJson: JSON.stringify({
                        taskId: updated.id,
                        before: { title: task.title, description: task.description, ownerId: task.ownerId },
                        after: { title: updated.title, description: updated.description, ownerId: updated.ownerId },
                    }),
                })
                const changes: string[] = []
                if (title !== undefined) changes.push(`标题 → 「${updated.title}」`)
                if (description !== undefined) changes.push('说明已替换')
                if (newOwnerId !== undefined) changes.push(`负责人 → ${assignee}${pulled === null ? '' : `（已拉进团队）`}`)
                const stateNote =
                    updated.dispatchState === 'proposed'
                        ? '任务仍是「待派发」，等真人确认后才会开工。'
                        : '任务仍是待开工，前置完成后自动启动。'
                return `已更新任务「${updated.title}」：${changes.join('；')}${chatNote}。${stateNote}`
            },
        },
        {
            name: 'task_answer',
            description:
                '【仅团队 Lead】回答执行者的求助（员工用 task_ask 提问后，任务会挂起等你）。' +
                '答复直投给该员工的会话，任务随即恢复、计时从答复后重新起算（等人那段不算在他头上）。' +
                '如果结论是「要求本身要改」——口径不明、范围画错、交付物定义变了——把**新的任务说明**写进 revisedDescription：' +
                '员工会连同答复一起收到新版要求，任务板上的说明也同步更新。' +
                '⚠️ 不要「只答一句、打算回头再 task_update」：回头那一步经常不发生，员工会拿着旧要求一路跑到验收。' +
                '（revisedDescription 是整段替换，把原说明里仍然有效的部分一起写进去。）',
            parameters: {
                type: 'object',
                properties: {
                    taskId: { type: 'string', description: '等待答复的任务 id（team_task_status 里 askWaiting=true 的那条）' },
                    answer: { type: 'string', description: '给对方的具体指示（他会照这句话做，要能直接执行）' },
                    revisedDescription: {
                        type: 'string',
                        description:
                            '可选：更新后的任务说明（整段替换原说明）。只在「要求本身要改」时给；' +
                            '仅仅补充一句信息用 answer 就够。给了之后员工收到的答复里会附上这版说明并要求以它为准。',
                    },
                },
                required: ['taskId', 'answer'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                const blocked = await interruptedBlock(exec)
                if (blocked !== null) return toolError(blocked)
                const parsed = checkTaskAnswerArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const { taskId, answer, revisedDescription } = parsed.value
                let task: TeamTask | undefined
                try {
                    task = await deps.taskBoard.get(taskId)
                } catch (err) {
                    // get() 对非 UUID 抛：预期内参数校验失败，记 warn 后返回友好错误。
                    log().warn('task_answer 任务 id 非法（参数校验失败）', {
                        where: `${WHERE.file}#tool:task_answer()`,
                        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
                    })
                    return toolError(`任务 id 非法：${taskId}。用 team_task_status 查准确 id。`)
                }
                if (task === undefined) return toolError(`任务不存在：${taskId}。用 team_task_status 查准确 id。`)
                // 必须是**这条任务所属团队**的 Lead：A 队的活不该由 B 队 Lead 替人拍板。
                const team = await deps.teams.get(task.teamId)
                if (emp.kind !== 'lead' || team === undefined || team.leadEmployeeId !== emp.id) {
                    return toolError(
                        `只有团队「${team?.name ?? '该团队'}」的 Lead 能答复这条求助。` +
                            '你是普通员工：把意见发到团队聊天室（team_chat_say），或让 Lead 处理。',
                    )
                }
                if (task.askState !== 'waiting') {
                    return toolError(
                        `任务「${task.title}」当前不在等待答复（可能已被答复/恢复，或本来就没发起求助）。` +
                            '用 team_task_status 看最新状态；要直接交代事情用 teammate_message。',
                    )
                }
                let result: Awaited<ReturnType<typeof answerAsk>>
                try {
                    result = await answerAsk(askDeps, task, answer, { kind: 'lead', employeeId: emp.id, name: emp.name }, revisedDescription)
                } catch (err) {
                    // 改说明是 CAS 的：这条任务刚被别人（真人改派 / 另一个 Lead 会话）改过就会失败。
                    // 不能退化成「只答复不改说明」——那正是这个参数要消灭的错，宁可整体重来。
                    const why = err instanceof Error ? err.message : String(err)
                    // CAS 冲突（说明刚被别人改过）属真实异常但已优雅返回，记 warn 便于排查重试。
                    log().warn('task_answer 答复提交失败（CAS 冲突等，已返回友好错误）', {
                        where: `${WHERE.file}#tool:task_answer()`,
                        fields: { taskId: task.id, error: why },
                    })
                    return toolError(
                        `答复未提交（${why}）。用 team_task_status 看最新状态后重试；` +
                            '如果你给了新的任务说明，它可能已经写进任务板 —— 重试时先看清当前说明，别把改过的又覆盖回去。',
                    )
                }
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: task.teamId,
                    action: 'task/answer-tool',
                    target: task.title,
                    detailJson: JSON.stringify({ taskId: task.id, notified: result.notified, revised: result.revised, chars: answer.length }),
                })
                const revisedNote = result.revised ? '，并已更新任务要求（员工收到的答复里附了新版说明）' : ''
                return result.notified
                    ? `已答复任务「${task.title}」，负责人收到后即可继续（任务已恢复，计时重新起算）${revisedNote}。`
                    : `已答复并恢复任务「${task.title}」${revisedNote}，但消息没能送到负责人会话（可能已停用或会话未就绪）。请用 teammate_message 再补一条。`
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
                } catch (err) {
                    // get() 对非 UUID 抛：预期内参数校验失败，记 warn 后返回友好错误。
                    log().warn('task_cancel 任务 id 非法（参数校验失败）', {
                        where: `${WHERE.file}#tool:task_cancel()`,
                        fields: { taskId, error: err instanceof Error ? err.message : String(err) },
                    })
                    return toolError(`任务 id 非法：${taskId}。用 team_task_status 查准确 id。`)
                }
                if (task === undefined) return toolError(`任务不存在：${taskId}。用 team_task_status 查准确 id。`)
                // 只能叫停「我担任 Lead 的团队」里的任务（按 leadEmployeeId 判，不看成员行）。
                const myLeadTeams = await myLeadTeamsOf(emp.id)
                const team = myLeadTeams.find((t) => t.id === task.teamId)
                if (team === undefined) {
                    return toolError(`任务「${task.title}」不在你担任 Lead 的团队里，无权叫停。`)
                }
                if (isTerminalTask(task)) return `任务「${task.title}」${terminalLabel(task)}，无需重复叫停。`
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
                        } catch (err) {
                            // 任务会话播报失败：回落 mailbox，记 warn（排查「负责人没看到叫停原因」）。
                            log().warn('task_cancel 任务会话通知失败（回落 mailbox）', {
                                where: `${WHERE.file}#tool:task_cancel()`,
                                fields: { taskId: cancelled.id, ownerId: cancelled.ownerId, error: err instanceof Error ? err.message : String(err) },
                            })
                        }
                    }
                    if (!notified) {
                        try {
                            await deps.mailbox.send(emp.id, cancelled.ownerId, notice)
                            notified = true
                        } catch (err) {
                            // 负责人已停用/不可达：投递失败不阻断叫停（终态已落），记 warn。
                            log().warn('task_cancel 负责人通知失败（降级，不阻断叫停）', {
                                where: `${WHERE.file}#tool:task_cancel()`,
                                fields: { taskId: cancelled.id, ownerId: cancelled.ownerId, error: err instanceof Error ? err.message : String(err) },
                            })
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
                    } catch (err) {
                        // 打断活跃轮失败：不阻断叫停（终态已落，投喂闸门仍在），记 warn。
                        log().warn('task_cancel 打断活跃轮失败（降级）', {
                            where: `${WHERE.file}#tool:task_cancel()`,
                            fields: { taskId: cancelled.id, ownerId: cancelled.ownerId, error: err instanceof Error ? err.message : String(err) },
                        })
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
                } catch (err) {
                    // 叫停播报失败：不影响叫停（终态已落），记 warn。
                    log().warn('task_cancel 团队聊天室播报失败（降级）', {
                        where: `${WHERE.file}#tool:task_cancel()`,
                        fields: { taskId: cancelled.id, error: err instanceof Error ? err.message : String(err) },
                    })
                }
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: cancelled.teamId,
                    action: 'task/cancel-tool',
                    target: cancelled.id,
                    detailJson: JSON.stringify({ taskId: cancelled.id, title: cancelled.title, reason: reason ?? null, notified, cancelledTurn }),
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
                } catch (err) {
                    // 决定播报失败：不影响决定（已落审计），记 warn。
                    log().warn('approval_decide 团队聊天室播报失败（降级）', {
                        where: `${WHERE.file}#tool:approval_decide()`,
                        fields: { askId, allow, error: err instanceof Error ? err.message : String(err) },
                    })
                }
                return (
                    `已${allow ? '允许' : '拒绝'}${who} 的 ${target.toolName} 操作${where}` +
                    `${reason === undefined ? '。' : `（原因：${reason}）`}。${allow ? '该成员会继续执行。' : '该成员会收到拒绝并调整做法。'}`
                )
            },
        },
        /* ── 常驻职责自管（2026-11-27）：员工自己判断周期活、自己建 ────────────────
         * 归属闸门：employeeId 只从 agent 反查，schema 里没有 employeeId 入参 ——
         * 管家也只能建自己的职责，不能替别人建。想让谁负责，就让谁自己判断并 set。
         * ---------------------------------------------------------------------- */
        {
            name: 'routine_manage',
            description:
                '管理**你自己**的常驻职责：周期性工作（每周/每日/每月例行产出）不用等人派单，设好后到点系统会自动叫醒你继续执行。' +
                'list 查已有职责（先查，避免重复建）；upsert 新建或更新（同名=更新）；toggle 启用/暂停；remove 删除。' +
                '只能作用于你自己，不能替同事建；派活时提醒同事自己用本工具设他的周期活。',
            parameters: {
                type: 'object',
                properties: {
                    action: { type: 'string', enum: ['list', 'upsert', 'remove', 'toggle'], description: 'list=查已有；upsert=新建/更新；toggle=启停；remove=删除' },
                    id: { type: 'string', description: 'remove/toggle 必填：list 拿到的职责 id' },
                    name: { type: 'string', description: 'upsert 必填：稳定职责名（同名=更新，不重复建），如「每周差评周报」' },
                    prompt: { type: 'string', description: 'upsert 必填：到点后要做的完整指令（目标/产出/数据缺口怎么写），不是人设' },
                    frequency: {
                        type: 'object',
                        description:
                            'upsert 必填：执行频率。每天→mode=cycle,kind=daily,time="HH:mm"；每周→weekly+weekdays=[0..6](0=周一)；' +
                            '每月→monthly+monthlyDay="N"；每隔N小时→mode=interval,intervalHours="N"。',
                        properties: {
                            mode: { type: 'string', enum: ['cycle', 'interval'] },
                            kind: { type: 'string', enum: ['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'] },
                            time: { type: 'string', description: '时刻 "HH:mm"' },
                            weekdays: { type: 'array', items: { type: 'integer' }, description: '0=周一…6=周日' },
                            monthlyDay: { type: 'string' },
                            month: { type: 'string' },
                            day: { type: 'string' },
                            onceAt: { type: 'string' },
                            intervalHours: { type: 'string' },
                        },
                    },
                    validity: {
                        type: 'object',
                        description: '可选：有效期；不给=长期有效',
                        properties: {
                            longTerm: { type: 'boolean' },
                            start: { type: 'string' },
                            end: { type: 'string' },
                        },
                    },
                    enabled: { type: 'boolean', description: 'toggle 必填：true=启用 / false=暂停' },
                },
                required: ['action'],
                additionalProperties: false,
            },
            output: textOutput(),
            timeoutMs: 30_000,
            execute: async (rawArgs, exec) => {
                const emp = await identityOf(exec)
                if (emp === null) return toolError('本会话不是数字员工会话，无法使用协作工具。')
                if (deps.routines === undefined) return toolError('常驻职责 DAO 未装配，暂时不能设置周期职责。')
                const parsed = checkRoutineManageArgs((rawArgs ?? {}) as Record<string, unknown>)
                if (!parsed.ok) return toolError(parsed.error)
                const args: RoutineManageArgs = parsed.value
                const routines = deps.routines

                if (args.action === 'list') {
                    const mine = await routines.list({ employeeId: emp.id })
                    if (mine.length === 0) return `你目前没有常驻职责。若是固定周期重复的活（每周/每日/每月例行产出），用 routine_manage 的 upsert 自己设一个。`
                    return `你的常驻职责（共 ${mine.length} 条）：\n` + mine.map((r) => {
                        const freq = r.frequency === null
                            ? '事件触发'
                            : r.frequency.mode === 'interval'
                                ? `每隔 ${r.frequency.intervalHours} 小时`
                                : `${r.frequency.kind} ${r.frequency.time}${r.frequency.weekdays.length > 0 ? ` 周[${r.frequency.weekdays.join(',')}]` : ''}`
                        return `- id=${r.id}｜${r.name}｜${freq}｜${r.enabled ? '启用' : '暂停'}｜已跑 ${r.runCount} 次${r.lastError === null ? '' : `｜上次失败：${r.lastError}`}`
                    }).join('\n')
                }

                if (args.action === 'remove' || args.action === 'toggle') {
                    const existing = await routines.get(args.id!)
                    if (existing === undefined) return toolError(`找不到 id=${args.id} 的职责，先用 list 查。`)
                    if (existing.employeeId !== emp.id) return toolError('这条职责不属于你，只能管理自己的常驻职责。')
                    if (args.action === 'toggle') {
                        await routines.update(args.id!, { enabled: args.enabled })
                        return `已将你的职责「${existing.name}」${args.enabled ? '启用' : '暂停'}。`
                    }
                    await routines.remove(args.id!)
                    auditLog({ actorKind: 'employee', employeeId: emp.id, userId, action: 'routine/remove-tool', target: existing.name, detailJson: JSON.stringify({ routineId: args.id }) })
                    return `已删除你的职责「${existing.name}」。已发出的唤醒消息留在会话里，不可撤回。`
                }

                // upsert：归属强制 emp.id；同名 = 更新，避免每轮重复建。
                const rawFrequency = args.frequency!
                const frequency: Frequency = {
                    mode: rawFrequency.mode === 'interval' ? 'interval' : 'cycle',
                    kind: (['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'] as const).find((k) => k === rawFrequency.kind) ?? 'daily',
                    time: typeof rawFrequency.time === 'string' ? rawFrequency.time : '09:00',
                    weekdays: Array.isArray(rawFrequency.weekdays)
                        ? rawFrequency.weekdays.map(Number).filter((w): w is 0 | 1 | 2 | 3 | 4 | 5 | 6 => Number.isInteger(w) && w >= 0 && w <= 6)
                        : [],
                    monthlyDay: typeof rawFrequency.monthlyDay === 'string' && rawFrequency.monthlyDay !== '' ? rawFrequency.monthlyDay : '1',
                    month: typeof rawFrequency.month === 'string' && rawFrequency.month !== '' ? rawFrequency.month : '1',
                    day: typeof rawFrequency.day === 'string' && rawFrequency.day !== '' ? rawFrequency.day : '1',
                    onceAt: typeof rawFrequency.onceAt === 'string' ? rawFrequency.onceAt : '',
                    intervalHours: typeof rawFrequency.intervalHours === 'string' ? rawFrequency.intervalHours : '1',
                }
                const errors = validateFrequency(frequency)
                if (errors.length > 0) return toolError(`执行频率不合法：${errors.join('；')}`)
                const validity: Validity = {
                    longTerm: args.validity?.longTerm !== false,
                    start: typeof args.validity?.start === 'string' ? args.validity.start : '',
                    end: typeof args.validity?.end === 'string' ? args.validity.end : '',
                }
                const mine = await routines.list({ employeeId: emp.id })
                const sameName = mine.find((r) => r.name === args.name)
                if (sameName === undefined && mine.length >= EMPLOYEE_ROUTINE_MAX_PER_EMPLOYEE) {
                    return toolError(`你已经建了 ${mine.length} 条常驻职责（上限 ${EMPLOYEE_ROUTINE_MAX_PER_EMPLOYEE}）。请先 remove 不再需要的，或用同名 upsert 更新现有职责。`)
                }
                if (sameName !== undefined) {
                    const updated = await routines.update(sameName.id, {
                        prompt: args.prompt!,
                        frequency,
                        validity,
                        triggerType: 'schedule',
                        eventKind: null,
                    })
                    auditLog({ actorKind: 'employee', employeeId: emp.id, userId, action: 'routine/update-tool', target: args.name!, detailJson: JSON.stringify({ routineId: updated.id }) })
                    return `已更新你的常驻职责「${args.name}」（id=${updated.id}）。到点会自动叫醒你执行，下次触发由调度器按新频率计算。`
                }
                const created = await routines.create({
                    employeeId: emp.id,
                    name: args.name!,
                    prompt: args.prompt!,
                    triggerType: 'schedule',
                    frequency,
                    validity,
                    enabled: true,
                })
                auditLog({ actorKind: 'employee', employeeId: emp.id, userId, action: 'routine/create-tool', target: args.name!, detailJson: JSON.stringify({ routineId: created.id }) })
                return `已为你新建常驻职责「${args.name}」（id=${created.id}）。到点系统会自动叫醒你执行，不用等人派单；数据缺口写进职责要求即可。`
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
                } catch (err) {
                    // 叫停闸门查库失败：fail-open 放行（不因为查不到就叫停就把工具打死），记 warn 监控异常。
                    log().warn('叫停闸门查询失败（fail-open 放行）', {
                        where: `${WHERE.file}#writeGate()`,
                        fields: { tool: tool.name, sessionId: collabSessionIdOf(exec.agent), error: err instanceof Error ? err.message : String(err) },
                    })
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
