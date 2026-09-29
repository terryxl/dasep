import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-model-router'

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

export function apply(ctx: DasepContext, config: ModelRouterConfig = {}) {
  ctx.logger.info('[dasep-model-router] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 16 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
