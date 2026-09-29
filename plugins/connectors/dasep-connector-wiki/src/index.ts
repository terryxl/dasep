import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-wiki'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorWikiConfig {
  /** 适配的平台列表（默认 ["yuque","feishu","dingtalk","confluence"]） */
  platforms?: unknown[]
  /** 源站权限 ∩ DASEP 权限（默认 true） */
  enable_intersection_permission?: boolean
  /** 增量同步周期（默认 120） */
  sync_interval_minutes?: number
  /** 单空间文档数量上限（默认 5000） */
  max_docs_per_space?: number
}

export function apply(ctx: DasepContext, config: ConnectorWikiConfig = {}) {
  ctx.logger.info('[dasep-connector-wiki] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 32 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
