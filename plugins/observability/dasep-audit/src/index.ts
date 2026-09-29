import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-audit'

/** cordis.yml 中声明的全部配置项 */
export interface AuditConfig {
  /** 工具载荷捕获开关；捕获后必须脱敏再落库（默认 false） */
  capture_tool_payload?: boolean
  /** 操作日志保留天数（默认 90） */
  operation_retention_days?: number
  /** 审计日志保留天数（默认 365） */
  audit_retention_days?: number
  /** 是否归档超期日志（默认 true） */
  enable_archive?: boolean
  /** SaaS 模式下是否上报云端（受租户开关控制）（默认 true） */
  cloud_report?: boolean
  /** append-only + hash chain 完整性校验（默认 true） */
  hash_chain?: boolean
}

export function apply(ctx: DasepContext, config: AuditConfig = {}) {
  ctx.logger.info('[dasep-audit] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 35 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
