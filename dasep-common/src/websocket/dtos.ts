/**
 * WebSocket 长连接相关的 wire 报文（云端 SaaS API）。
 *
 * ## 流程（产品定稿）
 * 客户端先经**加密**的 HTTP API（`DasepHttpClient` + MAC，见 docs/dasep 加密规则）向云端
 * 换取 WebSocket 连接信息（`GetWsEndpointResponseDto`），再用下发的 `wsUrl` 建立 `wss://`
 * 长连接（握手时带 `token` 鉴权），之后由生命周期层（`dasep-core` 的 `WsClient`）管理
 * 心跳 / 断线重连 / 状态机。
 *
 *  - 长连接地址**不硬编码**在客户端：云端可换节点、限流、下发短期 token；
 *  - 连接信息与凭据解耦：`token` 为连接专用，与 `access_token` 相互独立；
 *  - 连接信息获取 API 属**加密范围**（除登录与向量相关，其余一律 MAC 加密）。
 */

/** 云端下发的 WebSocket 连接信息。 */
export interface WsEndpointDto {
    /** WebSocket 连接地址（`wss://host/path`）。 */
    wsUrl: string
    /** 连接鉴权 token（握手时经 URL query 或 header 携带）。 */
    token: string
    /** token 过期时间（epoch ms）；缺省表示不过期（过期后应重新换取）。 */
    expiresAt?: number
    /** 心跳间隔（ms）；缺省用客户端默认。 */
    heartbeatIntervalMs?: number
}

/** 获取 WebSocket 连接信息的请求（加密 GET API，scope + Bearer）。 */
export interface GetWsEndpointRequestDto {
    /** 商户 Id（与云端 scope 一致）。 */
    merchantId?: string
    /** 部门 Id。 */
    departmentId?: string
    /** 用户 Id。 */
    userId?: string
    /** 期望用途 / 通道（如 `connector-hub` 长连接）。 */
    channel?: string
}

/** 获取 WebSocket 连接信息的响应（加密 GET API）。 */
export interface GetWsEndpointResponseDto {
    /** 连接信息。 */
    endpoint: WsEndpointDto
}
