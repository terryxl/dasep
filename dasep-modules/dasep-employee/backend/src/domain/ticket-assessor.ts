/**
 * 工单判定层（Assessor 的语义部分，第 5 步）—— 把「一条刚到话题上的消息」判成四件事之一。
 *
 * ## 为什么单独一层
 *
 * `employee-matcher` 只回答「**谁**最合适」（打分），它不回答「**要不要**起活」。
 * 上游 `AssessmentOutcome` 有四态（ignore / unavailable / accept / stop），
 * 而 DASEP 的第三态「先问问人」在模型里没有对应值 —— 它必须落成
 * 「ignore 这条事件 + 另发一条问人请求」，这就是本文件与 `ticket-assessor-ports.ts` 的分工：
 *
 * ```
 * domain/ticket-assessor.ts   纯判定（零 I/O，可单测）：accept / ignore / ask
 * ticket-assessor-ports.ts    装配：候选池 → 判定 → engine.decide / ask 端口 / owner 落库
 * ```
 *
 * ## 三态的业务含义（不是技术分类）
 *
 * | 判定 | 含义 | 落到引擎 |
 * |---|---|---|
 * | `accept` | 有人该干这件事，且能定出是谁 | `decide({kind:'accept'})` → 建工单 + 派工 |
 * | `ignore` | 这条消息不该起活（噪声 / 重复 / 不属于任何已启用规则） | `decide({kind:'ignore'})` → 只留审计 |
 * | `ask` | **不能替人决定**：没有可派的人、匹配度太低、或两三个人都合适 | 先 `ignore`（记 `askedHuman`），再由端口问人 |
 *
 * ⚠️ `ask` 不是「失败的 accept」。它是主动选择把决策权交回人 ——
 * 自动接活的误判成本远高于多问一句（派错人 = 员工去干不属于他的事，
 * 而问了没人答最多是这条消息没被接）。
 *
 * ## 强度决定判定严格度
 *
 * - `explicit`（人在场点名 / 界面上明说要办）：**人已经决定了**，不再对分数设门槛，
 *   只挡噪声与重复。最高分不够高也照派 —— 人说了算。
 * - `inferred`（系统告警、群里顺口一句）：**机器自己判断**，必须先命中一条已配置规则，
 *   再对分数设下限与领先幅度，任何一项不满足就问人。
 *
 * ## 与 `Ticket.attention` 的区别（别混）
 *
 * - `Ticket.attention`：工单**已建**，员工干活时问人（由 Report 携带，引擎收进工单）→ 第 6 步 Outbox 外发；
 * - 本文件的 `ask`：工单**还没建**，问人「这事要不要做 / 该谁做」→ 由装配层交给 ask 端口。
 */

import type { Reason, Strength } from './ticket-core/index.ts'
import type { MatchCandidate, MatchScore } from '../matching.js'

/* ── 输入视图（不依赖 core 的完整实体，便于单测构造） ───────────────────── */

/** 判定看到的单条事件（core `Trigger` 的子集 + 一个 DASEP 扩展）。 */
export interface AssessTriggerView {
    id: string
    /** 来源 key，如 `im` / `webhook:mes`。 */
    source: string
    text: string
    human: boolean
    addressed?: 'mention' | 'direct'
    at: string
    /**
     * 点名指向的员工 id（DASEP 扩展）。
     *
     * 上游 `Trigger.addressed` 只说「点了我」，没说「点了谁」；而 DASEP 的群聊 @ 本来就知道
     * 被 @ 的是哪位员工。IM Source 把它写进 `trigger.meta.employeeId`，这里读出来直接派给本人，
     * 不走打分 —— 人点名了还靠打分猜，属于把已经确定的答案再猜一遍。
     */
    targetEmployeeId?: string
}

/** 判定看到的话题工单（只用来查重）。 */
export interface AssessTicketView {
    id: string
    title: string
    open: boolean
}

/** 候选打分函数（装配层注入 `pickEmployees` + 模块设置里的权重）。 */
export type RankFn = (goal: string, pool: readonly MatchCandidate[], limit: number) => MatchScore[]

/* ── 规则表 ────────────────────────────────────────────────────────────── */

