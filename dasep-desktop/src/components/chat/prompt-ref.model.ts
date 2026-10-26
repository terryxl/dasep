/**
 * 聊天输入框提示词引用的「文本 ⇄ 结构」编解码（纯函数 + 一张内存表，无 React / 无 IO）。
 *
 * ## `/` 只做检索，选中后插入的是标签
 *
 * `/`（或 `、`）菜单负责**检索**提示词（与技能/命令同一个弹层）；选中后草稿里落下的
 * 不是 `/name ` 引用，而是一枚**标签**：
 *
 *     <prompt>周报模板</prompt>
 *
 * 输入框镜像层把它画成小胶囊（与 `#表单名` / `/` 技能命令同款底色），胶囊里只有标题，
 * **不展开正文** —— 避免一大段模板文本糊住输入框。草稿文本本身仍是纯文本（光标 /
 * 撤销 / 输入法不受影响）。
 *
 * ## 提交给模型的是什么
 *
 * DSH 没有「引用了哪条提示词」这种片 ⇒ 发送前由 {@link expandPromptRefs} 把标签展开成
 * **完整模板正文**，包装成与 `<mcp>` 同口味的块（提示词名作属性，正文作块内容）：
 *
 *     <prompt name="周报模板">
 *     正文内容…
 *     </prompt>
 *     (引用自提示词「周报模板」，内容随本条提问一并给出)
 *
 * 模型收到的就是完整模板内容（提示词无执行层，正文唯一真相源是 `dasep_prompt` 表）。
 *
 * ## 登记表（关键：只展开「选中过」的）
 *
 * `Composer` 在 `/` 菜单选中提示词时调用 {@link registerPromptRefs} 登记 name → 正文。
 * **没登记过的 `<prompt>xxx</prompt>` 一律原样保留**：不画胶囊、不展开 —— 手写的
 * 伪标签不会变成引用；技能 / 命令引用（`/name` 语法）不受本模块影响，照常走 DSH 分发。
 *
 * @module components/chat/prompt-ref
 */

/** 一条可被引用的提示词（name = 模板名，content = 模板正文）。 */
export interface PromptRef {
    readonly name: string
    readonly content: string
}

/** name → 正文。选中即登记；同名以**最近选中**者为准（内容可变）。 */
const REGISTRY = new Map<string, string>()

/** 批量登记（`/` 菜单选中提示词时调一次；可重复登记覆盖）。 */
export function registerPromptRefs(refs: readonly PromptRef[]): void {
    for (const ref of refs) {
        REGISTRY.set(ref.name, ref.content)
    }
}

/** 查一条提示词正文（查不到 = 这枚标签只是普通文本）。 */
export function findPromptRef(name: string): string | undefined {
    return REGISTRY.get(name)
}

/** 清空登记表（单测用；运行期不清 —— 模板目录在会话内静态）。 */
export function clearPromptRefs(): void {
    REGISTRY.clear()
}

/** 草稿里一枚已登记的提示词标签（`start` 指向 `<prompt>`，`end` 指向 `</prompt>` 末尾）。 */
export interface PromptRefSpan {
    readonly start: number
    readonly end: number
    readonly name: string
}

/** 标签内只认 kebab-case 英文名（提示词 name 与技能/命令同规则）。 */
const TOKEN_RE = /<prompt>([a-z][a-z0-9-]*)<\/prompt>/gu

/**
 * 扫出草稿里**已登记**的提示词标签区间（按出现顺序）。
 *
 * 查不到登记表的一律跳过 —— 返回的是「要画胶囊、发送前展开成正文的那些」。
 */
export function findPromptRefSpans(text: string): readonly PromptRefSpan[] {
    const out: PromptRefSpan[] = []
    TOKEN_RE.lastIndex = 0
    for (let m = TOKEN_RE.exec(text); m !== null; m = TOKEN_RE.exec(text)) {
        const name = m[1]
        if (name === undefined || name === '') continue
        if (!REGISTRY.has(name)) continue
        out.push({ start: m.index, end: m.index + m[0].length, name })
    }
    return out
}

/** 发送形态的完整块（与 `<mcp>` 同口味：块 + 提示行，属性转义同 quoteCodec 风格）。 */
function blockOf(name: string, content: string): string {
    return `<prompt name="${name.replace(/"/g, '&quot;')}">\n${content}\n</prompt>\n(引用自提示词「${name}」，内容随本条提问一并给出)`
}

/**
 * 把草稿里已登记的 `<prompt>name</prompt>` 展开成模板正文块，发送前调用。
 *
 * 没有已登记的引用 → **原样返回**（技能/命令引用不受影响，零开销）。
 * 未登记的 `<prompt>xxx</prompt>` 一律原样保留（只是普通文本）。
 */
export function expandPromptRefs(text: string): string {
    const spans = findPromptRefSpans(text)
    if (spans.length === 0) return text
    let out = ''
    let cursor = 0
    for (const span of spans) {
        out += text.slice(cursor, span.start)
        out += blockOf(span.name, REGISTRY.get(span.name) ?? '')
        cursor = span.end
    }
    out += text.slice(cursor)
    return out
}
