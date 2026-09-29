import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-connector-mcp'

/** cordis.yml 中声明的全部配置项 */
export interface ConnectorMcpConfig {
  /** 启用的 MCP 传输方式（默认 ["stdio","sse","streamable-http"]） */
  transports?: unknown[]
  /** 是否聚合外部 MCP Server 工具（默认 true） */
  enable_inbound?: boolean
  /** 是否导出 DASEP 能力为 MCP Server（默认 false） */
  enable_outbound?: boolean
  /** 出站 MCP 服务绑定地址（默认仅本机回环）（默认 127.0.0.1） */
  outbound_bind_host?: string
  /** 健康检查周期（默认 60000） */
  health_check_interval_ms?: number
  /** 不可用时是否自动摘除工具（默认 true） */
  auto_evict_unhealthy?: boolean
}

export function apply(ctx: DasepContext, config: ConnectorMcpConfig = {}) {
  ctx.logger.info('[dasep-connector-mcp] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 33 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