/**
 * 一条工单规则：**哪些消息值得自动接**。
 *
 * 规则 id 必须与设置 `employeeModule.ticket.enabledRules` 里的名字一致 ——
 * 判定命中的规则会写进 Mandate 的 `rules`，而 `Policy.admitsInferred` 要求
 * 「命中的规则全部在启用名单内」。两边名字不一致，后果是 inferred 永远接不了
 * （`engine.decide` 会抛 `notExplicit`，装配层已提前拦成 ignore，不报错只是静默不接）。
 */
export interface TicketRule {
    readonly id: string
    readonly name: string
    /** 来源匹配（精确或家族前缀：`webhook` 匹配 `webhook:mes`）。 */
    readonly sources?: readonly string[]
    /** 文本关键词（不区分大小写，包含即命中）。 */
    readonly keywords?: readonly string[]
}

/**
 * 内置规则表。
 *
 * 只放「DASEP 现在真的有来源」的几类；接新系统时**加一条**即可，
 * 不要往里塞宽泛词（如「问题」「处理」）—— 那会让 inferred 判定形同虚设。
 */
export const DEFAULT_TICKET_RULES: readonly TicketRule[] = [
    {
        id: 'mes-alarm',
        name: 'MES 产线告警',
        sources: ['webhook:mes'],
        keywords: ['告警', '报警', '停机', '故障', '超温', '设备异常', '产线异常'],
    },
    {
        id: 'customer-ticket',
        name: '客户工单',
        sources: ['webhook:crm', 'webhook:ticket'],
        keywords: ['客户投诉', '客户反馈', '售后', '客户工单'],
    },
    {
        id: 'ci-failure',
        name: 'CI 失败',
        sources: ['webhook:ci'],
        keywords: ['构建失败', '流水线失败', '编译失败'],
    },
]

/* ── 可调阈值 ──────────────────────────────────────────────────────────── */

export interface AssessorOptions {
    /** inferred 的最低匹配分（低于它 → 问人）。 */
    readonly minScore: number    /** 第一名必须领先第二名这么多才算「定得下来」（否则问人）。 */
    readonly margin: number
    /** 与已有开启工单标题的相似度达到这个值 → 判重复。 */
    readonly duplicateSimilarity: number
    /** 去掉 @ 与标点后的最短有效长度（更短 → 噪声）。 */
    readonly minMeaningfulChars: number
    /** 工单标题最大字数（超出截断加省略号）。 */
    readonly maxTitleChars: number
    /** 问人时列出的候选数量。 */
    readonly maxCandidates: number
}

/**
 * 默认阈值。
 *
 * ⚠️ `minScore` 的量纲要按**打分模型**读：默认权重下「毫无命中」的员工也有
 * `load 0.2×1 + success 0.1×0.5 = 0.25` 分（空闲 + 无历史取中性）。所以门槛必须
 * 表达成「比无关基线高多少」，而不是凭空的 0.7 之类。这里 0.30 = 基线 0.25 + 0.05，
 * 相当于「至少有一处实质命中」。
 *
 * 装配层（`ticket-assessor-ports.ts`）会按**当前**权重与负载基准重算这个门槛
 * （`baseline()`），所以改 `employeeModule.match` 的权重不需要改这里的常量。
 */
export const DEFAULT_ASSESSOR_OPTIONS: AssessorOptions = {
    minScore: 0.3,
    margin: 0.06,
    duplicateSimilarity: 0.82,
    minMeaningfulChars: 4,
    maxTitleChars: 40,
    maxCandidates: 3,
}

/* ── 判定结果 ──────────────────────────────────────────────────────────── */

/** 候选（问人时给人选）。 */
export interface CandidateScore {
    id: string
    name: string
    score: number
}

/** ignore 的原因码（写进 Decision.reason.code，审计按它统计误报率）。 */
export type AssessIgnoreCode = 'emptyText' | 'acknowledgement' | 'duplicateOfTicket' | 'noRuleMatched'
/** 问人的原因码。 */
export type AssessAskCode = 'noCandidate' | 'lowConfidence' | 'ambiguous'

