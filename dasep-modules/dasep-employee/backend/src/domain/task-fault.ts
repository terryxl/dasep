/**
 * 任务故障归因（守卫闭环 + S35 容错闭环共用的纯函数）。
 *
 * 员工执行任务失败时，`last_error` 有两个来源：
 *  ① 任务会话 turn/end 的 `reply-error` —— 模型调用链报错（限流 / 超时 / 网络 / 5xx /
 *     API Key / 额度），统一由 `describeAgentStatusFromTurnEnd` 写成「回复失败：…」；
 *  ② 员工主动 `task_report({ error })` 回报的业务失败。
 *
 * 2026-12-08 用户口径（本次调整）：
 *   - 「模型 / 网络」等**非员工问题**：员工本身没做错，**不收回任务**，交给守卫退避后
 *     自动重试（保留负责人），累计执行到上限才终止。此前 S35 巡检会抢在守卫前把这类任务
 *     release 收回 / 甚至按 business 直接转死信，正是「429 之后任务被收回」的根因。
 *   - 只有「**员工做不了**」（业务失败 / 明确拒接）才收回（留原负责人，等真人重新指派）。
 *   - 一个任务累计最多 `MAX_TASK_RETRY` 次执行（含初次），上限用尽仍失败 → 终止（死信）。
 *
 * 2026-12-10 补：`reply-truncated`（模型输出撞 max-tokens、正文为空）也是**模型侧临时问题**，
 *   与 `reply-error` 同口径。此前它被当成「叫停」静默丢弃（不写 last_error、不重试、不播报），
 *   任务静默挂到 SLA 45 分钟回收、连续 3 次转死信 —— 用户看到的就是「员工回复完就再没后续动作」。
 *
 * 分类决策：
 *   - transient：非员工问题 → 不收回，守卫/看门狗延迟重试；
 *   - blocked：被前置依赖卡住 → 挂起等待前置完成，不转死信、不烧重试次数；
 *   - business：员工做不了（业务失败）→ 收回（留原负责人），让真人重新指派；
 *   - unknown：无错误信息 → 按非员工问题处理（累计执行上限兜底，不会无限重试）。
 *
 * 纯函数、无 IO、无运行时依赖 —— 便于单测，且不放进 common（§17：员工专属逻辑留模块内）。
 */

/** 故障类别。 */
export type TaskFaultKind = 'transient' | 'blocked' | 'business' | 'unknown'

/**
 * 一个任务累计最多执行几次（**含初次执行**）。达到上限仍失败 → 终止（转死信），不再收回重试。
 *
 * 全链路单一真源：turn-end 守卫、S35 巡检、引用任务重试弹框都读它；判据统一用
 * `dasep_task_attempt` 的累计行数（countAttempts），跨「收回 → 重新认领」仍然累计。
 */
export const MAX_TASK_RETRY = 3

/**
 * turn/end 状态标记的统一前缀（见 employee-reply.ts#describeAgentStatusFromTurnEnd）。
 *
 * 这一族错误全部来自模型调用链，**不是员工做不了**。原文可能是「API Key 无效或未配置」
 * 「模型账户额度不足或已欠费」「模型服务端暂时不可用」这类不含 429/timeout 字样的文案，
 * 靠关键词归类会漏判成 business → 直接死信或收回。以后缀为准最可靠。
 */
const NON_EMPLOYEE_PREFIX = /^回复失败\s*[:：]/

/**
 * 模型输出撞 max-tokens 上限被截断（turn/end reason=`max-tokens` → `reply-truncated`）。
 *
 * 典型表现：推理模型把输出预算全烧在 `<thinking>`，思考输出 8000+ 字符、正文 0 字符，
 * 这一轮等于什么都没产出。它同样是**模型侧临时问题**，不是员工做不了 —— 2026-12-10 起
 * 按 transient 处理：不收回、保留负责人、退避重投喂（累计 MAX_TASK_RETRY 次上限兜底）。
 * 若漏判成 business，S35 巡检会抢在守卫前把任务收回甚至转死信。
 */
const TRUNCATED_PREFIX = /^回复被截断/

