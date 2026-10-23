/**
 * `WsClient` —— WebSocket 客户端生命周期的具体实现（基于 `ws`），实现
 * `dasep-common` 的 `WebSocketLifecycle` 契约。
 *
 * 职责：端点获取（调用方 / SDK 注入）→ 建连（wss + token）→ 心跳（ping/pong）→
 * 断线指数退避重连 → 状态机派发。端点**加密获取 API** 不在此层，由调用方以
 * `WsClientOptions.endpoint`（`WsEndpointDto` 或取值函数）注入，保持本层通用。
 *
 * 状态机（见 dasep-common/src/websocket/lifecycle.ts）：
 *   idle → connecting → open → reconnecting → connecting → … → closed（close() 终态）
 */
import WebSocket from 'ws'
import type {
    WebSocketLifecycle,
    WebSocketLifecycleEvent,
    WebSocketLifecycleState,
    WsEndpointDto,
} from '@dasep-ai/common'

/** `WsClient` 构造参数。 */
export interface WsClientOptions {
    /** 连接信息：直接给，或给取值函数（走加密 HTTP API 换取）。 */
    endpoint: WsEndpointDto | (() => Promise<WsEndpointDto>)
    /** 心跳间隔（ms），默认 30_000。 */
    heartbeatIntervalMs?: number
    /** 心跳超时（ms）未收到 pong 判死，默认 10_000。 */
    heartbeatTimeoutMs?: number
    /** 断线重连参数。 */
    reconnect?: {
        /** 最大重连次数（缺省无限）。 */
        maxAttempts?: number
        /** 首次退避延迟（ms），默认 1000，之后指数翻倍。 */
        baseDelayMs?: number
        /** 退避上限（ms），默认 30_000。 */
        maxDelayMs?: number
    }
}

type Listener = (e: WebSocketLifecycleEvent) => void

export class WsClient implements WebSocketLifecycle {
    private readonly opts: WsClientOptions
    private _state: WebSocketLifecycleState = 'idle'
    private ws?: WebSocket
    private listeners = new Map<'state' | 'message' | 'error', Set<Listener>>()
    private heartbeatTimer?: ReturnType<typeof setInterval>
    private pongTimer?: ReturnType<typeof setTimeout>
    private reconnectTimer?: ReturnType<typeof setTimeout>
    private attempt = 0
    private closed = false

    constructor(opts: WsClientOptions) {
        this.opts = opts
    }

    get state(): WebSocketLifecycleState {
        return this._state
    }

    async connect(): Promise<void> {
        // 幂等：已连接 / 连接中 / 已关闭不重复发起。
        if (this._state === 'open' || this._state === 'connecting' || this._state === 'closed') return
        this.attempt = 0
        await this.doConnect()
    }

    send(data: string | ArrayBuffer): void {
        if (this.ws?.readyState !== WebSocket.OPEN) {
            throw new Error('[ws] 发送失败：连接未就绪')
        }
        this.ws.send(data)
    }

    close(): void {
        this.closed = true
        this.clearTimers()
        this.ws?.close()
        this.ws = undefined
        this.setState('closed')
    }

    on(event: 'state' | 'message' | 'error', cb: Listener): () => void {
        let set = this.listeners.get(event)
        if (!set) {
            set = new Set()
            this.listeners.set(event, set)
        }
        set.add(cb)
        return () => set.delete(cb)
    }

    // ── 内部：建连 ─────────────────────────────────────────────

    private async doConnect(): Promise<void> {
        this.setState('connecting')
        const endpoint = await this.resolveEndpoint()
        const url = this.buildUrl(endpoint)
        this.ws = new WebSocket(url)
        this.attempt++
        this.ws.on('open', () => this.onOpen())
        this.ws.on('message', data => this.emit('message', { type: 'message', data }))
        this.ws.on('pong', () => this.onPong())
        this.ws.on('close', () => this.onDown('连接被关闭'))
        this.ws.on('error', err => this.emit('error', { type: 'error', error: (err as Error)?.message ?? String(err) }))
    }

    /** 解析连接信息：值函数则调用；支持每次重连重新换取（token 过期刷新）。 */
    private async resolveEndpoint(): Promise<WsEndpointDto> {
        return typeof this.opts.endpoint === 'function' ? this.opts.endpoint() : this.opts.endpoint
    }

    private buildUrl(endpoint: WsEndpointDto): string {
        const url = new URL(endpoint.wsUrl)
        url.searchParams.set('token', endpoint.token)
        return url.toString()
    }

    // ── 内部：事件处理 ─────────────────────────────────────────

    private onOpen(): void {
        this.setState('open')
        this.startHeartbeat()
    }

    private onPong(): void {
        if (this.pongTimer) {
            clearTimeout(this.pongTimer)
            this.pongTimer = undefined
        }
    }

    /** 连接掉线（非主动 close）：触发重连（指数退避），达上限则终态。 */
    private onDown(reason: string): void {
        this.stopHeartbeat()
        this.ws = undefined
        if (this.closed) return
        this.emit('error', { type: 'error', error: reason })
        this.scheduleReconnect()
    }

    private scheduleReconnect(): void {
        const max = this.opts.reconnect?.maxAttempts
        if (max != null && this.attempt > max) {
            this.setState('closed')
            return
        }
        const base = this.opts.reconnect?.baseDelayMs ?? 1000
        const cap = this.opts.reconnect?.maxDelayMs ?? 30_000
        const delay = Math.min(base * 2 ** (this.attempt - 1), cap)
        this.setState('reconnecting')
        this.reconnectTimer = setTimeout(() => void this.doConnect(), delay)
    }

    // ── 内部：心跳 ─────────────────────────────────────────────

    private startHeartbeat(): void {
        this.stopHeartbeat()
        const interval = this.opts.heartbeatIntervalMs ?? 30_000
        const timeout = this.opts.heartbeatTimeoutMs ?? 10_000
        this.heartbeatTimer = setInterval(() => {
            if (this.ws?.readyState !== WebSocket.OPEN) return
            this.ws.ping()
            this.pongTimer = setTimeout(() => {
                // 超时未收到 pong → 判死，强制断开触发重连。
                this.ws?.terminate()
            }, timeout)
        }, interval)
    }

    private stopHeartbeat(): void {
        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
        this.heartbeatTimer = undefined
        if (this.pongTimer) clearTimeout(this.pongTimer)
        this.pongTimer = undefined
    }

    private clearTimers(): void {
        this.stopHeartbeat()
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
        this.reconnectTimer = undefined
    }

    // ── 内部：状态机 / 派发 ────────────────────────────────────

    private setState(state: WebSocketLifecycleState): void {
        const previous = this._state
        this._state = state
        this.emit('state', { type: 'state', state, previous })
    }

    private emit(type: 'state' | 'message' | 'error', e: WebSocketLifecycleEvent): void {
        const set = this.listeners.get(type)
        if (!set) return
        for (const cb of [...set]) cb(e)
    }
}

/** 工厂：创建 `WebSocketLifecycle`（推荐入口，返回接口类型便于注入）。 */
export function createWsLifecycle(opts: WsClientOptions): WebSocketLifecycle {
    return new WsClient(opts)
}