export type AssessVerdict =
    | {
          kind: 'accept'
          employeeId: string
          employeeName: string
          /** 工单标题（人读）。 */
          title: string
          /** 授权范围（进派工提示词的「授权范围」一行，人读）。 */
          scope: string
          /** 判定所用的目标文本（多事件拼接，已去标记）。 */
          goal: string
          score: number
          /** 命中的规则 id（inferred accept 必须非空，否则引擎拒绝）。 */
          rules: string[]
          /** 是否由点名直接定人（跳过打分）。 */
          byMention: boolean
          candidates: CandidateScore[]
          reason: Reason
      }
    | { kind: 'ignore'; code: AssessIgnoreCode; reason: Reason; ticketId?: string }
    | { kind: 'ask'; code: AssessAskCode; question: string; reason: Reason; candidates: CandidateScore[] }

export interface AssessInput {
    threadKey: string
    strength: Strength
    triggers: readonly AssessTriggerView[]
    /** 该话题上的工单（含已结束的，用来判断「重复」还是「重开」）。 */
    tickets: readonly AssessTicketView[]
    pool: readonly MatchCandidate[]
    rank: RankFn
    rules?: readonly TicketRule[]
    options?: Partial<AssessorOptions>
}

/* ── 文本工具 ──────────────────────────────────────────────────────────── */

/** 去掉平台标记（`<at ...>`、链接），压缩空白；保留 @名字（它是语义的一部分）。 */
export function stripMarks(text: string): string {
    return text
        .replace(/<at[^>]*>.*?<\/at>/gi, ' ')
        .replace(/<@[^>]*>/g, ' ')
        .replace(/https?:\/\/\S+/gi, ' ')
        .replace(/[\s\u3000]+/g, ' ')
        .trim()
}

/** 再去掉 @提及（只用于「这条消息除称呼外还有没有内容」这种判断）。 */
function stripMentions(text: string): string {
    return text.replace(/@[^\s@]{1,24}/g, ' ').replace(/[\s\u3000]+/g, ' ').trim()
}

