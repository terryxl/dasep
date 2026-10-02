/** dasep-model-router 通用契约：配置项（§3.1.1：契约独立于装配入口）。 */

/** cordis.yml 中声明的全部配置项 */
export interface ModelRouterConfig {
  /** personal=个人 Key 优先；managed=管理员统一 Key 优先（默认 personal） */
  preferred_key_source?: string
  /** 是否允许用户随时切换 Key 来源（默认 true） */
  allow_switch_source?: boolean
  /** 默认 LLM 模型（默认 空） */
  default_llm_model?: string
  /** 是否做密钥连通性探测（默认 true） */
  enable_key_health_check?: boolean
  /** 密钥健康检查周期（默认 3600000） */
  key_check_interval_ms?: number
  /** 调用前是否预检 Token 配额（默认 true） */
  quota_precheck?: boolean
}
