import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-manager'

/** cordis.yml 中声明的全部配置项 */
export interface ManagerConfig {
  /** 遥测总开关；真正的执行点在 dasep-telemetry（默认 true） */
  enable_telemetry?: boolean
  /** 是否从管控面拉取三类模型配置并广播（默认 true） */
  enable_model_config_push?: boolean
  /** 模型配置拉取周期（默认 300000） */
  model_config_pull_interval_ms?: number
  /** 是否承接内核事件并广播为 dasep 钩子事件（默认 true） */
  enable_hook_router?: boolean
  /** 全局覆写开关集合（护栏、限额、上报等）（默认 {}） */
  feature_flags?: Record<string, unknown>
}

export function apply(ctx: DasepContext, config: ManagerConfig = {}) {
  ctx.logger.info('[dasep-manager] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 1 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
