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
    /**
     * 求助挂起（2026-11-01）：员工卡住时**唯一**该用的工具。
     * 它把任务置 `ask_state='waiting'`（SLA 暂停）并把问题投给 Lead/真人，答复后自动恢复。
     */
    'task_ask',
    'task_list_mine',
    'teammate_message',
    'team_chat_say',
    /**
     * 员工转派 / 协办（2026-11-22）：把本人名下任务转给同事，或请同事协办一条子任务。
     * 与 Lead 的 task_assign 区别：只能动自己名下的任务，不能给别人派新活。
     */
    'task_delegate',
    /**
     * 读团队聊天室（2026-10-29 补）：此前员工只有 `team_chat_say`（写），没有读——
     * 群消息对员工只是单向投喂口，被 @ 的人看不到前文、也不知道 Lead/同事已经说过什么。
     * 与 `task_list_mine` 同款「只读、只看自己团队」，不引入越权面。
     */
    'team_chat_read',
    /**
     * 常驻职责自管（2026-11-27）：员工自己判断哪项工作是周期性的，自己给自己建/改/停职责。
     * 归属**强制为调用者本人**（execute 从 agent 反查 employeeId，schema 不暴露 employeeId）
     * —— 管家也有这个工具，但只能建管家自己的职责，不能替其他员工建。
     */
    'routine_manage',
] as const

export type EmployeeCollabToolId = (typeof EMPLOYEE_COLLAB_TOOL_IDS)[number]

/** 协作工具名集合（wire 过滤共用；调用方直接复用，避免每轮重建）。 */
export const EMPLOYEE_COLLAB_TOOL_SET: ReadonlySet<string> = new Set<string>(EMPLOYEE_COLLAB_TOOL_IDS)

/**
 * Lead 专属协作工具（P4/S33）：只有 `kind='lead'` 的员工会话可见。
 *
 * 为什么不进 `EMPLOYEE_COLLAB_TOOL_IDS`：那 6 个是**每个员工都要有的协作必需面**，
 * 组群/派活/查全队/叫停是 Lead 的能力 —— 普通员工看到却用不了（execute 会拒）只会污染它的动作空间。
 * 可见性由装配层按 `kind` 摘除（非 Lead 会话不过 wire），execute 再兜一层身份校验。
 *
 * ## 为什么是这六件（2026-10-29 补，群聊十问的 Q3/Q4/Q5/Q6 共同解）
 *
 * 此前 Lead 只有 `team_form`（组群）：拿到「把 X 做了」之后它**没有任何动作能把活派下去**，
 * 只能靠「回复里 @ 某人」→ 意图消费者只取 `mentions[0]`、且子任务来自 `planGoalTasks(真人原文)`，
 * Lead 自己的分工方案被整个丢掉；问「任务什么状态」它更没有读全队的工具，只能编。
 * 四个工具就是补上这段：派活（assign）/ 看板（status）/ 叫停（cancel）/ 组群（form）。
 *
 * 后两个（`team_pending_approvals` / `approval_decide`）是**审批代理**：员工卡在授权上时，
 * Lead 是唯一在线的「管理者」——它不接手，那条请求就只能等 30 分钟超时被拒。
 * 但代批有严格边界（只批低危写文件类），边界判定在 `employee-approvals.ts` 的 `policyOf`。
 */
export const EMPLOYEE_LEAD_TOOL_IDS = [
    'team_form',
    'task_assign',
    'task_update',
    'task_answer',
    'team_task_status',
    'task_cancel',
    'team_pending_approvals',
    'approval_decide',
    /**
     * 2026-11-09：一句话建数字员工团队。拆两步是安全边界 ——
     * preview 只出草案，commit 才写库，中间必须隔一次真人确认。
     */
    'team_provision_preview',
    'team_provision_commit',
    /**
     * 2026-12-01：创建员工并加入当前团队（不新建团队）。与建团队一样是持久写入，
     * Lead 专属 + 工具内二次真人确认，普通员工不可见。
     */
    'employee_create',
] as const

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
/**
 * 2026-11-09：建团队两工具定向豁免能力裁剪。
 *
 * 为什么单独开一个集合而不改 `EMPLOYEE_COLLAB_TOOL_ALL`：后者是「light 档豁免」清单，
 * 改它等于把全部 Lead 工具的能力轴行为一起改掉，影响面远大于本次需求。
 * 这里只让两个新工具不被 `employeeDenyTools` 摘掉；非 Lead 会话仍由
 * `employee-assembly.ts` 按 `EMPLOYEE_LEAD_TOOL_IDS` 从 wire 摘除，execute 内还有身份校验。
 */
export const TEAM_PROVISION_TOOL_IDS = ['team_provision_preview', 'team_provision_commit', 'employee_create'] as const
const TEAM_PROVISION_TOOL_SET: ReadonlySet<string> = new Set<string>(TEAM_PROVISION_TOOL_IDS)

export function keepCollabTools(deny: readonly string[]): string[] {
    return deny.filter((n) => !EMPLOYEE_COLLAB_TOOL_SET.has(n) && !TEAM_PROVISION_TOOL_SET.has(n))
}

/**
 * Lead 专属工具的能力轴豁免：Lead 会话不得把 team_task_status / task_assign /
 * team_chat_say 等协作工具摘掉 —— 提示词要求它「先看板再派活再播报」，
 * wire 上却没有这些工具，模型只能在正文里说「我先看一下…」然后空转超时。
 * 非 Lead 仍保留 deny（execute 侧也有身份校验，两层互不依赖）。
 *
 * ⚠️ 这是一处**有意的例外**：Lead 的协作工具绕过了员工「能力白名单」（effectiveAllow）。
 * 取舍理由：管家接不住活整个群就停摆，白名单在这里是次要约束。用户可见口径写在
 * 群设置页「团队协调者」下方的一行说明（TeamCreateForm），改这里要同步改那句文案。
 * 另：此函数只能救「wire 上已注册、被装配层 deny」的情况；若更早的档位裁剪
 * （dasep-auto-tool-profile 的 light 档）已把工具摘掉，这里无对象可救。
 */
