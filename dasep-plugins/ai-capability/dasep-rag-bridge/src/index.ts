/**
 * dasep-rag-bridge —— RAG 检索桥。
 *
 * 装配 `ctx.dasepRag`（上层 skill / agent 的 RAG 调用入口）：语义 ⊕ 关键词 → 融合 →
 * 可选 rerank → 溯源回显。链路见 `rag.ts` 与 docs/dasep/rag-ingest.zh.md §11。
 */

import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { createRag } from './rag.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-rag-bridge'

/** RAG 检索桥开关（默认装配）。 */
export interface RagBridgeConfig {
    enabled?: boolean
}

export function apply(ctx: DasepContext, config: RagBridgeConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    onStart(ctx, () => {
        if (config.enabled === false) {
            ctx.dasepLogger?.warn('rag-bridge 已禁用（enabled=false），不装配检索服务')
            return
        }
        ctx.dasepRag ??= createRag(ctx)
        ctx.dasepLogger?.info('RAG 检索服务已装配')
    })

    onStop(ctx, () => {
        // 无独立资源需释放，context 销毁即清理（C-6 / R1）
    })
}
