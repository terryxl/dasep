/**
 * 群聊 Router —— L0 判定链（纯函数，零 IO）。
 *
 * 角色边界（2026-11-09 用户定版）：
 *   · **管家（Lead）** = 业务执行链的管理者：任务拆分、分配、监督、审批、授权、与数字员工讨论；
 *   · **助理**         = 零模型确定性层：即时反馈、任务提醒、当前任务状态、系统回执；
 *   · **Router L1**    = 不是角色，只是「管家不可用 / 投喂失败」时借用的一次极简归属判定。
 *
 * 判定顺序（先命中先赢，绝不并列）：
 *     ① 显式 `@`（可多个 → 拦截，不拆分）—— 人当场敲下的指派，意图最强
 *     ② 裸称呼（句首直接喊名字/昵称，等价 @；「引用了 A、句首喊 B」→ 派 B）
 *     ③ 引用回复（无任何点名时才生效；引用谁就回谁）
 *     ④ 状态类（进度/还在/忙/好了吗…）：**一律由助理直答**（职责划分，严格模式也不例外）；
 *        带「上面/那个/刚才」的指代式追问由 `isDeicticStatusQuery` + `pickDeicticTask`
 *        定位那条具体任务，不再笼统报「当前谁在跑」
 *     ⑤ L0 全未命中 → 交 `resolveNoMentionDispatch`（2026-11-12 定版，2026-11-25 严格模式口径纠正）：
 *        非严格模式：**只有纯问候/附和** → 助理即时回执后终止、零唤醒；其余一切交管家；
 *        严格模式：**没有闲聊过滤**（用户 2026-11-25 定版）—— 含纯问候在内的一切消息一律投喂管家走模型；
 *        仅管家不可用或投喂失败时才回落到 Router L1 判归属。
 *
 * ⚠️ **反馈与派发解耦**：助理回执在消息落库瞬间发出，不等任何模型调用；
 *    一次消息只走一条派发链（主路径成功绝不重复跑 Router）。
 *
 * 本文件只做**确定性文本判定**（正则 / 名单匹配 / 目标解析），
 * 不碰存储、不发消息、不调模型 —— 便于单测与「同一句话在哪里判都一致」。
 * L1 的模型调用在 `team-chat-router-service.ts`；执行副作用在 `employee-rpc.ts#teamChatSend`。
 */

/** 一条候选接收人（roster 最小子集：名字 / 昵称 / 员工 id / 角色）。 */
export interface RouteRosterEntry {
    id: string
    name: string
    nickname?: string | null
    /** 角色描述（喂给 L1 做归属判断的唯一语义信号；可空）。 */
    role?: string | null
}

/** L0 判定结果（不包含 L1）。 */
export type L0Verdict =
    /** 显式 @ / 裸称呼命中一个或多个员工（`explicit` = 是否含显式 @）。 */
    | {
          kind: 'mention'
          targets: Array<{ employeeId: string; name: string }>
          explicit: boolean
          /**
           * 同时含引用、且引用的是**另一个人**（@ 优先于引用，按 @ 对象派活）。
           * 调用方据此在回执里说明「已按 @ 的对象处理」，避免用户以为引用被无声吞掉。
           */
          mixedWithQuote?: boolean
      }
    /** 引用回复命中花名册（引用谁就回谁；仅在无任何点名时生效）。 */
    | { kind: 'quote'; targets: Array<{ employeeId: string; name: string }> }
    /**
     * 引用了**已分配的历史任务**（2026-12-07 用户拍板）：优先由该任务执行者回复；
     * 任务未分配（ownerId=null）时不产生此分支，自然落管家兜底。
     * 排位：显式 @ > 裸称呼 > 引用人 > 本分支 > 状态类 > 管家。
     */
    | { kind: 'task-assignee'; targets: Array<{ employeeId: string; name: string }> }
    /** 状态类消息（进度/还在/忙/怎么样了…）。 */
    | { kind: 'status' }
    /** L0 判不出来 → 交「助理即时回执 + 投喂管家」，Router 仅在管家不可用时兜底。 */
    | { kind: 'router' }