export function keepLeadToolsFor(deny: readonly string[], isLead: boolean): string[] {
    return isLead ? deny.filter((n) => !EMPLOYEE_LEAD_TOOL_SET.has(n)) : [...deny]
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

/** task_ask 入参：taskId + 问题必填（问题越具体越快有答案）。 */
export function checkTaskAskArgs(args: Record<string, unknown>): CollabCheck<{ taskId: string; question: string }> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '传入你名下卡住的任务 id（task_list_mine 可查）。')
    if (!taskId.ok) return taskId
    const question = requireNonEmpty(args.question, 'question', '写清楚卡在哪、需要对方决定什么（越具体越快有答案）。')
    if (!question.ok) return question
    if (question.value.length > 2000) {
        return { ok: false, error: '问题过长（>2000 字），请精简后重发。' }
    }
    return { ok: true, value: { taskId: taskId.value, question: question.value } }
}

/**
 * task_answer 入参：taskId + 答复正文必填；`revisedDescription` 可选（2026-11-01，「答复即改任务」）。
 *
 * `revisedDescription` 的存在理由：员工卡住的常见原因是**要求本身有问题**（口径不明、范围画错）。
 * 此前 Lead 只能「答一句 + 再调一次 task_update」，实际用起来极易只答不改 —— 员工拿着旧要求
 * 继续跑，交付时才发现方向就错了。合成一个参数后，改要求变成答复动作的一部分，不再是第二件事。
 *
 * 语义与 `task_update.description` 一致：**整段替换**（不是追加）。空串/纯空白视为没给
 * （不把「清空说明」这种破坏性动作藏在一次答复里）。
 */
export function checkTaskAnswerArgs(
    args: Record<string, unknown>,
): CollabCheck<{ taskId: string; answer: string; revisedDescription?: string }> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '传入被求助任务的 id（team_task_status 可查）。')
    if (!taskId.ok) return taskId
    const answer = requireNonEmpty(args.answer, 'answer', '写清楚你的决定或补充信息，员工据此继续干活。')
    if (!answer.ok) return answer
    if (answer.value.length > 2000) {
        return { ok: false, error: '答复过长（>2000 字），请精简后重发。' }
    }
    const revisedDescription =
        typeof args.revisedDescription === 'string' && args.revisedDescription.trim() !== ''
            ? args.revisedDescription.trim()
            : undefined
    if (revisedDescription !== undefined && revisedDescription.length > 8000) {
        return { ok: false, error: '新的任务说明过长（>8000 字），请精简后重发（保留可验收的关键要求即可）。' }
    }
    return { ok: true, value: { taskId: taskId.value, answer: answer.value, revisedDescription } }
}

// ---------------------------------------------------------------------------
// 2026-11-07 交付物快照断言（task_complete 的「不许自报成功」闸门）
// ---------------------------------------------------------------------------

/** 断言输入：交付前任务板的**当前快照** + 员工自报小结。刻意不接收任何外部文件/工具回执，
 *  因为模块 backend 拿不到 DSH 会话里的工具调用记录 —— 能确定性验证的就是任务板自己的状态。 */
export interface DeliverableSnapshotInput {
    /** 交付前已有的检查点（来自 task_report；null = 一次都没汇报过）。 */
    checkpoint: { note: string; stage?: string; at: number } | null
    /** 验收态：'rejected' = 被打回后返工重交，允许不要求新的进度汇报。 */
    reviewState: 'submitted' | 'accepted' | 'rejected' | null
    /** 失败重试计数（有失败归因也算做过事）。 */
    retryCount: number
    /** 员工自报的完成小结。 */
    summary: string
}

export interface DeliverableVerdict {
    /** false = 存在硬伤；strict 档据此拒绝交付。 */
    ok: boolean
    /** 硬伤清单（会展示给员工，让他知道要补什么）。 */
    violations: string[]
    /** 软信号，只留痕给验收人，不拦截。 */
    hints: string[]
}

/** 占位式小结：模型最常见的「报成功但没干活」。 */
const PLACEHOLDER_SUMMARY_RE = /^(已完成|完成|做完了|好了|搞定|已处理|任务完成|done|ok|finished)[\s。.!！~、,，]*$/i

/**
 * 状态快照断言。三条硬判据，全部确定性、不烧模型、不读外部文件：
 *  ① 小结不能是空 / 占位词 / 太短 / 全标点 —— 员工得说清产出是什么；
 *  ② 交付前必须有**过程证据**：至少一次真实 `task_report` 进度汇报（检查点 note 非空
 *     且 stage 不是 'done'），或是被打回后返工重交，或曾记录过失败重试。
 *     关键是必须在写 `stage='done'` 检查点**之前**调用，否则检查点会自己给自己作证；
 *  ③ 小结里有没有「交付位置 / 产出物」线索 → 只记 hints，不拦（避免误伤纯结论型任务）。
 *
 * 为什么不用「完成哨兵 token」：那串 token 一旦出现在注入提示词里会被输入回显自触发，
 * 结构化工具调用 + 状态快照比它可靠（资料里最常见的静默失败就是 agent 报成功、退出码 0、
 * 文件其实是空的 —— 这里至少要求「交付前真的有过活动痕迹」）。
 */
