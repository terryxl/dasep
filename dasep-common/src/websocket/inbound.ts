/**
 * WebSocket **下行**消息的 wire 契约（云端 → 客户端）。
 *
 * ## 方向说明
 *  - **下行**：云端（connector-hub 等）经 ws push 给客户端，如"你有新待审业务"。
 *  - **上行**（客户端 → 云端）本轮**预留不做**（走 HTTP 更稳），契约层不定义上行报文。
 *
 * ## envelope 与 type
 *  - envelope 只约束结构：`{ type, data?, ts? }`；
 *  - `type` 为**开放 string**：架构层不枚举全量业务类型（避免 common 随业务膨胀），
 *    内置通用 type 见 {@link WS_INBOUND_TYPES}；**具体业务 type 由消费插件与云端
 *    共同定义、在各自契约处维护**；
 *  - `data` 结构由各业务 type 自行约束（消费插件侧校验）。
 *
 * ## 进程内广播（remote-client）
 * `dasep-remote-client` 收到下行消息 → 解析为本 envelope → 广播，**事件名 = envelope.type
 * 本身（全局统一）**：已知业务 type（见 {@link WS_KNOWN_INBOUND_TYPES}）按 type 广播
 * （`ctx.emit(type, envelope)`）；**未知 type 走 {@link WS_FALLBACK_EVENT} 兜底**
 * （不静默丢弃，由 dasep-notify 统一收口）。
 */

/** 下行消息 envelope（云端 → 客户端）。 */
export interface WsInboundEnvelope {
    /** 消息类型（开放 string，业务 type 由消费插件 / 云端共同定义）。 */
    type: string
    /** 业务数据（结构由具体 type 约束）。 */
    data?: unknown
    /** 云端下发时间（epoch ms）。 */
    ts?: number
}

/** 通用内置下行 type（架构层）。业务 type 由消费插件追加定义。 */
export const WS_INBOUND_TYPES = {
    /** 连接建立 / 握手确认（云端 → 客户端）。 */
    hello: 'hello',
    /** 服务端心跳 / 保活。 */
    heartbeat: 'heartbeat',
    /** 服务端下发的错误 / 连接控制信息。 */
    error: 'error',
} as const

/** 通用内置下行 type 联合（`string & {}` 模式：允许业务扩展，不锁死枚举）。 */
export type WsInboundType = (typeof WS_INBOUND_TYPES)[keyof typeof WS_INBOUND_TYPES] | (string & {})

// ── 业务下行 type（全局统一：事件名 = envelope.type 本身）─────────────────

/** 当前员工待审数据下发（云端 → 客户端，增量 / 刷新）。消费方：dasep-approval。 */
export const APPROVAL_PENDING_TYPE = 'approval.pending' as const

/** 待审被审批了的通知（通过 / 驳回）。消费方：dasep-approval。 */
export const APPROVAL_RESULT_TYPE = 'approval.result' as const

/** 平台级通知（会员快到期等，通知管理员）。消费方：dasep-notify。 */
export const PLATFORM_NOTICE_TYPE = 'notify.platform' as const

/**
 * 已知业务下行 type 清单：remote-client 收到这类 type 时按 **type 本身**作为事件名广播
 * （`ctx.emit(type, envelope)`）；**不在清单内的未知 type** 走 {@link WS_FALLBACK_EVENT}
 * 兜底（不静默丢弃，由 dasep-notify 统一收口）。后续新增业务 type 追加到此清单即可。
 */
export const WS_KNOWN_INBOUND_TYPES: readonly string[] = [
    APPROVAL_PENDING_TYPE,
    APPROVAL_RESULT_TYPE,
    PLATFORM_NOTICE_TYPE,
]

/** 未知下行 type 的兜底事件名（remote-client 广播；消费方 dasep-notify 统一处理）。 */
export const WS_FALLBACK_EVENT = 'dasep/notify/message'
