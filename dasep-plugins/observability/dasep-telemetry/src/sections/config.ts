/** 会话遥测装配契约（§3.1.1：契约独立于装配入口）。 */

/** cordis.yml 中声明的全部配置项。 */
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