/** 比较用的规范化：小写、去标点与空白（中英文标点、表情都去）。 */
function normalizeForCompare(text: string): string {
    return text
        .toLowerCase()
        .replace(/[\s\u3000]+/g, '')
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2B00}-\u{2BFF}]/gu, '')
        .replace(/[，。！？、；：""''（）【】《》,.!?;:'"()\[\]{}<>~`|\\/+=*&^%$#@_-]/g, '')
}

/**
 * 纯确认/寒暄词表（规范化后精确匹配）。
 *
 * 这些都是群里「你在吗 / 好的」这类话：对员工有意义，但**不构成一件事**。
 * 把它们判成 ignore 而不是 ask，是为了不让人被无意义的问句打扰。
 */
const ACKNOWLEDGEMENTS: ReadonlySet<string> = new Set([
    '收到',
    '收到了',
    '好的',
    '好',
    '好滴',
    '行',
    '可以',
    '嗯',
    '嗯嗯',
    '哦',
    '哦哦',
    '谢谢',
    '多谢',
    '感谢',
    '辛苦了',
    '辛苦',
    '了解',
    '明白',
    '知道了',
    '没问题',
    'ok',
    'okay',
    'thx',
    'thanks',
    '在吗',
    '在不在',
    '你好',
    'hi',
    'hello',
    'test',
    '测试',
    '1',
])

/** 寒暄词按长度降序（贪婪切分要长词优先，否则「没问题」会被切成「没」+ 剩余）。 */
const ACK_BY_LENGTH: readonly string[] = [...ACKNOWLEDGEMENTS].sort((a, b) => b.length - a.length)

/** 字符二元组集合（中文没有空格，bigram 是最稳的近似）。 */
function bigrams(text: string): Set<string> {
    const out = new Set<string>()
    for (let i = 0; i + 2 <= text.length; i += 1) out.add(text.slice(i, i + 2))
    if (text.length === 1) out.add(text)
    return out
}

/** Dice 相似度 0..1（两边都空 → 0，不等于「重复」）。 */
export function similarity(a: string, b: string): number {
    const left = bigrams(normalizeForCompare(a))
    const right = bigrams(normalizeForCompare(b))
    if (left.size === 0 || right.size === 0) return 0
    let shared = 0
    for (const token of left) if (right.has(token)) shared += 1
    return (2 * shared) / (left.size + right.size)
}

/**
 * 是否纯确认/寒暄。
 *
 * 不能只做「整串精确匹配」：群里更常见的是「收到，谢谢」「好的没问题」这类**组合**。
 * 所以按词表贪婪切分（长词优先），能**切完**才算寒暄 —— 只要剩下一段不是寒暄词，
 * 就不当噪声（"好，帮我查一下 3 号线" 里有 '好'，但它显然是件事）。
 */
export function isAcknowledgement(text: string): boolean {
    const normalized = normalizeForCompare(text)
    if (normalized === '') return false
    let index = 0
    while (index < normalized.length) {
        const hit = ACK_BY_LENGTH.find((word) => normalized.startsWith(word, index))
        if (hit === undefined) return false
        index += hit.length
    }
    return true
}

/** 标题：取第一行，压空白，超长截断。 */
export function buildTicketTitle(goal: string, maxChars: number = DEFAULT_ASSESSOR_OPTIONS.maxTitleChars): string {
    const firstLine = goal.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? goal.trim()
    const chars = [...firstLine]
    if (chars.length <= maxChars) return firstLine
    return `${chars.slice(0, maxChars).join('')}…`
}

/* ── 规则匹配 ──────────────────────────────────────────────────────────── */

/** 一条规则是否命中某个事件：来源前缀匹配，或文本命中关键词。 */
function ruleHits(rule: TicketRule, trigger: AssessTriggerView): boolean {
    const source = trigger.source.toLowerCase()
    if (rule.sources?.some((item) => source === item.toLowerCase() || source.startsWith(`${item.toLowerCase()}:`))) return true
    if (rule.keywords === undefined || rule.keywords.length === 0) return false
    const text = stripMarks(trigger.text).toLowerCase()
    return rule.keywords.some((keyword) => text.includes(keyword.toLowerCase()))
}

/** 命中的规则 id（去重，保持规则表顺序 —— 顺序稳定才能让 Policy 版本号稳定）。 */
export function matchRules(triggers: readonly AssessTriggerView[], rules: readonly TicketRule[]): string[] {
    const hits: string[] = []
    for (const rule of rules) {
        if (hits.includes(rule.id)) continue
        if (triggers.some((trigger) => ruleHits(rule, trigger))) hits.push(rule.id)
    }
    return hits
}

/* ── 判定本体 ──────────────────────────────────────────────────────────── */

const toCandidateScore = (item: MatchScore): CandidateScore => ({ id: item.id, name: item.name, score: item.score })

/** 找重复工单：只与**开启中**的工单比（已结束的同一句话是「再干一次」，不是重复）。 */
function findDuplicate(
    goal: string,
    tickets: readonly AssessTicketView[],
    threshold: number,
): AssessTicketView | undefined {
    for (const ticket of tickets) {
        if (!ticket.open) continue
        if (similarity(goal, ticket.title) >= threshold) return ticket
    }
    return undefined
}

/** 问人时的候选列表（含分数，人可以直接选）。 */
function optionsOf(ranked: readonly MatchScore[], limit: number): CandidateScore[] {
    return ranked.slice(0, Math.max(1, limit)).map(toCandidateScore)
}

const percent = (score: number): string => `${Math.round(score * 100)}%`

/** 判定：见文件头的三态语义与强度差异。 */
export function assessCandidate(input: AssessInput): AssessVerdict {
    const options: AssessorOptions = { ...DEFAULT_ASSESSOR_OPTIONS, ...input.options }
    const rules = input.rules ?? DEFAULT_TICKET_RULES

    const texts = input.triggers.map((trigger) => stripMarks(trigger.text)).filter((text) => text !== '')
    const goal = texts.join('\n').trim()
    const title = buildTicketTitle(goal, options.maxTitleChars)

    // ① 真的没内容（只有 @ / 空白）：不构成一件事。
    if (goal === '') {
        return { kind: 'ignore', code: 'emptyText', reason: { code: 'emptyText' } }
    }

    // ② 纯确认寒暄（"收到，谢谢"）：对员工有意义，但不是工作项。
    //    放在长度检查之前 —— 它比「太短」更具体，审计里能分清「寒暄」与「没打完」。
    if (isAcknowledgement(goal)) {
        return { kind: 'ignore', code: 'acknowledgement', reason: { code: 'acknowledgement', values: { text: goal.slice(0, 40) } } }
    }

    // ③ 去掉称呼后仍然太短：信息量不足，连问人都嫌吵。
    if ([...stripMentions(goal)].length < options.minMeaningfulChars) {
        return { kind: 'ignore', code: 'emptyText', reason: { code: 'tooShort', values: { text: goal.slice(0, 40) } } }
    }

    // ④ 与开启中的工单重复：不重复建单（上游只按 triggerId 去重，管不了「换个人又说一遍」）。
    const duplicate = findDuplicate(goal, input.tickets, options.duplicateSimilarity)
    if (duplicate !== undefined) {
        return {
            kind: 'ignore',
            code: 'duplicateOfTicket',
            reason: { code: 'duplicateOfTicket', values: { ticket: duplicate.id } },
            ticketId: duplicate.id,
        }
    }

    // ⑤ 机器判断必须有规则依据：没有命中任何规则 → 不属于任何「可自动接」的类别。
    const hitRules = matchRules(input.triggers, rules)
    if (input.strength !== 'explicit' && hitRules.length === 0) {
        return { kind: 'ignore', code: 'noRuleMatched', reason: { code: 'noRuleMatched' } }
    }

    // ⑥ 点名直接定人：人已经说了是谁，不再拿打分去猜。
    const mentioned = input.strength === 'explicit' ? mentionedEmployee(input.triggers, input.pool) : undefined
    if (mentioned !== undefined) {
        return {
            kind: 'accept',
            employeeId: mentioned.id,
            employeeName: mentioned.name,
            title,
            scope: scopeOf(mentioned.name, 'explicit'),
            goal,
            score: 1,
            rules: hitRules,
            byMention: true,
            candidates: [toCandidateScore({ id: mentioned.id, name: mentioned.name, score: 1, reasons: [] })],
            reason: { code: 'mentioned', values: { employee: mentioned.name } },
        }
    }

    // ⑦ 打分选人：取前两名（第二名只用于「领先幅度」判断与问人候选）。
    const ranked = input.rank(goal, input.pool, Math.max(2, options.maxCandidates))
    const top = ranked[0]
    if (top === undefined) {
        // 池空：不是「不确定」，是**没人可派**（全库没有在职员工，或全被策略排除）。
        return {
            kind: 'ask',
            code: 'noCandidate',
            question: `这条消息没有可指派的员工，请指定由谁处理：${title}`,
            reason: { code: 'noCandidate' },
            candidates: [],
        }
    }

    const candidates = optionsOf(ranked, options.maxCandidates)
    const second = ranked[1]

    // ⑧ 阈值只约束 inferred（explicit 时人已决定，分数再低也照派）。
    if (input.strength !== 'explicit') {
        if (top.score < options.minScore) {
            return {
                kind: 'ask',
                code: 'lowConfidence',
                question: `不确定这条消息要不要开工单（最接近的是 ${top.name}，匹配度 ${percent(top.score)}）。要交给 ${top.name} 处理吗？${title}`,
                reason: { code: 'lowConfidence', values: { score: String(top.score) } },
                candidates,
            }
        }
        if (second !== undefined && top.score - second.score < options.margin) {
            return {
                kind: 'ask',
                code: 'ambiguous',
                question: `${top.name} 与 ${second.name} 都合适（${percent(top.score)} / ${percent(second.score)}），请指定由谁处理：${title}`,
                reason: { code: 'ambiguous', values: { first: top.name, second: second.name } },
                candidates,
            }
        }
    }

    return {
        kind: 'accept',
        employeeId: top.id,
        employeeName: top.name,
        title,
        scope: scopeOf(top.name, input.strength),
        goal,
        score: top.score,
        rules: hitRules,
        byMention: false,
        candidates,
        reason: {
            code: 'ruleMatched',
            values: { employee: top.name, rules: hitRules.join(',') || 'explicit' },
        },
    }
}

/** 点名指向、且确实在候选池里的员工（点名的人已停用/不在池 → undefined，退回打分）。 */
function mentionedEmployee(triggers: readonly AssessTriggerView[], pool: readonly MatchCandidate[]): { id: string; name: string } | undefined {
    for (const trigger of triggers) {
        const id = trigger.targetEmployeeId
        if (id === undefined || id === '') continue
        const found = pool.find((item) => item.id === id)
        if (found !== undefined) return { id: found.id, name: found.name }
    }
    return undefined
}

/** 授权范围文案（会出现在派工提示词的「授权范围」一行，要人读得懂）。 */
function scopeOf(employeeName: string, strength: Strength): string {
    return strength === 'explicit' ? `人工指派给 ${employeeName}` : `自动接单：${employeeName}`
}
