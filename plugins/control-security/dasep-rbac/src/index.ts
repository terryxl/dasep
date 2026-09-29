import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { buildRbacService } from './authorization.ts'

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

export { refreshAuthorizations } from './authorization.ts'

export function apply(ctx: DasepContext, config: RbacConfig = {}) {
  ctx.logger.info('[dasep-rbac] 已加载')

  onStart(ctx, () => {
    // 装配授权判定服务到 ctx.dasepRbac（skill-guard 等消费）。
    // 拉取本身由桌面版在登录 / 打开系统时调 refreshAuthorizations（见 CHECKLIST）。
    if (!ctx.dasepRbac) ctx.dasepRbac = buildRbacService(ctx)
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
    ctx.dasepRbac = undefined
  })
}
