/**
 * WebSocket 客户端生命周期管理的**契约**（dasep-common，零第三方依赖；**不 import `ws`**）。
 *
 * 底层 `ws` 与真实连接在实现层 `dasep-core`（`WsClient` 基于 ws）。本文件只定义三样，
 * 消费方只依赖本层接口，不依赖 ws：
 *   - 状态机类型（`WebSocketLifecycleState`）；
 *   - 事件类型（状态迁移 / 消息 / 错误）；
 *   - 生命周期接口（`WebSocketLifecycle`：connect / send / close / on）。
 *
 * ## 状态机
 * ```
 *   idle ──connect()──> connecting ──open──> open
 *   open ──断开 / 心跳超时──> reconnecting ──指数退避──> connecting ──open──> open
 *   any ──close()──> closed（终态，不再重连）
 * ```
 * 实现层据此驱动心跳（ping / pong）与断线重连（指数退避）。端点获取（走加密 HTTP API）
 * 由调用方 / SDK 注入（`WsClientOptions.endpoint` 可为 `WsEndpointDto` 或取值函数）。
 */

/** WebSocket 生命周期状态。 */
export type WebSocketLifecycleState = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed'

/** 生命周期事件（消费方经 `on` 订阅获得）。 */
export interface WebSocketLifecycleEvent {
    /** 事件类型。 */
    type: 'state' | 'message' | 'error'
    /** 目标状态（`type='state'`）。 */
    state?: WebSocketLifecycleState
    /** 迁移前状态（`type='state'`）。 */
    previous?: WebSocketLifecycleState
    /** 消息数据（`type='message'`）。 */
    data?: unknown
    /** 错误信息（`type='error'`）。 */
    error?: string
}

/** 生命周期控制接口。消费方只依赖本接口，具体实现（基于 ws）在 `dasep-core`。 */
export interface WebSocketLifecycle {
    /** 当前状态（同步可读）。 */
    readonly state: WebSocketLifecycleState

    /**
     * 发起连接。若连接信息以取值函数注入，则先调用取得 `WsEndpointDto` 再建连；
     * 已处于 `open` / `connecting` 时幂等返回。重连逻辑由实现层驱动。
     */
    connect(): Promise<void>

    /** 发送消息（仅 `open` 态有效；未连接时抛错由调用方处理）。 */
    send(data: string | ArrayBuffer): void

    /** 主动关闭（进入 `closed` 终态，停止心跳与重连）。 */
    close(): void

    /** 订阅事件。返回注销函数。 */
    on(event: 'state', cb: (e: WebSocketLifecycleEvent) => void): () => void
    on(event: 'message', cb: (e: WebSocketLifecycleEvent) => void): () => void
    on(event: 'error', cb: (e: WebSocketLifecycleEvent) => void): () => void
}
