/**
 * 知识库入库服务装配（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * 装配 `ctx.dasepKnowledgeIngest`（doc-pipeline 切片产出后调用）：
 *  embedding（external / registry 企业 embedding）→ 向量写入 local/cloud（按 scope）→
 *  本地 BM25 关键词段 + 溯源映射（personal）。
 * 详见 `knowledge-ingest.ts` 与 docs/dasep/rag-ingest.zh.md §11。
 */
import type { DasepContext } from '@dasep-ai/common'
import { createKnowledgeIngest } from '../service/knowledge-ingest.ts'
import type { KnowledgeIngestConfig } from './config.ts'

/**
 * 装配入库服务到 `ctx.dasepKnowledgeIngest`。
 *
 * `enabled=false` → 告警并跳过装配；已装配则幂等跳过（`??=`）。
 */
export function installKnowledgeIngest(ctx: DasepContext, config: KnowledgeIngestConfig): void {
    if (config.enabled === false) {
        ctx.dasepLogger?.warn('knowledge-ingest 已禁用（enabled=false），不装配入库服务')
        return
    }
    ctx.dasepKnowledgeIngest ??= createKnowledgeIngest(ctx)
    ctx.dasepLogger?.info('知识库入库服务已装配')
}
