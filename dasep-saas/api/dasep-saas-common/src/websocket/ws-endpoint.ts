/**
 * 云端 WS 取端点相关 DTO（与客户端契约 `dasep-common/src/websocket/dtos.ts` 结构对齐）。
 *
 * 云端服务（connector-hub）不依赖 dasep-common（客户端包），故在 saas-common 维护
 * 同构定义；字段语义见客户端契约注释：连接信息不硬编码、token 与 access_token 独立、
 * 获取 API 属加密范围（除登录与向量相关，一律 MAC）。
 */

/** 云端下发的 WebSocket 连接信息。 */
export interface WsEndpointDto {
    /** WebSocket 连接地址（`wss://host/path`）。 */
    wsUrl: string
    /** 连接鉴权 token（握手时经 URL query 携带；由 WS_TOKEN_SECRET 签名签发）。 */
    token: string
    /** token 过期时间（epoch ms）。 */
    expiresAt?: number
    /** 心跳间隔（ms）。 */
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
