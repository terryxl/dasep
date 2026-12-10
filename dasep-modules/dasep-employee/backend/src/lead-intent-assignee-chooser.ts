/**
 * Lead「只回纯文本、没派活」时的确定性补挂成员选择框（2026-12-02）。
 *
 * ## 为什么单独一个模块（这次连环事故的最后一块）
 *
 * 之前三个弹框触发点全部挂在「派活动作」上：
 *   - A 真人 @ 不对口 → `proposed`（employee-rpc.ts#routeToEmployee）；
 *   - C1 `task_assign` 的 needsChooser（自派 / 不在册 / 只读）；
 *   - C2 员工「接不了」→ 拒接回收挂框（task-decline-reclaim.ts）。
 *
 * 模型最常干的恰恰是**只说话、不动作**：群里回一句「我不再自派，请真人补充一名前端开发
 * 工程师」，既不调 `task_assign`、也不 @ 任何在职员工、更没有任务可被拒接 —— 三个触发点
 * 全部落空，真人反复看到「没弹框」。用户早就点破过「模型自觉调工具正是连环事故的成因」。
 *
 * 本模块把「要不要让人选人」这个决策从模型手里收回来，挂到两个**确定性事件**上，由
 * index.ts 的 Lead 意图消费者 fire-and-forget 调用：
 *   ① 讨论分支：真人给的是任务意图 + Lead 回复没 @ 任何人 + 这轮没建任何任务（宽松关键词判据）；
 *   ② 超时兜底：Lead 在 N 分钟内压根没给出判定（无条件，4 分钟后一定能弹）。
 *
 * ## 与 task-decline-reclaim.ts 的分工
 * 那个是「已有任务 → release → 改派」；这个是「压根没任务 → 选完人**现场建任务并派活**」
 * （用户拍板的一步闭环）。两者共用同一套选项形状、建人能力、问询通道与播报身份，但状态
 * 流向相反，故不复用同一个实现，只复用依赖装配口径。
 *
 * ## 边界（故意不做的事）
 * - **不依赖模型调任何工具**：选项由后端确定性挂出（sessionId=teamId 命中群聊 UserQuestionLayer）；
 * - **不阻塞意图消费者**：调用方 fire-and-forget，问询最长 60s，绝不 await 在 2s 轮询里；
 * - **同团队同时只挂一个框**：进程内 in-flight 去重，防止一批相似消息叠出多个选择框；
 * - **不自动猜人**：选谁、建不建人都由真人拍板；跳过 / 超时 = 不建任务，回到现状；
 * - 本模块不 import 任何 store 实现，靠结构类型，**可脱离 DSH 直接冒烟**。
 */
import { splitQuotes, type UserQuestionAnswer, type UserQuestionItem } from '@dasep-ai/common'
import type { TeamDraftEmployee } from './domain/team-provision/contract.ts'
import { draftAssigneeForTask } from './domain/assignee-draft.ts'
// 2026-12-05：真人拒绝指定 → 管家按任务内容自动挑最合适的人，不再弹第二张卡。
import { pickBestAssigneeForTasks } from './domain/assignee-resolve.ts'

/** 意图创建后多久内产出的任务算「本轮已判定」（给 Lead 判定 + 派活留足余量）。 */
export const TASK_SETTLE_WINDOW_MS = 30 * 60 * 1000

/**
 * 2026-12-04：派活链路（task_assign / 选择框闭环）不回写 dasep_lead_intent 状态，
 * supervisor 只按 wall-clock + status='awaiting' 判超时 —— Lead 其实已判定并派了任务，
 * 到点仍误报「未在 N 分钟内给出判定」，还会触发 timeout 选择框把任务 handOff 给管家自己。
 *
 * 超时回执前用这个纯函数复查：本意图创建之后、窗口内团队是否已产出任务。
 * 列表按 created_at 升序时返回最新一条的 id；没有则 null。
 */
export function findSettledTaskId(
    tasks: readonly { id: string; createdAt: number }[],
    intentCreatedAt: number,
    windowMs: number = TASK_SETTLE_WINDOW_MS,
): string | null {
    let hit: string | null = null
    for (const t of tasks) {
        if (!Number.isFinite(t.createdAt)) continue
        if (t.createdAt < intentCreatedAt || t.createdAt > intentCreatedAt + windowMs) continue
        hit = t.id
    }
    return hit
}

/**
 * 2026-12-05：兜底建单链路专用去重判据。
 *
 * 一条真人消息会同时走两条建单路径：
 *   ① Lead 在会话轮次里调 `task_assign` → sourceKey 以 `assign:` 开头（细粒度、带执行人）；
 *   ② 意图定时器兜底 `planGoalTasks(originalText)` → sourceKey 形如 `lead-intent:<intentId>:<i>`（粗粒度）。
 * ①先落地后②必须跳过，否则同一件事建两遍（实证：2e290b5c 与 a0299276 是同一份 H5 开发）。
 *
 * 与 `findSettledTaskId` 的区别：那个只要窗口内有任意任务就算「已判定」，用于**超时巡检**
 * （那条路径本来就不建任务，宽松无害）；本函数只认 `assign:` 前缀的 LLM 派活任务 —— 用于
 * **兜底建单主链路**，不能把兜底自己上一轮建的任务也算成「已派活」而误跳过（自证循环）。
 * 关键词仅 `'assign:'`：新任务 sourceKey 都是小写前缀，历史旧任务 sourceKey 可能为 null，
 * 不在本判据范围内（旧数据本就没有双链路问题）。
 */
