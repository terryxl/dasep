/**
 * 云端 WS 服务端（长连接网关）基础类型。
 *
 * 与客户端契约 `dasep-common/websocket` 对应：
 *  - 客户端 `WsClient` 负责「取端点 → 建连 → 心跳 → 重连」（方向：连出去）；
 *  - 云端 `WsHub` 负责「accept → 握手 → 鉴权 → 连接管理 → 按 userId 下行」（方向：接进来）。
 * 底层同为 `ws` 库，但服务端不依赖 dasep-core（依赖方向：云端服务 → saas-common / ws）。
 */

/** 握手鉴权通过后的连接主体。当前只承载 userId；后续可扩展 tenantId / deptId 等。 */
export interface WsPrincipal {
    /** 员工 userId（云端按此路由下行）。 */
    userId: string
}

/**
 * 鉴权器：校验连接专用 token（与 access_token 独立，经取端点 API 下发）。
 * 返回 null 表示拒绝（连接被关闭）；抛错视为鉴权失败，同样拒绝。
 */
export type WsAuthenticator = (token: string) => Promise<WsPrincipal | null>

/** 云端 → 客户端的下行消息。type 与 `dasep-common` 的 `WsInboundEnvelope.type` 全局统一。 */
export interface WsOutboundMessage {
    /** 业务类型（如 approval.pending / approval.result / notify.platform）。 */
    type: string
    /** 业务数据（JSON 序列化）。 */
    data?: unknown
    /** 服务端时间戳（Unix ms）。 */
    ts?: number
}

/** `WsHub` 构造选项。 */
export interface WsHubOptions {
    /** 监听地址（默认 0.0.0.0）。 */
    host?: string
    /** WS 监听端口（默认 3002；`WS_PORT` 可覆盖）。 */
    port?: number
    /** 握手路径（默认 /ws）。 */
    path?: string
    /** 鉴权器（必填；由装配方注入，生产接云端 token 校验服务）。 */
    authenticator: WsAuthenticator
    /** 单条消息最大负载（字节），默认 1 MiB，防滥用。 */
    maxPayload?: number
}

/** 连接关闭码（业务语义，客户端可据 code 区分原因）。 */
export const WS_CLOSE_CODES = {
    /** 缺少 token / 鉴权失败。 */
    UNAUTHORIZED: 4401,
} as const
