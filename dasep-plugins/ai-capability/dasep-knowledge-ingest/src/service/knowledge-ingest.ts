/**
 * 知识库入库服务（dasep-knowledge-ingest 核心）
 *
 * 实现 {@link DasepKnowledgeIngest}：
 *  - `ingest(doc, {scope})`：对 doc.chunks 逐个 embedding 向量化 → 写入目标向量库
 *    （personal→本地 `local`、tenant→云端 `cloud`）；本地关键词段（仅 personal）写
 *    `ctx.dasepKnowledgeIndex`（BM25 + source→chunkIds 溯源映射）。
 *  - `remove(sourcePath, {scope})`：personal 按本地 source→ids 映射删向量 + 清 BM25；
 *    tenant 云端删除需 SaaS 删除接口（按 sourcePath），本地记日志显式降级。
 *  - `flush()`：批量落盘 knowledge-index（doc-pipeline 每轮扫描后调）。
 *
 * 目标向量库 `active=false`（无 embedding 源 / 未开通）时**显式降级**：跳过入库并记日志，
 * 不静默、不抛错（不阻断 doc-pipeline 扫描）。
 */

import { createHash } from 'node:crypto'
import type { DasepContext, DasepKnowledgeIngest, VectorRecord } from 'dasep-common'
import { resolveEmbeddingClient } from 'dasep-common'

/** chunk 稳定 id（向量记录 id 与 BM25 docId 共用；覆盖式 upsert 的锚点）。 */
export function chunkIdFor(sourcePath: string, index: number): string {
    return createHash('sha1').update(`${sourcePath}\u0000${index}`).digest('hex').slice(0, 16)
}

/** headingPath 标题层级数组 → 溯源字符串。 */
function headingPathText(path: readonly string[]): string {
    return path.length ? path.join(' / ') : ''
}

/** 装配知识库入库服务（挂到 ctx.dasepKnowledgeIngest）。 */
export function createKnowledgeIngest(ctx: DasepContext): DasepKnowledgeIngest {
    return {
        async ingest(doc, opts) {
            const scope = opts?.scope ?? 'personal'
            const target = scope === 'personal' ? ctx.dasepVectors?.local : ctx.dasepVectors?.cloud
            if (!target || !target.capabilities.active) {
                ctx.dasepLogger?.warn(
                    `${scope} 知识库不可用（无 embedding 源或未开通），跳过入库：${doc.sourcePath}`,
                )
                return
            }
            const emb = await resolveEmbeddingClient(ctx)
            if (!emb) {
                ctx.dasepLogger?.warn(`无可用 embedding 源，跳过向量化：${doc.sourcePath}`)
                return
            }

            const records: VectorRecord[] = []
            for (let i = 0; i < doc.chunks.length; i++) {
                const chunk = doc.chunks[i]
                const [vec] = await emb.embed([chunk.text])
                records.push({
                    id: chunkIdFor(doc.sourcePath, i),
                    vector: vec,
                    text: chunk.text,
                    metadata: {
                        sourcePath: doc.sourcePath,
                        headingPath: headingPathText(chunk.headingPath),
                        type: doc.type,
                        title: doc.title,
                    },
                })
            }
            const res = await target.upsert(records)
            if (res.failed.length) {
                ctx.dasepLogger?.warn(`${res.failed.length} 条入库被拒（${scope}）：${doc.sourcePath}`)
            }

            // 本地关键词段（仅 personal：本地向量库无 keywordRecall，靠 BM25 补）
            if (scope === 'personal' && ctx.dasepKnowledgeIndex) {
                for (let i = 0; i < doc.chunks.length; i++) {
                    await ctx.dasepKnowledgeIndex.indexChunk({
                        sourcePath: doc.sourcePath,
                        chunkId: chunkIdFor(doc.sourcePath, i),
                        text: doc.chunks[i].text,
                        headingPath: headingPathText(doc.chunks[i].headingPath),
                    })
                }
            }

            ctx.dasepLogger?.info(`${scope} 入库 ${doc.chunks.length} 切片：${doc.sourcePath}`)
        },

        async remove(sourcePath, opts) {
            const scope = opts?.scope ?? 'personal'
            if (scope === 'personal') {
                const local = ctx.dasepVectors?.local
                if (ctx.dasepKnowledgeIndex) {
                    const ids = await ctx.dasepKnowledgeIndex.idsBySource(sourcePath)
                    if (ids.length && local?.capabilities.active) await local.delete(ids)
                    await ctx.dasepKnowledgeIndex.removeSource(sourcePath)
                }
                ctx.dasepLogger?.info(`personal 移除：${sourcePath}`)
            } else {
                // tenant 云端删除：本地无 source→ids 映射，需 SaaS 删除接口（按 sourcePath）；本地显式降级
                ctx.dasepLogger?.warn(
                    `tenant 云端知识库删除需 SaaS 删除接口（按 sourcePath），本地暂不处理：${sourcePath}`,
                )
            }
        },

        async flush() {
            const idx = ctx.dasepKnowledgeIndex as unknown as { flush?: () => Promise<void> } | undefined
            if (idx?.flush) await idx.flush()
        },
    }
}
