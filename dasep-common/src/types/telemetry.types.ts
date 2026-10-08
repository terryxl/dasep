import type { ConversationTelemetryDto, TelemetryWindowAggregateDto } from '../dtos/telemetry.dto.ts'

/**
 * 对话链路遥测上报 SDK 契约。
 *
 * 契约定义在 dasep-common；**实现由管控面链路提供**（remote-client 的 telemetrySdk 域 /
 * 桌面侧 transport），`dasep-telemetry` 采集聚合后消费本接口上报云端。
 *
 * 上报走统一的管控面 HTTP 传输（基于 `DasepHttpClient`，**自带请求 MAC**——
 * 除登录与向量外一律加密，见 http/request-mac.ts），与模型配置 SDK 同构。
 */
export interface DasepTelemetrySdk {
    /**
     * 上报一段完整会话的链路遥测（会话结束时整包调用；定期快照带 `partial: true`）。
     * @param dto - 已聚合的会话链路数据（无对话正文；tool 成功不记内容、失败记错误）。
     */
    uploadConversation(dto: ConversationTelemetryDto): Promise<void>
    /**
     * 上报按时间窗口聚合的汇总（可选：实现方未提供时仅本地统计/告警，不上云）。
     * @param agg - 窗口聚合（minute/hour/day）。
     */
    uploadWindowAggregate?(agg: TelemetryWindowAggregateDto): Promise<void>
}
