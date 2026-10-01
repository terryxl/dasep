/**
 * 文档切片契约层（RAG 摄取链第二环）。
 *
 * 设计（docs/dasep/rag-ingest.zh.md §6）：
 *  - 在 **markdown 化之后**切片，不直接切原始文本；
 *  - **结构感知**：以 markdown 标题层级为边界，代码块 / 表格整体保留不拆；
 *  - `overlap`（窗口重叠，默认 10–15%）保证跨段语义连续；
 *  - 纯函数、零依赖，放 dasep-common。
 */

/** 单个切片。`headingPath` 携带从根到该片的标题层级上下文（召回时可拼回知识位置）。 */
export interface Chunk {
    /** 稳定标识（在本文档切片序列中的序号） */
    id: string
    /** 切片文本（trim） */
    text: string
    /** 标题层级路径（自根到当前标题，如 `['项目', '架构', '摄取链']`） */
    headingPath: string[]
    /** 序号（0 起） */
    index: number
}

/** 文档切片器契约。 */
export interface IDocumentChunker {
    /** 把统一 markdown 中间态切成结构感知切片序列 */
    chunk(markdown: string): Chunk[]
}

/** 切片参数。默认：chunk~900 token、overlap 12%（字符/token 近似 4）。 */
export interface ChunkerOptions {
    /** 目标切片大小（token 近似值），默认 900 */
    chunkTokens?: number
    /** 相邻切片重叠比例，默认 0.12 */
    overlapRatio?: number
    /** 字符/token 近似（英文约 4，中文约 1.5，取保守 4），默认 4 */
    tokenPerChar?: number
}

/** 近似 token 数：字符数 / tokenPerChar。 */
function estimateTokens(text: string, tokenPerChar: number): number {
    return Math.ceil(text.length / tokenPerChar)
}

/** markdown 块（结构感知切片的最小单元）。 */
interface MarkdownBlock {
    kind: 'heading' | 'code' | 'table' | 'text'
    /** 标题层级（heading 专用，1–6） */
    level?: number
    content: string
}

/** 把 markdown 拆成结构块：标题 / 代码块（```或~~~）/ 表格（连续 | 行）/ 文本段落。 */
export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
    const lines = markdown.split(/\r?\n/)
    const blocks: MarkdownBlock[] = []
    let i = 0

    const isCodeFence = (s: string): boolean => /^\s*(```|~~~)/.test(s)

    while (i < lines.length) {
        const line = lines[i]

        // 代码块：fence 到 fence 整体保留
        if (isCodeFence(line)) {
            const buf: string[] = [line]
            i++
            while (i < lines.length && !isCodeFence(lines[i])) {
                buf.push(lines[i])
                i++
            }
            if (i < lines.length) {
                buf.push(lines[i])
                i++
            }
            blocks.push({ kind: 'code', content: buf.join('\n') })
            continue
        }

        // 标题
        const hMatch = /^(#{1,6})\s+(.*)$/.exec(line)
        if (hMatch) {
            blocks.push({ kind: 'heading', level: hMatch[1].length, content: line })
            i++
            continue
        }

        // 表格：连续以 | 开头行整体保留
        if (line.trim().startsWith('|')) {
            const buf: string[] = [line]
            i++
            while (i < lines.length && lines[i].trim().startsWith('|')) {
                buf.push(lines[i])
                i++
            }
            blocks.push({ kind: 'table', content: buf.join('\n') })
            continue
        }

        // 普通文本段落：连续非空行
        const buf: string[] = [line]
        i++
        while (
            i < lines.length &&
            lines[i].trim() !== '' &&
            !/^(#{1,6})\s+/.test(lines[i]) &&
            !isCodeFence(lines[i]) &&
            !lines[i].trim().startsWith('|')
        ) {
            buf.push(lines[i])
            i++
        }
        blocks.push({ kind: 'text', content: buf.join('\n') })
    }
    return blocks
}

/**
 * 结构感知切片核心（纯函数）。
 *
 * 规则：
 *  - 标题为边界：遇标题先切出当前片，并更新 headingPath（按层级入栈/弹栈）；
 *  - 代码块 / 表格为**不可拆单元**：单独成片，不拆内部；
 *  - 文本段落按 chunkTokens 累积，超限时切出，并把前一片**尾部 overlap 比例**并入下一片开头。
 */
export function chunkMarkdown(
    markdown: string,
    opts: Required<Pick<ChunkerOptions, 'chunkTokens' | 'overlapRatio' | 'tokenPerChar'>>,
): Chunk[] {
    const { chunkTokens, overlapRatio, tokenPerChar } = opts
    const blocks = parseMarkdownBlocks(markdown)
    const chunks: Chunk[] = []
    let current = ''
    const headingPath: string[] = []
    let index = 0

    const flush = (): void => {
        if (current.trim() === '') return
        chunks.push({ id: String(index), text: current.trim(), headingPath: [...headingPath], index })
        index++
        current = ''
    }

    for (const b of blocks) {
        if (b.kind === 'heading' && b.level !== undefined) {
            flush()
            while (headingPath.length >= b.level) headingPath.pop()
            headingPath.push(b.content.replace(/^#+\s*/, ''))
            continue
        }
        if (b.kind === 'code' || b.kind === 'table') {
            flush()
            chunks.push({ id: String(index), text: b.content.trim(), headingPath: [...headingPath], index })
            index++
            continue
        }
        // 文本段落：累积，超限切出并保留 overlap
        const candidate = current ? `${current}\n\n${b.content}` : b.content
        if (current && estimateTokens(candidate, tokenPerChar) > chunkTokens) {
            const keepLen = Math.floor(current.length * (1 - overlapRatio))
            chunks.push({ id: String(index), text: current.trim(), headingPath: [...headingPath], index })
            index++
            const overlap = current.slice(keepLen).trim()
            current = overlap ? overlap : ''
        }
        current = current ? `${current}\n\n${b.content}` : b.content
    }
    flush()
    return chunks
}

/** 默认结构感知切片器工厂。 */
export function createMarkdownChunker(opts: ChunkerOptions = {}): IDocumentChunker {
    const chunkTokens = opts.chunkTokens ?? 900
    const overlapRatio = opts.overlapRatio ?? 0.12
    const tokenPerChar = opts.tokenPerChar ?? 4
    return {
        chunk: (markdown) =>
            chunkMarkdown(markdown, { chunkTokens, overlapRatio, tokenPerChar }),
    }
}