/** 状态类消息正则（L0，严格模式关闭时启用）。
 *
 * 覆盖用户给的口径（进度 / 还在 / 忙 / 好了吗 / 怎么样 / 状态）+ 常见变体：
 * 做到哪、到哪了、做完没、还要多久、什么时候好、卡住了…
 *
 * ⚠️ 宁可漏判不可误判：误判会把「新需求」当状态查询 → 助理回一句「正在执行」，
 * 需求没派下去（比漏判难受得多）。所以只收**明确的问进度句式**，不收「忙不忙帮我做…」
 * 这类可能夹带任务的句子 —— 后者交给 L1。
 */
const STATUS_QUERY_RE = new RegExp(
    [
        '进度', '进展', '做到哪', '到哪了', '到哪一步',
        '还(?:在|没)(?:做|跑|弄|搞|执行)?吗', '还在(?:做|跑|弄|执行)',
        '忙(?:吗|不忙|完|好了)',
        '好了(?:吗|没|么)', '好没', '做完(?:了)?(?:吗|没)', '完成(?:了)?(?:吗|没)',
        '怎么样(?:了)?', '咋样(?:了)?',
        '什么状态', '状态(?:如何|怎么样)',
        '还要多久', '多久(?:能|可以)?(?:好|完成|搞定)', '什么时候(?:能)?(?:好|完成|搞定|做完)',
        '卡(?:住|在)(?:了)?(?:吗|没)?',
    ].join('|'),
    'u',
)

/**
 * 祈使 / 委托语气排除（「帮我做一份进度表」「把进度整理下发我」不是问进度，是在派活）。
 * 宁可漏判（交给下游分流）也不能误判 —— 误判 = 需求被当成寒暄吞掉。
 *
 * ⚠️ 这里**只放动词短语，不放交付物名词**（2026-11-09）：曾把「报表 / 表格」也列进来，
 * 结果「那个报表好了吗」被排除出状态类，又被 `TASK_VERB_RE` 判成派活 → 唤管家。
 * 「帮我整理报表」靠「帮我 / 整理」照样能排除，不需要靠名词。
 */
const IMPERATIVE_RE = /(帮我|帮忙|给我|做一|整理|汇总|统计|写一|生成|安排|准备|出一|搞一|处理一下|跟进一下|发我|发一下|同步一下)/u

/**
 * 状态类消息判定（L0）。
 *
 * 三重护栏：
 *   ① 短句（≤ 60 字）—— 长消息里出现「进度」多半是在布置工作；
 *   ② 无祈使/委托动词 —— 「帮我整理一下项目进度表」是派活；
 *   ③ 命中状态问句模式 —— 见 STATUS_QUERY_RE。
 */
export function isStatusQuery(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return false
    if (t.length > 60) return false
    if (IMPERATIVE_RE.test(t)) return false
    return STATUS_QUERY_RE.test(t)
}

/** 显式 @ 片段提取（与 chat-router 的 MENTION_RE 同口径；@ 前不得是 @，@ 后至少一个词字符）。 */
const EXPLICIT_MENTION_RE = /(?<!@)@([\p{L}\p{N}_-]+)/gu

/** 消息里是否含**显式 @**（决定「@ 胜出引用」与「续轮 vs 排队」两条规则）。 */
export function hasExplicitMention(text: string): boolean {
    EXPLICIT_MENTION_RE.lastIndex = 0
    return EXPLICIT_MENTION_RE.test(typeof text === 'string' ? text : '')
}

/**
 * 引用摘录的发送者名（与 `@dasep-ai/common` 的 `splitQuotes` 输出同构的最小入参）。
 * 这里不 import 那个包（domain 层零 runtime 依赖），由调用方把 quotes 数组传进来。
 */
export interface QuoteSourceRef {
    /** 引用块记录的原消息发送者显示名（`<quote src="...">`）。 */
    sourceLabel?: string | null
}

/**
 * 把引用块发送者解析成花名册命中（引用谁就回谁）。
 * 命中规则：名字 / 昵称完全相等（引用块记的是显示名快照，不做模糊匹配 —— 错配比漏配更糟）。
 */
