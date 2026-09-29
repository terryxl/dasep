import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-store-vector'

/** cordis.yml 中声明的全部配置项 */
export interface StoreVectorConfig {
  /** local=本机；platform=平台托管；byo=客户自有（1.6 三态）（默认 local） */
  mode?: string
  /** byo 模式下的客户向量库端点，必须在 dasep-guardrail 出网白名单内（默认 空） */
  endpoint?: string
  /** 距离度量（默认 cosine） */
  distance_metric?: string
  /** 索引类型（默认 hnsw） */
  index_type?: string
  /** 本地副本双写（副本非权威源）（默认 true） */
  local_replica?: boolean
  /** 本地副本淘汰策略（默认 lru） */
  eviction?: string
  /** 配额预警比例（默认 0.8） */
  quota_warning_ratio?: number
  /** 换 Embedding 模型时拒绝混写，提示重建（默认 true） */
  dim_lock?: boolean
}

export function apply(ctx: DasepContext, config: StoreVectorConfig = {}) {
  ctx.logger.info('[dasep-store-vector] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 37 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
