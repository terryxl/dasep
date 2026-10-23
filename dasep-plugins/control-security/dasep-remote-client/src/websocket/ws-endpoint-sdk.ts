/**
 * 云端 WebSocket 连接信息 SDK（`WsEndpointSdk`）。
 *
 * 客户端先经此**加密** API 向云端换取 WebSocket 连接信息（`GetWsEndpointResponseDto`：
 * wsUrl + 连接 token），再用 `wsUrl` 建 `wss://` 长连接（握手带 token）。见
 * `docs/dasep/websocket.zh.md`。
 *
 * 基于 {@link DasepHttpClient} 发请求——保证两点：
 *  - **自动带请求 MAC 摘要**（`request-mac`）：路径 `/api/v1/ws/endpoint` 不含
 *    `/vector/`、`/telemetry/` 免签段，`DasepHttpClient` 会给它算 HMAC-SHA256 签名头
 *    （**连接信息须加密**，与模型获取同级）；
 *  - **统一带租户 scope 头 + Bearer**（merchantId / departmentId / userId 由客户端身份注入）。
 *
 * 拉取失败原样上抛——`installWsClient` 据此记 error（连接不可用，消费方判空降级）。
 */
import {
    PATH_WS_ENDPOINT,
    type DasepHttpClient,
    type GetWsEndpointResponseDto,
} from '@dasep-ai/common'

export interface WsEndpointSdkOptions {
    /** 控制面 HTTP 客户端（已带身份 + MAC 密钥）。 */
    client: DasepHttpClient
    /** 覆盖默认拉取路径（测试可注入 mock 端点）。 */
    path?: string
}

export class WsEndpointSdk {
    private readonly opts: WsEndpointSdkOptions

    constructor(opts: WsEndpointSdkOptions) {
        this.opts = opts
    }

    /** 拉取 WebSocket 连接信息。每次建连前调用（token 过期可重取刷新）。 */
    async get(): Promise<GetWsEndpointResponseDto> {
        const path = this.opts.path ?? PATH_WS_ENDPOINT
        const res = await this.opts.client.get<GetWsEndpointResponseDto>(path)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 拉取 WebSocket 连接信息失败（${path}）：${res.error}`)
        }
        const endpoint = res.data?.endpoint
        if (!endpoint || typeof endpoint.wsUrl !== 'string' || typeof endpoint.token !== 'string') {
            throw new Error(`[dasep-remote-client] 拉取 WebSocket 连接信息失败（${path}）：响应为空或结构非法`)
        }
        return res.data as GetWsEndpointResponseDto
    }
}
