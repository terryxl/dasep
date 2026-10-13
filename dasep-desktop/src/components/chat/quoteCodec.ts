/**
 * 引用回复的编解码（纯函数：无 React、无 IO、可单测）。
 *
 * ## 为什么要编码进「文本」
 * DSH 的 `session/prompt` 只接受三种 content 片：`text` / `image` / `file`
 * （网关 `PromptContentPart`，见 vendor/…/api/session-controller/src/types.ts），
 * **没有原生的「引用 / 回复某条」片** → 引用关系只能随文本一起提交。
 * 这样反而换来两件事：
 *  1. 引用关系跟着 DSH 会话本体走：重开 / 刷新 / fork 之后依然在，不需要额外的元数据列；
 *  2. 被引用的消息**本来就在会话历史里**（DSH 每轮从 session surface 派生完整请求），
 *     所以不必复制全文 —— 只给「定位锚点 + 有界摘录」就够。摘录还顺便兜住
 *     history 被 compaction 裁剪（`compaction/prune|replace` 会把旧事件摘出 surface）的情况。
 *
 * ## 编码格式（解析器 / 提示词 / 展示层三方依赖，改之前先想清楚）
 *
 *     <quote seq="12" role="assistant" from="history" mid="msg_x">…摘录…</quote>
 *     (引用自本会话历史，完整内容见上文)
 *
 *     用户正文…
 *
 * - `seq` / `mid` 是**定位**信息（seq → DOM 的 `data-mid="m:<seq>"`，用于点击跳回原消息）；
 * - `from="history"` 是给模型看的：这段内容来自既有会话，不是新指令；
 * - 原文超过 {@link QUOTE_INLINE_MAX} 时收成「首 {@link QUOTE_HEAD} + 尾 {@link QUOTE_TAIL}」，
 *   并加 `truncated="true"`（短引用整段内联：成本可忽略、零歧义）。
 */

/** 被引用的源消息（「引用回复」菜单时捕获）。 */
export interface QuoteRef {
    /** DSH MessageId（乐观 / 流式条目为 null）。 */
    messageId: string | null
    /** DSH 事件序号（用于跳转定位；null = 取不到）。 */
    seq: number | null
    /** 源消息角色。 */
    role: 'user' | 'ai'
    /** 源消息正文（已剥离它自己可能带的引用块）。 */
    text: string
}

/** 从消息文本里解析出来的引用块。 */
export interface QuoteInfo {
    messageId: string | null
    seq: number | null
    role: 'user' | 'ai'
    /** 摘录正文（原文超长时为「首 + 尾」片段）。 */
    excerpt: string
    /** 是否因过长被截断。 */
    truncated: boolean
}

/** ≤ 此长度整段内联；超过则收成首尾片段。 */
export const QUOTE_INLINE_MAX = 800
/** 截断时保留的开头长度。 */
export const QUOTE_HEAD = 600
/** 截断时保留的结尾长度。 */
export const QUOTE_TAIL = 200

/** 紧随引用块的提示行：告诉模型这段来自既有会话；展示层会剥掉它。 */
const HINT = '(引用自本会话历史，完整内容见上文)'
/** 截断处的省略标记。 */
const ELISION = '\n…（中间省略）…\n'

/** 匹配开头的引用块（含紧随其后的换行，不含提示行）。 */
const QUOTE_RE = /^\s*<quote\b([^>]*)>([\s\S]*?)<\/quote>[ \t]*(?:\n|$)/
/** 匹配提示行（容错：老消息的提示行措辞可能略有不同）。 */
const HINT_RE = /^\(引用自本会话历史[^\n]*\)[ \t]*(?:\n|$)/

/** 压掉行尾空格与连续空行：摘录进提示词前先减噪（长文档动辄省下几百 token）。 */
function condense(text: string): string {
    return text
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
}

/** 摘录里不能出现 `</quote>`，否则解析器会提前收尾（真出现就断开它）。 */
function neutralize(text: string): string {
    return text.replace(/<\/quote/gi, '< /quote')
}

/** 取摘录：短引用整段返回，长引用收成「首 + 尾」。 */
function excerptOf(text: string): { excerpt: string; truncated: boolean } {
    const full = neutralize(condense(text))
    if (full.length <= QUOTE_INLINE_MAX) return { excerpt: full, truncated: false }
    return {
        excerpt: full.slice(0, QUOTE_HEAD) + ELISION + full.slice(-QUOTE_TAIL),
        truncated: true,
    }
}

/** 属性值里的引号 / 换行会破坏标签结构，先做轻量转义。 */
function escapeAttr(value: string): string {
    return value.replace(/"/g, '&quot;').replace(/[\r\n]+/g, ' ')
}

/** 读标签属性；缺省或空串都算「没有」。 */
function attrOf(attrs: string, name: string): string | null {
    const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)
    const value = m?.[1]
    return value === undefined || value === '' ? null : value
}

/** 属性里的 seq 可能是空串（源消息未定稿）→ 统一成 null。 */
function seqOf(raw: string | null): number | null {
    if (raw === null) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
}

/**
 * 组装「引用块 + 正文」的最终提交文本。
 *
 * @param ref  源消息（`text` 请传**已剥离引用块的正文**，避免嵌套引用）。
 * @param body 用户本次输入。
 */
export function encodeQuote(ref: QuoteRef, body: string): string {
    const { excerpt, truncated } = excerptOf(ref.text)
    const attrs = [`seq="${ref.seq ?? ''}"`, `role="${ref.role}"`, 'from="history"']
    if (ref.messageId !== null && ref.messageId !== '') attrs.push(`mid="${escapeAttr(ref.messageId)}"`)
    if (truncated) attrs.push('truncated="true"')
    return `<quote ${attrs.join(' ')}>\n${excerpt}\n</quote>\n${HINT}\n\n${body}`
}

/** 拆出引用块与正文；文本里没有引用块时 `quote = null`、`body` 为原文。 */
export function splitQuote(text: string): { quote: QuoteInfo | null; body: string } {
    const m = QUOTE_RE.exec(text)
    if (m === null) return { quote: null, body: text }
    const attrs = m[1] ?? ''
    const inner = (m[2] ?? '').replace(/^\n+/, '').replace(/\n+$/, '')
    // 提示行 + 编码时插入的空行都从正文里剥掉
    const rest = text.slice(m[0].length).replace(HINT_RE, '').replace(/^[ \t]*\n/, '')
    const quote: QuoteInfo = {
        messageId: attrOf(attrs, 'mid'),
        seq: seqOf(attrOf(attrs, 'seq')),
        role: attrOf(attrs, 'role') === 'user' ? 'user' : 'ai',
        excerpt: inner,
        truncated: attrOf(attrs, 'truncated') === 'true',
    }
    return { quote, body: rest }
}

/** 只要正文（复制 / 翻译 / 摘要的入参统一走它，别把编码标签喂给模型或剪贴板）。 */
export function stripQuote(text: string): string {
    return splitQuote(text).body
}
