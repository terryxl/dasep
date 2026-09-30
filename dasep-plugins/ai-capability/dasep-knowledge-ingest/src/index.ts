/**
 * dasep-knowledge-ingest —— 知识库入库服务。
 *
 * 装配 `ctx.dasepKnowledgeIngest`（doc-pipeline 切片产出后调用）：
 *  embedding（external / registry 企业 embedding）→ 向量写入 local/cloud（按 scope）→
 *  本地 BM25 关键词段 + 溯源映射（personal）。
 * 详见 `knowledge-ingest.ts` 与 docs/dasep/RAG-INGEST.zh.md §11。
 */

import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { createKnowledgeIngest } from './knowledge-ingest.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-knowledge-ingest'

/** 入库服务开关（默认装配）。 */
export interface KnowledgeIngestConfig {
    enabled?: boolean
}

export function apply(ctx: DasepContext, config: KnowledgeIngestConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    onStart(ctx, () => {
        if (config.enabled === false) {
            ctx.dasepLogger?.warn('knowledge-ingest 已禁用（enabled=false），不装配入库服务')
            return
        }
        ctx.dasepKnowledgeIngest ??= createKnowledgeIngest(ctx)
        ctx.dasepLogger?.info('知识库入库服务已装配')
    })

    onStop(ctx, () => {
        // 无独立资源需释放（embedding 客户端为无状态 HTTP），context 销毁即清理（C-6 / R1）
    })
}
