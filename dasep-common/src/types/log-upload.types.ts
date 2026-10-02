import type { ErrorReportDto } from '../dtos/error-report.dto.ts'

/**
 * 运行时错误上报 SDK 契约（与对话链路遥测**完全独立**）。
 *
 * 契约定义在 dasep-common；**实现由管控面链路提供**（remote-client 的 log-sdk /
 * 桌面侧 transport）。`dasep-core` 的 ErrorReporter 在 logger 层收口所有 error，
 * **落盘缓冲到 `~/.dasep/log/error.json`**，满 {@link DEFAULT_MAX_BATCH} 条或距上次
 * {@link DEFAULT_UPLOAD_INTERVAL_MS} 触发一次**批量上传**（成功后清空缓冲；上传前去重）。
 * `ctx.dasepLogSdk` 由 remote-client 装配，本地单机 / 未装配为 undefined（只做本地上抛）。
 */
export interface DasepLogUploadSdk {
    /**
     * 批量上报一条或多条运行时错误（一次 POST，免 MAC——低安全级别诊断数据，见 request-mac.ts）。
     * 上传成功后调用方清空本地缓冲。@param dtos - 已脱敏、已去重的错误报文（数组）。
     */
    uploadErrors(dtos: ErrorReportDto[]): Promise<void>
}

/** 默认批量上传阈值（条）。 */
export const DEFAULT_MAX_BATCH = 10
/** 默认上传间隔（ms，5 分钟）。 */
export const DEFAULT_UPLOAD_INTERVAL_MS = 5 * 60 * 1000