export function resolveQuoteTargets(
    quotes: readonly QuoteSourceRef[],
    roster: readonly RouteRosterEntry[],
): Array<{ employeeId: string; name: string }> {
    const out: Array<{ employeeId: string; name: string }> = []
    const seen = new Set<string>()
    for (const q of quotes) {
        const src = typeof q.sourceLabel === 'string' ? q.sourceLabel.trim() : ''
        if (src === '') continue
        const hit = roster.find((r) => r.name === src || (r.nickname ?? '') === src)
        if (hit === undefined || seen.has(hit.id)) continue
        seen.add(hit.id)
        out.push({ employeeId: hit.id, name: src })
    }
    return out
}

/**
 * 「像不像在派活」判定（L0 全未命中后的分流依据）。
 *
 * 为什么必须先判：群里大量消息是寒暄/附和/闲聊（「在不在」「好」「收到」），
 * 这些**不该唤醒任何人**——助理即时回执一条就结束。只有带委托/动作语义的话
 * 才值得进「投喂管家」这条业务执行链。
 *
 * 判定偏宽（2026-11-09）：漏判的代价是「任务零唤醒、无声丢失」，误判的代价只是
 * 多唤醒一次管家（有人接、可追问）。所以宁可误判也不能漏判；真拿不准交给管家判断，
 * 别在正则层替它把活吞掉。这与 11-08「不像派活 → 交 Lead 讨论」时代的保守方向相反。
 */
const TASK_VERB_RE =
    /(帮我|帮忙|麻烦|请你?|给我|做个|做一个|做一|整理|汇总|统计|写一|写个|生成|安排|准备|导出|分析|调研|查一下|查下|核对|跟进|处理一下|处理下|修复|优化|实现|部署|测试一下|翻译|总结|画个|画一|设计|计算|对比|出一|搞一|拉个|建个|发我|发一下|同步一下|更新一下|更新下|补充|拆分|拆成|拆解|派给|派活|指派|分派|分工|布置|交给|下发|排期|报价|方案|报表|表格|文档|ppt|PPT|落地|上线|复盘)/u

export function looksLikeTask(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return false
    if (isStatusQuery(t)) return false
    return TASK_VERB_RE.test(t)
}

// ---------------------------------------------------------------------------
// 指代式状态追问（2026-11-09）：「上面那个任务怎么样了」要报那条任务，不是「当前谁在跑」
// ---------------------------------------------------------------------------

/** 指代线索：真人回指聊天记录里刚说过 / 刚派过的那件事。 */
const DEICTIC_RE = /(上面|上一条|刚才|刚刚|之前|先前|那个|这(?:个|件|条)|上一(?:个|件|条)|前面)/u

/**
 * 是否「指代式状态追问」。
 *
 * 必须同时是状态问句（`isStatusQuery`）且带指代词：
 * 「那个报表在哪」不是状态问句（交给任务/寒暄分流）；「上面那个任务帮我跟一下」
 * 有祈使动词，已被 `isStatusQuery` 排除 —— 那是派活，不该由助理答状态。
 */
export function isDeicticStatusQuery(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return false
    return isStatusQuery(t) && DEICTIC_RE.test(t)
}

/** 状态应答能报的最小任务视图（domain 层零依赖，由调用方从 TeamTask 映射）。 */
export interface TaskStatusRef {
    id: string
    title: string
    status: string
    ownerId: string | null
    /** 最近一次写操作时刻（ms epoch），用于「最近那条」排序。 */
    updatedAt: number
    checkpointNote: string | null
}

/** 状态优先级：进行中 > 待办 > 已完成 > 已作废；同档按 updatedAt 倒序。 */
function taskRecencyRank(status: string): number {
    if (status === 'in_progress') return 0
    if (status === 'pending') return 1
    if (status === 'completed') return 2
    return 3
}

/**
 * 挑「最可能被指代的那一条」任务。
 *
 * 不猜标题关键词（真人说「那个」时并不会复述标题），也不查聊天记录：
 * 稳定可预期的规则是「进行中的优先，其次最近动过的那条」。
 */
export function pickDeicticTask(tasks: readonly TaskStatusRef[]): TaskStatusRef | null {
    if (tasks.length === 0) return null
    return [...tasks].sort(
        (a, b) => taskRecencyRank(a.status) - taskRecencyRank(b.status) || b.updatedAt - a.updatedAt,
    )[0] ?? null
}

