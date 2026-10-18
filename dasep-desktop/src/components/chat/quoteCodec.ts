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
 * - `from` 是给模型看的：`history` = 这段内容来自既有会话（见上文即可找到），不是新指令；
 *   `external` = 内容由**外部页面**带进来（如全域数映「引用提问」的选中数据行），
 *   它**不在会话历史里**，随本条提问一并提交 —— 所以摘录必须完整内联，提示行也要改口径；
 *   此时 `src` 记来源（如「全域数映 · 凭证管理」），供展示层回显；
 * - 原文超过 {@link QUOTE_INLINE_MAX} 时收成「首 {@link QUOTE_HEAD} + 尾 {@link QUOTE_TAIL}」，
 *   并加 `truncated="true"`（短引用整段内联：成本可忽略、零歧义）。
 */

/** 引用的来源。`history` = 本会话历史（可跳回原文）；`external` = 外部页面带进来的内容。 */
export type QuoteFrom = 'history' | 'external'

/** 被引用的源消息（「引用回复」菜单 / 外部「引用提问」交接时捕获）。 */
export interface QuoteRef {
    /** DSH MessageId（乐观 / 流式条目为 null；外部引用恒为 null）。 */
    messageId: string | null
    /** DSH 事件序号（用于跳转定位；null = 取不到 / 外部引用）。 */
    seq: number | null
    /** 源消息角色（外部引用无角色，填 `'ai'` 占位即可，展示层按 `from` 走另一条抬头）。 */
    role: 'user' | 'ai'
    /** 源消息正文（已剥离它自己可能带的引用块）。 */
    text: string
    /**
     * 来源，缺省 `history`（老调用点语义不变）。
     *
     * `external` 时：{@link text} 是**唯一的**内容来源（历史里没有），
     * 提交时会被完整内联进引用块，并写 `from="external"` + `src`。
     */
    from?: QuoteFrom
    /** 外部引用的来源抬头（如「全域数映 · 凭证管理」），仅 `from === 'external'` 时有意义。 */
    sourceLabel?: string
    /**
     * 结构化定位元数据（**仅外部引用**携带，如全域数映选中行的
     * 业务系统 code / 类别 / 模块 code / 表单 code / 主键 ids）。
     *
     * 编码进 `<quote data='{json}'>` 属性（JSON 序列化 + **单引号定界**，见 {@link escapeDataAttr}），
     * 供模型 / 审批归一识别「这是哪个业务系统哪张表单哪些主键」；
     * 历史引用（`from: 'history'`）恒为 undefined —— 会话内消息没有业务定位。
     * 类型取最宽的 `Readonly<object>`：发起侧（store/quoteAsk 的 `QuoteAskRefData`）是
     * 结构化接口（无 index signature），不必强转成 Record。
     */
    data?: Readonly<object>
}

/** 从消息文本里解析出来的引用块。 */
export interface QuoteInfo {
    messageId: string | null
    seq: number | null
    role: 'user' | 'ai'
    /** 引用来源（老消息没有 `from` 属性 → 一律按 `history`）。 */
    from: QuoteFrom
    /** 外部引用的来源抬头；`history` 为 null。 */
    sourceLabel: string | null
    /** 摘录正文（原文超长时为「首 + 尾」片段）。 */
    excerpt: string
    /** 是否因过长被截断。 */
    truncated: boolean
    /** 结构化定位元数据（外部引用从 `data` 属性 JSON 解析；缺失 / 损坏 = null）。 */
    data: Readonly<Record<string, unknown>> | null
}

/** ≤ 此长度整段内联；超过则收成首尾片段。 */
export const QUOTE_INLINE_MAX = 800
/**
 * **外部引用**的内联上限（更宽）。
 *
 * 历史引用的截断只是「少给点线索」—— 原文还在会话上下文里，模型自己找得到；
 * 而外部引用（全域数映选中的数据行）**上下文里根本没有这段内容**，截断就是真丢数据，
 * 丢的还是用户亲手勾的那几行 ⇒ 宁可多花一点 token 也别丢。
 */
export const QUOTE_INLINE_MAX_EXTERNAL = 4000
/** 截断时保留的开头长度（= {@link QUOTE_INLINE_MAX} 的 3/4）。 */
export const QUOTE_HEAD = 600
/** 截断时保留的结尾长度（= {@link QUOTE_INLINE_MAX} 的 1/4）。 */
export const QUOTE_TAIL = 200

/** 紧随引用块的提示行（history）：告诉模型这段来自既有会话；展示层会剥掉它。 */
const HINT = '(引用自本会话历史，完整内容见上文)'
/** 截断处的省略标记。 */
const ELISION = '\n…（中间省略）…\n'

/** 匹配开头的引用块（含紧随其后的换行，不含提示行）。 */
const QUOTE_RE = /^\s*<quote\b([^>]*)>([\s\S]*?)<\/quote>[ \t]*(?:\n|$)/
/**
 * 匹配提示行（容错：老消息的提示行措辞可能略有不同；外部引用以「引用自」开头，同样命中）。
 *
 * 宽到 `^\(引用[^\n]*\)` 是刻意的：提示行是**我们自己写的**散文，改措辞不该让老消息正文被吃掉。
 */