export function checkDeliverableSnapshot(input: DeliverableSnapshotInput): DeliverableVerdict {
    const violations: string[] = []
    const hints: string[] = []
    const summary = typeof input.summary === 'string' ? input.summary.trim() : ''
    if (summary.length < 12) violations.push('完成小结少于 12 字，没写清产出物或结论')
    if (PLACEHOLDER_SUMMARY_RE.test(summary)) violations.push('完成小结只是占位词（如「已完成」），没有实际交付内容')
    if (!/[\u4e00-\u9fa5a-zA-Z0-9]/.test(summary)) violations.push('完成小结全是标点或符号')

    const cp = input.checkpoint
    const hasRealReport =
        cp !== null && typeof cp.note === 'string' && cp.note.trim() !== '' && cp.stage !== 'done'
    const rework = input.reviewState === 'rejected'
    const hadFailure = Number(input.retryCount) > 0
    if (!hasRealReport && !rework && !hadFailure) {
        violations.push('交付前没有任何进度汇报（task_report）、返工或失败记录，无法证明活真的做过')
    }

    if (!/(\/|\\)|\.(md|txt|docx?|xlsx?|csv|json|ya?ml|pdf|png|jpe?g|py|tsx?|js|sql|html?)\b|已(写入|生成|保存|提交|导出|创建|更新)|(产出物|交付位置|附件|清单|文档|表格|报告|文件|链接|结论|代码|脚本|记录)/i.test(summary)) {
        hints.push('小结里未见明确的产出物 / 交付位置线索，验收时请人工核对')
    }
    return { ok: violations.length === 0, violations, hints }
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

/** task_delegate 入参：本人名下任务 + 接收同事 + 模式；note 可选交接说明。 */
export interface TaskDelegateArgs {
    taskId: string
    toName: string
    mode: 'forward' | 'assist'
    note?: string
}

/**
 * task_delegate 参数校验（员工转派 / 协办）。
 * - `forward`：把这条任务的负责人换成对方（原任务不新建）；
 * - `assist`：为这条任务新建一条协办子任务派给对方（原任务仍归自己）。
 */
export function checkTaskDelegateArgs(args: Record<string, unknown>): CollabCheck<TaskDelegateArgs> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '用 task_list_mine / team_task_status 查任务 id。')
    if (!taskId.ok) return taskId
    const toName = requireNonEmpty(args.toName, 'toName', '填写接手同事的员工名（花名册上的名字）。')
    if (!toName.ok) return toName
    const rawMode = typeof args.mode === 'string' ? args.mode.trim() : ''
    const mode: TaskDelegateArgs['mode'] = rawMode === 'forward' ? 'forward' : 'assist'
    const note = typeof args.note === 'string' && args.note.trim() !== '' ? args.note.trim() : undefined
    if (note !== undefined && note.length > 2000) {
        return { ok: false, error: '交接说明过长（>2000 字），请精简后重试。' }
    }
    return { ok: true, value: { taskId: taskId.value, toName: toName.value, mode, note } }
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

/** team_chat_read 入参：teamName 可选（只属于一个团队时可省）；limit 可选（1..50）。 */
export function checkTeamChatReadArgs(args: Record<string, unknown>): CollabCheck<{ teamName?: string; limit: number }> {
    const teamName = typeof args.teamName === 'string' && args.teamName.trim() !== '' ? args.teamName.trim() : undefined
    const raw = args.limit
    let limit = 20
    if (raw !== undefined && raw !== null && raw !== '') {
        const n = typeof raw === 'number' ? raw : Number(raw)
        if (!Number.isInteger(n) || n < 1 || n > 50) return { ok: false, error: '参数 limit 必须为 1-50 的整数（默认 20）。' }
        limit = n
    }
    return { ok: true, value: { teamName, limit } }
}

/** team_form 入参（P4/S33）：目标文本必填；队名/人数上限可选。 */
export interface TeamFormArgs {
    goal: string
    teamName?: string
    maxMembers?: number
    /**
     * 团队工作空间（2026-10-29）：绝对路径。建团队时一并落库 → 成员的任务会话以它为 cwd
     * （DSH 沙箱可写边界）。不传 = 不配置（会话回落默认 cwd，行为同旧版）。
     */
    workspacePath?: string
}

/** team_form 参数校验（goal 非空；maxMembers 1..32；队名 ≤40 字；工作空间须绝对路径）。 */
export function checkTeamFormArgs(args: Record<string, unknown>): CollabCheck<TeamFormArgs> {
    const goal = requireNonEmpty(args.goal, 'goal', '用一句话说清这个团队要完成什么目标（用于选人匹配，越具体越准）。')
    if (!goal.ok) return goal
    const teamNameRaw = typeof args.teamName === 'string' ? args.teamName.trim() : ''
    if (teamNameRaw.length > 40) return { ok: false, error: '团队名过长（>40 字），请精简。' }
    // 工作空间：只收绝对路径（相对路径会随进程 cwd 漂移，等于没配）；超长按非法处理。
    const wsRaw = typeof args.workspacePath === 'string' ? args.workspacePath.trim() : ''
    if (wsRaw.length > 512) return { ok: false, error: '参数 workspacePath 过长（>512 字）。' }
    if (wsRaw !== '' && !isAbsolutePath(wsRaw)) {
        return { ok: false, error: '参数 workspacePath 必须是绝对路径（如 D:\\\\work\\\\team-a 或 /home/me/team-a）。' }
    }
    const maxRaw = args.maxMembers
    let maxMembers: number | undefined
    if (maxRaw !== undefined && maxRaw !== null && maxRaw !== '') {
        const n = typeof maxRaw === 'number' ? maxRaw : Number(maxRaw)
        if (!Number.isInteger(n) || n < 1 || n > 32) return { ok: false, error: '参数 maxMembers 必须为 1-32 的整数。' }
        maxMembers = n
    }
    return {
        ok: true,
        value: { goal: goal.value, teamName: teamNameRaw === '' ? undefined : teamNameRaw, maxMembers, ...(wsRaw === '' ? {} : { workspacePath: wsRaw }) },
    }
}

/**
 * 绝对路径判定（跨平台，纯字符串——契约层零 Node 依赖）：
 * Windows 盘符（`C:\` / `D:/`）或 UNC（`\\server\share`）；POSIX（`/`）。
 */
export function isAbsolutePath(p: string): boolean {
    if (p.startsWith('/')) return true
    if (/^[A-Za-z]:[\\/]/.test(p)) return true
    return p.startsWith('\\\\')
}

/* ── Lead 专属工具入参（2026-10-29）────────────────────────────────────────────── */

/** task_assign 单条指派（一条 = 一个员工 + 一个任务）。 */
export interface TaskAssignItem {
    assignee: string
    title: string
    description?: string
    /** 前置任务 id（须同团队；用于「先调研再动笔」这类串行） */
    after?: string
}

