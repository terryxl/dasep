/**
 * `WsHub` —— 云端 WS 服务端（长连接网关）核心实现，基于 `ws` 库。
 *
 * 方向与客户端 `WsClient`（dasep-core）相反：
 *  - `WsClient`：连出去（取端点 → 建连 → 心跳 → 重连）；
 *  - `WsHub`：接进来（accept → 握手 → 鉴权 → 连接管理 → 按 userId 下行）。
 *
 * 职责（本轮基础能力）：
 *  1. 握手：accept 客户端连接，从 URL query 解析连接专用 token
 *     （客户端 `WsClient.buildUrl` 即把 token 放在 query）；
 *  2. 鉴权：调注入的 `WsAuthenticator` 校验 token → 识别 userId；
 *  3. 建连：鉴权通过后纳入连接管理；
 *  4. 连接管理：维护 `userId → [WS]` 映射（每设备一条），按 userId 路由下行，断线清理。
 *
 * 心跳 / 重连是客户端侧责任（`WsClient` 已实现），服务端不做。
 */
import { createServer, type Server } from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'
import type { WsHubOptions, WsOutboundMessage } from './ws.types.ts'
import { WS_CLOSE_CODES } from './ws.types.ts'

/** 极简日志接口（装配方可注入 pino / Nest Logger；缺省 console）。 */
export interface WsHubLogger {
    info(msg: string): void
    warn(msg: string): void
    error(msg: string): void
}

/** `WsHub` 默认 WS 端口（`WS_PORT` 环境变量可覆盖）。 */
export const DEFAULT_WS_PORT = 3002

export class WsHub {
    private readonly opts: WsHubOptions
    private readonly log: WsHubLogger
    private httpServer: Server | undefined
    private wss: WebSocketServer | undefined
    /** userId → 该用户所有在线连接（每设备一条，一个 userId 可多个 socket）。 */
    private readonly connections = new Map<string, Set<WebSocket>>()

    constructor(opts: WsHubOptions, log: WsHubLogger = console) {
        this.opts = opts
        this.log = log
    }

    /** 是否已监听。 */
    get listening(): boolean {
        return this.wss !== undefined
    }

    /** 实际绑定端口（port 0 时由系统分配；未监听返回 undefined）。 */
    get boundPort(): number | undefined {
        const addr = this.httpServer?.address()
        if (addr && typeof addr === 'object') return addr.port
        return undefined
    }

    /** 当前在线连接总数（所有用户）。 */
    get clientCount(): number {
        let n = 0
        for (const set of this.connections.values()) n += set.size
        return n
    }

    /** 当前在线用户数。 */
    get onlineUserCount(): number {
        return this.connections.size
    }

    /** 启动监听。幂等：已监听直接返回。端口被占用时抛错（由装配方决定是否顺延 / 退出）。 */
    async start(): Promise<void> {
        if (this.wss) return
        const port = this.opts.port ?? DEFAULT_WS_PORT
        const host = this.opts.host ?? '0.0.0.0'
        const path = this.opts.path ?? '/ws'
        const httpServer = createServer()
        const wss = new WebSocketServer({
            server: httpServer,
            path,
            maxPayload: this.opts.maxPayload ?? 1024 * 1024,
        })
        wss.on('connection', (ws, req) => this.handleConnection(ws, req))
        try {
            await this.listen(httpServer, port, host)
        } catch (err) {
            wss.close()
            httpServer.close()
            throw new Error(`[ws] 云端 WS 监听失败 ${host}:${port}: ${(err as Error)?.message ?? String(err)}`)
        }
        this.httpServer = httpServer
        this.wss = wss
        this.log.info(`[ws] 云端 WS 已监听 ${host}:${this.boundPort ?? port}（path=${path}）`)
    }

    /** 关闭：断开所有连接并停止监听。幂等。 */
    close(): void {
        for (const set of this.connections.values()) {
            for (const ws of set) {
                try {
                    ws.close()
                } catch {
                    // 忽略单条关闭异常
                }
            }
        }
        this.connections.clear()
        this.wss?.close()
        this.wss = undefined
        this.httpServer?.close()
        this.httpServer = undefined
    }

