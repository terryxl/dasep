import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-asset-hub'

/** cordis.yml 中声明的全部配置项 */
export interface AssetHubConfig {
  /** 未显式绑定时按语义在可见知识库中自动选库（默认 true） */
  auto_route_knowledge_base?: boolean
  /** 是否允许 visibility=private 的企业私有资产（默认 true） */
  enable_private_assets?: boolean
  /** 单个角色包内资产数量上限（默认 50） */
  max_assets_per_pack?: number
  /** 是否支持本地资产目录导入导出（默认 true） */
  enable_export_bundle?: boolean
}

export function apply(ctx: DasepContext, config: AssetHubConfig = {}) {
  ctx.logger.info('[dasep-asset-hub] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 11 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