const HINT_RE = /^\(引用[^\n]*\)[ \t]*(?:\n|$)/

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

/**
 * 取摘录：短引用整段返回，长引用收成「首 + 尾」。
 *
 * `max` 由调用方按**来源**给（历史 {@link QUOTE_INLINE_MAX} / 外部 {@link QUOTE_INLINE_MAX_EXTERNAL}）；
 * 首尾长度按同比例缩放，别写死 —— 否则放宽上限只会让中段被切得更狠。
 */
function excerptOf(text: string, max: number): { excerpt: string; truncated: boolean } {
    const full = neutralize(condense(text))
    if (full.length <= max) return { excerpt: full, truncated: false }
    const head = Math.max(1, Math.round((max * QUOTE_HEAD) / QUOTE_INLINE_MAX))
    const tail = Math.max(1, Math.round((max * QUOTE_TAIL) / QUOTE_INLINE_MAX))
    return {
        excerpt: full.slice(0, head) + ELISION + full.slice(-tail),
        truncated: true,
    }
}

/* ------------------------------------------------------------------ */
/* 属性转义 / 解析                                                     */
/*                                                                     */
/* 下面这几个是**两个编解码器共用**的：`<quote>`（本文件）与 `<mcp>`    */
/* （formRef.ts）。标签写出来必须是同一种口味，别各写一份。            */
/* ------------------------------------------------------------------ */

/** 属性值里的引号 / 换行会破坏标签结构，先做轻量转义（`mid` / `src` 这类短值用）。 */
export function escapeAttr(value: string): string {
    return value.replace(/"/g, '&quot;').replace(/[\r\n]+/g, ' ')
}

/** 属性值还原（`escapeAttr` 的逆）：`&quot;` → `"`。 */
function decodeAttr(value: string): string {
    return value.replace(/&quot;/g, '"')
}

/**
 * `data` 属性值转义 —— **单引号定界**。
 *
 * JSON 序列化产物里全是双引号，若沿用双引号定界就得把每个引号写成 `&quot;`，
 * 模型一旦回显原样标签、用户看到的就是一串转义实体。改用单引号定界后**零 `&quot;`**；
 * 值内只需处理单引号、`>`（{@link QUOTE_RE} 按属性段 `[^>]*` 截取）与换行。
 */
export function escapeDataAttr(value: string): string {
    return value.replace(/'/g, '&#39;').replace(/>/g, '&gt;').replace(/[\r\n]+/g, ' ')
}

/** `data` 属性值还原（`escapeDataAttr` 的逆）。 */
function decodeDataAttr(value: string): string {
    return value.replace(/&#39;/g, "'").replace(/&gt;/g, '>')
}

/** 读标签属性；缺省或空串都算「没有」。 */
export function attrOf(attrs: string, name: string): string | null {
    const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)
    const value = m?.[1]
    return value === undefined || value === '' ? null : value
}

/**
 * 读 `data` 属性并还原成 JSON 文本。
 *
 * 新格式单引号定界（`data='{json}'`）优先；老消息的双引号 + `&quot;` 兼容读取。
 * 两者都没有 / 空串 → null（无 data）。
 */
export function dataAttrOf(attrs: string): string | null {
    const single = /\bdata='([^']*)'/.exec(attrs)
    if (single?.[1] !== undefined && single[1] !== '') return decodeDataAttr(single[1])
    const legacy = /\bdata="([^"]*)"/.exec(attrs)
    return legacy?.[1] !== undefined && legacy[1] !== '' ? decodeAttr(legacy[1]) : null
}

/**
 * 解析 `data` 属性：JSON 还原（属性转义先解码）。损坏 / 非对象一律 null
 * （读路径容错：老引用没有 `data` 属性，外部引用的编码也保证是本模块产出的合法 JSON）。
 */
export function parseDataAttr(raw: string | null): Readonly<Record<string, unknown>> | null {
    if (raw === null) return null
    try {
        const value = JSON.parse(raw) as unknown
        return value !== null && typeof value === 'object' && !Array.isArray(value)
            ? (value as Readonly<Record<string, unknown>>)
            : null
    } catch {
        return null
    }
}

/** 属性里的 seq 可能是空串（源消息未定稿）→ 统一成 null。 */
function seqOf(raw: string | null): number | null {
    if (raw === null) return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
}

/**
 * 组装单条引用的 `<quote>` 块 + 紧随的提示行（**结尾带一个换行**，正文由调用方拼）。
 *
 * 外部引用（`from: 'external'`，如全域数映「引用提问」的选中数据行）内容**不在会话
 * 历史里** —— 摘录就是它的唯一载体，所以：① 上限放宽；② 提示行改口径，别让模型去找「上文」。
 */