export function findToolAssignedTaskId(
    tasks: readonly { id: string; createdAt: number; sourceKey: string | null }[],
    intentCreatedAt: number,
    windowMs: number = TASK_SETTLE_WINDOW_MS,
): string | null {
    let hit: string | null = null
    for (const t of tasks) {
        if (!Number.isFinite(t.createdAt)) continue
        if (t.createdAt < intentCreatedAt || t.createdAt > intentCreatedAt + windowMs) continue
        if (t.sourceKey === null || !t.sourceKey.startsWith('assign:')) continue
        hit = t.id
    }
    return hit
}

/**
 * Lead 只做意图判定 / 拆解 / 选人指派 / 跟进上报，**绝不能作为任务 owner**。
 * 确定性建单（chooser handOff）与 task_assign 共用这一判据，堵住「任务派回管家自己」。
 */
export function isLeadAssignedOwner(
    teamLeadId: string | null | undefined,
    ownerId: string | null | undefined,
): boolean {
    return typeof teamLeadId === 'string' && teamLeadId !== '' && teamLeadId === ownerId
}

/**
 * 宽松关键词（用户拍板的口径 1）：Lead 回复或真人原文命中任一，即认为「派活没成、该让真人选人」。
 *
 * 取舍：漏判最坏＝回到现状（超时兜底还能补一次），误判最坏＝真人多点一次「跳过」。
 * 所以只收「缺人 / 建人 / 改派」这类语义，不放「做个/帮我」等正常任务动词（那些本该由
 * @ 分支派出去，不该在讨论分支重复弹）。
 */
const NO_ASSIGNEE_HINTS: readonly string[] = [
    '补充', '新增', '招募', '招', '没有', '缺少', '缺', '找不到', '无法', '接不了',
    '接不住', '做不了', '不擅长', '改派', '重新指派', '重新派', '前端开发', '创建',
    '新建', '建一名', '建一个', '自派', '没有人', '没人', '无合适', '不合适',
    '请真人', '添加员工', '加个员工', '补充一名', '补一个', '增加一名', '不在职责',
    '补录', '工程师', '花名册', '花册', '姓名', '请指派', '缺人',
]

/**
 * 讨论分支是否该补挂选择框（纯函数，便于冒烟）。
 *
 * 只看「原文 + Lead 回复」的词面，不做状态机判断 —— 能进讨论分支本身就已经是
 * 「没 @、没建任务」的确定性事实，这里只是避免把普通问答/闲聊也弹成选择框。
 */
export function shouldOfferAssigneeChoice(originalText: string, replyText: string | null): boolean {
    const combined = `${originalText ?? ''}\n${replyText ?? ''}`
    return NO_ASSIGNEE_HINTS.some((hint) => combined.includes(hint))
}

/**
 * 2026-12-07 用户拍板：引用的历史任务**已分配** → 不该弹「选负责人」框。
 *
 * 背景：intent.originalText 是投喂管家的正文 + 任务引用材料块，材料块里每行形如
 *   `- 任务「xxx」（id …，状态 …，负责人 前端开发工程师）`
 * 未分配时写「负责人 未指派」。本函数从材料块里读出负责人，只要有一条已分配就返回 true
 * —— 这条意图已经挂着执行者，再弹「选负责人」是答非所问（用户 14:22 实证：管家汇报
 * 阻塞点里「前端开发工程师 / 无法 / 补充」命中缺人关键词，弹了框让真人重新选人）。
 *
 * 判据只在**材料块行**上取，不在整段原文上搜「工程师」等词（那会误伤正文里的岗位讨论）。
 */
export function hasAssignedTaskRefInText(originalText: string): boolean {
    const text = typeof originalText === 'string' ? originalText : ''
    // 材料块是后端确定性拼的（`employee-rpc.ts#teamChatSend` 的 refDetails），格式稳定；
    // 只认「- 任务「…」（id …，状态 …，负责人 …）」整行，避免正文里随口提人名误命中。
    const lineRe = /^-\s*任务「[^」]+」（id\s+[^，]+，状态\s+[^，]+，负责人\s+([^）]+)）/gm
    for (const m of text.matchAll(lineRe)) {
        const owner = (m[1] ?? '').trim()
        if (owner !== '' && owner !== '未指派' && owner !== '未知员工') return true
    }
    return false
}

/** 可承接任务的在职成员（已按团队过滤；只读也列出但标注，交给真人判断）。 */
export interface AssigneeCandidate {
    id: string
    name: string
    role: string
    readonly: boolean
}

