import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-knowledge-ingest'

/** cordis.yml 中声明的全部配置项 */
export interface KnowledgeIngestConfig {
  /** 定时兜底扫描周期（默认 60） */
  scan_interval_minutes?: number
  /** 空闲时是否触发扫描（默认 true） */
  trigger_on_idle?: boolean
  /** 单文件大小上限（默认 50） */
  max_file_size_mb?: number
  /** 扩展名白名单（默认 ["pdf","docx","xlsx","pptx","png","jpg","md","html","txt"]） */
  allowed_extensions?: unknown[]
  /** 软删除保留天数（默认 7） */
  soft_delete_days?: number
  /** 配额预警比例（默认 0.8） */
  quota_warning_ratio?: number
}

export function apply(ctx: DasepContext, config: KnowledgeIngestConfig = {}) {
  ctx.logger.info('[dasep-knowledge-ingest] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 18 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
