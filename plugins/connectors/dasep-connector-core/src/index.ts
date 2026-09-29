import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-core'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorCoreConfig {
  /** 单次请求超时（默认 30000） */
  request_timeout_ms?: number
  /** 重试次数（默认 2） */
  max_retry?: number
  /** 退避上限（默认 30000） */
  max_backoff_ms?: number
  /** 单实例默认 QPS（默认 5） */
  per_instance_qps?: number
  /** 单实例并发上限（默认 8） */
  max_concurrency?: number
  /** 失败率熔断阈值（默认 0.5） */
  breaker_failure_ratio?: number
  /** 熔断冷却时长（默认 30000） */
  breaker_cooldown_ms?: number
  /** action → Agent 工具桥接，关闭即等于没有连接器（默认 true） */
  enable_tool_bridge?: boolean
  /** 未声明审核动作时的建议动作（默认 approve） */
  audit_action_default?: string
}

export function apply(ctx: DasepContext, config: ConnectorCoreConfig = {}) {
  ctx.logger.info('[dasep-connector-core] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 26 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
