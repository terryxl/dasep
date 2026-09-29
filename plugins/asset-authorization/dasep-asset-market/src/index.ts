import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-asset-market'

/** cordis.yml 中声明的全部配置项 */
export interface AssetMarketConfig {
  /** 市场服务地址（默认 空） */
  endpoint?: string
  /** 是否允许第三方服务商资产（高安全租户建议关闭）（默认 false） */
  allow_third_party?: boolean
  /** 是否允许开源社区资产（须展示免责声明）（默认 true） */
  allow_community_open_source?: boolean
  /** 订阅的行业标签（默认 []） */
  industries?: unknown[]
  /** 是否自动检查已领用资产的版本更新（默认 true） */
  auto_check_upgrade?: boolean
}

export function apply(ctx: DasepContext, config: AssetMarketConfig = {}) {
  ctx.logger.info('[dasep-asset-market] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 12 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
