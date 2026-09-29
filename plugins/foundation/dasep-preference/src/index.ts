import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-preference'

/** cordis.yml 中声明的全部配置项 */
export interface PreferenceConfig {
  /** 是否启用「记住」记忆能力（默认 true） */
  enable_memory?: boolean
  /** 默认作用域 user / session / global（默认 user） */
  default_scope?: string
  /** 记住新事实是否必须用户确认（建议常开）（默认 true） */
  require_confirm?: boolean
  /** 单次注入最大条目数，避免上下文膨胀（默认 50） */
  recall_max_items?: number
  /** 拒绝记忆的敏感关键词（密码 / 密钥 / 身份证等）（默认 []） */
  sensitive_patterns?: unknown[]
}

export function apply(ctx: DasepContext, config: PreferenceConfig = {}) {
  ctx.logger.info('[dasep-preference] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 2 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
