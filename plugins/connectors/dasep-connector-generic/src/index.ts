import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-generic'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorGenericConfig {
  /** 动态建实例是否对普通用户开放（默认仅管理员）（默认 false） */
  allow_user_create?: boolean
  /** 实例默认 QPS 覆盖值（默认 2） */
  rate_limit_per_instance?: number
  /** 是否允许实例独立进程隔离（默认 false） */
  enable_isolation?: boolean
  /** 是否支持样例请求回放（默认 true） */
  sample_replay?: boolean
}

export function apply(ctx: DasepContext, config: ConnectorGenericConfig = {}) {
  ctx.logger.info('[dasep-connector-generic] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 27 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