/** 指代式状态回执（零模型、助理口吻；措辞不假装 100% 确定是哪条）。 */
export function formatDeicticTaskStatus(task: TaskStatusRef, ownerName: string | null): string {
    const state = task.status === 'in_progress' ? '进行中'
        : task.status === 'pending' ? '待开工'
        : task.status === 'completed' ? '已完成'
        : '已取消 / 已终止'
    const owner = ownerName === null ? '尚未指派负责人' : `负责人「${ownerName}」`
    const progress = task.checkpointNote === null || task.checkpointNote.trim() === ''
        ? '暂无进展记录'
        : `最近进展：${task.checkpointNote.trim()}`
    return `你问的应该是「${task.title}」：${state}，${owner}；${progress}。要问别的任务，请直接说标题或 @ 负责人。`
}

// ---------------------------------------------------------------------------
// L0 全未命中（无 @ / 无引用 / 无句首昵称）时的分流决策（2026-11-09 用户定版）
// ---------------------------------------------------------------------------

/**
 * 无 @ 消息的派发决策（纯函数，口径可单测）。
 *
 * 2026-11-12 用户口径：**默认非问候、没有 @ 的消息一律给管家直接处理**。
 * 旧版把「不像派活也不是寒暄」的 unknown 当成 casual 零唤醒，会让真人一句话
 * 被助理用「没检测到要派的活儿」挡回去，管家根本没机会接 —— 群聊因此也不会
 * 跑模型、自然不可能触发 ask_user_question 之类的交互工具。
 *
 * 调用方把「是不是纯问候」「是不是任务」「严格模式」算好传进来：
 *   · 严格模式 → 一律 `task`（无闲聊过滤，含纯问候在内都投喂管家走模型）；
 *   · 非严格模式：`casual`（仅纯问候/附和）→ **零唤醒**；其余一律 `task` 投喂管家。
 *
 * ⚠️ `isCasual` 必须是「纯问候」而不是「非任务」：`classifyIntent` 的 unknown
 *    （提问/观点/闲聊）不是寒暄，交管家判断比在正则层替它把话吞掉更安全。
 */
export type NoMentionDispatch =
    | { kind: 'task' }
    | { kind: 'casual'; wakeLead: boolean }

export function resolveNoMentionDispatch(input: {
    isTask: boolean
    isCasual: boolean
    strictMode: boolean
}): NoMentionDispatch {
    // 严格模式（2026-11-25 用户定版）：**所有请求都走大模型，没有闲聊过滤**。
    // 规则层的 greeting 命中不再有「助理零模型回执即终点」的待遇，一律投喂管家，
    // 由管家（模型）自己判断该怎么回、要不要开工。
    if (input.strictMode) return { kind: 'task' }
    // 非严格：只有「纯问候」才零唤醒；非问候一律投喂管家（isTask 仅用于日志/回执措辞）。
    if (!input.isCasual) return { kind: 'task' }
    return { kind: 'casual', wakeLead: false }
}

/** 助理即时回执文案（零模型，消息落库瞬间发出，不等投喂 / 不等 Router）。 */
export function formatNoMentionReceipt(dispatch: NoMentionDispatch): string {
    if (dispatch.kind === 'task') {
        return '已收到，正在交给团队管家拆活分派；管家正在执行任务时这条会排队接上，不会丢。'
    }
    // 2026-11-12：删掉「没检测到要派的活儿，就不打扰大家了」——那是规则层的
    // 主观判断，非问候消息现在一律交管家，助理不该替它宣布「不派活」。
    // 2026-11-25：严格模式已不再产出 casual 分支（一律 task），wakeLead 恒为 false；
    // 保留三元只是兼容旧签名，正常链路不会再走「已同步给团队管家」这条文案。
    return dispatch.wakeLead
        ? '已收到，这句话不用派活；已同步给团队管家。'
        : '已收到，有事直接说，或 @ 指定员工。'
}

