import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'
import { installNotifyInbound } from './sections/ws-inbound.ts'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-notify'

/** cordis.yml 中声明的全部配置项 */
export interface NotifyConfig {
  /** 是否启用邮件通道（默认 false） */
  enable_email_channel?: boolean
  /** 是否启用 IM 通道（默认 false） */
  enable_im_channel?: boolean
  /** 00:免打扰开始时间（默认 22） */
  dnd_start?: string
  /** 00:免打扰结束时间（默认 08） */
  dnd_end?: string
  /** 发送失败重试次数（默认 3） */
  max_retry?: number
  /** 重试退避基数（默认 5000） */
  retry_backoff_ms?: number
  /** 触达失败绝不阻塞主流程（默认 true） */
  fail_open?: boolean
}

export function apply(ctx: DasepContext, config: NotifyConfig = {}) {
  ctx.dasepLogger?.info('已加载')

  onStart(ctx, () => {
    // 通知域下行消息接收（平台通知 + 未知兜底，占位见 sections/ws-inbound.ts）。
    installNotifyInbound(ctx)
    // 按 plugin.zh.md §4 第 24 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
