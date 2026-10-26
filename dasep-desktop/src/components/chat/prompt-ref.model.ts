/**
 * 聊天输入框提示词引用的「文本 ⇄ 结构」编解码（纯函数 + 一张内存表，无 React / 无 IO）。
 *
 * ## `/` 只做检索，选中后插入的是 `/名称`（与技能同款）
 *
 * `/`（或 `、`）菜单负责**检索**提示词（与技能/命令同一个弹层）；选中后草稿里落下
 * 一枚 **`/名称 `** 引用 —— 与技能引用同语法同胶囊（输入框镜像层自动画底色），
 * **不展开正文** —— 避免一大段模板文本糊住输入框。草稿文本本身仍是纯文本（光标 /
 * 撤销 / 输入法不受影响）。
 *
 * ## 提交给模型的是什么
 *
 * DSH 没有「引用了哪条提示词」这种片 ⇒ 发送前由 {@link expandPromptRefs} 把**已登记**
 * 的 `/名称` 展开成**完整模板正文**，包装成与 `<mcp>` 同口味的块（提示词名作属性，正文作块内容）：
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
 * **没登记过的 `/名称` 一律原样保留**：不画胶囊、不展开 —— 它按原样走 DSH 分发
 * （手写的伪引用不会变成模板）；技能引用 `/name` 不在登记表，照常由 DSH 解析为技能调用。
 * 同名冲突（技能与提示词同名）以「最近一次选中」为准：选中了提示词就展开正文、
 * 选中了技能就交给 DSH。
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

/** 草稿里一枚已登记的提示词引用（`start` 指向 `/`，`end` 指向名称末尾）。 */
export interface PromptRefSpan {
    readonly start: number
    readonly end: number
    readonly name: string
}

/** `/name` 引用 token：行首 / 空白后的 `/kebab-name`（与 DSH slash 命令同口径，
 * URL（`//`）与正文里的 `/` 不误伤）。 */
const TOKEN_RE = /(^|\s)\/([a-z][a-z0-9-]*)/gu

/**
 * 扫出草稿里**已登记**的提示词引用区间（按出现顺序）。
 *
 * 查不到登记表的一律跳过 —— 返回的是「要展开成模板正文的那些」；
 * 未登记的 `/name`（技能 / 命令引用、手写伪引用）不在其中，原样走 DSH。
 */
export function findPromptRefSpans(text: string): readonly PromptRefSpan[] {
    const out: PromptRefSpan[] = []
    TOKEN_RE.lastIndex = 0
    for (let m = TOKEN_RE.exec(text); m !== null; m = TOKEN_RE.exec(text)) {
        const name = m[2]
        if (name === undefined || name === '') continue
        if (!REGISTRY.has(name)) continue
        const lead = m[1] ?? ''
        out.push({ start: m.index + lead.length, end: m.index + lead.length + 1 + name.length, name })
    }
    return out
}

/** 发送形态的完整块（与 `<mcp>` 同口味：块 + 提示行，属性转义同 quoteCodec 风格）。 */
function blockOf(name: string, content: string): string {
    return `<prompt name="${name.replace(/"/g, '&quot;')}">\n${content}\n</prompt>\n(引用自提示词「${name}」，内容随本条提问一并给出)`
}

/**
 * 把草稿里已登记的 `/名称` 展开成模板正文块，发送前调用。
 *
 * 没有已登记的引用 → **原样返回**（技能/命令引用不受影响，零开销）。
 * 未登记的 `/名称` 一律原样保留（只是普通文本，走 DSH 分发）。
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

/** 从消息文本里解析出来的一条提示词引用（name = 模板名）。 */
export interface PromptRefBlock {
    readonly name: string
}

/** 匹配一个完整的 `<prompt name="…">…</prompt>` 块（非贪婪到闭合标签；正文可含换行）。 */
const PROMPT_BLOCK_RE = /<prompt\s+name="([^"]*)"[ \t]*>[\s\S]*?<\/prompt>/g
/** 紧随块的提示行：完整句（expandPromptRefs 的 blockOf 固定产物，含「内容随本条提问一并给出」），
 * 前面允许一个换行、后面吃掉空白（用户接着打字的同一行也剥干净；手写的半句不误伤）。 */
const PROMPT_HINT_RE = /\n?\(引用自提示词「[^」]*」，内容随本条提问一并给出\)[ \t]*/

/**
 * 把消息文本里的 `<prompt name="…">…</prompt>` 块 + 紧随的提示行拆出来（展示层用）。
 *
 * 发送时 {@link expandPromptRefs} 把 `/名称` 展开成完整正文块（模型需要正文）；
 * 消息记录里存的也是展开后的形态。但**用户气泡里**再原样显示一大段尖括号块太丑，
 * 渲染前调本函数把块摘走：块 + 提示行一起剥掉，正文只留用户自己写的内容，
 * 由渲染层把摘出的 name 画成 `/名称` 小胶囊（与输入框、技能引用同款）。
 *
 * 只在 user 消息上调用（模型回复里出现的 `<prompt>` 是模型自己的文本，不拆）。
 */
export function splitPromptRefBlocks(text: string): { refs: readonly PromptRefBlock[]; body: string } {
    const refs: PromptRefBlock[] = []
    let out = ''
    let cursor = 0
    PROMPT_BLOCK_RE.lastIndex = 0
    for (let m = PROMPT_BLOCK_RE.exec(text); m !== null; m = PROMPT_BLOCK_RE.exec(text)) {
        const name = m[1] ?? ''
        if (name === '') continue
        refs.push({ name })
        out += text.slice(cursor, m.index)
        let end = m.index + m[0].length
        // 块后紧跟的提示行一并剥掉（不在同一行 / 缺失都不影响正文）
        const hint = PROMPT_HINT_RE.exec(text.slice(end))
        if (hint !== null) end += hint[0].length
        cursor = end
    }
    out += text.slice(cursor)
    const body = out.replace(/\n{3,}/g, '\n\n').trim()
    return { refs, body }
}

/**
 * 把消息文本里的 `<prompt name="…">…</prompt>` 块折叠回 `/名称`（复制 / 标题等
 * 「要人话」的场景：大段尖括号块还原成引用形态，引用关系不丢）。
 */
export function collapsePromptRefs(text: string): string {
    let out = ''
    let cursor = 0
    PROMPT_BLOCK_RE.lastIndex = 0
    for (let m = PROMPT_BLOCK_RE.exec(text); m !== null; m = PROMPT_BLOCK_RE.exec(text)) {
        const name = m[1] ?? ''
        if (name === '') continue
        out += text.slice(cursor, m.index)
        out += `/${name}`
        let end = m.index + m[0].length
        const hint = PROMPT_HINT_RE.exec(text.slice(end))
        if (hint !== null) end += hint[0].length
        cursor = end
    }
    out += text.slice(cursor)
    return out
}
