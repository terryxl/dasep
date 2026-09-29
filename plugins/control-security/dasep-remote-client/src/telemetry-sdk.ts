/**
 * 云端对话链路遥测 SDK（`DasepTelemetrySdk` 的实现）。
 *
 * 基于 {@link DasepHttpClient} 发请求——路径 `/api/v1/telemetry/conversation` 不含
 * `/vector/` 免签段，自动带请求 MAC 摘要 + 租户 scope 头 + Bearer（与模型配置 SDK 同构）。
 * `merchantId` / `departmentId` / `userId` 由 `DasepHttpClient` 的身份注入，DTO 里
 * 也显式携带（与云端 scope 一致），供云端直接落库。
 */

import {
    PATH_TELEMETRY_CONVERSATION,
    type ConversationTelemetryDto,
    type DasepHttpClient,
    type DasepTelemetrySdk,
} from 'dasep-common'

export interface TelemetrySdkOptions {
    /** 控制面 HTTP 客户端（已带身份 + MAC 密钥）。 */
    client: DasepHttpClient
    /** 覆盖默认上报路径（测试可注入 mock 端点）。 */
    path?: string
}

export class TelemetrySdk implements DasepTelemetrySdk {
    private readonly opts: TelemetrySdkOptions

    constructor(opts: TelemetrySdkOptions) {
        this.opts = opts
    }

    async uploadConversation(dto: ConversationTelemetryDto): Promise<void> {
        const path = this.opts.path ?? PATH_TELEMETRY_CONVERSATION
        const res = await this.opts.client.post(path, dto)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 上报会话遥测失败（${path}）：${res.error}`)
        }
    }
}