/** 瞬态 / 非员工故障特征（大小写不敏感匹配 last_error 文本）。 */
const TRANSIENT_PATTERNS: ReadonlyArray<RegExp> = [
    /timeout/i,
    /timed out/i,
    /econnreset/i,
    /econnrefused/i,
    /etimedout/i,
    /enotfound/i,
    /eai_/i,
    /\b503\b/,
    /\b502\b/,
    /\b504\b/,
    /network/i,
    /temporarily/i,
    /rate limit/i,
    /\b429\b/,
    /\bbusy\b/i,
    /try again/i,
    /overloaded/i,
    /capacity/i,
    /临时/,
    /超时/,
    /网络/,
    /限流/,
    /稍后/,
    /稍候/,
    /重试/,
    // 2026-12-08 补：模型侧常见文案（turn-end 前缀已兜住，这里覆盖 task_report 手写的模型错误）
    /api\s*key/i,
    /unauthorized/i,
    /authentication/i,
    /quota/i,
    /balance/i,
    /欠费/,
    /余额/,
    /额度/,
    /service\s+unavailable/i,
    /server\s+error/i,
    /模型服务/,
    /模型调用失败/,
    /模型限流/,
    /服务端.*不可用/,
    /无法连接/,
    /fetch failed/i,
    /未配置/,
    // 2026-12-10 补：输出撞上限被截断（turn-end 前缀已兜住，这里覆盖手写 / 变体文案）
    /回复被截断/,
    /达到模型最大输出长度/,
    /最大输出长度/,
    /max[\s_-]?tokens/i,
    /输出长度上限/,
]

/**
 * 被前置依赖卡住的特征：上游产物 / 前置任务还没交付，当前任务无法继续。
 * 这类不是员工做错，也不是瞬态抖动 —— 应挂起等前置完成，不能判业务失败转死信。
 */
const BLOCKED_PATTERNS: ReadonlyArray<RegExp> = [
    /前置依赖/,
    /依赖未闭环/,
    /前置任务未完成/,
    /前置未完成/,
    /上游未完成/,
    /上游未交付/,
    /产物未交付/,
    /产物缺失/,
    /尚未交付/,
    /未交付/,
]

/**
 * 把任务失败原因归类为 transient / blocked / business / unknown。
 * 入参为空 → unknown（无错误信息时按非员工问题处理，由累计执行上限兜底）。
 */
export function classifyTaskFault(lastError: string | null | undefined): TaskFaultKind {
    const text = (lastError ?? '').trim()
    if (text === '') return 'unknown'
    // 模型/网络等非员工问题优先级最高：turn-end 标记的统一前缀是可靠来源信号。
    // 2026-12-10：截断前缀与「回复失败：」同级 —— 输出撞上限同样是模型侧问题。
    if (NON_EMPLOYEE_PREFIX.test(text) || TRUNCATED_PREFIX.test(text)) return 'transient'
    for (const re of BLOCKED_PATTERNS) {
        if (re.test(text)) return 'blocked'
    }
    for (const re of TRANSIENT_PATTERNS) {
        if (re.test(text)) return 'transient'
    }
    return 'business'
}

/**
 * 是否属于「员工做不了」—— **唯一允许收回任务**的判据。
 *
 * 拒接文本（task-decline.ts）走独立钩子立即收回，不在这里判；这里只管 `last_error`
 * 里的业务失败。模型/网络/截断/无信息一律 false（不收回，交给守卫重试）。
 */
export function shouldReclaimTask(lastError: string | null | undefined): boolean {
    return classifyTaskFault(lastError) === 'business'
}

/** 任务会话一轮结束的终态标记（与 employee-reply.ts 的 AgentStatusMarker['kind'] 同形）。 */
export type TaskTurnMarkerKind = 'reply-error' | 'reply-stopped' | 'reply-truncated' | null

/**
 * 判断一轮终态是否要走「保留负责人 + 退避重投喂」的失败闭环（2026-12-10）。
 *
 * 口径：
 *  - `reply-error`（模型/网络/限流/超时）、`reply-truncated`（输出撞 max-tokens、正文为空）
 *    → 都是**非员工问题**，绝不收回，交给守卫退避重试，累计到 MAX_TASK_RETRY 才终止；
 *  - `reply-stopped`（真人主动叫停）、`null`（本轮跑通）→ 只收口执行历史，不重试。
 *
 * 历史坑：截断曾被当成「叫停」静默丢弃（不写 last_error、不重试、不播报），任务静默挂到
 * SLA 45 分钟回收、连续 3 次后转死信/人工 —— 用户看到的就是「员工回复完就再没后续动作」。
 * 现在已有 MAX_TASK_RETRY 累计上限 + retryGuard 退避兜底，重投喂不会死循环。
 */
export function shouldRetryTaskTurn(markerKind: TaskTurnMarkerKind): boolean {
    return markerKind === 'reply-error' || markerKind === 'reply-truncated'
}
