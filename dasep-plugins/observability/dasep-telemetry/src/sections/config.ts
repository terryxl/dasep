/** 会话遥测装配契约（§3.1.1：契约独立于装配入口）。 */

/** cordis.yml 中声明的全部配置项。 */
export interface TelemetryConfig {
  /** 遥测总开关（默认 true） */
  enabled?: boolean
  /** 内容零载荷硬约束，字段走白名单（A-7）（默认 true） */
  content_zero_payload?: boolean
  /**
   * 上报字段白名单：**仅当显式配置且非空时启用**——序列化前按 key 递归保留白名单字段，
   * 白名单外一律丢弃。默认 `[]`（不过滤，保留 DTO 全字段）。
   * ⚠️ 旧默认值 ["name","durationMs",...] 会把 DTO 核心字段（startedAt/tokens/turns…）砍光，
   * 属设计缺陷，已修正为 `[]`。
   */
  allowed_fields?: unknown[]
  /** 聚合时间窗口（默认 ["minute","hour","day"]）；取最短窗口作快照/聚合节奏 */
  aggregation_windows?: unknown[]
  /** Exporter 目标列表（默认 []）；支持 "cloud"（云端 SDK 上传）与 "local"（本地 JSONL 落盘） */
  export_targets?: unknown[]
  /** 本地明细保留天数（默认 7）：超过 N 天的 telemetry 明细文件清理 */
  local_retention_days?: number
  /** 错误率突增告警阈值（默认 0.1）：窗口聚合 errorRate 超阈值告警 */
  alert_error_rate_ratio?: number
  /** 定期快照间隔（秒，默认 60）：在途会话按此间隔生成 partial 快照（防崩溃丢数据） */
  snapshot_interval_seconds?: number
  /**
   * 单价表：model → 每 1M token 的 USD 价格（如 deepseek-v4-pro: 8）。
   * 缺省/空表 = 不估算成本（costCents 缺省）。值须为正数（number），非法值按不计价处理。
   */
  price_table?: Record<string, unknown>
}
