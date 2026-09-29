import type { DasepContext } from 'dasep-common'
import { onStart, onStop } from 'dasep-common'

/** 插件 id，与 cordis.yml 的 id 保持一致 */
export const name = 'dasep-telemetry'

/** cordis.yml 中声明的全部配置项 */
export interface TelemetryConfig {
  /** 遥测总开关（默认 true） */
  enabled?: boolean
  /** 内容零载荷硬约束，字段走白名单（A-7）（默认 true） */
  content_zero_payload?: boolean
  /** 遥测字段白名单，非白名单一律丢弃（默认 ["name","durationMs","size","status","errorCode","kind"]） */
  allowed_fields?: unknown[]
  /** 聚合时间窗口（默认 ["minute","hour","day"]） */
  aggregation_windows?: unknown[]
  /** Exporter 目标列表（默认 []） */
  export_targets?: unknown[]
  /** 本地明细保留天数（默认 7） */
  local_retention_days?: number
  /** 错误率突增告警阈值（默认 0.1） */
  alert_error_rate_ratio?: number
}

export function apply(ctx: DasepContext, config: TelemetryConfig = {}) {
  ctx.logger.info('[dasep-telemetry] 已加载')

  onStart(ctx, () => {
    // 按 PLUGIN.zh.md §4 第 34 项实现能力；功能清单见本目录 README.md
  })

  onStop(ctx, () => {
    // 卸载时清理，不得残留副作用（C-6 / R1）
  })
}
