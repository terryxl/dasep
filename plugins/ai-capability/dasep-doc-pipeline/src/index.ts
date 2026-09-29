import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-doc-pipeline'

/** cordis.yml 中声明的全部配置项 */
export interface DocPipelineConfig {
  /** 切片目标长度（token 级）（默认 800） */
  chunk_size?: number
  /** 切片重叠长度（默认 120） */
  chunk_overlap?: number
  /** 是否启用本地 OCR（默认 true） */
  enable_ocr?: boolean
  /** 是否与向量同源产出全文 / BM25 索引（默认 true） */
  enable_bm25_index?: boolean
  /** 解析中间产物保留时长（默认 6） */
  temp_retention_hours?: number
  /** 是否把提取类子能力暴露为 Agent 工具（默认 true） */
  enable_extract_tool?: boolean
}

export function apply(ctx: DasepContext, config: DocPipelineConfig = {}) {
  ctx.logger.info('[dasep-doc-pipeline] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 17 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
