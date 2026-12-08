/**
 * 群聊「这条真人消息是不是在回答上一条追问」——续轮判据（纯函数，零 IO）。
 *
 * ## 事故（2026-12-08 16:22 用户实录）
 * 管家在群里列了三条选项让真人挑（「直接回复以下任一项」），真人回「1」。
 * `classifyIntent('1')` 命中寒暄词表（`'1'/'2'/'3'/'0'` 在 `ACKNOWLEDGEMENTS` 里）
 * → `casual` → 助理回一句「已收到，有事直接说，或 @ 指定员工。」零唤醒。
 * 结果：上面那轮追问等于断了 —— 管家没收到回答，真人以为选完了却没人动。
 *
 * ## 用户口径（本轮定版）
 * - 真人这条若是**上面那条回复的追加**（在回答它的问题 / 选它给的选项），
 *   就该由**上面那位发言者**（员工或管家）接，接着那个上下文继续；
 * - 不是追加（新活 / 新话题），才交给管家路由。
 *
 * ## 判定只做两件确定性的事
 *   ① `isChoicePrompt`：上面那条像不像「在等回答」——选项列表 ≥2 条 / 追问句式 / 末尾问号；
 *   ② `shouldContinueReplyToPreviousSpeaker`：这条像不像在回答它——短、不是新活、
 *      选项式或决定词开头。
 * 两条都成立才算续轮。调用方据此把消息续给那位发言者（**不新建任务**）；
 * 不成立就走原链路（管家），行为不变。
 *
 * ⚠️ 宁可漏判不可误判：误判会把一句新需求续给某位员工、绕过管家拆活。
 *    所以长度、`looksLikeTask`、上一句是否真在问，三道闸都保留。
 */
import { looksLikeTask } from './team-router.ts'

/** 上面那条追问的有效期：超过这段时间的「1」不当作回答（避免几小时前的提问被误续）。 */
export const REPLY_CONTINUATION_TTL_MS = 30 * 60 * 1000

/** 选项式答复：「1」「2.」「第3」「选项 2」「方案二」「①」「1 和 2」。 */
const BARE_OPTION_RE = new RegExp(
    [
        '^(?:方案|选项)?\\s*(?:第\\s*)?[1-9一二三四五六七八九十]\\s*(?:个|项|号)?\\s*[.、)）:：]?$',
        '^[①②③④⑤⑥⑦⑧⑨⑩]$',
        '^\\d{1,2}\\s*(?:和|与|、|,|，)\\s*\\d{1,2}$',
    ].join('|'),
    'u',
)

/** 决定词开头（很短的答复里，这几个词基本只出现在「回答追问」场景）。 */
const DECISION_WORD_RE = /^(?:确认|确定|同意|可以|好的|好|行|没问题|取消|不要|不用|暂缓|暂停|先不|继续|就按|按第|就选|选第)/u

/**
 * 是否是纯选项式答复（不带任何解释）。
 *
 * 只认「整句就是一个选项」：「1」「第二」「方案 2」「①」。
 * 「1 和 2 都行」也认（多选）；「第一个方案我再想想」不认（有解释，按普通消息走）。
 */
export function isBareOptionAnswer(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return false
    return BARE_OPTION_RE.test(t)
}

/** 追问句式线索：明确在要求真人做选择 / 确认。 */
const CHOICE_CUE_RE =
    /(请直接回复|直接回复|回复以下|按下述|任选其一|选择一项|选一个|选一项|请选择|需要你(?:做)?的?决定|需要你决定|确认创建|是否(?:要|需要)|要不要|哪个方案|哪一个|哪一种|还是)/u

/** 行首序号（`1.` / `2、` / `1)` / `- 3.`），用于识别「选项列表」。 */
const NUMBERED_LINE_RE = /^[\s>*_-]*[1-9]\s*[.、)）]/u

/**
 * 上一条像不像「在等真人回答」。
 *
 * 三个信号任一成立即可（都偏宽，因为还要求「这条答复很短且不像新活」才续轮）：
 *   ① 有多行序号选项（≥2 行）——「1. …\n2. …\n3. …」；
 *   ② 含明确追问句式——「请直接回复」「需要你做的决定」「要不要」…
 *   ③ 末尾是问号——「你要我直接改还是先备份？」。
 */
export function isChoicePrompt(text: string): boolean {
    const t = typeof text === 'string' ? text : ''
    if (t.trim() === '') return false
    if (CHOICE_CUE_RE.test(t)) return true
    let numbered = 0
    for (const line of t.split(/\r?\n/)) {
        if (NUMBERED_LINE_RE.test(line)) {
            numbered += 1
            if (numbered >= 2) return true
        }
    }
    return /[?？]\s*$/u.test(t.trim())
}

export interface ReplyContinuationInput {
    /** 上面那条非真人消息的正文（已剥引用块）。 */
    pendingText: string
    /** 上面那条距今多久（ms）。 */
    pendingAgeMs: number
    /** 真人刚发的这条。 */
    reply: string
}

/**
 * 这条真人消息是否该续给上面那位发言者。
 *
 * 顺序即契约：
 *   ① 时间窗 / 长度 / 非空 —— 超 30 分钟或超过 40 字的一律不续（长消息是活，不是选项）；
 *   ② 上面那条必须像「在等回答」；
 *   ③ 纯选项 / 决定词 → 续（即便它命中 `TASK_VERB_RE` 里的名词，如「方案2」）；
 *   ④ 其余先排除 `looksLikeTask`（新活必须回管家拆活），再放行 ≤20 字的短答复。
 */
export function shouldContinueReplyToPreviousSpeaker(input: ReplyContinuationInput): boolean {
    const t = typeof input.reply === 'string' ? input.reply.trim() : ''
    if (t === '') return false
    if (!Number.isFinite(input.pendingAgeMs) || input.pendingAgeMs < 0) return false
    if (input.pendingAgeMs > REPLY_CONTINUATION_TTL_MS) return false
    if (t.length > 40) return false
    if (!isChoicePrompt(input.pendingText)) return false
    if (isBareOptionAnswer(t)) return true
    // 新活永远先回管家：哪怕上一句在问「还要不要继续」，一句「帮我做个 X」也不是回答。
    if (looksLikeTask(t)) return false
    if (DECISION_WORD_RE.test(t)) return true
    return t.length <= 20
}
