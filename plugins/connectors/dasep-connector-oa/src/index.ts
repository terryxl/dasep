import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-oa'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorOaConfig {
  /** OA 厂商适配列表（默认 ["weaver","landray"]） */
  vendors?: unknown[]
  /** 是否同步组织架构并注册 OrgSourceProvider（默认 true） */
  enable_org_sync?: boolean
  /** 是否启用 IM 通道（默认 true） */
  enable_im_channel?: boolean
  /** 是否接收 IM 卡片交互回调（默认 true） */
  enable_card_callback?: boolean
  /** 是否向 dasep-approval 注册式注册 IM 审核回答器（默认 true） */
  register_approval_answerer?: boolean
}

export function apply(ctx: DasepContext, config: ConnectorOaConfig = {}) {
  ctx.logger.info('[dasep-connector-oa] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 30 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