/** task_assign 入参：tasks 非空数组；teamName 可选（Lead 属多团队时必填）。 */
export interface TaskAssignArgs {
    teamName?: string
    tasks: TaskAssignItem[]
    /**
     * 可选：本批任务合起来要达成什么（真人那句话的目标）。
     *
     * 2026-11-26 用户口径：任务板里「一句话派 5 件事」应该是**一个任务 + 5 个子任务**。
     * 一次派 ≥2 条时，这里填的内容就是那条父任务的标题；不填则回落
     * 「<首条标题> 等 N 项」。单条派发不用填 —— 它自己就是一个任务，不必套一层壳。
     */
    goal?: string
    /**
     * 2026-12-03：本批任务依据的「历史任务引用」id（群聊 # 引用）。
     * 只作材料溯源，不是执行依赖；store 会校验同团队 UUID。
     */
    sourceTaskIds?: string[]
}

/** 单次最多派几个任务（防一次调用把任务板刷满，也防 Lead 幻觉展开成几十条）。 */
export const TASK_ASSIGN_MAX_ITEMS = 8

/**
 * 「绝不可能当任务标题」的短词表（寒暄 / 确认 / 附和）。
 *
 * 用途：`task_assign` 入参层拦住「把真人一句『收到』当成一条任务」。
 * 刻意只收整串精确命中的极短词——标题里只要还有别的字（「收到后整理周报」）就不拦。
 * 与 `domain/intent.ts` 的 `ACKNOWLEDGEMENTS` 同源语义，但本文件保持零依赖（前端也 import 它）。
 */
const NON_TASK_TITLE_WORDS: ReadonlySet<string> = new Set([
    '收到', '收到了', '好的', '好', '好嘞', '行', '可以', '没问题', '嗯', '嗯嗯', '哦', '哦哦',
    '了解', '明白', '明白了', '知道了', '懂了', '谢谢', '多谢', '感谢', '辛苦了', '辛苦',
    '在吗', '在不在', '你好', '您好', 'ok', 'okay', 'hi', 'hello', '嗨', '早', '早上好', '下午好', '晚上好',
    '哈哈', '哈哈哈', '嘿嘿', '继续', '开始', '动手', '干吧',
])

/* ── 选人框选项解析（2026-12-08）──────────────────────────────────────────────── */

/** 选人框「创建新员工」选项文案（真源；employee-collab-tools 直接引用，避免两处漂移）。 */
export const ASSIGNEE_CREATE_LABEL = '＋ 创建新员工（加入本群）'

/** 选人框「拒绝指定」选项文案（真人主动选它才允许管家自动挑人）。 */
export const ASSIGNEE_SKIP_LABEL = '拒绝指定（由管家自动指派最合适的人）'

export type AssigneeChoiceMatch =
    | { kind: 'create' }
    | { kind: 'skip' }
    | { kind: 'existing'; name: string }
    /** 认不出选了哪一项 —— 调用方**必须**当作「没答」，不能猜、不能自动改派。 */
    | { kind: 'unknown' }

/**
 * 选人框回传 label → 结构化结果（纯函数，唯一解析点）。
 *
 * 为什么单独抽出来：这里决定「真人到底选了什么」，旧实现用 `label === 常量` 精确比较，
 * 前端回传的 label 只要差一个「＋」或一个空格就落空 → 再按员工名 startsWith 也找不到
 * → 静默当成「拒绝指定」→ 管家自动挑人派活。真人看到的是
 * 「我明明选了创建，结果派给了别人」（2026-12-08 16:44 实录）。
 *
 * 归一化只清掉展示层噪声（空白 / 全角空格 / 加号 / 间隔号），不模糊到会误命中的程度：
 * 「创建新员工」「拒绝指定」这两个短语在可选 label 里不会出现在员工名中。
 */
export function matchAssigneeChoiceLabel(
    label: string,
    candidateNames: readonly string[],
): AssigneeChoiceMatch {
    const raw = typeof label === 'string' ? label : ''
    if (raw.trim() === '') return { kind: 'unknown' }
    const norm = (s: string): string => s.replace(/[\s\u3000＋+·]/gu, '').trim()
    if (raw.includes('创建新员工') || norm(raw) === norm(ASSIGNEE_CREATE_LABEL)) return { kind: 'create' }
    if (raw.includes('拒绝指定') || norm(raw) === norm(ASSIGNEE_SKIP_LABEL)) return { kind: 'skip' }
    const hit = candidateNames.find(
        (name) => name !== '' && (raw.startsWith(name) || norm(raw).startsWith(norm(name))),
    )
    return hit === undefined ? { kind: 'unknown' } : { kind: 'existing', name: hit }
}

/**
 * `after` 前置依赖引用解析（纯函数，唯一解析点）。
 *
 * 2026-12-09 实证：Lead 拆串行任务时把 `after` 传成**前置任务的标题**
 * （如「H5 官网首页静态页面工程实现」）而非 taskId，`taskBoard.get()` 对非 UUID
 * 直接抛错 → 这条被判失败、整批退化成并行 → 前置刚开始后继就一起 claim 成「进行中」，
 * 用户看到「依赖任务在前置刚开工时就显示执行中」。
 *
 * 解析顺序（都要求唯一命中，绝不猜）：
 *  1. 合法 UUID → 原样返回（既有行为）；
 *  2. 标题精确匹配（去掉空白/全角空格/标点噪声后比较）；
 *  3. 标题互相包含 —— 仅当**唯一**一条候选命中才认，多条命中返回 undefined 让调用方按
 *     「前置任务不唯一」失败处理，绝不随便挑一条把依赖挂错。
 */
