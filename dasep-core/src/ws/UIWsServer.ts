/**
 * 本地 UI ws server（host 装配，**不进 ctx**）——自研 UI（dasep-desktop React）的展示通道。
 *
 * ## 定位
 * 与云端 ws 的 `WsClient`（client，连 SaaS connector-hub）**完全独立**：
 *  - 方向相反：本类是 **server**，前端（React webview）当 client 连入；
 *  - 端点：本地 `127.0.0.1:<port>`（本机环回，无鉴权 / 简单）；
 *  - 装配：**host 宿主**（`host/bootstrap.ts`），单机也需要（不依赖云端 / remote-client）；
 *  - 生命周期：宿主级（随进程启停，**不随登录 / 登出**）——UI 通道是进程件，换账号不关。
 *
 * 复用的是 `ws` 库依赖 + 生命周期设计思路（与 `WebSocketLifecycle` 并列同目录）；
 * 仅做：localhost 监听、客户端接入管理、`broadcast(dto)` 推送。
 * 不主动建连 / 不重连（被动接受），故无 client 端的心跳 / 指数退避。
 */
import { WebSocketServer, WebSocket } from 'ws'
import { createServer, type Server } from 'node:http'
import type { UiMessageDto } from '@dasep-ai/common'

/** 本地 UI ws 默认端口（config/app.json `ui.localWsPort` 可覆盖）。 */
export const DEFAULT_UI_WS_PORT = 3188

/** 端口顺延探测上限：默认端口被占用时递增尝试，超过此步数即放弃（抛错）。 */
export const PORT_PROBE_LIMIT = 1024

export interface UIWsServerOptions {
    /** 监听地址（默认 127.0.0.1，仅本机环回）。 */
    host?: string
    /** 首选端口（默认 {@link DEFAULT_UI_WS_PORT}）；被占用自动顺延，port 0 由系统分配。 */
    port?: number
}

/** 本地 UI ws server：管理前端 client 连接并向其 broadcast UiMessageDto。 */
export class UIWsServer {
    private readonly hostName: string
    private readonly portNumber: number
    private httpServer: Server | undefined
    private wss: WebSocketServer | undefined
    private readonly clients = new Set<WebSocket>()

    constructor(options: UIWsServerOptions = {}) {
        this.hostName = options.host ?? '127.0.0.1'
        this.portNumber = options.port ?? DEFAULT_UI_WS_PORT
    }

    /** 是否已监听。 */
    get listening(): boolean {
        return this.wss !== undefined
    }

    /** 监听端口（配置值；未监听时仍返回配置端口）。 */
    get port(): number {
        return this.portNumber
    }

    /** 监听地址（配置值；未监听时仍返回配置值）。 */
    get host(): string {
        return this.hostName
    }

    /** 实际绑定端口（`port:0` 时由系统分配；未监听返回 undefined）。 */
    get boundPort(): number | undefined {
        const addr = this.httpServer?.address()
        if (addr && typeof addr === 'object') return addr.port
        return undefined
    }

    /** 启动本地监听。端口被占用自动顺延探测（递增至 +{@link PORT_PROBE_LIMIT}）；port 0
     * 由系统分配（`boundPort` 取实际）。探测耗尽或最终监听失败时抛错（调用方降级：
     * UI 上抛回落进程内事件）。 */
    async start(): Promise<void> {
        if (this.wss) return
        // port 0：直接交给系统分配（boundPort 取实际）；否则先探测空闲端口（顺延），再真正监听。
        // 探测在 isPortFree 里处理 EADDRINUSE（once('error')，不产生 unhandled），
        // tryListen 只做最终监听（探测后理论不冲突，仍包 try/catch 防御）。
        const port = this.portNumber === 0 ? 0 : await findFreePort(this.portNumber, this.hostName, PORT_PROBE_LIMIT)
        const httpServer = createServer()
        const wss = new WebSocketServer({ server: httpServer })
        wss.on('connection', ws => {
            this.clients.add(ws)
            ws.on('close', () => this.clients.delete(ws))
            ws.on('error', () => this.clients.delete(ws))
        })
        try {
            await tryListen(httpServer, port, this.hostName)
        } catch (err) {
            httpServer.close()
            throw err
        }
        this.httpServer = httpServer
        this.wss = wss
    }

    /** 向所有已连接的前端广播一条 UiMessageDto（未监听 / 无连接时静默）。 */
    broadcast(dto: UiMessageDto): void {
        if (!this.wss) return
        const raw = JSON.stringify(dto)
        for (const c of this.clients) {
            if (c.readyState !== WebSocket.OPEN) continue
            try {
                c.send(raw)
            } catch {
                // 单条发送失败不影响其它连接
            }
        }
    }

    /** 关闭监听并断开所有连接（宿主进程退出时调用）。 */
    close(): void {
        for (const c of this.clients) {
            try {
                c.close()
            } catch {
                // 忽略关闭异常
            }
        }
        this.clients.clear()
        this.wss?.close()
        this.wss = undefined
        this.httpServer?.close()
        this.httpServer = undefined
    }
}

/** 尝试在指定端口监听一次（成功 resolve；EADDRINUSE 等 reject）。 */
function tryListen(httpServer: Server, port: number, host: string): Promise<void> {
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

/** 探测端口是否空闲：临时 server 试 listen，占用（EADDRINUSE）返回 false。 */
function isPortFree(port: number, host: string): Promise<boolean> {
    return new Promise(resolve => {
        const probe = createServer()
        const done = (ok: boolean): void => {
            probe.close()
            resolve(ok)
        }
        // EADDRINUSE → once('error') 捕获（有 listener，不会 unhandled）→ false
        probe.once('error', () => done(false))
        probe.listen(port, host, () => done(true))
    })
}

/** 从 startPort 起顺延探测第一个空闲端口；耗尽抛错。 */
async function findFreePort(startPort: number, host: string, limit: number): Promise<number> {
    for (let p = startPort; p < startPort + limit; p++) {
        if (await isPortFree(p, host)) return p
    }
    throw new Error(`本地 UI ws 端口探测失败（${startPort}..${startPort + limit - 1} 均不可用）`)
}
