import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-store-sql'

/** cordis.yml 中声明的全部配置项 */
export interface StoreSqlConfig {
  /** 数据库文件名（位于 db/ 目录）（默认 dasep.db） */
  db_file_name?: string
  /** 日志模式（默认 WAL） */
  wal_mode?: string
  /** 锁等待超时（默认 5000） */
  busy_timeout_ms?: number
  /** 迁移是否加锁（避免并发启动冲突）（默认 true） */
  migration_lock?: boolean
  /** 启动时是否备份（默认 false） */
  backup_on_start?: boolean
  /** 启动时校验所有业务表已声明 A/B/C/D 类别与权威源（DB-1）（默认 true） */
  enable_table_registry_check?: boolean
}

export function apply(ctx: DasepContext, config: StoreSqlConfig = {}) {
  ctx.logger.info('[dasep-store-sql] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 36 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