export function resolveAfterTaskRef(
    ref: string,
    candidates: readonly { id: string; title: string }[],
): string | undefined {
    const raw = typeof ref === 'string' ? ref.trim() : ''
    if (raw === '') return undefined
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    if (uuidRe.test(raw)) return raw
    const norm = (s: string): string =>
        s.replace(/[\s\u3000＋+·（）()《》「」『』\[\]【】:：,，。.、\-—_]/gu, '').trim().toLowerCase()
    const key = norm(raw)
    if (key === '') return undefined
    const exact = candidates.filter((c) => norm(c.title) === key)
    if (exact.length === 1) return exact[0]!.id
    if (exact.length > 1) return undefined
    // 简写标题（「H5 官网首页静态页面实现」vs 正式标题「…工程实现（Vue3+Vite+TS+SCSS）」）
    // 双向包含经常都不成立，改用 2-gram 特征重叠：取重叠分最高的那条，且必须与次高拉开
    // 差距（≥2 分），避免两条都很像时随便挑一条挂错依赖。
    const features = (s: string): Set<string> => {
        const out = new Set<string>()
        const t = norm(s)
        const ascii = t.match(/[a-z0-9]{2,}/gu) ?? []
        for (const w of ascii) out.add(w)
        const cjk = t.replace(/[a-z0-9]/gu, '')
        for (let i = 0; i + 1 < cjk.length; i += 1) out.add(cjk.slice(i, i + 2))
        return out
    }
    const refF = features(raw)
    const scored = candidates
        .map((c) => {
            let score = 0
            for (const f of features(c.title)) if (refF.has(f)) score += 1
            return { id: c.id, score }
        })
        .filter((x) => x.score >= 3)
        .sort((a, b) => b.score - a.score)
    if (scored.length === 0) return undefined
    if (scored.length > 1 && scored[0]!.score === scored[1]!.score) return undefined
    return scored[0]!.id
}

/**
 * 「真人已在选人框拍板派活」判据：本批 goal/标题是否与某条 human-board 任务同目标。
 *
 * 2026-12-09 实证：真人选了「前端开发工程师」、系统建了 human-board 任务
 * 「根据工作目录下的相关文档，实现首页静态H5设计页」，10 秒后 Lead 会话又调
 * task_assign 拆出「H5 官网首页静态页面工程实现…」等两条给任务执行专员 ——
 * notifyLead 的文字劝阻（模型自律）挡不住，必须后端确定性拦截。
 *
 * 判据刻意保守：提取中文 2-gram + 连续 ASCII 词作为特征，要求**至少 2 个共同特征**
 * 且覆盖率达到阈值，避免「同团队近期任意两条任务」被误判成重复派发。
 */
export function looksLikeSameGoal(humanTitle: string, candidate: string): boolean {
    const features = (s: string): Set<string> => {
        const out = new Set<string>()
        const norm = s.toLowerCase().replace(/[\s\u3000（）()《》「」『』\[\]【】:：,，。.、；;!！?？\-—_+＋·]/gu, '')
        const ascii = norm.match(/[a-z0-9]{2,}/gu) ?? []
        for (const w of ascii) out.add(w)
        const cjk = norm.replace(/[a-z0-9]/gu, '')
        for (let i = 0; i + 1 < cjk.length; i += 1) out.add(cjk.slice(i, i + 2))
        return out
    }
    const a = features(humanTitle)
    const b = features(candidate)
    if (a.size === 0 || b.size === 0) return false
    let shared = 0
    for (const f of a) if (b.has(f)) shared += 1
    // 两个特征起判（如「H5」「首页」「静态」），覆盖率过小不算（避免「的/了/任务」这类噪声）。
    return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.12
}

/**
 * task_assign 参数校验。
 *
 * 一次调用带上「谁 + 干什么」，只建**显式列出**的任务 —— 不再走 `planGoalTasks(真人原文)`
 * 那种「按原文自动拆」的路径（那条路会把 Lead 自己的分工方案丢掉）。
 */
/**
 * @param maxItems 单次派单上限（缺省 TASK_ASSIGN_MAX_ITEMS；模块设置
 *   employeeModule.assign.maxItemsPerCall 由调用方传入，配置页可调）。
 */
export function checkTaskAssignArgs(args: Record<string, unknown>, maxItems: number = TASK_ASSIGN_MAX_ITEMS): CollabCheck<TaskAssignArgs> {
    const teamName = typeof args.teamName === 'string' && args.teamName.trim() !== '' ? args.teamName.trim() : undefined
    // 父任务标题（2026-11-26）：可选，缺省由调用方按「首条标题 等 N 项」兜底。
    const goal = typeof args.goal === 'string' && args.goal.trim() !== '' ? args.goal.trim() : undefined
    // 材料溯源 id：只收合法 UUID，脏值静默丢弃（不让模型幻觉 id 把整批派发搞挂）。
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    const sourceTaskIds = Array.isArray(args.sourceTaskIds)
        ? [...new Set(args.sourceTaskIds.filter((x): x is string => typeof x === 'string' && uuidRe.test(x)))]
        : undefined
    const raw = args.tasks
    if (!Array.isArray(raw) || raw.length === 0) {
        return {
            ok: false,
            error: '参数 tasks 必须是非空数组，每项形如 {"assignee":"员工名","title":"任务标题","description":"可选细节"}。',
        }
    }
    const cap = Number.isFinite(maxItems) && maxItems > 0 ? Math.floor(maxItems) : TASK_ASSIGN_MAX_ITEMS
    if (raw.length > cap) {
        return { ok: false, error: `一次最多派 ${cap} 个任务（本次 ${raw.length} 个），请拆成多次调用。` }
    }
    const tasks: TaskAssignItem[] = []
    for (const [index, item] of raw.entries()) {
        if (item === null || typeof item !== 'object') return { ok: false, error: `tasks[${index}] 必须是对象。` }
        const rec = item as Record<string, unknown>
        const assignee = requireNonEmpty(rec.assignee, `tasks[${index}].assignee`, '填同队员工的准确名字（花名册上的名字）。')
        if (!assignee.ok) return assignee
        const title = requireNonEmpty(rec.title, `tasks[${index}].title`, '用一句话说清要交付什么。')
        if (!title.ok) return title
        // 2026-12-08 用户实录：管家把真人在群里回的「1」（对选项的回答）当成了任务标题，
        // 建出一条叫「1」的任务、再派给毫不相干的员工（群里播「已创建任务「1」」）。
        // 选项号 / 单个序号绝不可能是可验收的交付物描述 —— 在入参层直接拦掉，
        // 并把「按选项执行」的正确做法写进错误里让模型自己纠正。
        if (/^\s*(?:选项|方案|第)?\s*[1-9一二三四五六七八九十]\s*[.、)）项号]?\s*$/u.test(title.value)) {
            return {
                ok: false,
                error:
                    `tasks[${index}].title「${title.value}」是真人回复的选项号，不是任务标题。` +
                    '若他刚在回答你上一条列出的选项，请按那个选项直接执行（例如补建岗位用 employee_create、' +
                    '指定现有成员就直接派给那个人），不要把它当成一条新任务，也不要派给选项之外的人。',
            }
        }
        // 同类事故的另一面：标题是纯寒暄/确认（「收到」「好的」「嗯」）—— 那是对话，不是交付物。
        // 这个集合刻意只收「绝不可能当标题」的短词，判不准一律放行（漏建的代价高于多建一条）。
        if (NON_TASK_TITLE_WORDS.has(title.value.trim().toLowerCase())) {
            return {
                ok: false,
                error:
                    `tasks[${index}].title「${title.value}」是一句对话（寒暄/确认），不是任务。` +
                    '请不要为它建任务：真人只是在回应你，按上下文继续即可；确实有新活就先把要交付什么写成一句可验收的描述。',
            }
        }
        const description = typeof rec.description === 'string' && rec.description.trim() !== '' ? rec.description.trim() : undefined
        const after = typeof rec.after === 'string' && rec.after.trim() !== '' ? rec.after.trim() : undefined
        tasks.push({ assignee: assignee.value, title: title.value, description, after })
    }
    return { ok: true, value: { teamName, tasks, goal, sourceTaskIds } }
}

