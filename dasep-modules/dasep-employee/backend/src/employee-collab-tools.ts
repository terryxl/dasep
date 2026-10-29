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
import type {
    EmployeeDetail,
    IEmployeeStore,
    ITeamStore,
    ITaskBoardStore,
    IChatMessageStore,
    IAuditStore,
    AuditEntry,
    TeamTask,
} from '@dasep-ai/common'
import type { IEmployeeSessionStore } from '@dasep-ai/common'
import {
    EMPLOYEE_COLLAB_TOOL_IDS,
    EMPLOYEE_LEAD_TOOL_IDS,
    checkTaskCompleteArgs,
    checkTaskReportArgs,
    checkTeamChatSayArgs,
    checkTeammateMessageArgs,
    checkTeamFormArgs,
} from './collab-contract.js'
import type { EmployeeMailboxService } from './employee-mailbox-service.js'
import { matchEmployeesForGoal, type EmployeeMatcherDeps } from './employee-matcher.js'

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
    /** 审计发起真人占位（工具链路无 RPC userId，固定 user:local，与 Lead 意图消费者同口径）。 */
    callerUserId?: string
}

/** 创建协作工具集（index.ts apply 时调用一次并逐个 register）。 */
export function createEmployeeCollabTools(deps: EmployeeCollabToolsDeps): EmployeeCollabToolDefinition[] {
    const auditLog = (entry: AuditEntry): void => {
        deps.audit.record(entry).catch(() => {
            /* 审计失败不阻断工具（附带责任），静默同 office-tools 口径 */
        })
    }
    const userId = deps.callerUserId ?? 'user:local'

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

    /** 队名去重（roster 名字永久不复用）：已占用则加「 2」「 3」…。 */
    async function uniqueTeamName(wanted: string): Promise<string> {
        const taken = new Set((await deps.teams.list()).map((t) => t.name))
        if (!taken.has(wanted)) return wanted
        let n = 2
        while (taken.has(`${wanted} ${n}`)) n += 1
        return `${wanted} ${n}`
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
    })

    return [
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
                '【协作必需】标记任务完成并写总结。任务真正做完（产出已交付/结论已形成）才调用；' +
                '做完不标记 = 任务永久挂在「进行中」。总结会展示给 Lead 与真人。',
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
                const at = Date.now()
                // 先落完成小结作检查点，再置 completed（CAS 各自回读 revision，两步都成功才算完成）。
                await deps.taskBoard.progress(taskId, task.revision, { checkpoint: { note: summary, stage: 'done', at } })
                const fresh = await deps.taskBoard.get(taskId)
                const done = await deps.taskBoard.complete(taskId, (fresh ?? task).revision)
                auditLog({
                    actorKind: 'employee',
                    employeeId: emp.id,
                    userId,
                    teamId: done.teamId,
                    action: 'task/complete-tool',
                    target: taskId,
                    detailJson: JSON.stringify({ title: done.title, chars: summary.length }),
                })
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
                const myTeams = await teamsOf(emp.id)
                if (myTeams.length === 0) return toolError('你还没有加入任何团队，无法在聊天室发言。请联系真人把你加入团队。')
                let team = myTeams[0]!
                if (teamName !== undefined) {
                    const hit = myTeams.find((t) => t.name === teamName)
                    if (hit === undefined) return toolError(`你不属于团队「${teamName}」。你所在的团队：${myTeams.map((t) => t.name).join('、')}。`)
                    team = hit
                } else if (myTeams.length > 1) {
                    return toolError(`你属于多个团队（${myTeams.map((t) => t.name).join('、')}），请用 teamName 指定要发言的团队。`)
                }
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
                const { goal, teamName, maxMembers } = parsed.value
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
                return `已组建团队「${name}」：${rosterText}。已在团队聊天室播报分工，可继续创建任务并派发。`
            },
        },
    ]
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
