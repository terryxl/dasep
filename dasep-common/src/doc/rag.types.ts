/**
 * RAG 检索契约（`dasep-rag-bridge` 装配后注入 `ctx.dasepRag`）。
 *
 * 召回链：语义（本地+云端合并向量）⊕ 关键词（本地 BM25 索引）→ 融合 → 可选 rerank → 溯源回显。
 * 链路细节见 docs/dasep/RAG-INGEST.zh.md §11；上层（skill / agent 的 RAG 调用）只消费本接口。
 */

/** 检索请求。 */
export interface DasepRagQuery {
    /** 查询文本 */
    query: string
    /** 最终返回条数上限；缺省 8 */
    topK?: number
    /** 限定语义召回只查哪几路（默认两路都查；高保密场景可只查 local） */
    targets?: readonly ('local' | 'cloud')[]
    /** 是否并入本地 BM25 关键词召回段（缺省 true；本地库 keywordRecall=false 时生效） */
    includeKeywords?: boolean
    /** 是否对融合结果 rerank 精排（缺省 true；registry 无 rerank 模型时显式跳过） */
    rerank?: boolean
}

/** 一条召回命中（含溯源与归属）。 */
export interface DasepRagHit {
    /** 源文件绝对路径（溯源引用） */
    sourcePath: string
    /** 标题路径（溯源引用） */
    headingPath?: string
    /** 命中原文（作 LLM 上下文 / 回显） */
    text: string
    /** 融合后的相关度（越大越相关，0–1） */
    score: number
    /** 来源归属：local=本地个人库、cloud=云端商户库、keyword=本地 BM25 关键词段 */
    source: 'local' | 'cloud' | 'keyword'
}

/** RAG 检索服务（`dasep-rag-bridge` 装配）。未装配时上层走无 RAG 降级（不崩）。 */
export interface DasepRag {
    query(q: DasepRagQuery): Promise<DasepRagHit[]>
}
