import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-entitlement'

/** cordis.yml 中声明的全部配置项 */
export interface EntitlementConfig {
  /** local=单机（配额无限）；其余为订阅等级（默认 local） */
  tier?: string
  /** 超配额时先降级再拒绝（默认 true） */
  degrade_before_reject?: boolean
  /** Token 配额预警比例（默认 0.8） */
  token_warning_ratio?: number
  /** 是否执行并发会话配额（默认 true） */
  enforce_concurrency?: boolean
}

export function apply(ctx: DasepContext, config: EntitlementConfig = {}) {
  ctx.logger.info('[dasep-entitlement] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 10 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
