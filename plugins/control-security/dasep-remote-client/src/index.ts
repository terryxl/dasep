import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-remote-client'

/** cordis.yml 中声明的全部配置项 */
export interface RemoteClientConfig {
  /** 官方 SaaS 或客户自研管控面地址（默认 空） */
  endpoint?: string
  /** poll=HTTP 轮询；ws=长连接（默认 poll） */
  connect_mode?: string
  /** 轮询周期（connect_mode=poll）（默认 30000） */
  poll_interval_ms?: number
  /** 单次请求超时（默认 10000） */
  request_timeout_ms?: number
  /** 断线退避上限（默认 300000） */
  max_backoff_ms?: number
  /** 远程指令签名校验与重放防护（默认 true） */
  verify_command_signature?: boolean
}

export function apply(ctx: DasepContext, config: RemoteClientConfig = {}) {
  ctx.logger.info('[dasep-remote-client] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 6 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
