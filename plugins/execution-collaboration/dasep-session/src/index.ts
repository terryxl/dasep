import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-session'

/** cordis.yml 中声明的全部配置项 */
export interface SessionConfig {
  /** 上下文窗口上限（默认 32000） */
  max_context_tokens?: number
  /** 超窗时是否自动压缩（默认 true） */
  enable_context_compact?: boolean
  /** 单用户最大并发会话（默认 3） */
  max_concurrent_sessions?: number
  /** 三层前置校验（不可关闭）（默认 true） */
  enable_three_layer_precheck?: boolean
  /** 是否挂载本机用户记忆（默认 true） */
  enable_memory_mount?: boolean
  /** 本地会话保留天数（默认 30） */
  session_retention_days?: number
}

export function apply(ctx: DasepContext, config: SessionConfig = {}) {
  ctx.logger.info('[dasep-session] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 21 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