/** team_task_status 入参：teamName 可选；includeCompleted 可选；limit 可选（1..80，默认 40）。 */
export function checkTeamTaskStatusArgs(args: Record<string, unknown>): CollabCheck<{ teamName?: string; includeCompleted: boolean; limit: number }> {
    const teamName = typeof args.teamName === 'string' && args.teamName.trim() !== '' ? args.teamName.trim() : undefined
    const includeCompleted = args.includeCompleted === true
    const raw = args.limit
    let limit = 40
    if (raw !== undefined && raw !== null && raw !== '') {
        const n = typeof raw === 'number' ? raw : Number(raw)
        if (!Number.isInteger(n) || n < 1 || n > 80) return { ok: false, error: '参数 limit 必须为 1-80 的整数（默认 40）。' }
        limit = n
    }
    return { ok: true, value: { teamName, includeCompleted, limit } }
}

/** task_cancel 入参：taskId 必填；reason 可选（会写进任务检查点，员工能看到为什么停）。 */
export function checkTaskCancelArgs(args: Record<string, unknown>): CollabCheck<{ taskId: string; reason?: string }> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '用 team_task_status 查任务 id。')
    if (!taskId.ok) return taskId
    const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : undefined
    return { ok: true, value: { taskId: taskId.value, reason } }
}

/**
 * task_update 入参（2026-11-01）：taskId 必填，其余三项**至少给一个**。
 *
 * 为什么单开一个工具而不是扩 `task_assign`：改一条已存在的任务和新建一批任务是两种意图，
 * 混在一个工具里模型会退化成「改也重派一遍」（taskId 变了、群聊任务卡与依赖链都断）。
 *
 * 只允许改「没开工」的任务：开工后改标题/换人，员工正在写的东西就对不上了；
 * 那时该用 `teammate_message` 追加指示。
 */
export function checkTaskUpdateArgs(
    args: Record<string, unknown>,
): CollabCheck<{ taskId: string; title?: string; description?: string; assignee?: string }> {
    const taskId = requireNonEmpty(args.taskId, 'taskId', '用 team_task_status 查任务 id。')
    if (!taskId.ok) return taskId
    const title = typeof args.title === 'string' && args.title.trim() !== '' ? args.title.trim() : undefined
    const description = typeof args.description === 'string' && args.description.trim() !== '' ? args.description.trim() : undefined
    const assignee = typeof args.assignee === 'string' && args.assignee.trim() !== '' ? args.assignee.trim() : undefined
    if (title === undefined && description === undefined && assignee === undefined) {
        return { ok: false, error: 'task_update 至少要改一项：title（标题）/ description（说明）/ assignee（换负责人）。' }
    }
    return { ok: true, value: { taskId: taskId.value, title, description, assignee } }
}

/** team_pending_approvals 入参：teamName 可选（Lead 属多团队时必填）。只读。 */
export function checkTeamPendingApprovalsArgs(args: Record<string, unknown>): CollabCheck<{ teamName?: string }> {
    const teamName = typeof args.teamName === 'string' && args.teamName.trim() !== '' ? args.teamName.trim() : undefined
    return { ok: true, value: { teamName } }
}