/** 一次「该让人选人」的事件（由 index.ts 两条确定性分支 + employee-rpc 重试入口构造）。 */
export interface AssigneeChoiceEvent {
    teamId: string
    leadEmployeeId: string
    /** 已 stripQuote + 清洗后的任务正文（建任务标题 / 建人草案标题都用它）。 */
    goal: string
    intentId: string
    senderName: string
    /** 触发来源（日志/播报口径）：discussion=讨论分支，timeout=超时兜底，retry=收回后重试。 */
    trigger: 'discussion' | 'timeout' | 'retry'
    /**
     * 2026-12-08：要**复用**的已收回任务（通常是 `pending` 待认领）。
     * 有值时选择框不再新建任务 —— 选中谁就把这条原任务直接 claim 给谁；
     * 超时未作答则回落给 `fallbackOwnerId`（原负责人）。
     */
    reuseTaskId?: string
    /**
     * 2026-12-08：选择框超时/未作答时的回落执行人（被收回任务的原负责人）。
     * 仅 `reuseTaskId` 存在时生效；为空表示没有原负责人可退（保持待认领）。
     */
    fallbackOwnerId?: string | null
}

/** 现场建的任务最小视图（create 返回后用于 claim / dispatch / 幂等判定）。 */
export interface CreatedAssigneeTask {
    id: string
    title: string
    revision: number
    status: string
    ownerId: string | null
}

/** 本模块需要的最小依赖面（index.ts 用真实 store/服务填）。 */
export interface LeadIntentAssigneeChooserDeps {
    /** 团队在职 worker 成员（调用方排除 Lead 本人；含只读，由选项文案标注）。 */
    listCandidates(teamId: string): Promise<AssigneeCandidate[]>
    teamName(teamId: string): Promise<string>
    teamLeadId(teamId: string): Promise<string | null>
    // 2026-12-04：移除 leadProfile —— 超时/未作答不再把任务回退给管家自己
    // （见下方 abandonUnanswered）。Lead 只拆解/派发/跟进，绝不承接任务。
    /** 群播报（调用方负责「有 Lead 用管家身份、无 Lead 退助理」）。 */
    sendMessage(teamId: string, content: string): Promise<unknown>
    /**
     * 现场建任务（一步闭环）。`sourceKey` 幂等：同一 intentId 重复触发只返回既有任务，
     * 不新建。assignSource 固定 human-board（真人在选择框里亲自拍板 = 真人指派，不许拒接）。
     */
    createTask(input: {
        teamId: string
        title: string
        ownerId: string
        assignSource: 'human-board'
        sourceKey: string
    }): Promise<CreatedAssigneeTask>
    claimTask(taskId: string, revision: number, ownerId: string): Promise<unknown>
    dispatchTask(ownerId: string, fromId: string, task: { id: string; title: string; teamId: string }): Promise<unknown>
    /**
     * 2026-12-08（用户口径）：收回后重试「复用原任务」—— 把已收回的待认领任务直接 claim 给
     * 选中的人，**不新建**重复任务。返回任务最小视图；null = 已不可复用（被别人认领/结算）。
     * 未装配时退化为原「新建任务」行为。
     */
    reuseTask?(taskId: string, ownerId: string): Promise<CreatedAssigneeTask | null>
    /**
     * 2026-12-08（用户口径）：选择框超时/未作答 → 把原任务**自动退回原负责人**继续。
     * 返回实际接手人的名字；null = 无法回落（原负责人已停用 / 任务状态已变）。
     * 未装配时退化为原「不建任务，等真人重试」行为。
     */
    fallbackToPreviousOwner?(taskId: string): Promise<string | null>
    /** 建员工并入群（可选：未装配则只给「现有成员 / 跳过」）。 */
    provision?: (teamId: string, draft: TeamDraftEmployee) => Promise<{ id: string; name: string } | undefined>
    /** 选项式问询（默认 askUserQuestion；测试可注入假实现）。 */
    ask?: (input: {
        sessionId: string
        questions: readonly UserQuestionItem[]
        timeoutMs?: number
        ifIdle?: boolean
    }) => Promise<UserQuestionAnswer | null>
    /** 真人已在模型自己的问询里拍板建人 → 本 chooser 不再重复弹（装配传 didUserChooseCreateEmployee）。 */
    alreadyDecided?: (sessionId: string) => boolean
    /**
     * 闭环后回写意图终态（装配传 leadIntentStore.markSettledByChooser）。
     * 不回写的话：讨论分支已 done 但 reassign_task_id 空 / 超时分支停在 failed，
     * 按状态统计或复盘都会把「已派活」误判成没人接。失败不影响派活本身。
     */
    settleIntent?: (intentId: string, taskId: string) => Promise<boolean>
    /**
     * 闭环后给 Lead 的**任务会话**投喂一条「已由真人拍板建单派活」回执。
     * 不做的话 Lead 会在后续轮次按旧计划重复拆派/误报「花册里没有前端工程师」（2026-12-02 实证）。
     * 2026-12-04 隔离口径：绝不投进 Lead 个人私聊；失败不影响派活本身。
     */
    notifyLead?: (leadId: string, teamId: string, taskId: string, message: string) => Promise<unknown>
    log?: (event: string, fields: Record<string, unknown>) => void
    /** 问询超时（默认 60s；太长会让后台任务长期悬着）。 */
    timeoutMs?: number
}

const CREATE_LABEL = '＋ 创建新员工（加入本群）'
// 2026-12-05 用户口径：第三选项从「跳过（不建任务）」改为「拒绝指定 → 管家自动指派最合适的人」。
const SKIP_LABEL = '拒绝指定（由管家自动指派最合适的人）'
const CONFIRM_CREATE_LABEL = '确认创建并加入本群'
const QUESTION_ID = 'lead-intent-assignee'
const CONFIRM_ID = 'lead-intent-assignee-confirm'
const DEFAULT_TIMEOUT_MS = 60_000

