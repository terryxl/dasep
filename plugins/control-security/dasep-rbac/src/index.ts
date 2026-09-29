import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-rbac'

/** cordis.yml 中声明的全部配置项 */
export interface RbacConfig {
  /** 未命中任何规则时的默认结论（建议 deny）（默认 false） */
  default_allow?: boolean
  /** 高危资产新建授权默认拒绝（默认 true） */
  high_risk_default_deny?: boolean
  /** 角色作为正交标签时是否取并集（默认 true） */
  enable_role_union?: boolean
  /** 临时授权到期前预警提前量（默认 24） */
  temporary_grant_warn_hours?: number
}

export function apply(ctx: DasepContext, config: RbacConfig = {}) {
  ctx.logger.info('[dasep-rbac] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 8 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
