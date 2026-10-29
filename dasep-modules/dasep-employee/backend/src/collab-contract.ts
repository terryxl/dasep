/**
 * 员工协作契约（P2/S30）—— 协作工具名常量 + 参数校验纯函数 + 协作协议 prompt 段。
 *
 * **本文件零 import**（宿主/前端/DSH 三方可直接消费）：dasep-employee 模块 backend 的
 * 工具定义（employee-collab-tools.ts）用它；dasep-desktop 的两个 host 装配文件
 * （dasep-employee-assembly / dasep-auto-tool-profile）以**跨包相对路径直读本源文件**
 * （同 dasep-component toolNotFound.ts 先例：host/*.ts 由 DSH file:// 直载 TS 源）——
 * 员工的东西全部归模块，desktop 零逻辑只 import（架构约束 2026-10-29）。
 *
 * 协作工具 = 员工会话里的「协作必需面」：回报进度 / 标记完成 / 查自己的任务 /
 * 给同事发消息 / 在团队聊天室发言。**这是 Lead 闭环的数据入口**（S31 回写 / S34 看门狗 /
 * S36 快照全都消费这些工具写下的状态），不先做它，员工无法主动上报任何东西。
 *
 * 可见性三轴（缺一员工就看不到工具）：
 *  - 能力轴：协作工具不受 capabilityAllowlist 裁剪（assembly 在 deny 结果上做减法，见减法助手）；
 *  - 任务档轴：light 档不得摘（auto-tool-profile extraKeep 豁免，同技能轴先例）；
 *  - 会话轴：仅员工会话可用 —— execute 内经 `exec.agent` 反查 sessionId → 员工身份
 *    （vendor `ToolExecutionInput.agent`：call runs on whose behalf），非员工调用返回明确错误。
 */

/** 协作工具名全集（assembly / auto-tool-profile / 测试共用此唯一真源）。 */
export const EMPLOYEE_COLLAB_TOOL_IDS = [
    'task_report',
    'task_complete',
    'task_list_mine',
    'teammate_message',
    'team_chat_say',
] as const

export type EmployeeCollabToolId = (typeof EMPLOYEE_COLLAB_TOOL_IDS)[number]

/** 协作工具名集合（wire 过滤共用；调用方直接复用，避免每轮重建）。 */
export const EMPLOYEE_COLLAB_TOOL_SET: ReadonlySet<string> = new Set<string>(EMPLOYEE_COLLAB_TOOL_IDS)

/**
 * Lead 专属协作工具（P4/S33）：只有 `kind='lead'` 的员工会话可见。
 *
 * 为什么不进 `EMPLOYEE_COLLAB_TOOL_IDS`：那 5 个是**每个员工都要有的协作必需面**，
 * 组群是 Lead 的能力 —— 普通员工看到却用不了（execute 会拒）只会污染它的动作空间。
 * 可见性由装配层按 `kind` 摘除（非 Lead 会话不过 wire），execute 再兜一层身份校验。
 */
export const EMPLOYEE_LEAD_TOOL_IDS = ['team_form'] as const

/** Lead 专属工具集合。 */
export const EMPLOYEE_LEAD_TOOL_SET: ReadonlySet<string> = new Set<string>(EMPLOYEE_LEAD_TOOL_IDS)

/** 协作面全集（light 档豁免用：任务档轴不得摘任何协作工具，含 Lead 专属）。 */
export const EMPLOYEE_COLLAB_TOOL_ALL: readonly string[] = [...EMPLOYEE_COLLAB_TOOL_IDS, ...EMPLOYEE_LEAD_TOOL_IDS]

/** Lead 专属工具名类型。 */
export type EmployeeLeadToolId = (typeof EMPLOYEE_LEAD_TOOL_IDS)[number]

/**
 * deny 减法助手：从 employeeDenyTools 的结果里保住协作工具（能力轴豁免）。
 *
 * 为什么是减法而不是扩白名单：employeeDenyTools（dasep-common 契约层）不感知协作面
 * （员工的东西归模块）；调用方拿到 deny 结果后把协作工具名从摘除集里去掉即可 ——
 * 「白名单裁剪」与「协作必需面常驻」两条轴在调用侧合成，common 零改动。
 */
export function keepCollabTools(deny: readonly string[]): string[] {
    return deny.filter((n) => !EMPLOYEE_COLLAB_TOOL_SET.has(n))
}

/** 校验结果：ok=清洗后的值；fail=模型可读的错误提示。 */
export type CollabCheck<T> = { ok: true; value: T } | { ok: false; error: string }

/** 非空字符串校验（trim 后非空），否则给模型一句可行动的提示。 */
export function requireNonEmpty(value: unknown, field: string, hint: string): CollabCheck<string> {
    if (typeof value !== 'string' || value.trim() === '') {
        return { ok: false, error: `参数 ${field} 必须为非空字符串。${hint}` }
    }
    return { ok: true, value: value.trim() }
}

/** task_report 入参：taskId + 进度说明必填；stage 可选；error 可选（触发失败归因）。 */
export interface TaskReportArgs {
    taskId: string
    note: string
    stage?: string
    error?: string
}

export function checkTaskReportArgs(args: Record<string, unknown>): CollabCheck<TaskReportArgs> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '传入任务板上分配给你的任务 id（task_list_mine 可查）。')
    if (!taskId.ok) return taskId
    const note = requireNonEmpty(args.note, 'note', '用一句话说明当前进展（例如「素材初稿已完成，等待评审」）。')
    if (!note.ok) return note
    const stage = typeof args.stage === 'string' && args.stage.trim() !== '' ? args.stage.trim() : undefined
    const error = typeof args.error === 'string' && args.error.trim() !== '' ? args.error.trim() : undefined
    return { ok: true, value: { taskId: taskId.value, note: note.value, stage, error } }
}

