import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-control-plane'

/** cordis.yml 中声明的全部配置项 */
export interface ControlPlaneConfig {
  /** local=本地权威实现；remote=由 dasep-remote-client 接入远程管控面（默认 local） */
  mode?: string
  /** 远程模式下的管控面地址（mode=remote 生效）（默认 空） */
  endpoint?: string
  /** 断网可用时长预算：缓存过期后仍可离线工作的时间（默认 72） */
  offline_grace_hours?: number
  /** 策略缓存有效期（默认 60） */
  policy_ttl_minutes?: number
  /** 是否接受 OrgSourceProvider 注册式数据源（如 dasep-connector-oa）（默认 true） */
  enable_org_source_provider?: boolean
}

export function apply(ctx: DasepContext, config: ControlPlaneConfig = {}) {
  ctx.logger.info('[dasep-control-plane] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 4 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