function encodeQuoteBlock(ref: QuoteRef): string {
    const external = ref.from === 'external'
    const { excerpt, truncated } = excerptOf(ref.text, external ? QUOTE_INLINE_MAX_EXTERNAL : QUOTE_INLINE_MAX)
    const attrs = [`seq="${ref.seq ?? ''}"`, `role="${ref.role}"`, `from="${external ? 'external' : 'history'}"`]
    if (ref.messageId !== null && ref.messageId !== '') attrs.push(`mid="${escapeAttr(ref.messageId)}"`)
    if (external && ref.sourceLabel !== undefined && ref.sourceLabel !== '') {
        attrs.push(`src="${escapeAttr(ref.sourceLabel)}"`)
    }
    // 结构化定位元数据：整个对象序列化成一个 `data='{json}'` 属性（**单引号定界** ——
    // JSON 内部全是双引号，单引号包裹后零 `&quot;`，标签回显时保持可读；
    // 解析时 {@link dataAttrOf} 还原，老消息的旧格式兼容读取）。
    // 比拆多个业务属性干净，后续加字段只动 JSON 内部。
    if (external && ref.data !== undefined && Object.keys(ref.data).length > 0) {
        attrs.push(`data='${escapeDataAttr(JSON.stringify(ref.data))}'`)
    }
    if (truncated) attrs.push('truncated="true"')
    const hint = external
        ? `(引用自${ref.sourceLabel ?? '外部数据'}，内容随本条提问一并给出，不在本会话历史里)`
        : HINT
    return `<quote ${attrs.join(' ')}>\n${excerpt}\n</quote>\n${hint}\n`
}

/** @param ref 源消息（`text` 请传**已剥离引用块的正文**，避免嵌套引用）。 */
export function encodeQuote(ref: QuoteRef, body: string): string {
    return encodeQuoteBlock(ref) + '\n' + body
}

/**
 * 多条引用 + 正文：每条各成一个 `<quote>` 块（**首尾相接**，中间不空行 —— 解析端
 * {@link splitQuotes} 按开头连续块逐个收），最后一条的提示行后空一行接正文。
 * 引用条支持多引用（聊天回复 + 全域数映行混合）后，发送侧统一走它。
 */
export function encodeQuotes(refs: readonly QuoteRef[], body: string): string {
    if (refs.length === 0) return body
    return refs.map(encodeQuoteBlock).join('') + '\n' + body
}

function parseQuoteBlock(attrs: string, inner: string): QuoteInfo {
    return {
        messageId: attrOf(attrs, 'mid'),
        seq: seqOf(attrOf(attrs, 'seq')),
        role: attrOf(attrs, 'role') === 'user' ? 'user' : 'ai',
        // 老消息没有该属性 → history（语义不变）
        from: attrOf(attrs, 'from') === 'external' ? 'external' : 'history',
        sourceLabel: attrOf(attrs, 'src'),
        excerpt: inner,
        truncated: attrOf(attrs, 'truncated') === 'true',
        data: parseDataAttr(dataAttrOf(attrs)),
    }
}

/**
 * 拆出文本开头**连续**的所有引用块与正文（多引用：聊天回复 + 全域数映行可混排并存）。
 * 文本里没有引用块时 `quotes = []`、`body` 为原文。
 */
export function splitQuotes(text: string): { quotes: QuoteInfo[]; body: string } {
    const quotes: QuoteInfo[] = []
    let rest = text
    for (;;) {
        const m = QUOTE_RE.exec(rest)
        if (m === null) break
        const inner = (m[2] ?? '').replace(/^\n+/, '').replace(/\n+$/, '')
        quotes.push(parseQuoteBlock(m[1] ?? '', inner))
        // 提示行 + 编码时插入的空行都从正文里剥掉
        rest = rest.slice(m[0].length).replace(HINT_RE, '').replace(/^[ \t]*\n/, '')
    }
    return { quotes, body: rest }
}

/** 拆出**第一条**引用块与正文（老调用点兼容；正文已剥掉全部开头引用块）。 */
export function splitQuote(text: string): { quote: QuoteInfo | null; body: string } {
    const { quotes, body } = splitQuotes(text)
    return { quote: quotes[0] ?? null, body }
}

/** 只要正文（复制 / 翻译 / 摘要的入参统一走它，别把编码标签喂给模型或剪贴板）。 */
export function stripQuote(text: string): string {
    return splitQuote(text).body
}

/**
 * 来源抬头的**展示形态**：落库 / 写进 `src` 的是紧凑写法
 * `全域数映·用友 ERP·凭证管理`（与 `<mcp src>` 同一种），界面上一行里读起来太挤 ⇒
 * 展示层把分隔符换成「 · 」并去掉空段。**只影响显示**，改不到已落库的文本。
 */
export function quoteDisplayLabel(label: string): string {
    return label
        .split('·')
        .map((part) => part.trim())
        .filter((part) => part !== '')
        .join(' · ')
}
