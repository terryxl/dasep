/**
 * 云端运行时错误上报 SDK（`DasepLogUploadSdk` 的实现，与遥测**完全独立**）。
 *
 * 基于 {@link DasepHttpClient} 发请求——**免 MAC 签名**（诊断数据、安全级别低，
 * 见 `http/request-mac.ts` 的 `EXEMPT_API_PARTS`），仍带租户 scope 头 + Bearer。
 * `merchantId` / `departmentId` / `userId` 由 `DasepHttpClient` 的身份注入，DTO 显式携带。
 * `dasep-core` 的 ErrorReporter 在 logger 层收口，经本 SDK 上报（已脱敏）。
 */

import {
    PATH_LOG_ERRORS,
    type DasepHttpClient,
    type DasepLogUploadSdk,
    type ErrorReportDto,
} from '@dasep-ai/common'

export interface LogSdkOptions {
    /** 控制面 HTTP 客户端（已带身份 + MAC 密钥）。 */
    client: DasepHttpClient
    /** 覆盖默认上报路径（测试可注入 mock 端点）。 */
    path?: string
}

export class LogUploadSdk implements DasepLogUploadSdk {
    private readonly opts: LogSdkOptions

    constructor(opts: LogSdkOptions) {
        this.opts = opts
    }

    async uploadErrors(dtos: ErrorReportDto[]): Promise<void> {
        const path = this.opts.path ?? PATH_LOG_ERRORS
        const res = await this.opts.client.post(path, dtos)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 批量上报错误日志失败（${path}）：${res.error}`)
        }
    }
}