function clip(text: string, max: number): string {
    const t = text.trim()
    return t.length > max ? `${t.slice(0, max)}…` : t
}

/**
 * 从「引用历史播报 + 一句短指令」里还原真正的任务目标（2026-12-02）。
 *
 * 事故实证：真人引用了一条旧播报（内含「任务『官网首页 H5 静态页面实现』长期无代码产出…
 * 请真人补充开发员工」）后只打「重试」。调用方此前用 `stripQuote` 剥掉引用块 → goal 只剩
 * 「重试」→ chooser 拿它建任务/建人，`draftAssigneeForTask` 判不出前端 → 建出「任务执行专员」，
 * 任务标题也变成「重试」。
 *
 * 判据（窄、可预测）：
 *   · 正文非空且**不是**「重试/继续/再试一次」这类空指令 → 用正文（真人新指令优先）；
 *   · 正文是空指令 → 从引用块里挖「任务『XXX』」；挖不到就退而取含「任务/前端/开发」等
 *     目标语义的一整句；都没有才保留原空指令（绝不臆造）。
 */
export const EMPTY_DIRECTIVES: readonly string[] = [
    '重试', '继续', '再试', '再试一次', '重试一下', '重来', 'go', 'retry', 'continue',
]

/**
 * 「重试 / 继续 / 再试」类**空指令**判据（剥掉引用块后判定）。
 *
 * 2026-12-07 用户拍板：引用历史任务 + 空指令 = 复活原任务，不新建「重试」任务。
 * 允许带语气词与指代后缀（真实输入多为「重试这个任务」「麻烦再试一次」「继续吧」），
 * 因此不用严格相等（那会漏掉绝大多数真实重试）；但**只要带了新指令就 false** ——
 * 「重试，但这次改用 Vite 5」「重试这个任务，只做首页」是新需求，按新任务派活。
 * 核心词与 EMPTY_DIRECTIVES 保持同步（tests 里有防漂移断言）。
 */
// 尾部只允许：空白 / 标点 / 语气与指代虚词，且可任意组合（「重试这个任务 吧」也命中）。
// 一旦出现实义新指令（「重试，但这次改用 Vite 5」）就匹配失败 —— 那是新需求，按新任务派。
const RETRY_TAIL = '(?:[\\s，,。.！!？?、~～…:：;；—\\-]|一下|一次|这个任务|这个活|这个|这活|任务|它|吧|呢|啦|呗|哈|啊|下|遍|试试|看看|一把)*'
const RETRY_DIRECTIVE_RE = new RegExp(
    `^(?:请|麻烦|帮我|再|来|就|那|好|然后|直接)*\\s*` +
    `(?:重试|继续|再试|重来|go|retry|continue)` +
    RETRY_TAIL + '$',
)

export function isRetryDirective(text: string): boolean {
    const body = splitQuotes(typeof text === 'string' ? text : '').body.trim().toLowerCase()
    return body !== '' && RETRY_DIRECTIVE_RE.test(body)
}

/**
 * 2026-12-08（用户口径）：真人「重试 @某人」也是空指令 —— 同样不许新建任务。
 *
 * 事故实证：真人发「重试 @前端开发工程师」（无引用块），`isRetryDirective` 的尾部正则
 * 不认 `@名字` → false → chooser 闸 / L0 复活闸全落空 → 落到常规建单，任务板上多出一条
 * 标题就叫「重试 @前端开发工程师」的新任务。用户拍板「重试不允许再创建新任务，必须在
 * 原始任务打开（执行中）」。
 *
 * 判据：剥掉显式 `@token`（与 chat-router 的 MENTION_RE 同形）后按空指令判，因此
 *   - 「重试 @前端开发工程师」「继续 @小丽」→ true；
 *   - 「重试，但这次改用 Vite 5 @前端」→ 剥后仍带新指令 → false（真人新需求优先）。
 */
const MENTION_TOKEN_RE = /(?<!@)@[\p{L}\p{N}_-]+/gu

export function isRetryDirectiveWithMention(text: string): boolean {
    const body = splitQuotes(typeof text === 'string' ? text : '').body.trim()
    return isRetryDirective(body.replace(MENTION_TOKEN_RE, ' '))
}

/**
 * 2026-12-08：无引用块的「重试 @某人」该复活哪条任务？
 *
 * 口径：在**该员工名下**、同团队里挑最近一条可重试任务（pending 待认领 / dead_letter /
 * cancelled / completed），按 `stateChangedAt` 倒序；**跳过当前这条刚错建的「重试 @…」任务**
 * （否则会复活出错建的空壳，任务板继续堆）。找不到就返回 undefined —— 调用方必须如实回执、
 * 绝不新建（用户口径：重试不允许再创建新任务）。
 */
export interface RetryOriginCandidate {
    id: string
    title: string
    status: string
    ownerId: string | null
    lastReclaimOwnerId: string | null
    stateChangedAt: number | null
    cancelledAt: number | null
}