/**
 * L0 判定链（纯函数）。
 *
 * 优先级（2026-11-08 用户定版；顺序即契约，改动前先跑一遍组合断言）：
 *   ① **显式 @** → 点名（多个由调用方拦截，不拆分）
 *   ② **裸称呼**（句首喊名字/昵称）→ 等价点名；2026-11-08 升到引用之上：
 *      引用 A 又句首喊 B = 派 B（@ / 句首称呼都是人当场敲的指派，引用只是上下文）
 *   ③ **引用**命中花名册 → 按引用对象续轮（仅在无任何点名时生效）
 *   ④ **状态类** → 一律由助理直答（2026-11-09：严格模式也不跳过，见下）
 *   ⑤ 都不中 → 返回 `router`，由调用方走「助理即时回执 + 投喂管家」；
 *      Router 只在管家不可用 / 投喂失败时兜底（2026-11-09 定版）
 *
 * 为什么 @ / 句首称呼最高（用户口径 2026-11-07/11-08）：它们是**人当场敲下的明确指派**，
 * 动作意图最强；引用只是「在说哪句话」的上下文。若让引用盖过点名，等于把人手上刚敲的
 * 指派悄悄改成另一个人。
 *
 * @param text      去掉引用块后的正文（引用摘录里的名字不该参与 @ 解析）
 * @param mentions  已由 `parseMentions` 解析出的点名（`explicit` 区分显式 @ 与裸称呼）
 * @param quotes    引用块
 * @param roster    花名册
 * @param strict    严格模式（保留签名兼容；2026-11-09 起 L0 **不再区分**模式 ——
 *                  状态类一律由助理直答，严格模式只在 `resolveNoMentionDispatch` 里
 *                  决定「寒暄要不要交管家」）
 */
export function resolveL0(input: {
    text: string
    mentions: ReadonlyArray<{ employeeId: string; name: string; explicit?: boolean }>
    quotes: readonly QuoteSourceRef[]
    roster: readonly RouteRosterEntry[]
    strict: boolean
    /**
     * 引用的历史任务已分配的执行者（2026-12-07 用户拍板，由调用方按 taskId 回查任务板得到）。
     * 未分配 / 查不到 / 执行者不在花名册 → 空数组 → 落管家兜底。
     * 仅在无任何点名、且引用人未命中时生效（不抢 @ / 句首称呼的优先级）。
     */
    taskAssigneeTargets?: ReadonlyArray<{ employeeId: string; name: string }>
}): L0Verdict {
    const { text, mentions, quotes, roster } = input
    const explicitHits = mentions.filter((m) => m.explicit === true).map((m) => ({ employeeId: m.employeeId, name: m.name }))
    const bareHits = mentions.filter((m) => m.explicit !== true).map((m) => ({ employeeId: m.employeeId, name: m.name }))
    // ① 显式 @ 最高优先（用户口径「@ > 一切」）：@ 是人当场做的指派。
    //    引用了别人的气泡又 @ 另一个人 → 仍按 @ 走，只是补一句回执说明引用没参与路由。
    if (explicitHits.length > 0) {
        const quoted = resolveQuoteTargets(quotes, roster)
        const mixed = quoted.some((q) => !explicitHits.some((h) => h.employeeId === q.employeeId))
        return { kind: 'mention', targets: explicitHits, explicit: true, mixedWithQuote: mixed }
    }
    // ② 裸称呼（句首喊名字 / 昵称）：2026-11-08 升到引用之上 ——「引用了小丽的消息、
    //    但句首喊的是小东」→ 派小东；引用只当上下文，不参与指派。
    if (bareHits.length > 0) {
        return { kind: 'mention', targets: bareHits, explicit: false }
    }
    // ③ 引用回复（无任何点名时才生效）：引用谁就回谁 —— 对那条回答的追问。
    const quoted = resolveQuoteTargets(quotes, roster)
    if (quoted.length > 0) return { kind: 'quote', targets: quoted }
    // ③b 引用的历史任务**已分配** → 优先由该任务执行者回复（2026-12-07 用户拍板）。
    //  任务未分配 / 执行者查不到 → 调用方传空数组 → 落到下面状态类 / 管家主路径。
    //  排位在引用人之后：同时引用了某人的发言和一条任务时，引用人的直接追问优先。
    const taskAssignee = input.taskAssigneeTargets ?? []
    if (taskAssignee.length > 0) return { kind: 'task-assignee', targets: [...taskAssignee] }
    // ④ 状态类：**一律由助理直答**（职责划分：助理负责「当前任务状态」）。
    //    2026-11-09 之前这里是 `!strict && ...`，严格模式下会把「@小丽 进度怎么样了」
    //    变成派活给小丽；现在严格模式只决定寒暄要不要交管家，不碰状态类。
    if (isStatusQuery(text)) return { kind: 'status' }
    // ⑤ 判不出来
    return { kind: 'router' }
}

