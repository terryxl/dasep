/**
 * 文档解析契约层（RAG 摄取链第一环）。
 *
 * 设计原则（见 docs/dasep/rag-ingest.zh.md §4）：
 *  - **契约放 dasep-common（零依赖）**，只定义类型 + 纯函数（扩展名判定、解析器注册表）；
 *  - **实现由独立包注册**（Node 原生默认；Python 可选增强，接口对齐后接）——`doc-pipeline`
 *    只依赖这里的契约与 `createDocumentParser`，实现替换对上层无感；
 *  - 统一输出 **markdown 中间态**（`DocumentParseResult.markdown`），为结构感知切片铺路。
 */

/** 解析引擎种类。`node`=Node 原生（默认）；`python`=可选 Python 增强（markitdown/Docling，后接）。 */
export type ParserKind = 'node' | 'python'

/** 支持的文档类型（扩展名白名单判定结果）。 */
export type DocumentType =
    | 'txt'
    | 'md'
    | 'code'
    | 'csv'
    | 'json'
    | 'html'
    | 'xml'
    | 'docx'
    | 'xlsx'
    | 'pptx'
    | 'odt'
    | 'pdf'
    | 'image'
    | 'unknown'

/** 解析结果（统一 markdown 中间态）。 */
export interface DocumentParseResult {
    /** 识别出的文档类型（`unknown` = 不在白名单，解析前应已过滤） */
    type: DocumentType
    /** 标题（文件名去扩展名，或文档内首个标题） */
    title: string
    /** 统一中间态：markdown */
    markdown: string
    /** 源文件元信息 */
    meta: {
        sourcePath: string
        /** 修改时间（ms） */
        mtime: number
        /** 文件大小（字节） */
        size: number
    }
}

/** 文档解析器契约。 */
export interface IDocumentParser {
    readonly kind: ParserKind
    /** 是否支持该文件（按扩展名白名单） */
    canParse(filePath: string): boolean
    /** 解析为统一 markdown 中间态 */
    parse(filePath: string): Promise<DocumentParseResult>
}

/** 扩展名 → 文档类型映射（Node 实现白名单依据；小写、不带点）。 */
export const EXT_TO_DOC_TYPE: Readonly<Record<string, DocumentType>> = {
    txt: 'txt',
    log: 'txt',
    md: 'md',
    markdown: 'md',
    html: 'html',
    htm: 'html',
    xml: 'xml',
    csv: 'csv',
    json: 'json',
    docx: 'docx',
    xlsx: 'xlsx',
    pptx: 'pptx',
    odt: 'odt',
    pdf: 'pdf',
    png: 'image',
    jpg: 'image',
    jpeg: 'image',
    webp: 'image',
    gif: 'image',
    bmp: 'image',
    tiff: 'image',
    // 常见代码语言
    ts: 'code',
    tsx: 'code',
    js: 'code',
    jsx: 'code',
    mjs: 'code',
    cjs: 'code',
    py: 'code',
    java: 'code',
    c: 'code',
    cpp: 'code',
    h: 'code',
    cs: 'code',
    go: 'code',
    rs: 'code',
    rb: 'code',
    php: 'code',
    swift: 'code',
    kt: 'code',
    scala: 'code',
    sh: 'code',
    bash: 'code',
    sql: 'code',
    yaml: 'code',
    yml: 'code',
    toml: 'code',
    ini: 'code',
    conf: 'code',
    properties: 'code',
}

/** 从路径推断文档类型（按扩展名；不匹配返回 `unknown`）。 */
export function detectDocumentType(filePath: string): DocumentType {
    const dot = filePath.lastIndexOf('.')
    if (dot < 0 || dot === filePath.length - 1) return 'unknown'
    const ext = filePath.slice(dot + 1).toLowerCase()
    return EXT_TO_DOC_TYPE[ext] ?? 'unknown'
}

/** 解析器工厂签名。实现包注册时提供，`createDocumentParser` 查表返回。 */
export type DocumentParserFactory = () => IDocumentParser

/** 解析器注册表（ParserKind → 工厂）。实现包（doc-engine）在加载时注册 node/python 实现。 */
const parserRegistry = new Map<ParserKind, DocumentParserFactory>()

/**
 * 注册一个解析器实现。实现包在 apply / 加载时调用（node 默认；python 可选）。
 * 同一 kind 重复注册以最后一次为准。
 */
export function registerDocumentParser(kind: ParserKind, factory: DocumentParserFactory): void {
    parserRegistry.set(kind, factory)
}

/**
 * 按配置创建解析器（接口层统一入口，`config.docParser.kind` 可配置切换）。
 *
 * - `node` → Node 原生实现（默认）；
 * - `python` → Python 增强实现（接口对齐后接；未注册则抛错 fail-closed，显式提示）。
 */
export function createDocumentParser(
    config: { kind?: ParserKind } = {},
): IDocumentParser {
    const kind = config.kind ?? 'node'
    const factory = parserRegistry.get(kind)
    if (!factory) {
        throw new Error(`[doc] 解析器实现未注册：ParserKind=${kind}（node 由 dasep-doc-engine 注册；python 为可选增强）`)
    }
    return factory()
}
