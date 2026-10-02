/**
 * dasep-rag-bridge —— RAG 检索桥（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`RagBridgeConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。检索服务装配逻辑全部在
 * `sections/service.ts`（`installRagBridge`）。
 */

import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installRagBridge } from './sections/service.ts'
import type { RagBridgeConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-rag-bridge'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { RagBridgeConfig } from './sections/config.ts'

/**
 * 装配入口：只做 name / config / apply 骨架（§3.1.1），业务逻辑全部在 `sections/`。
 * - `sections/config.ts`：RagBridgeConfig 契约。
 * - `sections/service.ts`：检索服务装配（`ctx.dasepRag`）。
 */
export function apply(ctx: DasepContext, config: RagBridgeConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    onStart(ctx, () => {
        installRagBridge(ctx, config)
    })

    onStop(ctx, () => {
        // 无独立资源需释放，context 销毁即清理（C-6 / R1）
    })
}
