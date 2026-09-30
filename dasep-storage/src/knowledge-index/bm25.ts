/**
 * BM25 全文检索核心（dasep-storage / knowledge-index）
 *
 * 本地向量库（Qdrant / sqlite-vec）无关键词召回（`keywordRecall=false`），BM25 倒排
 * 索引补这一段。刻意不引第三方检索库——单机 RAG 基本盘量级用自建倒排足够，且零依赖。
 *
 * 分词口径（`tokenize`，索引与查询共用同一口径保证可召回）：
 *  - 英文/数字：整段作一个 token（小写）；
 *  - 中文：连续中文字段按**单字**切 unigram（不引分词库，够用；量大再升级）。
 *
 * BM25 公式：`score = Σ idf(t)·tf·(k1+1) / (tf + k1·(1-b + b·dl/avgdl))`，
 * `idf = ln(1 + (N − df + 0.5)/(df + 0.5))`。
 */

/** 文档原始统计（BM25 打分需要）。 */
export interface Bm25DocStats {
    /** 词项计数（含重复） */
    length: number
    /** 词项 → 词频 */
    tf: Map<string, number>
    /** 溯源 */
    sourcePath: string
    headingPath?: string
}

/** 一份可序列化的 BM25 索引快照（落盘用，重建内存结构）。 */
export interface Bm25IndexSnapshot {
    /** docId → 文档统计（tf 以数组形式序列化；text 供关键词命中回显） */
    docs: Record<string, { length: number; sourcePath: string; headingPath?: string; text?: string; tf: [string, number][] }>
    /** term → docId → tf */
    postings: Record<string, Record<string, number>>
    /** sourcePath → docId 集合（remove 按源删） */
    sourceMap: Record<string, string[]>
}

/** 分词（索引与查询共用同一口径）。 */
export function tokenize(text: string): string[] {
    const tokens: string[] = []
    const segments = (text || '').toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]+/g)
    for (const seg of segments ?? []) {
        if (/^[a-z0-9]+$/.test(seg)) {
            tokens.push(seg)
        } else {
            for (const ch of seg) tokens.push(ch) // 中文单字 unigram
        }
    }
    return tokens
}

/** BM25 参数（k1、b 取经典默认）。 */
export const BM25_K1 = 1.2
export const BM25_B = 0.75

/**
 * 计算查询词项在给定文档的 BM25 得分。
 * @param N 文档总数（idf 依据）
 * @param avgDocLength 平均文档长度
 * @param df 词项文档频率（含该词项的文档数）
 */
export function bm25Score(
    tf: number,
    docLength: number,
    N: number,
    avgDocLength: number,
    df: number,
): number {
    if (N <= 0 || df <= 0) return 0
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
    const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / avgDocLength))
    return idf * ((tf * (BM25_K1 + 1)) / denom)
}