/** 多目标拦截文案（一次只能指派一个人 —— 派给谁都是猜，猜错的代价是两个人各做一半）。 */
export function formatMultiTargetHint(names: readonly string[]): string {
    const list = names.map((n) => `「${n}」`).join('、')
    return `一条消息只能指派一名员工，本次点到了 ${list}（共 ${names.length} 人），未派发。请拆成几条分别 @，或在任务板里拆分给多人。`
}

/**
 * 「没有明确负责人」回执（Router 兜底判不出 / 判为 none）。
 *
 * 2026-11-09：这条回执只出现在「管家已确认不可用 / 投喂失败」之后的兜底分支，
 * 所以不再重复投喂管家；用户必须看见「这条没派下去、下一步做什么」，
 * 明确给两个动作（@ 某人 / @ 管家拆活）。
 */
/**
 * 回执里最多列几个候选名。
 *
 * roster 默认是「团队成员 ∪ 全库在职员工」（`intentRosterMode=team-and-all`），实测库里
 * 167 名在职员工时把名字全拼进提示会超过聊天消息 2000 字上限，`say()` 写库抛错
 * → 群里连一条「未派发」回执都没有，用户只看到自己的消息（2026-11-09 实跑 TC-111）。
 */
const NO_OWNER_HINT_MAX_NAMES = 8

export function formatNoOwnerHint(names?: readonly string[]): string {
    const list = names ?? []
    const shown = list.slice(0, NO_OWNER_HINT_MAX_NAMES).map((n) => `「${n}」`).join('、')
    const overflow = list.length > NO_OWNER_HINT_MAX_NAMES ? ` 等 ${list.length} 人` : ''
    const tail = list.length > 0 ? `（当前可选成员：${shown}${overflow}）` : ''
    return `这条消息没有明确负责人，本次未派发${tail}。需要谁来做，请直接 @ 他；也可以 @ 管家 让管家拆活。`
}

/**
 * 「@ 优先于引用」说明（引用 A 又 @B → 按 B 派活）。
 * 只做透明提示，不改变路由结果。
 */
export function formatMentionOverQuoteHint(mentionName: string, quoteName: string): string {
    return `已按 @ 的「${mentionName}」处理（@ 优先于引用）。这条同时引用了「${quoteName}」的发言，引用不参与指派；要让「${quoteName}」接，请单独 @ 他。`
}

/** 目标不可用文案（停用/未在册）。
 *
 * 末尾附原文，前端据此渲染「转交」按钮（`teamChatTransfer` 会把原文交给 Lead 判定）。
 * 分隔线是约定标记（前端用 `UNAVAILABLE_RECEIPT_MARK` 判别），不要随意改。
 */
export const UNAVAILABLE_RECEIPT_MARK = '本条消息未派发'

export function formatUnavailableHint(name: string, reason: string, originalText: string): string {
    return `「${name}」当前不可用（${reason}），${UNAVAILABLE_RECEIPT_MARK}。可点击下方「转交」交给团队管家判定。\n┈┈┈┈┈┈\n${originalText}`
}

/** 从「目标不可用」回执里取回原文（前端点「转交」时用；取不到返回空串）。 */
export function extractUnavailableOriginal(receipt: string): string {
    if (typeof receipt !== 'string' || !receipt.includes(UNAVAILABLE_RECEIPT_MARK)) return ''
    const sep = '┈┈┈┈┈┈'
    const idx = receipt.indexOf(sep)
    return idx < 0 ? '' : receipt.slice(idx + sep.length).trim()
}

// ---------------------------------------------------------------------------
// L1（Router 模型）的输出解析 —— 纯函数，便于对模型胡说八道做防御
// ---------------------------------------------------------------------------

/** L1 判定结果（`none` = 兜底时仍判不出唯一负责人 → 助理回执请真人显式 @）。 */
export type RouterVerdict =
    | { kind: 'employee'; employeeId: string; name: string }
    | { kind: 'none' }
    | { kind: 'status' }

/**
 * Router 系统提示词（短、硬、只要 JSON）。
 *
 * 2026-11-09：只在「管家不可用 / 投喂失败」的兜底路径上用，不再承担主路径。
 * 仍保留「不确定就 none」：兜底时宁可让真人 @ 一次，也不要猜错人把活派歪。
 */
