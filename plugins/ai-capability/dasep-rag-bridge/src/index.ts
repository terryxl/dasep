import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-rag-bridge'

/** cordis.yml 中声明的全部配置项 */
export interface RagBridgeConfig {
  /** 默认 Top-K（默认 8） */
  top_k?: number
  /** Rerank 精排条数（默认 5） */
  rerank_top_n?: number
  /** 是否启用 Rerank（默认 true） */
  enable_rerank?: boolean
  /** 单用户 QPS 上限（默认 5） */
  per_user_qps?: number
  /** 排队超时，超时转降级（默认 2000） */
  queue_timeout_ms?: number
  /** 严格执行 L0→L3 降级链并上报 dasep/rag/degraded（默认 true） */
  enable_degradation_chain?: boolean
  /** 检索前权限前置过滤（不可关闭）（默认 true） */
  enforce_permission_filter?: boolean
}

export function apply(ctx: DasepContext, config: RagBridgeConfig = {}) {
  ctx.logger.info('[dasep-rag-bridge] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 19 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
