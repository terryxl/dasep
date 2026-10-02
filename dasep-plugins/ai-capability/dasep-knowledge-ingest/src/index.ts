/**
 * dasep-knowledge-ingest —— 知识库入库服务（装配入口）。
 *
 * 本文件只保留三件事：插件 id（`name`）、配置形态（`KnowledgeIngestConfig`，契约在
 * `sections/config.ts`）、装配入口（`apply`）。入库服务装配逻辑全部在
 * `sections/service.ts`（`installKnowledgeIngest`）。
 */

import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installKnowledgeIngest } from './sections/service.ts'
import type { KnowledgeIngestConfig } from './sections/config.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-knowledge-ingest'

/** 重新导出契约类型（cordis / 外部消费方保持兼容）。 */
export type { KnowledgeIngestConfig } from './sections/config.ts'

/**
 * 装配入口：只做 name / config / apply 骨架（§3.1.1），业务逻辑全部在 `sections/`。
 * - `sections/config.ts`：KnowledgeIngestConfig 契约。
 * - `sections/service.ts`：入库服务装配（`ctx.dasepKnowledgeIngest`）。
 */
export function apply(ctx: DasepContext, config: KnowledgeIngestConfig = {}) {
    ctx.dasepLogger?.info('已加载')

    onStart(ctx, () => {
        installKnowledgeIngest(ctx, config)
    })

    onStop(ctx, () => {
        // 无独立资源需释放（embedding 客户端为无状态 HTTP），context 销毁即清理（C-6 / R1）
    })
}