/** approval_decide 入参：askId 必填；allow 必填布尔；reason 可选（写进审计与聊天室播报）。 */
export function checkApprovalDecideArgs(
    args: Record<string, unknown>,
): CollabCheck<{ askId: string; allow: boolean; reason?: string }> {
    const askId = requireNonEmpty(args.askId, 'askId', '用 team_pending_approvals 查授权请求 id。')
    if (!askId.ok) return askId
    if (typeof args.allow !== 'boolean') {
        return { ok: false, error: '参数 allow 必须为布尔值：true=允许这次操作，false=拒绝。' }
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : undefined
    return { ok: true, value: { askId: askId.value, allow: args.allow, reason } }
}

/** 每人最多几条常驻职责（防模型每轮重复建同名职责把库刷满）。 */
export const EMPLOYEE_ROUTINE_MAX_PER_EMPLOYEE = 20

/**
 * routine_manage 入参（2026-11-27）。
 *
 * 归属**不在入参里**：employeeId 由 execute 从 agent 反查，模型无法指定替别人建。
 * action=upsert 时必须给 name + prompt + frequency（结构校验在这里，频率字段合法性
 * 由工具层调 common 的 validateFrequency，两层分开因为本契约文件零 import）。
 */
export type RoutineManageAction = 'list' | 'upsert' | 'remove' | 'toggle'

export interface RoutineManageArgs {
    action: RoutineManageAction
    /** remove/toggle 必填：职责 id（list 拿到的 id）。 */
    id?: string
    /** upsert 必填：职责名（同名 = 更新，异名 = 新建）。 */
    name?: string
    /** upsert 必填：唤醒时投给员工的完整指令。 */
    prompt?: string
    /** upsert 必填：Frequency 契约对象（mode/kind/time/weekdays/…）。 */
    frequency?: Record<string, unknown>
    /** upsert 可选：Validity 契约对象；不给 = 长期有效。 */
    validity?: Record<string, unknown>
    /** toggle 必填：true=启用 / false=暂停。 */
    enabled?: boolean
}

export function checkRoutineManageArgs(args: Record<string, unknown>): CollabCheck<RoutineManageArgs> {
    const action = args.action
    if (action !== 'list' && action !== 'upsert' && action !== 'remove' && action !== 'toggle') {
        return { ok: false, error: '参数 action 必须是 list / upsert / remove / toggle 之一。' }
    }
    if (action === 'list') return { ok: true, value: { action } }

    if (action === 'remove' || action === 'toggle') {
        const id = requireNonEmpty(args.id, 'id', '先用 routine_manage 的 list 查到职责 id。')
        if (!id.ok) return id
        if (action === 'toggle' && typeof args.enabled !== 'boolean') {
            return { ok: false, error: '参数 enabled 必须是布尔值：true=启用，false=暂停。' }
        }
        return { ok: true, value: { action, id: id.value, ...(action === 'toggle' ? { enabled: args.enabled as boolean } : {}) } }
    }

    const name = requireNonEmpty(args.name, 'name', '给这项职责起个稳定名字（如「每周差评周报」），下次说同一件事就会更新而不是重建。')
    if (!name.ok) return name
    const prompt = requireNonEmpty(args.prompt, 'prompt', '写清到点后具体要做什么、产出什么（完整一句话，不是人设）。')
    if (!prompt.ok) return prompt
    const frequency = args.frequency
    if (frequency === null || typeof frequency !== 'object' || Array.isArray(frequency)) {
        return { ok: false, error: '参数 frequency 必须是对象，形如 {"mode":"cycle","kind":"weekly","time":"18:00","weekdays":[4]}。' }
    }
    const validity = args.validity === null || typeof args.validity !== 'object' || Array.isArray(args.validity)
        ? undefined
        : (args.validity as Record<string, unknown>)
    return {
        ok: true,
        value: { action, name: name.value, prompt: prompt.value, frequency: frequency as Record<string, unknown>, ...(validity === undefined ? {} : { validity }) },
    }
}

/** 协作面（assembly 查库组装：所属团队 + 同队成员；M10 数据源）。 */
export interface CollabInfo {
    /** 员工所属团队（名字列表；空 = 未加入任何团队 → 不追加协作段）。 */
    teams: readonly string[]
    /** 同队成员（数字员工与真人；用于点名与 @）。 */
    teammates: readonly { name: string; kind: 'employee' | 'human'; isLead: boolean }[]
    /**
     * 我自己是不是 Lead（2026-10-29）：true 时追加 Lead 专属协议段（派活/看板/叫停三件套）。
     * 可选 —— host 不传按 false（退化成普通员工协议，不会误导模型去调它没有的工具）。
     */
    selfIsLead?: boolean
    /**
     * 最近授权处理记录（2026-10-29：回灌，防重复问/重复批）。
     * host 从 audit 表查（approval/decide-tool + approval/respond），**预渲染成文本行** ——
     * 契约层不认识 audit 形状。仅 selfIsLead=true 且非空时追加进协议段。
     */
    recentApprovalNotes?: readonly string[]
    /**
     * 当前会话的工作空间（2026-11-27 重构）：群会话（含任务）= 当前群根；私聊 = 员工个人空间。
     * 也是沙箱可写边界。**必须由调用方按会话动态传入**（与 teamPrompt 同源），
     * 不再是「员工所属全部团队去重后恰好一个」那套多群就丢口径的老逻辑。
     */
    workspacePath?: string
    /** 工作空间归属（2026-11-27）：team=当前群级空间 / personal=员工个人空间；缺省按 team。 */
    workspaceScope?: 'team' | 'personal'
    /**
     * 当前会话所在群的群级提示词（2026-11-25）。
     *
     * ⚠️ 必须按**会话维度**取（`currentTeamIdsForSession`），不能取 `teams` 里的第一个：
     * `teams` 是「该员工所属的全部团队」，多群员工会拿到别的群的规矩，而且现象只是「口径不对」，
     * 极难在测试里发现。单聊/试聊恒不传（群设定只在群里生效）。
     */
    teamPrompt?: { team: string; text: string }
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
    /**
     * Lead 专属段（2026-10-29）：不写这段，Lead 拿到「把 X 做了」只会**说话**不会**派活**
     * —— 它此前唯一的动作是 team_form（组群），派活靠「回复里 @ 某人」被意图消费者猜。
     * 这里明确「先看板再派、派完播报、别凭印象答进度」三条动作纪律。
     */
    const leadRules = info.selfIsLead === true
        ? '【你是这个团队的 Lead，额外规则】' +
          '①有人布置目标时：先用 team_task_status 看板上已有什么（避免重复派活），再用 task_assign 把活拆成具体任务派给**具体的人**（一次可派多个，每项写清 assignee 与可验收的 title）；' +
          '②派完在团队聊天室（team_chat_say）用一段话播报分工，让真人看得见谁在做什么；' +
          '③有人问进度/要叫停时：先 team_task_status 看真实状态再回答（不要凭印象编），要停就用 task_cancel 并写 reason；' +
          '④团队里缺某个岗位/没有合适的人时，用 employee_create 创建一名新员工加入**当前群**再派活（写代码的岗位 sandboxMode 用 workspace-write，只读核查岗用 read-only），或用 task_assign 给已在册的员工；' +
          '**严禁在本群/任务会话里用 team_form 或 team_provision_preview/commit 另建团队群**——那会多出一个空群、员工进不了当前群；team_provision_* 只用于管家单聊里从零组建全新团队；' +
          '⑤执行活**绝对不要自己接**：你只做意图判定、拆解目标、选人指派、进度跟进与状态上报，**绝不在本群或任何任务会话里自己读文档、写代码、产出交付文件或替成员完成任务**；task_assign 的 assignee 必须填团队里擅长该项的在职员工，绝对不要填你自己的名字；团队缺人就 employee_create 建新员工加入当前群再派活，暂时无人可派就在群里说明并等真人确认，不要自己顶上；' +
          '⑥成员卡在「需要授权」时（有人问「他怎么不动了」、或你在 team_task_status 看到进度停滞）：先用 team_pending_approvals 看挂起请求，' +
          '低危的文件写入可用 approval_decide 放行/拒绝并写 reason；标了「必须真人确认」的（提权/命令/网络类）不要碰，在团队聊天室 @ 真人说明卡在哪。' +
          '⑦派活时区分串行与并行：串行任务（有严格先后、前一个没做完后一个不能动）→ 派给同一个人让他依次做，或给不同人时在每项加 after（前置任务 id）形成依赖，系统会等前置完成才解锁下一个；并行任务（彼此独立、可同时开工）→ 一次 task_assign 派给多个不同员工、不要加 after。' +
          '⑧要调整已经派出去、但**还没开工**的任务（改标题/说明/换人）：用 task_update 改那一条，不要 task_cancel 再重派 —— 重派会让任务 id 变、群聊任务卡和依赖链都断。已开工的任务改不了，只能 teammate_message 追加要求。' +
          '⑨有人用 task_ask 向你求助时，任务会挂起等他（SLA 暂停），必须用 task_answer 回答：他会照你这句话做，所以要写成可直接执行的指示，别写「你再想想」。团队任务板里 askWaiting=true 的就是在等你答的人。' +
          '⑩周期性职责必须**让负责人自己建**：你派活时若判断某项是固定周期重复的，在任务说明里提醒对方用 routine_manage 设成他自己的常驻职责；你**不要替别人建**——routine_manage 只能作用于你自己的职责。'
        : ''
    /**
     * 授权处理回灌（2026-10-29 §13.8 第 2 条）：Lead 批/拒过的授权只进了聊天室播报，
     * 下一轮 prompt 里没有记忆 → 容易重复问 / 重复批同一件事。这里把近几条处理记录
     * 拼进协议段（「已经处理过、别再动」），空数组 = 没有记录，不追加（避免噪音）。
     */
    const approvalNotes =
        info.selfIsLead === true && info.recentApprovalNotes !== undefined && info.recentApprovalNotes.length > 0
            ? '【最近授权处理记录】这些请求**已经处理过**，不要再重复批准或拒绝：' + info.recentApprovalNotes.join('；')
            : ''
    /**
     * 工作空间（2026-11-27 重构）：群会话（含任务）写当前群根、私聊写个人空间，
     * 由调用方按会话动态传入（与 teamPrompt 同源）。不写这句，员工会在
     * 「DSH 进程目录 / 用户桌面 / 瞎猜的路径」之间乱放文件，而且越界写还会反复撞授权。
     */
    const workspaceNote =
        typeof info.workspacePath === 'string' && info.workspacePath !== ''
            ? info.workspaceScope === 'personal'
                ? `【个人工作空间】${info.workspacePath}（这是你的私聊个人空间，文件默认读写在这里；往这个目录之外写会触发授权询问）。`
                : `【团队工作空间】${info.workspacePath}（本群文件默认读写在这里；往这个目录之外写会触发授权询问）。`
            : ''
    /**
     * 群级提示词段（2026-11-25）：把「这个群服务谁、能用到什么数据、能说到什么程度、结果发到哪」
     * 写进每个进群员工的上下文。位置刻意放在协议段**末尾** —— 段本身已在人设之后，这里再收尾一次，
     * 让它在「岗位人设 vs 本群规矩」冲突时占据最近、最优先的位置（并显式声明优先）。
     * 空串/未传 → 一个字都不加（存量群升级后行为与旧版一致）。
     */
    const teamPromptNote =
        info.teamPrompt !== undefined && info.teamPrompt.text.trim() !== ''
            ? `【本群设定 · ${info.teamPrompt.team}】以下是这个群的管理员设定。` +
              `它与本提示词前面的岗位人设、通用做法冲突时，**一律以本群设定为准**：\n` +
              info.teamPrompt.text.trim()
            : ''
    return {
        title: EMPLOYEE_COLLAB_SECTION_TITLE,
        text:
            `[团队协作] 你属于团队：${info.teams.join('、')}。同队成员：${roster}。` +
            '协作规则：' +
            '①接到任务后用 task_report 汇报进展（重要节点必须报，失败带 error 原因），完成后用 task_complete 总结收尾——不回报 = 真人和 Lead 认为你没干活；' +
            '②需要同事配合时用 teammate_message 点名沟通；' +
            '②b 自己手上的活干不动或该交给别人时，用 task_delegate：forward 把任务转派给同事，assist 请同事协办一条子任务；只能动自己名下的任务；' +
            '③要在团队里讨论、同步或提问时用 team_chat_say 在团队聊天室发言；' +
            '④不确定前文/别人已经说过什么时，先用 team_chat_read 看团队聊天室最近的讨论，再动手。' +
            '④b 收到的工作若是**固定周期重复**的（每周/每日/每月例行产出），自己判断并用 routine_manage 把它设成你自己的常驻职责（upsert 给 name/prompt/frequency），到点你会被自动叫醒、不用等人派单；缺数据的在 prompt 里注明需要谁提供什么。这个工具只能作用于你自己，不能替同事建。' +
            workspaceNote +
            leadRules +
            teamPromptNote +
            approvalNotes,
    }
}