export function pickRetryOriginTask<T extends RetryOriginCandidate>(
    tasks: readonly T[],
    employeeId: string,
): T | undefined {
    const retryable = new Set(['pending', 'dead_letter', 'cancelled', 'completed'])
    let best: T | undefined
    for (const t of tasks) {
        if (!retryable.has(t.status)) continue
        if (t.ownerId !== employeeId && t.lastReclaimOwnerId !== employeeId) continue
        // 刚错建的「重试 @…」空壳不能当原任务复活；它 title 本身就是重试空指令。
        if (isRetryDirectiveWithMention(t.title)) continue
        const rank = t.stateChangedAt ?? 0
        const bestRank = best === undefined ? -1 : (best.stateChangedAt ?? 0)
        if (rank > bestRank) best = t
    }
    return best
}

export function goalFromIntentText(originalText: string): string {
    const { quotes, body } = splitQuotes(originalText ?? '')
    // 编码时插入的「（引用自本会话历史，完整内容见上文）」提示行不是真人指令；
    // 剥引用块后它可能单独残留，若不滤掉会被当成 goal（实证：建出「任务执行专员」）。
    const cleanedBody = body
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '' && !/^\(?引用自.{0,40}完整内容见上文\)?$/.test(l))
        .join('\n')
        .trim()
    const isEmptyDirective = cleanedBody === '' || EMPTY_DIRECTIVES.some((d) => cleanedBody.toLowerCase() === d.toLowerCase())
    if (!isEmptyDirective) return cleanedBody

    for (const q of quotes) {
        const inner = (q.excerpt ?? '').trim()
        if (inner === '') continue
        // 优先「任务「XXX」」/「任务『XXX』」这类带书名号的目标
        const named = /任务\s*[「『]([^」』]{2,80})[」』]/.exec(inner)
        if (named !== null) return named[1]!.trim()
    }
    // 退而取引用块里含目标语义的一整句（按中文句号/分号/换行切）
    for (const q of quotes) {
        const sentences = (q.excerpt ?? '').split(/[。；;\n]/).map((s) => s.trim()).filter((s) => s.length >= 6)
        const hit = sentences.find((s) => /任务|前端|开发|补充|指派|实现|交付/.test(s))
        if (hit !== undefined) return hit
    }
    return cleanedBody
}

/**
 * 造一个「补挂选择框」处置器：返回的函数由 index.ts fire-and-forget 调用。
 * 内部自己吞异常（意图消费者绝不因它失败），调用方也可以再包一层 catch。
 *
 * 同一实例被讨论分支与超时兜底共享 → 进程内 in-flight 去重按 teamId 生效。
 */
