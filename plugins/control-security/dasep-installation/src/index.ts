import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-installation'

/** cordis.yml 中声明的全部配置项 */
export interface InstallationConfig {
  /** 实例显示名（默认 DASEP 本机实例） */
  instance_name?: string
  /** 是否定期上报心跳（默认 true） */
  enable_heartbeat?: boolean
  /** 心跳周期（默认 60000） */
  heartbeat_interval_ms?: number
  /** 断线重连最大退避（默认 300000） */
  max_backoff_ms?: number
  /** 单机可创建的 Profile 数量上限（默认 5） */
  max_profiles?: number
  /** 本机首启动角色 admin / user / guest（属用户维度，非第四层）（默认 admin） */
  local_role?: string
}

export function apply(ctx: DasepContext, config: InstallationConfig = {}) {
  ctx.logger.info('[dasep-installation] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 5 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
