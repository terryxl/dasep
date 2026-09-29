import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-channel'

/** cordis.yml 中声明的全部配置项 */
export interface ChannelConfig {
  /** 启用的渠道适配器 id 列表（默认 []） */
  enabled_channels?: unknown[]
  /** 单渠道 QPS 上限（默认 5） */
  per_channel_qps?: number
  /** 消息去重窗口（默认 300） */
  dedupe_window_seconds?: number
  /** 附件是否落地到解析管线（默认 true） */
  enable_attachment_landing?: boolean
  /** 入站处理超时（默认 10000） */
  inbound_timeout_ms?: number
}

export function apply(ctx: DasepContext, config: ChannelConfig = {}) {
  ctx.logger.info('[dasep-channel] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 22 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
