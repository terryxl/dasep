/**
 * 群聊 Router —— L0 判定链（纯函数，零 IO）。
 *
 * 口径（2026-11-07 用户确认，对齐 grokbot 的显式寻址）：
 *
 *   判定顺序（先命中先赢，绝不并列；2026-11-08 用户定版）：
 *     ① 显式 `@`（可多个 → 拦截，不拆分）—— 人当场敲下的指派，意图最强
 *     ② 裸称呼（句首直接喊名字/昵称，等价 @；2026-11-08 升到引用之上：
 *        「引用了 A 的消息、但句首喊的是 B」→ 派 B，引用只是上下文）
 *     ③ 引用回复（无任何点名时才生效；引用谁就回谁）
 *     ④ 状态类（进度/还在/忙/好了吗…）：严格模式关闭时由**助理直答**，不惊动任何员工
 *     ⑤ Router L1（极简模型判归属）：以上都没命中、且**像在派活**时才用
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
    /** 状态类消息（进度/还在/忙/怎么样了…）。 */
    | { kind: 'status' }
    /** L0 判不出来 → 交 L1（或 Lead 兜底）。 */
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
 * 宁可漏判（交给 L1）也不能误判 —— 误判 = 需求被当成寒暄吞掉。
 */
const IMPERATIVE_RE = /(帮我|帮忙|给我|做一|整理|汇总|统计|写一|生成|安排|准备|出一|搞一|处理一下|跟进一下|发我|发一下|同步一下|报表|表格)/u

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
 * 「像不像在派活」判定（L1 触发前提之一）。
 *
 * 为什么必须先判：Router 每次判定都要烧一次模型调用。群里大量消息是寒暄/讨论/附和
 * （「好」「收到」「那明天再说」），这些交给 Lead 参与讨论就行，没必要问模型归属。
 * 只有**带委托/动作语义**的话才值得花一次极简调用。
 *
 * 判定偏保守（宁可漏判 → 退回 Lead 旧行为，也不误判把闲聊塞给某个人）。
 */
const TASK_VERB_RE =
    /(帮我|帮忙|麻烦|请你?|给我|做个|做一个|做一|整理|汇总|统计|写一|写个|生成|安排|准备|导出|分析|调研|查一下|查下|核对|跟进|处理一下|处理下|修复|优化|实现|部署|测试一下|翻译|总结|画个|画一|设计|计算|对比|出一|搞一|拉个|建个|发我|发一下|同步一下|更新一下|更新下|补充|拆分|排期|报价|方案|报表|表格|文档|ppt|PPT|落地|上线|复盘)/u

export function looksLikeTask(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return false
    if (isStatusQuery(t)) return false
    return TASK_VERB_RE.test(t)
}

/**
 * L0 判定链（纯函数）。
 *
 * 优先级（2026-11-08 用户定版；顺序即契约，改动前先跑一遍组合断言）：
 *   ① **显式 @** → 点名（多个由调用方拦截，不拆分）
 *   ② **裸称呼**（句首喊名字/昵称）→ 等价点名；2026-11-08 升到引用之上：
 *      引用 A 又句首喊 B = 派 B（@ / 句首称呼都是人当场敲的指派，引用只是上下文）
 *   ③ **引用**命中花名册 → 按引用对象续轮（仅在无任何点名时生效）
 *   ④ **状态类**（严格模式关闭时）→ 助理直答
 *   ⑤ 都不中 → L1 Router
 *
 * 为什么 @ / 句首称呼最高（用户口径 2026-11-07/11-08）：它们是**人当场敲下的明确指派**，
 * 动作意图最强；引用只是「在说哪句话」的上下文。若让引用盖过点名，等于把人手上刚敲的
 * 指派悄悄改成另一个人。
 *
 * @param text      去掉引用块后的正文（引用摘录里的名字不该参与 @ 解析）
 * @param mentions  已由 `parseMentions` 解析出的点名（`explicit` 区分显式 @ 与裸称呼）
 * @param quotes    引用块
 * @param roster    花名册
 * @param strict    严格模式（true = 跳过「状态类直答」这一步，交 L1）
 */
export function resolveL0(input: {
    text: string
    mentions: ReadonlyArray<{ employeeId: string; name: string; explicit?: boolean }>
    quotes: readonly QuoteSourceRef[]
    roster: readonly RouteRosterEntry[]
    strict: boolean
}): L0Verdict {
    const { text, mentions, quotes, roster, strict } = input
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
    // ④ 状态类：严格模式关闭时由助理直答（严格模式打开 = 交给 L1 判）
    if (!strict && isStatusQuery(text)) return { kind: 'status' }
    // ⑤ 判不出来
    return { kind: 'router' }
}

/** 多目标拦截文案（一次只能指派一个人 —— 派给谁都是猜，猜错的代价是两个人各做一半）。 */
export function formatMultiTargetHint(names: readonly string[]): string {
    const list = names.map((n) => `「${n}」`).join('、')
    return `一条消息只能指派一名员工，本次点到了 ${list}（共 ${names.length} 人），未派发。请拆成几条分别 @，或在任务板里拆分给多人。`
}

/**
 * 「没有明确负责人」回执（Router 判不出 / 判为 none）。
 *
 * ⚠️ 红线：**绝不静默转给管家派活** —— 用户必须看见「这条没派下去、下一步做什么」，
 * 所以这里明确给两个动作（@ 某人 / @ 管家拆活）。
 */
export function formatNoOwnerHint(names?: readonly string[]): string {
    const tail =
        names !== undefined && names.length > 0
            ? `（当前成员：${names.map((n) => `「${n}」`).join('、')}）`
            : ''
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

/** L1 判定结果（`none` = 判不出唯一负责人 → 群里提示，**绝不静默转管家**）。 */
export type RouterVerdict =
    | { kind: 'employee'; employeeId: string; name: string }
    | { kind: 'none' }
    | { kind: 'status' }

/**
 * Router 系统提示词（短、硬、只要 JSON）。
 *
 * 关键改动（2026-11-03 红线）：**去掉「不确定就给 lead」**——那是「静默转管家」，
 * 违反用户核心规则。判不出来一律 none，由群里回执请用户显式 @。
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
    const lines = roster.map((r) => {
        const nick = (r.nickname ?? '').trim()
        const role = (r.role ?? '').trim()
        const parts = [`- id: ${r.id}`, `名字: ${r.name}`]
        if (nick !== '') parts.push(`昵称: ${nick}`)
        if (role !== '') parts.push(`角色: ${role}`)
        parts.push(busyIds?.has(r.id) === true ? '当前: 正在执行任务' : '当前: 空闲')
        return parts.join('，')
    })
    const leadLine = leadName !== undefined && leadName !== null && leadName !== '' ? `\n团队管家：${leadName}（仅供参考，不要默认判给它）` : ''
    const body = text.length > 800 ? `${text.slice(0, 800)}…` : text
    return `成员名单：\n${lines.join('\n')}${leadLine}\n\n消息：\n${body}`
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
    // 'lead' 是旧版提示词的产物：语义上等于「判不出来」——按红线不能静默转管家，
    // 一律折成 none 由群里提示。保底不把老模型的输出变成一次错误派发。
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
    '2) chat：打招呼、确认在不在、问状态/问进度、简单问答、致谢、附和、闲聊、纯观点讨论，以及只是点名让人回应但没有可执行交付物的话。',
    '3) 消息里带 @ 名字不代表是任务，请只看正文语义。',
    '4) 只输出 {"intent":"task"} 或 {"intent":"chat"}，不要解释、不要 Markdown、不要多余字段。',
    '5) 拿不准就输出 chat。',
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
