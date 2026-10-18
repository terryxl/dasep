/**
 * 聊天输入框 `#` 表单引用的「文本 ⇄ 结构」编解码（纯函数 + 一张内存表，无 React / 无 IO）。
 *
 * ## 用户在输入框里看到什么
 *
 * 打 `#` 选一张业务系统表单后，草稿里落下的是**人话** `#凭证管理`（见 `hash-menu.model.ts`
 * 的 `formatViewRef`）。本模块负责把它在输入框里**画成标签**（`Composer` 的镜像层按
 * {@link findFormRefSpans} 给出的区间上底色），所以草稿文本本身仍然是纯文本 —— 不改
 * textarea 的编辑语义（光标 / 撤销 / 输入法一概不受影响）。
 *
 * ## 提交给模型的是什么
 *
 * DSH 的 `session/prompt` 只接受 `text` / `image` / `file` 三种片，**没有「引用了哪张表单」**
 * 这种片 ⇒ 引用关系只能随文本一起提交。格式（产品指定，别随手改）：
 *
 *     <mcp from="external" src="全域数映·凭证管理" table="yonyou-prod.voucher" data='{"system":"yonyou-prod","kind":"mcp","module":"yonyou-gl","form":"voucher"}'>
 *     凭证管理
 *     </mcp>
 *     (引用自全域数映·凭证管理，内容随本条提问一并给出，不在本会话历史里)
 *
 * `data` 的三段码与权限目录 / 工具名同源：`system` = `connectorId`、`module` = `moduleId`、
 * `form` = `entity ?? businessId`（由数据层 `data/reflect.ts#formRefs()` 产出）。
 * `table` 属性 = `${system}.${form}` —— 它是 `dasep_table_list` / `dasep_export_xlsx` 的
 * `table` 入参（= `OperationDescriptor.toolId` 去掉 `.list`）。**块里直接给坐标**，
 * 模型不用自己拼、也不会拼错（2026-10-17 加）。
 * 属性转义复用 `quoteCodec.ts` 那一套 —— 两条链路（`<quote>` / `<mcp>`）写出来的标签
 * 必须是同一种口味，别各写一份。
 *
 * ## 内存表
 *
 * `#凭证管理` → 元数据 的查表靠 {@link registerFormRefs} 登记（`hooks/useBusinessForms` 在
 * 首次拉取候选时顺手灌进来）。**没登记过的标题一律当普通文本**：不画标签、不编码 ——
 * 这样手打 `#随手写的` 不会变成引用。
 *
 * @module components/chat/formRef
 */

// 带 `.ts` 后缀：本模块被 node --test 直跑（见 tests/form-ref.test.ts），裸路径解析不了
import { attrOf, dataAttrOf, escapeAttr, escapeDataAttr, parseDataAttr } from './quoteCodec.ts'

/** `<mcp data>` 里的结构化定位（与权限目录 / 工具名三段同源）。 */
export interface FormRefData {
    /** 业务系统 = `connectorId`（如 `'yonyou-prod'`）。 */
    readonly system: string
    /** 固定 `'mcp'`：这张表单是走连接器 / MCP 进来的。 */
    readonly kind: 'mcp'
    /** 模块 = `moduleId`（无模块层的系统缺省）。 */
    readonly module?: string
    /** 表单 = `entity ?? businessId`（如 `'voucher'`）。 */
    readonly form: string
}

/** 一张可被 `#` 引用的业务系统表单。 */
export interface FormRef {
    /** 表单名（= 树叶子标题，也就是草稿里 `#` 后面那串）。 */
    readonly title: string
    /** 来源抬头（`src` 属性 / 展示层回显），如「全域数映·凭证管理」。 */
    readonly sourceLabel: string
    /** 结构化定位。 */
    readonly data: FormRefData
}

/** 标题 → 元数据。同名表单（不同系统各有一张「总账」）以**先登记**者为准。 */
const REGISTRY = new Map<string, FormRef>()

/** 批量登记（数据层加载完成时调一次）。 */
export function registerFormRefs(refs: readonly FormRef[]): void {
    for (const ref of refs) {
        if (!REGISTRY.has(ref.title)) REGISTRY.set(ref.title, ref)
    }
}

/** 查一张表单（查不到 = 这串 `#xxx` 只是普通文本）。 */
export function findFormRef(title: string): FormRef | undefined {
    return REGISTRY.get(title)
}

/** 清空登记表（单测用；运行期不调用 —— 目录是静态的）。 */
export function clearFormRefs(): void {
    REGISTRY.clear()
}

