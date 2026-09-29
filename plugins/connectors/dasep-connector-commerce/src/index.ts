import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-commerce'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorCommerceConfig {
  /** 已接入店铺列表（默认 []） */
  shops?: unknown[]
  /** 是否接收平台 Webhook 回调（默认 true） */
  enable_webhook?: boolean
  /** 轮询增量拉取周期（默认 15） */
  poll_interval_minutes?: number
  /** 订单 / 客户数据导出默认需审核（默认 true） */
  export_requires_approval?: boolean
  /** 是否启用人工一键接管（默认 true） */
  enable_takeover?: boolean
}

export function apply(ctx: DasepContext, config: ConnectorCommerceConfig = {}) {
  ctx.logger.info('[dasep-connector-commerce] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 29 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
