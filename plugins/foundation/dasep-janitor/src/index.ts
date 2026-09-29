import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-janitor'

/** cordis.yml 中声明的全部配置项 */
export interface JanitorConfig {
  /** cache 目录水位上限（默认 2048） */
  cache_limit_mb?: number
  /** temp 目录水位上限（默认 512） */
  temp_limit_mb?: number
  /** logs 目录水位上限（默认 256） */
  logs_limit_mb?: number
  /** 日志保留天数（默认 30） */
  log_retention_days?: number
  /** 巡检与清理周期（默认 60） */
  cleanup_interval_minutes?: number
  /** 启动时是否执行 VACUUM（默认 false） */
  vacuum_on_start?: boolean
  /** 是否允许一键清空 A 类缓存并重建（DB-3）（默认 true） */
  enable_cache_rebuild?: boolean
}

export function apply(ctx: DasepContext, config: JanitorConfig = {}) {
  ctx.logger.info('[dasep-janitor] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 3 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