/** 草稿里一枚已登记的表单引用（`start` 指向 `#`，`end` 指向标题末尾）。 */
export interface FormRefSpan {
    readonly start: number
    readonly end: number
    readonly title: string
    readonly ref: FormRef
}

/** `#` 必须落在行首 / 空白之后（与 `activeHashToken` 同口径，`C#` 这类正文不误伤）。 */
const TOKEN_RE = /(^|\s)#(?:"([^"\n]+)"|([^\s]+))/gu
/** 裸 token 可能粘着正文标点（`#凭证管理，帮我看下`），去掉尾巴再查表。 */
const TAIL_PUNCT_RE = /[，。、；：！？,.;:!?）)\]】」』"'》]+$/u
/** 同上，但只找第一个标点的位置（标题后面直接跟逗号时从这里截断）。 */
const PUNCT_RE = /[，。、；：！？,.;:!?）)\]】」』"'》]/u

/**
 * 扫出草稿里**已登记**的表单引用区间（按出现顺序）。
 *
 * - `#"表单 名"` 与 `#表单名` 两种写法都认（前者是 `formatViewRef` 对含空白标题的产物）；
 * - `##` / `###`（markdown 标题）不算；
 * - 查不到登记表的一律跳过 —— 返回的是「视觉上要高亮的那些」。
 */
export function findFormRefSpans(text: string): readonly FormRefSpan[] {
    const out: FormRefSpan[] = []
    TOKEN_RE.lastIndex = 0
    for (let m = TOKEN_RE.exec(text); m !== null; m = TOKEN_RE.exec(text)) {
        const lead = m[1] ?? ''
        const quoted = m[2]
        const bare = m[3]
        const raw = quoted ?? bare
        if (raw === undefined || raw === '') continue
        // `##` 起手是 markdown 标题（`formatViewRef` 也永远写不出这种形态）
        if (quoted === undefined && raw.startsWith('#')) continue
        const start = m.index + lead.length
        let title = raw
        let ref = REGISTRY.get(title)
        if (ref === undefined && quoted === undefined) {
            // 手打时 token 常粘着正文标点（`#凭证管理，帮我看看`）：先在第一个标点处截断再查，
            // 再退一步去掉尾部标点。两次都查不到 = 不是引用（别把 `#随手写的` 认成表单）。
            const cut = raw.search(PUNCT_RE)
            const head = cut > 0 ? raw.slice(0, cut) : ''
            const tail = raw.replace(TAIL_PUNCT_RE, '')
            for (const candidate of [head, tail]) {
                if (candidate === '' || candidate === raw) continue
                const hit = REGISTRY.get(candidate)
                if (hit !== undefined) {
                    title = candidate
                    ref = hit
                    break
                }
            }
        }
        if (ref === undefined) continue
        // `#"…"` 的区间要含两侧引号，`#…` 就只到标题末尾（粘连的标点不进高亮）
        out.push({ start, end: start + 1 + title.length + (quoted === undefined ? 0 : 2), title, ref })
    }
    return out
}

/** 已知 slash 命令名（`/` 后那串）：9 个内置办公技能 + DSH 内建命令。
 *  镜像层只给「真命令」画胶囊，随手打的 `/foo` 不上色。 */
const KNOWN_SLASH_CMDS = new Set([
    'doc-summary', 'doc-write', 'docx', 'pdf-tool', 'xlsx-analyze',
    'ppt-maker', 'meeting-minutes', 'kb-qa', 'office-translate',
    'compact', 'feedback', 'goal', 'permission', 'plan',
])

/** slash token：行首 / 空白后的 `/name`（name = kebab-case）。 */
const SLASH_TOKEN_RE = /(^|\s)\/([a-z][a-z0-9-]*)/gu

/** 草稿里一枚 slash 命令区间（`start` 指向 `/`，`end` 指向命令名末尾）。 */
export interface SlashSpan {
    readonly start: number
    readonly end: number
}

/**
 * 扫出草稿里**已知 slash 命令**的区间（输入框镜像层给它画胶囊底，与 `#表单名` 同款）。
 *
 * - `/` 必须落在行首或空白之后（与 `detectSlashTrigger` 同口径，正文里的 `/` 不误伤）；
 * - 命令名必须命中 {@link KNOWN_SLASH_CMDS}，否则不上色。
 */
