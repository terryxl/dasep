/** dasep-manager 通用契约：配置项（§3.1.1：契约独立于装配入口）。 */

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