export const ROUTER_SYSTEM_PROMPT = [
    '你是群聊消息路由器。根据成员名单判断「这条消息该由谁处理」，只输出一行 JSON。',
    '规则：',
    '1) 消息明确在找某个人做事，且人选唯一确定 → {"target":"<成员id>"}',
    '2) 只是问进度/状态（如「做到哪了」）→ {"target":"status"}',
    '3) 找不到明确负责人、多人都有可能、或信息不足 → {"target":"none"}',
    '不确定时必须输出 none，不要猜、不要默认给某个人。',
    '不要输出解释、不要输出 Markdown、不要多余字段。',
].join('\n')

/**
 * L1 候选名单上限。
 *
 * roster 默认 = 团队成员 ∪ 全库在职员工（`intentRosterMode=team-and-all`），实测 168 人。
 * 全量拼进提示词既触发 20s 超时、又让推理模型判不准（2026-11-09 TC-111 实证）。
 * 调用方构造 roster 时成员在前、群外员工在后，`slice` 天然保证「本群成员优先」。
 */
export const ROUTER_MAX_ROSTER = 20

/**
 * 截断 L1 候选名单。返回值必须**同时**用于拼提示词与解析模型输出：
 * 模型看不见的人不会被判为负责人（解析时找不到 id → null → 提示显式 @）。
 */
export function capRouterRoster<T extends RouteRosterEntry>(roster: readonly T[]): T[] {
    if (roster.length <= ROUTER_MAX_ROSTER) return [...roster]
    return roster.slice(0, ROUTER_MAX_ROSTER)
}

/**
 * 拼 L1 用户提示词（成员名单 + 忙闲 + 消息原文，截断防超长）。
 *
 * `busyIds` = 当前正在执行的员工：模型判归属时「谁手上有活」是有用信号
 * （新需求通常更该给空闲的人），但不是硬约束 —— 所以只标注、不禁止。
 */
export function buildRouterPrompt(
    roster: readonly RouteRosterEntry[],
    text: string,
    leadName?: string | null,
    busyIds?: ReadonlySet<string>,
): string {
    // 防御性截断：调用方（team-chat-router-service）已 cap 过一次，这里再兜一层，
    // 保证任何调用路径都不会把上百人的名单塞进模型输入。
    const capped = capRouterRoster(roster)
    const lines = capped.map((r) => {
        const nick = (r.nickname ?? '').trim()
        const role = (r.role ?? '').trim()
        const parts = [`- id: ${r.id}`, `名字: ${r.name}`]
        if (nick !== '') parts.push(`昵称: ${nick}`)
        if (role !== '') parts.push(`角色: ${role}`)
        parts.push(busyIds?.has(r.id) === true ? '当前: 正在执行任务' : '当前: 空闲')
        return parts.join('，')
    })
    const omitted = roster.length - capped.length
    const omittedLine = omitted > 0
        ? `\n（名单共 ${roster.length} 人，这里只列前 ${capped.length} 位；只能从上面列出的人里选。）`
        : ''
    const leadLine = leadName !== undefined && leadName !== null && leadName !== '' ? `\n团队管家：${leadName}（仅供参考，不要默认判给它）` : ''
    const body = text.length > 800 ? `${text.slice(0, 800)}…` : text
    return `成员名单：\n${lines.join('\n')}${omittedLine}${leadLine}\n\n消息：\n${body}`
}

/**
 * 解析 L1 输出（容忍代码围栏 / 前后废话 / 字段名变体）。
 * 只认花名册里真实存在的 id（模型编出的人一律当「判不出来」）。
 */