    // ── 下行路由（按 userId，每设备一条均送达） ─────────────────

    /** 向指定用户的所有在线连接发送下行消息。返回实际送达数。 */
    sendToUser(userId: string, msg: WsOutboundMessage): number {
        const set = this.connections.get(userId)
        if (!set) return 0
        const raw = JSON.stringify(msg)
        let sent = 0
        for (const ws of set) {
            if (ws.readyState === WebSocket.OPEN) {
                try {
                    ws.send(raw)
                    sent++
                } catch {
                    // 单条发送失败不影响其它连接
                }
            }
        }
        return sent
    }

    /** 向多个用户批量发送。返回总送达数。 */
    broadcastToUsers(userIds: Iterable<string>, msg: WsOutboundMessage): number {
        let sent = 0
        for (const userId of userIds) sent += this.sendToUser(userId, msg)
        return sent
    }

    /** 全量广播（仅平台级通知用，按员工隔离的推送请用 sendToUser / broadcastToUsers）。 */
    broadcastAll(msg: WsOutboundMessage): number {
        let sent = 0
        for (const userId of this.connections.keys()) sent += this.sendToUser(userId, msg)
        return sent
    }

    // ── 内部：握手 / 鉴权 / 连接管理 ────────────────────────────

    /** 握手：解析 URL 取连接 token，无 token 直接拒绝。 */
    private handleConnection(ws: WebSocket, req: { url?: string }): void {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const token = url.searchParams.get('token')
        if (!token) {
            this.log.warn('[ws] 握手缺少 token，拒绝连接')
            ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'missing token')
            return
        }
        void this.authenticateAndRegister(ws, token)
    }

    /** 鉴权：调注入的鉴权器；通过则注册，失败/异常则拒绝。 */
    private async authenticateAndRegister(ws: WebSocket, token: string): Promise<void> {
        try {
            const principal = await this.opts.authenticator(token)
            if (!principal) {
                this.log.warn('[ws] 鉴权失败（token 无效），拒绝连接')
                ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'unauthorized')
                return
            }
            this.register(ws, principal.userId)
            this.log.info(`[ws] 连接建立 userId=${principal.userId}（在线 ${this.onlineUserCount} 用户 / ${this.clientCount} 连接）`)
        } catch (err) {
            this.log.error(`[ws] 鉴权异常，拒绝连接：${(err as Error)?.message ?? String(err)}`)
            ws.close(WS_CLOSE_CODES.UNAUTHORIZED, 'auth error')
        }
    }

    /** 注册连接并挂断线清理。 */
    private register(ws: WebSocket, userId: string): void {
        let set = this.connections.get(userId)
        if (!set) {
            set = new Set()
            this.connections.set(userId, set)
        }
        set.add(ws)
        ws.on('close', () => this.unregister(ws, userId))
        ws.on('error', err => {
            this.log.warn(`[ws] 连接异常 userId=${userId}：${(err as Error)?.message ?? String(err)}`)
            // ws 库在 error 后必然触发 close，清理统一走 unregister（幂等）。
        })
    }

    private unregister(ws: WebSocket, userId: string): void {
        const set = this.connections.get(userId)
        if (!set) return
        set.delete(ws)
        if (set.size === 0) this.connections.delete(userId)
        this.log.info(`[ws] 连接断开 userId=${userId}（在线 ${this.onlineUserCount} 用户 / ${this.clientCount} 连接）`)
    }

    private listen(httpServer: Server, port: number, host: string): Promise<void> {
        return new Promise((resolve, reject) => {
            const onError = (err: Error): void => {
                httpServer.removeListener('listening', onListening)
                reject(err)
            }
            const onListening = (): void => {
                httpServer.removeListener('error', onError)
                resolve()
            }
            httpServer.once('error', onError)
            httpServer.once('listening', onListening)
            httpServer.listen(port, host)
        })
    }
}