export function createLeadIntentAssigneeChooser(
    deps: LeadIntentAssigneeChooserDeps,
): (event: AssigneeChoiceEvent) => Promise<void> {
    const log = deps.log ?? (() => {})
    const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
    // 同团队同时只挂一个选择框：fire-and-forget 下多条相似消息 / 两处触发点都可能并发进来。
    const inflight = new Set<string>()

    /** 选完人之后的一步闭环：复用原任务 / 建任务 → claim → 投喂 → 播报归属。 */
    async function handOff(event: AssigneeChoiceEvent, ownerId: string, ownerName: string): Promise<void> {
        // 2026-12-04：确定性建单最后一道闸 —— 任务绝不能落到 Lead 自己。与 index.ts
        // createTask 的落库硬拦互为双保险；这里先给可读提示，不让异常被 .catch 静默吞掉。
        if (isLeadAssignedOwner(event.leadEmployeeId, ownerId)) {
            log('选择框闭环：拒绝把任务派给团队管家（Lead）', { intentId: event.intentId, ownerId })
            await deps
                .sendMessage(event.teamId, '该任务不能指派给团队管家（Lead），请选择其他成员或创建新员工。')
                .catch(() => undefined)
            return
        }
        // 2026-12-08（用户口径）：收回后重试 → **复用原任务**，绝不新建重复任务。
        // 选中谁就直接把这条待认领的原任务 claim 给谁；原任务已不可复用（被别人认领/结算）
        // 时**不新建**，如实播报收口 —— 「又建了一条重复任务」正是要根治的问题。
        if (event.reuseTaskId !== undefined && deps.reuseTask !== undefined) {
            const reused = await deps.reuseTask(event.reuseTaskId, ownerId)
            if (reused === null) {
                await deps
                    .sendMessage(event.teamId, `任务已不在「待认领」（可能刚被他人认领或已结算），本次不再重复建单。`)
                    .catch(() => undefined)
                log('选择框闭环：原任务已不可复用，未新建', { intentId: event.intentId, taskId: event.reuseTaskId, ownerId })
                return
            }
            const leadId = (await deps.teamLeadId(event.teamId)) ?? event.leadEmployeeId
            const go = async (): Promise<void> => {
                await deps.dispatchTask(ownerId, leadId, { id: reused.id, title: reused.title, teamId: event.teamId })
                await deps
                    .sendMessage(event.teamId, `已把收回的任务「${reused.title}」指派给 @${ownerName}（复用原任务，未新建），请用 task_report 回报进展。`)
                    .catch(() => undefined)
            }
            await go()
            if (deps.settleIntent !== undefined) {
                void deps.settleIntent(event.intentId, reused.id).catch((err) => {
                    log('选择框闭环：复用任务意图回写异常（已吞）', { intentId: event.intentId, error: String(err) })
                })
            }
            if (deps.notifyLead !== undefined && leadId !== null) {
                await deps.notifyLead(
                    leadId,
                    event.teamId,
                    reused.id,
                    `【真人已拍板·无需再拆派】收回的任务「${reused.title}」已由真人在选择框指派给 @${ownerName}（任务 id ${reused.id}，复用原任务，未新建）。请勿再调 task_assign 重复拆派，直接等 task_report 回报进展。`,
                ).catch((err) => {
                    log('选择框闭环：复用任务 Lead 回执异常（已吞）', { intentId: event.intentId, error: String(err) })
                })
            }
            log('选择框闭环：复用原任务并派活（未新建）', { intentId: event.intentId, taskId: reused.id, ownerId, trigger: event.trigger })
            return
        }
        const goal = clip(event.goal, 120)
        const title = goal === '' ? `按群聊意图补派的任务（${clip(event.senderName, 20)}）` : goal
        const sourceKey = `assignee-chooser:${event.intentId}`
        const task = await deps.createTask({
            teamId: event.teamId,
            title,
            ownerId,
            assignSource: 'human-board',
            sourceKey,
        })
        // 幂等命中：同一 intent 已经建过且已派给同一个人 → 不重复 claim/dispatch，只播报。
        if (task.status === 'in_progress' && task.ownerId === ownerId) {
            await deps.sendMessage(event.teamId, `任务「${task.title}」已指派给 @${ownerName}，无需重复建单。`).catch(() => undefined)
            // 幂等命中也要回写（首次派活时若回写失败/未装配，这里补一次）。
            if (deps.settleIntent !== undefined) {
                void deps.settleIntent(event.intentId, task.id).catch((err) => {
                    log('选择框闭环：幂等命中回写异常（已吞）', { intentId: event.intentId, error: String(err) })
                })
            }
            log('选择框闭环：命中幂等任务，未重复派活', { intentId: event.intentId, taskId: task.id, ownerId })
            return
        }
        await deps.claimTask(task.id, task.revision, ownerId)
        const leadId = (await deps.teamLeadId(event.teamId)) ?? event.leadEmployeeId
        await deps.dispatchTask(ownerId, leadId, { id: task.id, title: task.title, teamId: event.teamId })
        await deps
            .sendMessage(event.teamId, `已按你的选择创建任务「${task.title}」并指派给 @${ownerName}，请用 task_report 回报进展。`)
            .catch(() => undefined)
        // 回写意图终态：讨论分支 done / 超时分支 failed 都要收口为 done + 记下落成任务。
        // 失败只记日志，绝不回滚已派出的任务。
        if (deps.settleIntent !== undefined) {
            const settled = await deps.settleIntent(event.intentId, task.id).catch((err) => {
                log('选择框闭环：意图回写异常（已吞，不影响派活）', { intentId: event.intentId, error: String(err) })
                return false
            })
            if (!settled) log('选择框闭环：意图回写未生效', { intentId: event.intentId, taskId: task.id })
        }
        // 给 Lead 会话投喂闭环回执：它的会话里没有群聊这段上下文，不投喂就会按旧计划
        // 重复拆派、误报「花册里没有 XX 岗」（2026-12-02 实证）。失败只记日志。
        if (deps.notifyLead !== undefined && leadId !== null) {
            await deps.notifyLead(
                leadId,
                event.teamId,
                task.id,
                `【真人已拍板·无需再拆派】任务「${task.title}」已由真人在选择框确认并指派给 @${ownerName}（任务 id ${task.id}），活已经派出去了。请勿再调 task_assign 重复拆派，也不要再播报「花册里没有合适的人」——直接等 task_report 回报进展。`,
            ).catch((err) => {
                log('选择框闭环：Lead 回执投喂异常（已吞）', { intentId: event.intentId, error: String(err) })
            })
        }
        log('选择框闭环：已建任务并派活', { intentId: event.intentId, taskId: task.id, ownerId, trigger: event.trigger })
    }

    /**
     * 2026-12-04：超时 / 未作答**不再回退管家承接**（Lead 只拆解/派发，绝不自己产出交付物）。
     *
     * 2026-12-08（用户口径）：如果是「收回后重试」的选择框（带 `reuseTaskId`），超时未作答
     * **自动把原任务退回原负责人继续**（不是不建任务、也不是派给管家）。
     * 原负责人已不可用时，如实播报「保持待认领，请到任务板指派」。
     */
    async function abandonUnanswered(event: AssigneeChoiceEvent): Promise<void> {
        if (event.reuseTaskId !== undefined && deps.fallbackToPreviousOwner !== undefined) {
            const preview = clip(event.goal, 48) || '这条任务'
            const name = await deps.fallbackToPreviousOwner(event.reuseTaskId).catch(() => null)
            if (name !== null) {
                await deps
                    .sendMessage(event.teamId, `↩️ 「${preview}」未在时限内选择负责人，已自动退回原负责人 @${name} 继续；如需换人，请到任务板改派。`)
                    .catch(() => undefined)
                log('选择框：超时未作答 → 已自动退回原负责人', { intentId: event.intentId, taskId: event.reuseTaskId, ownerName: name })
                return
            }
            await deps
                .sendMessage(event.teamId, `「${preview}」未在时限内选择负责人，原负责人已不可用，任务保持「待认领」，请到任务板手动指派。`)
                .catch(() => undefined)
            log('选择框：超时且无法退回原负责人，任务保持待认领', { intentId: event.intentId, taskId: event.reuseTaskId })
            return
        }
        log('选择框：问询超时/未作答 → 不建任务，等真人重试', { intentId: event.intentId })
        const preview = clip(event.goal, 48) || '这条任务意图'
        await deps
            .sendMessage(
                event.teamId,
                `「${preview}」还没派出去（未收到负责人选择），未创建任何任务。请重新发起，或到任务板手动指派负责人。`,
            )
            .catch(() => undefined)
    }

    return async (event: AssigneeChoiceEvent): Promise<void> => {
        if (inflight.has(event.teamId)) {
            log('选择框跳过：同团队已有正在等待的选择框', { intentId: event.intentId, teamId: event.teamId })
            return
        }
        inflight.add(event.teamId)
        try {
            // 没有问询通道 → 直接放弃（绝不硬派）。
            if (deps.ask === undefined) {
                log('选择框跳过：无问询通道', { intentId: event.intentId })
                return
            }
            // 用户已在模型自己的问询里拍板建人。注意：模型那张卡只是问句话、**不落库**，
            // 这里若直接跳过，就会出现真人「点了创建」却什么员工都没建。改为：跳过成员选择框，
            // 直接走后端 provision 的建人确认 + 落库入群 + 派活闭环（仍保留一次明确确认闸）。
            const userChoseCreate = deps.alreadyDecided?.(event.teamId) === true
            const candidates = await deps.listCandidates(event.teamId)
            // 既没有可选成员、又不能建人 → 弹一个只有「跳过」的框没有意义。
            if (candidates.length === 0 && deps.provision === undefined) {
                log('选择框跳过：无候选成员且未装配建人能力', { intentId: event.intentId })
                return
            }

            /** 后端确定性建人：按任务预填岗位/沙箱 → 真人确认 → provision 落库入群 → 承接任务。 */
            async function createProvisioned(customText: string): Promise<void> {
                const ask = deps.ask
                if (ask === undefined) {
                    log('选择框：无问询通道，无法现场创建员工', { intentId: event.intentId })
                    return
                }
                if (deps.provision === undefined) {
                    log('选择框：未装配建人能力，无法现场创建员工', { intentId: event.intentId })
                    return
                }
                const draft = draftAssigneeForTask([event.goal], await deps.teamName(event.teamId), customText)
                const confirmQ: UserQuestionItem = {
                    id: CONFIRM_ID,
                    question: `确认创建员工「${draft.name}」并加入团队？`,
                    header: '创建员工',
                    detail: `岗位：${draft.role}\n沙箱：${draft.sandboxMode}（workspace-write 才能写代码/文件）\n创建后立即加入本群，并承接任务「${clip(event.goal, 60)}」。`,
                    options: [
                        { label: CONFIRM_CREATE_LABEL, description: '按上面的岗位与权限创建，立即可派活' },
                        { label: '取消创建', description: '不创建，也不建任务' },
                    ],
                }
                // 2026-12-09：二次确认卡是「选人之后的必然下一步」，绝不能被同会话挂起的
                // 其它问询挡住（历史事故：真人选了创建却没建出人、仍派给别人）。故去掉 ifIdle，
                // 与 employee-collab-tools.ts#confirmAndCreateEmployee 的去 ifIdle 修复同口径。
                log('选择框：创建员工二次确认问询即将挂起', {
                    intentId: event.intentId, sessionId: event.teamId, timeoutMs, draftName: draft.name,
                })
                const confirmAns = await ask({ sessionId: event.teamId, questions: [confirmQ], timeoutMs })
                log('选择框：创建员工二次确认问询已收口', {
                    intentId: event.intentId, sessionId: event.teamId,
                    answered: (confirmAns?.answers.find((a) => a.id === CONFIRM_ID)?.selected.length ?? 0) > 0,
                })
                const ok = confirmAns?.answers.find((a) => a.id === CONFIRM_ID)?.selected.includes(CONFIRM_CREATE_LABEL) ?? false
                if (!ok) {
                    log('选择框：创建员工未确认，不建任务', { intentId: event.intentId })
                    return
                }
                const created = await deps.provision(event.teamId, draft)
                if (created === undefined) {
                    await deps.sendMessage(event.teamId, `创建员工失败，未建任务，请手动处理。`).catch(() => undefined)
                    log('选择框：创建员工未返回结果', { intentId: event.intentId })
                    return
                }
                await handOff(event, created.id, created.name).catch((err) => {
                    log('选择框：新建员工后闭环失败', { intentId: event.intentId, error: String(err) })
                })
            }

            // 真人已在模型问询里拍板建人 → 不重复弹成员选择框，直接进后端建人闭环。
            if (userChoseCreate) {
                await createProvisioned('')
                return
            }

            // 2026-12-05：真人选谁就派谁，不再按只读/能力拦截或标注「不具备能力」。
            const options: UserQuestionItem['options'] = candidates.map((c) => ({
                label: `${c.name}（${c.role}）`,
                description: '团队现有成员 · 直接指派给他，指派后不能拒接',
            }))
            if (deps.provision !== undefined) {
                options.push({ label: CREATE_LABEL, description: '按任务内容预填岗位与权限，确认后创建并加入本群，再把任务分配给他' })
            }
            options.push({ label: SKIP_LABEL, description: '由管家按任务内容自动挑最合适的人直接指派，指派后不能拒接' })

            const preview = clip(event.goal, 48) || '这条任务意图'
            const question: UserQuestionItem = {
                id: QUESTION_ID,
                question: event.trigger === 'retry' ? `收回的任务「${preview}」重试，请选择负责人：` : `「${preview}」还没派出去，请选择负责人：`,
                header: '选择负责人',
                // 抬头点明「管家」：这张卡是后端确定性挂出来的，不是模型主动问的，
                // 但真人在群里看到的应当是「管家在问我」，否则不知道回给谁。
                detail:
                    event.trigger === 'retry'
                        ? '这条任务已被收回（待认领）。重试时请选择负责人：选现有成员会直接接手**原任务**（不新建）；选创建员工会先确认岗位再指派；拒绝指定则由管家按任务内容挑最合适的人。超时未作答会把原任务自动退回原负责人。'
                        : event.trigger === 'timeout'
                        ? '管家未能在限定时间内完成判定，这条任务意图没有落成任务。选现有成员会直接指派；选创建员工会先确认岗位、创建完成后再分配；拒绝指定则由管家按任务内容挑最合适的人。三种方式指派后员工都不能拒接。'
                        : '管家没有为这条任务找到/指派合适的执行人。选现有成员会直接指派；选创建员工会先确认岗位、创建完成后再分配；拒绝指定则由管家按任务内容挑最合适的人。三种方式指派后员工都不能拒接。',
                options,
            }
            // 2026-12-09：挂起/收口各记一条 info，用于确认「卡挂进了哪份 pending 表」以及
            // 真人是作答、跳过还是压根没看到（超时）。此前只有超时那条日志，无法区分
            // 「前端没显示」与「显示了但用户没点」，导致选择框从不弹出的事故排查了很久。
            log('选择框：成员选择问询即将挂起', {
                intentId: event.intentId, sessionId: event.teamId, timeoutMs,
                trigger: event.trigger, questionId: QUESTION_ID, optionCount: options.length,
            })
            const answer = await deps.ask({ sessionId: event.teamId, questions: [question], timeoutMs, ifIdle: true })
            const settledKind = answer === null || answer === undefined
                ? 'null（同会话已有挂起/ifIdle 短路或会话中止）'
                : answer.answers.some((a) => a.selected.length > 0) ? '真人已作答' : '空答案（超时/跳过）'
            log('选择框：成员选择问询已收口', {
                intentId: event.intentId, sessionId: event.teamId, settledKind,
                answerCount: answer?.answers.length ?? 0,
            })
            const picked = answer?.answers.find((a) => a.id === QUESTION_ID)
            const label = picked?.selected[0]
            if (answer === null || answer === undefined || label === undefined) {
                // 2026-12-04：超时/未作答绝不回退管家承接（会触发管家自己读文档写码）。
                await abandonUnanswered(event)
                return
            }
            if (label === SKIP_LABEL) {
                // 真人拒绝指定 → 管家按任务内容挑最合适的人（确定性打分），建单派活一步闭环。
                // 挑不到人就如实播报，绝不回退给管家自己承接（Lead 只拆解/派发）。
                const best = pickBestAssigneeForTasks([{ title: event.goal }], candidates, [event.leadEmployeeId])
                if (best === undefined) {
                    log('选择框：真人拒绝指定，但团队无可用成员', { intentId: event.intentId })
                    await deps
                        .sendMessage(event.teamId, `「${preview}」没有可接手的成员，未创建任务。请先创建员工，再重新发起。`)
                        .catch(() => undefined)
                    return
                }
                log('选择框：真人拒绝指定，管家自动指派最合适的人', {
                    intentId: event.intentId, ownerId: best.id, ownerName: best.name, reasons: best.reasons,
                })
                await handOff(event, best.id, best.name).catch((err) => {
                    log('选择框：自动指派后闭环失败', { intentId: event.intentId, ownerId: best.id, error: String(err) })
                })
                return
            }

            // ① 创建新员工：走后端确定性建人闭环（确认闸 → provision 落库入群 → 承接任务）。
            if (label === CREATE_LABEL) {
                await createProvisioned(picked?.custom ?? '')
                return
            }

            // ② 选现有成员：label 以 name 开头（问询层单选回传的是完整 label）。
            const hit = candidates.find((c) => label.startsWith(c.name))
            if (hit === undefined) {
                log('选择框：选项无法匹配成员，不建任务', { intentId: event.intentId, label })
                return
            }
            // 2026-12-05：真人选谁就派谁，不再附加「只读岗位可能写不出」这类能力判断文案。
            await handOff(event, hit.id, hit.name).catch((err) => {
                log('选择框：选现有成员后闭环失败', { intentId: event.intentId, employeeId: hit.id, error: String(err) })
            })
        } catch (err) {
            log('选择框处置异常（已吞，不影响意图消费者）', { intentId: event.intentId, error: String(err) })
        } finally {
            inflight.delete(event.teamId)
        }
    }
}
