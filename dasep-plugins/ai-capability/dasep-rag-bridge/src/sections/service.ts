/**
 * RAG 检索桥装配（业务逻辑，与装配入口 index 分离，见 §3.1.1）。
 *
 * 装配 `ctx.dasepRag`（上层 skill / agent 的 RAG 调用入口）：语义 ⊕ 关键词 → 融合 →
 * 可选 rerank → 溯源回显。链路见 `rag.ts` 与 docs/dasep/rag-ingest.zh.md §11。
 */
import type { DasepContext } from '@dasep-ai/common'
import { createRag } from '../service/rag.ts'
import type { RagBridgeConfig } from './config.ts'

/**
 * 装配 RAG 检索服务到 `ctx.dasepRag`。
 *
 * `enabled=false` → 告警并跳过装配；已装配则幂等跳过（`??=`）。
 */
export function installRagBridge(ctx: DasepContext, config: RagBridgeConfig): void {
    if (config.enabled === false) {
        ctx.dasepLogger?.warn('rag-bridge 已禁用（enabled=false），不装配检索服务')
        return
    }
    ctx.dasepRag ??= createRag(ctx)
    ctx.dasepLogger?.info('RAG 检索服务已装配')
}
