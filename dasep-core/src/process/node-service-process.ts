/**
 * NodeServiceProcess —— 「拉起一个 Node 服务子进程 + 端口握手 + HTTP RPC」。
 *
 * 复用 {@link ProcessGuard}（拉起 / 保活 / 优雅停止，崩溃自动重启），在此之上补：
 *  - **端口握手**：子进程（编译后 .js，node 运行）启动后开一个 localhost HTTP 服务，
 *    并在 stdout 首行打印 `__DASEP_IPC__ <port>`；本类捕获该行拿到端口。
 *  - **HTTP RPC client**：`call(path, body)` 用 fetch 调 `http://127.0.0.1:<port><path>`，
 *    统一信封 `{ok, value | error}`。
 *
 * 用途：把「长驻 Node 服务」从主进程事件循环里隔离出去（如知识库摄取子进程），
 * 崩了解耦、各自生命周期独立，主进程经 ProcessGuard 守护。
 *
 * ⚠️ 不关心子进程启动什么；入口路径 / 参数 / cwd / 环境都由调用方传入（同 ProcessGuard 约定）。
 */
import { ProcessGuard, stripAnsi, type ProcessGuardExitInfo, type ProcessGuardOptions } from './ProcessGuard.ts'
import type { ILogger } from '@dasep-ai/common'

/** 子进程 stdout 上的握手标记：`__DASEP_IPC__ <port>`（子进程启动后打印，供本类捕获）。 */
export const IPC_HANDSHAKE_PREFIX = '__DASEP_IPC__'

const HANDSHAKE_RE = /^__DASEP_IPC__\s+(\d+)\s*$/

export interface NodeServiceProcessOptions {
    /** 显示名（日志前缀），如 'ingest-personal'。 */
    name: string
    /** 子进程入口（**编译后 .js 绝对路径**，如 <module>/backend/dist/ingest-process.js）。 */
    entry: string
    /** 追加参数（紧跟 entry 之后）。 */
    args?: readonly string[]
    /** 工作目录。 */
    cwd?: string
    /** 额外环境变量（继承环境之上覆盖）。 */
    env?: Record<string, string>
    /** 自动重启策略（透传 ProcessGuard）。 */
    restart?: ProcessGuardOptions['restart']
    /** 端口握手超时（ms，默认 15000）。 */
    handshakeTimeoutMs?: number
    /** 行级输出回调（默认转发 logger / console，由 ProcessGuard 处理）。 */
    onLine?: (stream: 'stdout' | 'stderr', line: string) => void
    /** 日志器（dasep-common 契约）。 */
    logger?: ILogger
}

/** RPC 信封（与 DSH 官方一致）：`{ok:true,value} | {ok:false,error}`。 */
interface RpcEnvelope<T> {
    ok: boolean
    value?: T
    error?: { code?: string; message?: string }
}

export class NodeServiceProcess {
    private readonly name: string
    private readonly guard: ProcessGuard
    private readonly handshakeTimeoutMs: number
    private readonly logger: ILogger | undefined
    private _port: number | undefined
    private baseUrl: string | undefined

    constructor(options: NodeServiceProcessOptions) {
        this.name = options.name
        this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 15_000
        this.logger = options.logger
        this.guard = new ProcessGuard({
            name: options.name,
            command: process.execPath, // node
            args: [options.entry, ...(options.args ?? [])],
            cwd: options.cwd,
            env: options.env,
            restart: options.restart,
            onLine: (stream, line) => {
                // 捕获握手行 → 记录端口
                const m = HANDSHAKE_RE.exec(line)
                if (m) {
                    this._port = Number(m[1])
                    this.baseUrl = `http://127.0.0.1:${this._port}`
                }
                // 行转发落日志：本类接管了 ProcessGuard 的 onLine（不再走其默认转发），
                // 若在这里丢弃，子进程的 stdout/stderr（启动报错、cmd 截断报错、
                // console-only 子进程的全部日志）就进了黑洞——排障时无从下手。
                // stdout → info、stderr → warn，带 [name] 前缀与握手行照记不误。
                if (this.logger) {
                    const clean = stripAnsi(line)
                    if (stream === 'stderr') this.logger.warn(`[${this.name}] ${clean}`)
                    else this.logger.info(`[${this.name}] ${clean}`)
                }
            },
            logger: options.logger,
        })
    }

    /** 子进程是否在运行。 */
    get isRunning(): boolean {
        return this.guard.isRunning
    }

    /** 已握手的端口；未就绪为 undefined。 */
    get port(): number | undefined {
        return this._port
    }

    /** 启动子进程并等待端口握手。已就绪（运行中且已握手）为幂等空操作。 */
    async start(): Promise<void> {
        // 幂等：已在运行且握过手 → 直接返回。否则重复启用会重置 _port，
        // 而握手行早已被消费，waitForHandshake 必然 15s 超时误报「启动失败」。
        if (this.guard.isRunning && this._port !== undefined) return
        this._port = undefined
        this.baseUrl = undefined
        this.guard.start()
        await this.waitForHandshake()
    }

    /** 轮询等待握手行（直到超时）。 */
    private waitForHandshake(): Promise<void> {
        if (this._port !== undefined) return Promise.resolve()
        const deadline = Date.now() + this.handshakeTimeoutMs
        return new Promise<void>((resolve, reject) => {
            const poll = (): void => {
                if (this._port !== undefined) {
                    resolve()
                    return
                }
                if (Date.now() >= deadline) {
                    reject(new Error(`[NodeServiceProcess] 端口握手超时：${this.name}`))
                    return
                }
                setTimeout(poll, 100)
            }
            poll()
        })
    }

    /** 调子进程 HTTP RPC：POST <baseUrl><path>，body 为 JSON；信封解析后返回 value。 */
    async call<T>(path: string, body?: unknown): Promise<T> {
        const base = this.baseUrl
        if (!base) {
            throw new Error(`[NodeServiceProcess] 服务未就绪：${this.name}`)
        }
        let res: Response
        try {
            res = await fetch(base + path, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(body ?? {}),
            })
        } catch (e) {
            throw new Error(`[NodeServiceProcess] RPC 连接失败：${this.name} ${path}（${String(e)}）`)
        }
        if (!res.ok) {
            throw new Error(`[NodeServiceProcess] HTTP ${res.status}：${this.name} ${path}`)
        }
        let data: RpcEnvelope<T>
        try {
            data = (await res.json()) as RpcEnvelope<T>
        } catch {
            throw new Error(`[NodeServiceProcess] 非 JSON 响应：${this.name} ${path}`)
        }
        if (!data.ok) {
            throw new Error(`[NodeServiceProcess] RPC 错误：${this.name} ${path} ${data.error?.message ?? ''}`)
        }
        return data.value as T
    }

    /** 停止并等待退出（手动停止后不再自动重启）。 */
    stop(timeoutMs?: number): Promise<void> {
        return this.guard.stop(timeoutMs)
    }

    /**
     * 标记「有意停止」：之后子进程退出不再被 ProcessGuard 自动重启。
     * 供优雅停止协议使用（先标记再发 /stop，防主动退出被误判为崩溃而拉起）；
     * 显式 start() 会自动清除该标记。
     */
    markManualStop(): void {
        this.guard.markManualStop()
    }

    /** 订阅 ProcessGuard 生命周期事件。返回取消函数。 */
    on(event: 'start' | 'exit' | 'restart' | 'giveup', cb: (info: ProcessGuardExitInfo) => void): () => void {
        return this.guard.on(event, cb)
    }
}