export function findSlashSpans(text: string): readonly SlashSpan[] {
    const out: SlashSpan[] = []
    SLASH_TOKEN_RE.lastIndex = 0
    for (let m = SLASH_TOKEN_RE.exec(text); m !== null; m = SLASH_TOKEN_RE.exec(text)) {
        const name = m[2] ?? ''
        if (!KNOWN_SLASH_CMDS.has(name)) continue
        const lead = m[1] ?? ''
        const start = m.index + lead.length
        out.push({ start, end: start + 1 + name.length })
    }
    return out
}

/** 紧随 `<mcp>` 块的提示行（与 `<quote>` 的外部引用同口径：告诉模型这段不是历史）。 */
function hintOf(sourceLabel: string): string {
    return `(引用自${sourceLabel}，内容随本条提问一并给出，不在本会话历史里)`
}

/** 一枚引用的完整提交形态（块 + 提示行）。 */
function blockOf(ref: FormRef): string {
    const src = escapeAttr(ref.sourceLabel)
    // ★ `table` = `${system}.${form}` = `OperationDescriptor.toolId` 去掉 `.list`
    //   （见 `permission-catalog.ts#toolIdOf`）。它就是 `dasep_table_list` 的 `table` 入参 ——
    //   **模型不必自己拼、也不必猜**：块里给什么，工具就吃什么。
    //   刻意不加新字段到 `data` 里（同一条信息写两遍必漂移），这里由三段码直接推出。
    const table = escapeAttr(`${ref.data.system}.${ref.data.form}`)
    // `data` 单引号定界：JSON 内部全是双引号，这样编码结果零 `&quot;`（见 quoteCodec 同名字段）
    const data = escapeDataAttr(JSON.stringify(ref.data))
    return `<mcp from="external" src="${src}" table="${table}" data='${data}'>\n${ref.title}\n</mcp>\n${hintOf(ref.sourceLabel)}`
}

/**
 * 把草稿里的 `#表单名` 编码成 `<mcp>` 块，正文保留。
 *
 * 没有已登记的引用 → **原样返回**（绝大多数提问走这条路，零开销）。
 * 多个引用 → 块之间空一行，全部排在正文之前。
 */
export function encodeFormRefs(text: string): string {
    const spans = findFormRefSpans(text)
    if (spans.length === 0) return text
    let body = ''
    let cursor = 0
    for (const span of spans) {
        body += text.slice(cursor, span.start)
        cursor = span.end
    }
    body += text.slice(cursor)
    // 摘掉 token 后留下的双空格 / 行尾空格一并压掉（否则正文会出现「　 帮我…」这种空档）
    const cleaned = body.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+\n/g, '\n').trim()
    const blocks = spans.map((span) => blockOf(span.ref)).join('\n\n')
    return cleaned === '' ? blocks : `${blocks}\n\n${cleaned}`
}

/** 从消息文本里解析出来的一枚表单引用。 */
export interface FormRefBlock {
    readonly title: string
    readonly sourceLabel: string | null
    readonly data: Readonly<Record<string, unknown>> | null
}

/** 匹配开头的一个 `<mcp>` 块（含紧随的换行，不含提示行）。 */
const BLOCK_RE = /^\s*<mcp\b([^>]*)>([\s\S]*?)<\/mcp>[ \t]*(?:\n|$)/
/** 提示行（容错：口径变了也不该把正文吃掉，与 quoteCodec 的宽匹配同理）。 */
const HINT_RE = /^\(引用[^\n]*\)[ \t]*(?:\n|$)/

/**
 * 拆出消息开头的 `<mcp>` 块与正文（展示层用：标签单独渲染，正文照旧）。
 *
 * 只认**连续出现在开头**的块 —— 模型自己写的 `<mcp>` 混在正文中间时不动它。
 */
export function splitFormRefs(text: string): { refs: readonly FormRefBlock[]; body: string } {
    const refs: FormRefBlock[] = []
    let rest = text
    for (let m = BLOCK_RE.exec(rest); m !== null; m = BLOCK_RE.exec(rest)) {
        const attrs = m[1] ?? ''
        refs.push({
            title: (m[2] ?? '').replace(/^\n+/, '').replace(/\n+$/, ''),
            sourceLabel: attrOf(attrs, 'src'),
            data: parseDataAttr(dataAttrOf(attrs)),
        })
        rest = rest.slice(m[0].length).replace(HINT_RE, '').replace(/^[ \t]*\n/, '')
    }
    return { refs, body: rest }
}

/** 只要正文（自动标题 / 复制 / 翻译的入参统一走它，别把编码标签喂出去）。 */
export function stripFormRefs(text: string): string {
    return splitFormRefs(text).body
}