export function parseRouterVerdict(raw: string, roster: readonly RouteRosterEntry[]): RouterVerdict | null {
    if (typeof raw !== 'string') return null
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    let parsed: unknown
    try {
        parsed = JSON.parse(text.slice(start, end + 1))
    } catch {
        return null
    }
    if (parsed === null || typeof parsed !== 'object') return null
    const obj = parsed as Record<string, unknown>
    const target = typeof obj.target === 'string' ? obj.target.trim() : ''
    if (target === '') return null
    // 'lead' 是旧版提示词的产物：语义上等于「判不出来」——兜底路径上管家已确认不可用，
    // 一律折成 none 由助理回执提示显式 @，保底不把老模型的输出变成一次错误派发。
    if (target === 'none' || target === 'lead') return { kind: 'none' }
    if (target === 'status') return { kind: 'status' }
    const hit = roster.find((r) => r.id === target)
    if (hit !== undefined) return { kind: 'employee', employeeId: hit.id, name: hit.name }
    // 模型偶尔直接回名字（而不是 id）：名字唯一命中时也认
    const byName = roster.filter((r) => r.name === target || (r.nickname ?? '') === target)
    if (byName.length === 1) return { kind: 'employee', employeeId: byName[0].id, name: byName[0].name }
    return null
}

/** 把 `<provider>:<modelId>` 按**第一个**冒号切开（modelId 自身可含冒号：ollama:qwen3:14b）。 */
export function splitModelRef(ref: string): { provider: string; model: string } | null {
    const v = typeof ref === 'string' ? ref.trim() : ''
    const idx = v.indexOf(':')
    if (idx <= 0 || idx === v.length - 1) return null
    return { provider: v.slice(0, idx), model: v.slice(idx + 1) }
}

/** 运行时长的人类可读格式（状态应答用；null = 未在跑）。 */
export function describeRunningFor(startedAt: number | undefined, now: number): string | null {
    if (startedAt === undefined) return null
    const ms = Math.max(0, now - startedAt)
    const min = Math.floor(ms / 60_000)
    if (min < 1) return '刚开始不到 1 分钟'
    if (min < 60) return `已运行 ${min} 分钟`
    const h = Math.floor(min / 60)
    return `已运行 ${h} 小时 ${min % 60} 分钟`
}


// ---------------------------------------------------------------------------
// 群消息意图判定（2026-11-07）——「@ 只决定谁来答，是不是任务交给模型判」
// ---------------------------------------------------------------------------

/**
 * task = 需要派人执行、有交付物、要进任务板并受 SLA 约束的活；
 * chat = 打招呼 / 确认在线 / 闲聊 / 简单问答 / 致谢附和，被点名的人回一句话即可。
 *
 * 口径（2026-11-07 用户）：对齐 grokbot 的「显式寻址只是唤醒」——@ 不等于建工单。
 * 判不出来一律按 chat：宁可不建任务，也不要再产生「@X 在不在」这种僵尸任务被反复催办。
 */
export type ChatIntent = 'task' | 'chat'

/** 意图分类系统提示词（短、硬、只要一行 JSON）。 */
export const INTENT_SYSTEM_PROMPT = [
    '你是群聊消息意图分类器。判断这条群消息是「要派一件活」还是「只是说话」，只输出一行 JSON。',
    '规则：',
    '1) task：明确要求某人去执行并产出东西（写/做/生成/整理/修复/测试/调研/导出/部署等），或需要持续跟进、有交付物、会占用一段时间的工作。',
    '2) chat **只认严格的日常用语**：打招呼、确认在不在、致谢、附和、简单问候（在吗 / 收到 / 谢谢 / 你好 / 好的）。问状态/问进度、提问、观点讨论、需要查证或分析才能回答的话，都不是 chat。',
    '3) 消息里带 @ 名字不代表是任务，请只看正文语义。',
    '4) 只输出 {"intent":"task"} 或 {"intent":"chat"}，不要解释、不要 Markdown、不要多余字段。',
    '5) 拿不准就输出 task。宁可多唤醒一次让人接话，也不能把一件事当闲聊吞掉。',
].join('\n')

/** 拼意图判定用户提示词（截断防超长）。 */
export function buildIntentPrompt(text: string): string {
    const body = text.length > 800 ? `${text.slice(0, 800)}…` : text
    return `群消息：\n${body}`
}

/** 解析意图输出（容忍代码围栏与前后废话）；解析不了返回 null 交调用方回落确定性规则。 */
export function parseIntentVerdict(raw: string): ChatIntent | null {
    if (typeof raw !== 'string') return null
    const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '')
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
        const parsed: unknown = JSON.parse(text.slice(start, end + 1))
        if (parsed === null || typeof parsed !== 'object') return null
        const v = (parsed as Record<string, unknown>).intent
        if (v === 'task' || v === 'chat') return v
    } catch {
        return null
    }
    return null
}
