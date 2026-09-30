/**
 * RAG 召回链（dasep-rag-bridge 核心）
 *
 * 实现 {@link DasepRag}：`query(q)` 走「语义 ⊕ 关键词 → 融合 → 可选 rerank → 溯源回显」。
 *
 *  - **语义召回**：query 经 embedding 向量化 → `ctx.dasepVectors.query`（本地+云端合并，可按
 *    `targets` 限定只查某侧；高保密只查 local）。
 *  - **关键词召回**：本地 BM25 索引（`ctx.dasepKnowledgeIndex`，仅 personal 侧；云端关键词
 *    交给云端）。本地向量库无 keywordRecall，靠它补关键词段。
 *  - **融合**：RRF（Reciprocal Rank Fusion）——对语义/关键词两路按 rank 计分相加，同源去重。
 *  - **可选 rerank**：解析 rerank 源（本机 `rerank.external` 优先 → registry 企业 rerank），
 *    有则按 relevance score 重排；无源合法降级、调用失败回落融合结果并记日志（不静默）。
 *
 * 任一环节不可用（无 embedding 源 / 无向量面 / 无 BM25 索引）→ 显式降级该段，不静默、不抛错。
 */

import type { DasepContext, DasepRag, DasepRagHit, DasepRagQuery } from 'dasep-common'
import { resolveEmbeddingClient, resolveRerankClient } from 'dasep-common'

/** RRF 常数（经典 60）。 */
const RRF_K = 60

/** 装配 RAG 检索服务（挂到 ctx.dasepRag）。 */
export function createRag(ctx: DasepContext): DasepRag {
    return {
        async query(q: DasepRagQuery): Promise<DasepRagHit[]> {
            const topK = q.topK ?? 8
            const semantic: DasepRagHit[] = []
            const keyword: DasepRagHit[] = []

            // 1) 语义召回（本地+云端合并）
            const emb = await resolveEmbeddingClient(ctx)
            if (ctx.dasepVectors && emb) {
                try {
                    const [vec] = await emb.embed([q.query])
                    const sem = await ctx.dasepVectors.query({ vector: vec, limit: topK }, { targets: q.targets })
                    for (const h of sem) {
                        semantic.push({
                            sourcePath: String(h.metadata?.sourcePath ?? ''),
                            headingPath: h.metadata?.headingPath ? String(h.metadata.headingPath) : undefined,
                            text: h.text ?? '',
                            score: h.score,
                            source: h.source ?? 'local',
                        })
                    }
                } catch (err) {
                    ctx.dasepLogger?.warn(`语义召回失败：${(err as Error)?.message ?? String(err)}`)
                }
            } else {
                ctx.dasepLogger?.warn('无 embedding 源或向量面，语义召回段跳过')
            }

            // 2) 关键词召回（本地 BM25，仅 personal 侧）
            if (q.includeKeywords !== false && ctx.dasepKnowledgeIndex) {
                try {
                    const kw = await ctx.dasepKnowledgeIndex.searchKeywords(q.query, topK)
                    for (const k of kw) {
                        keyword.push({
                            sourcePath: k.sourcePath,
                            headingPath: k.headingPath,
                            text: k.text ?? '',
                            score: 0,
                            source: 'keyword',
                        })
                    }
                } catch (err) {
                    ctx.dasepLogger?.warn(`关键词召回失败：${(err as Error)?.message ?? String(err)}`)
                }
            }

            // 3) 融合（RRF）+ 可选 rerank
            let fused = fuse(semantic, keyword, topK)
            if (q.rerank !== false) fused = await maybeRerank(ctx, q.query, fused)
            return fused.slice(0, topK)
        },
    }
}

/**
 * RRF 融合：对语义 / 关键词两路按各自 rank 计 `1/(K+rank)` 相加；同源（sourcePath+headingPath+text）
 * 去重（关键词与语义命中同一 chunk 时 RRF 加分，语义优先保留 source 标注）。
 */
function fuse(semantic: DasepRagHit[], keyword: DasepRagHit[], topK: number): DasepRagHit[] {
    const acc = new Map<string, { hit: DasepRagHit; rr: number }>()
    const key = (h: DasepRagHit): string => `${h.sourcePath}#${h.headingPath ?? ''}#${h.text}`
    for (const list of [semantic, keyword]) {
        list.sort((a, b) => b.score - a.score)
        list.forEach((h, i) => {
            const k = key(h)
            const cur = acc.get(k)
            const add = 1 / (RRF_K + i + 1)
            if (cur) cur.rr += add
            else acc.set(k, { hit: h, rr: add })
        })
    }
    // rr 归一近似 0–1：两路满分约 2/(K+1)，除以 2 得 0–1 量纲
    return [...acc.values()]
        .sort((a, b) => b.rr - a.rr)
        .slice(0, topK)
        .map(({ hit, rr }) => ({ ...hit, score: rr / 2 }))
}

/**
 * 可选 rerank。解析可用 rerank 客户端（本机 `rerank.external` 优先 → registry 企业 rerank）：
 * 有则按 relevance score 重排（覆盖 RRF 分数）；无 → 合法缺省直接返回；调用失败 → 回落融合
 * 结果并记 warn（精排失败不该让整次检索崩）。
 */
async function maybeRerank(ctx: DasepContext, query: string, hits: DasepRagHit[]): Promise<DasepRagHit[]> {
    const rerank = await resolveRerankClient(ctx)
    if (!rerank) return hits // 无 rerank 源：合法缺省（不配 rerank 即降级，不静默假装做了）
    if (hits.length < 2) return hits // 单条无需精排
    try {
        const scores = await rerank.rerank(
            query,
            hits.map((h) => h.text),
            hits.length,
        )
        return hits
            .map((h, i) => ({ ...h, score: scores[i] ?? 0 }))
            .sort((a, b) => b.score - a.score)
    } catch (err) {
        ctx.dasepLogger?.warn(`rerank 失败，回落融合结果：${(err as Error)?.message ?? String(err)}`)
        return hits
    }
}