/** task_complete 入参：taskId + 完成小结必填。 */
export function checkTaskCompleteArgs(args: Record<string, unknown>): CollabCheck<{ taskId: string; summary: string }> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '传入已完成任务的 id（task_list_mine 可查）。')
    if (!taskId.ok) return taskId
    const summary = requireNonEmpty(args.summary, 'summary', '用 1-3 句话总结产出与结论，Lead 和真人会在任务板上看到。')
    if (!summary.ok) return summary
    return { ok: true, value: { taskId: taskId.value, summary: summary.value } }
}

/** teammate_message 入参：收件同事名 + 正文。 */
export function checkTeammateMessageArgs(args: Record<string, unknown>): CollabCheck<{ toName: string; content: string }> {
    const toName = requireNonEmpty(args.toName, 'toName', '填写同事的员工名（与花名册一致，如「内容运营」）。')
    if (!toName.ok) return toName
    const content = requireNonEmpty(args.content, 'content', '写清楚要对方知道或做什么。')
    if (!content.ok) return content
    if (content.value.length > 2000) {
        return { ok: false, error: '消息过长（>2000 字），请精简后重发。' }
    }
    return { ok: true, value: { toName: toName.value, content: content.value } }
}

/** team_chat_say 入参：正文必填；teamName 可选（只属于一个团队时可省）。 */
export function checkTeamChatSayArgs(args: Record<string, unknown>): CollabCheck<{ content: string; teamName?: string }> {
    const content = requireNonEmpty(args.content, 'content', '写要在团队聊天室里说的话。')
    if (!content.ok) return content
    if (content.value.length > 2000) {
        return { ok: false, error: '发言过长（>2000 字），请精简后重发。' }
    }
    const teamName = typeof args.teamName === 'string' && args.teamName.trim() !== '' ? args.teamName.trim() : undefined
    return { ok: true, value: { content: content.value, teamName } }
}

/** team_form 入参（P4/S33）：目标文本必填；队名/人数上限可选。 */
export interface TeamFormArgs {
    goal: string
    teamName?: string
    maxMembers?: number
}

/** team_form 参数校验（goal 非空；maxMembers 1..32；队名 ≤40 字）。 */
export function checkTeamFormArgs(args: Record<string, unknown>): CollabCheck<TeamFormArgs> {
    const goal = requireNonEmpty(args.goal, 'goal', '用一句话说清这个团队要完成什么目标（用于选人匹配，越具体越准）。')
    if (!goal.ok) return goal
    const teamNameRaw = typeof args.teamName === 'string' ? args.teamName.trim() : ''
    if (teamNameRaw.length > 40) return { ok: false, error: '团队名过长（>40 字），请精简。' }
    const maxRaw = args.maxMembers
    let maxMembers: number | undefined
    if (maxRaw !== undefined && maxRaw !== null && maxRaw !== '') {
        const n = typeof maxRaw === 'number' ? maxRaw : Number(maxRaw)
        if (!Number.isInteger(n) || n < 1 || n > 32) return { ok: false, error: '参数 maxMembers 必须为 1-32 的整数。' }
        maxMembers = n
    }
    return { ok: true, value: { goal: goal.value, teamName: teamNameRaw === '' ? undefined : teamNameRaw, maxMembers } }
}

/** 协作面（assembly 查库组装：所属团队 + 同队成员；M10 数据源）。 */
export interface CollabInfo {
    /** 员工所属团队（名字列表；空 = 未加入任何团队 → 不追加协作段）。 */
    teams: readonly string[]
    /** 同队成员（数字员工与真人；用于点名与 @）。 */
    teammates: readonly { name: string; kind: 'employee' | 'human'; isLead: boolean }[]
}

/** 协作协议 section 标题（assemble sections 里的稳定标识）。 */
export const EMPLOYEE_COLLAB_SECTION_TITLE = 'dasep:employee-collab'

/**
 * 协作协议 prompt 段（P2/S30 · M10 修复）：把「你在团队里、同队有谁、怎么汇报」写进 persona。
 *
 * 背景：此前模型不知道自己在团队里、也不知道该向谁汇报（三条协作闭环全断在「没人告诉它」）。
 * 由 dasep-employee-assembly 在员工会话 assemble 时 push（persona 段之后）；
 * 未加入团队 / 查库失败 → 调用方不 push（零开销）。
 */
export function buildCollabProtocolSection(info: CollabInfo): { title: string; text: string } {
    const empPeers = info.teammates.filter((t) => t.kind === 'employee')
    const humanPeers = info.teammates.filter((t) => t.kind === 'human')
    const roster = [
        ...empPeers.map((t) => (t.isLead ? `${t.name}（Lead）` : t.name)),
        ...humanPeers.map((t) => `${t.name}（真人）`),
    ].join('、')
    return {
        title: EMPLOYEE_COLLAB_SECTION_TITLE,
        text:
            `[团队协作] 你属于团队：${info.teams.join('、')}。同队成员：${roster}。` +
            '协作规则：' +
            '①接到任务后用 task_report 汇报进展（重要节点必须报，失败带 error 原因），完成后用 task_complete 总结收尾——不回报 = 真人和 Lead 认为你没干活；' +
            '②需要同事配合时用 teammate_message 点名沟通；' +
            '③要在团队里讨论、同步或提问时用 team_chat_say 在团队聊天室发言。',
    }
}
