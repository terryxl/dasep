/**
 * doc-pipeline 摄取链契约（扫描 → 解析 → 切片 → 交接入库）。
 *
 * 职责边界（docs/dasep/rag-ingest.zh.md §7/§8）：
 *  - **doc-pipeline 插件**负责：目录扫描（白名单）、指纹增量、解析切片（`createDocumentParser`
 *    + `createMarkdownChunker`）、两套目录独立调度、tenant 创建定时器的权限判定；
 *  - **入库（embedding + 向量 + BM25 + 溯源）由 `dasep-knowledge-ingest` 消费**（`DasepKnowledgeIngest`）；
 *  - **指纹 / lastScan 落盘**由宿主注入 `IDocIngestStateStore`（doc-pipeline 插件禁止直连
 *    dasep-storage / 直接写文件）。
 */

import type { ParserKind } from './parser.types.ts'
import type { DocumentType } from './parser.types.ts'
import type { Chunk } from './chunker.types.ts'

/** 单个知识源的扫描调度配置（两套目录各自独立）。 */
export interface DocScheduleConfig {
    /** 调度模式。`interval`=固定间隔；`cron`=cron 表达式（暂只支持 interval，cron 解析待接）。 */
    mode?: 'interval' | 'cron'
    /** 固定间隔（秒）；默认 3600 */
    intervalSeconds?: number
    /** cron 表达式（mode=cron 时用；本版暂未实现 cron 解析，走 interval） */
    cron?: string
}

/** 目录监视增强（默认关，省资源）。 */
export interface DocWatchConfig {
    enabled?: boolean
}

/** 单个知识源（personal / tenant）的目录 + 调度 + 监视配置。 */
export interface DocSourceConfig {
    /**
     * 扫描开关（**独立**：personal / tenant 各自生效，互不影响）。
     * 缺省 / false = **关闭**：不首扫、不建定时器、不 watch。
     * 需要用户在 UI 上主动打开后（经宿主暴露的 `setDocScanEnabled(scope, true)`）
     * 才启动该 scope 的扫描；关闭则停掉该 scope 的调度与监视。
     */
    enabled?: boolean
    /** 扫描目录；null 或缺省 → 用当前工作目录 */
    dir?: string | null
    schedule?: DocScheduleConfig
    watch?: DocWatchConfig
}

/** `app.json` 的 `docPipeline` 段配置。 */
export interface DocPipelineConfig {
    /** 解析引擎：node 默认；python 可选（接口对齐后接） */
    parser?: { kind?: ParserKind }
    /** 切片参数 */
    chunker?: { chunkTokens?: number; overlapRatio?: number }
    /** 员工私人知识库目录（本地向量库）——**无权限判定**，配了定时即扫 */
    personal?: DocSourceConfig
    /** 管理员上云部门/租户级目录（云端托管）——**须有维护企业知识库权限才创建定时器** */
    tenant?: DocSourceConfig
}

/** 一份已解析+切片的文档（交给 knowledge-ingest 入库）。 */
export interface ParsedDocument {
    sourcePath: string
    type: DocumentType
    title: string
    /** 结构感知切片序列 */
    chunks: Chunk[]
}

/** 单文件增量指纹（mtime + size 首判，变化才重解析）。 */
export interface DocIngestFingerprint {
    mtime: number
    size: number
}

/** 单个知识库 scope（personal / tenant）的摄取增量状态（**每 scope 一文件**）。 */
export interface DocIngestState {
    /** 源文件路径 → 指纹 */
    fingerprints: Record<string, DocIngestFingerprint>
    /** 该 scope 上次扫描完成时间（ms） */
    lastScan: number
}

/**
 * 摄取状态落盘 store（宿主注入 `ctx.dasepDocIngestState`）。
 *
 * 每个 scope（personal / tenant）**各一个独立状态文件**（`doc-ingest-state.<scope>.json`），
 * 两套知识库扫描互不影响。实现由 dasep-storage 提供；doc-pipeline 用它读写指纹与 lastScan。
 * 未注入时 doc-pipeline 用**内存指纹**（进程内去重，重启全扫），显式降级说明。
 */
export interface IDocIngestStateStore {
    load(scope: string): Promise<DocIngestState | undefined>
    save(scope: string, state: DocIngestState): Promise<void>
}

/** ingest 的归属路由（决定向量入库到本地个人库还是云端商户库）。 */
export type KnowledgeIngestScope = 'personal' | 'tenant'

/** ingest 可选项。 */
export interface KnowledgeIngestOptions {
    /** 归属路由。缺省 `personal`（本地个人库）。 */
    scope?: KnowledgeIngestScope
}

/**
 * 知识库入库服务（`dasep-knowledge-ingest` 装配后注入 `ctx.dasepKnowledgeIngest`）。
 *
 * doc-pipeline 切片产出后调用 `ingest(doc)`（embedding + 向量 + BM25 + 溯源登记）；
 * 文件删除调用 `remove(sourcePath)`。未装配时 doc-pipeline 记日志显式降级（切片已产出，
 * 向量化待 knowledge-ingest）。
 */
export interface DasepKnowledgeIngest {
    /**
     * 入库一份已切片文档。
     * @param opts.scope personal → 本地个人库（embedding 用 external/registry）；tenant → 云端商户库（云端企业 embedding）
     */
    ingest(doc: ParsedDocument, opts?: KnowledgeIngestOptions): Promise<void>
    /**
     * 移除某源文件的向量 / 索引（文件被删或移出白名单）。
     * @param opts.scope 决定删哪侧：personal → 本地库（按本地 source→ids 映射删 + 清 BM25）；
     *   tenant → 云端商户库（云端按 sourcePath 删除，本地仅记日志显式降级，待 SaaS 删除接口接）
     */
    remove(sourcePath: string, opts?: KnowledgeIngestOptions): Promise<void>
    /**
     * 批量落盘索引（knowledge-ingest 内部攒批后调用方每轮扫描完成后调一次）。
     * 可选：实现方未提供则跳过（不阻塞）。
     */
    flush?(): Promise<void>
}

/**
 * BM25 关键词召回命中（知识索引 store 返回；本地向量库无 keywordRecall，靠它补关键词段）。
 */
export interface KeywordHit {
    /** chunk 稳定 id（与向量记录 id 一致） */
    chunkId: string
    /** 源文件绝对路径（溯源） */
    sourcePath: string
    /** 命中分值（BM25 打分，相对排序用，无量纲） */
    score: number
    /** 标题路径（溯源引用） */
    headingPath?: string
    /** 命中原文（索引时存的 chunk 文本，供 RAG 上下文回显） */
    text?: string
}

/**
 * 知识库本地索引 store（宿主注入 `ctx.dasepKnowledgeIndex`）。
 *
 * 职责：**BM25 全文倒排索引**（补本地向量库无关键词召回的段）+ **source→chunkIds 映射**
 * （remove 按源删除向量/索引）。实现由 dasep-storage 提供；knowledge-ingest 消费。
 * 云端关键词召回交给云端，不进本索引。
 */
export interface DasepKnowledgeIndexStore {
    /** 为一个 chunk 建立倒排（幂等：同 chunkId 覆盖） */
    indexChunk(entry: { sourcePath: string; chunkId: string; text: string; headingPath?: string }): Promise<void>
    /** 移除某源文件下的全部 chunk 索引 + 映射 */
    removeSource(sourcePath: string): Promise<void>
    /** BM25 关键词召回 */
    searchKeywords(query: string, topK?: number): Promise<KeywordHit[]>
    /** 某源文件下的 chunk id 列表（供删向量用） */
    idsBySource(sourcePath: string): Promise<string[]>
}
