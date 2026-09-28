/**
 * SaaS 控制面 HTTP 客户端（工作节点侧）。
 *
 * 由 `dasep-remote-client` 创建**全局单例**并注入 cordis 上下文（`ctx.dasepHttp`）；
 * 其它业务插件通过 `DasepHttpClient.getGlobal()` 或 `ctx.dasepHttp` 取用。
 *
 * 本地单机模式（只加载 `dasep-local-manager`）下没人创建它，
 * `getGlobal()` 返回 `undefined`，调用方据此走「跳过」分支。
 */

export interface DasepClientOption {
    baseUrl: string
    serviceToken: string
    requestTimeout: number
}

export interface DasepRequestOptions {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
    body?: unknown
    headers?: Record<string, string>
    /** 覆盖实例默认超时（ms） */
    timeoutMs?: number
    signal?: AbortSignal
}

/** 统一返回体：网络层失败也不抛，交给调用方判空。 */
export interface DasepRequestResult<T> {
    ok: boolean
    status: number
    data?: T
    error?: string
}

export class DasepHttpClient {
    public readonly baseUrl: string
    public readonly serviceToken: string
    public readonly requestTimeout: number

    constructor(opt: DasepClientOption) {
        // 去掉结尾斜杠，后面拼 path 时统一以 / 开头
        this.baseUrl = String(opt.baseUrl ?? '').replace(/\/+$/, '')
        this.serviceToken = opt.serviceToken
        this.requestTimeout = opt.requestTimeout
    }

    /** 拼完整 URL。path 允许带或不带前导斜杠。 */
    private urlOf(path: string): string {
        const p = path.startsWith('/') ? path : `/${path}`
        return `${this.baseUrl}${p}`
    }

    /** 发一次请求。GET 不带 body。 */
    public async request<T = unknown>(path: string, opt: DasepRequestOptions = {}): Promise<DasepRequestResult<T>> {
        const timeoutMs = opt.timeoutMs ?? this.requestTimeout
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        // 外部 signal 也接进来：DSH 侧取消时能一起收手
        const onAbort = () => controller.abort()
        opt.signal?.addEventListener('abort', onAbort)
        try {
            const headers: Record<string, string> = {
                accept: 'application/json',
                ...(opt.body === undefined ? {} : { 'content-type': 'application/json' }),
                ...(this.serviceToken ? { authorization: `Bearer ${this.serviceToken}` } : {}),
                ...(opt.headers ?? {}),
            }
            const res = await fetch(this.urlOf(path), {
                method: opt.method ?? 'GET',
                headers,
                ...(opt.body === undefined ? {} : { body: JSON.stringify(opt.body) }),
                signal: controller.signal,
            })
            const text = await res.text()
            let data: unknown
            if (text.length > 0) {
                try {
                    data = JSON.parse(text)
                } catch {
                    // 非 JSON 响应（网关错误页等）：保留原文前 200 字符便于排查
                    return { ok: false, status: res.status, error: `non-JSON response: ${text.slice(0, 200)}` }
                }
            }
            if (!res.ok) {
                return { ok: false, status: res.status, error: `HTTP ${res.status} ${res.statusText}` }
            }
            return { ok: true, status: res.status, data: data as T }
        } catch (err) {
            const aborted = err instanceof Error && err.name === 'AbortError'
            return {
                ok: false,
                status: 0,
                error: aborted ? `request timed out after ${timeoutMs}ms` : (err as Error)?.message ?? String(err),
            }
        } finally {
            clearTimeout(timer)
            opt.signal?.removeEventListener('abort', onAbort)
        }
    }

    public async get<T = unknown>(path: string, opt: Omit<DasepRequestOptions, 'method' | 'body'> = {}): Promise<DasepRequestResult<T>> {
        return this.request<T>(path, { ...opt, method: 'GET' })
    }

    public async post<T = unknown>(path: string, body?: unknown, opt: Omit<DasepRequestOptions, 'method' | 'body'> = {}): Promise<DasepRequestResult<T>> {
        return this.request<T>(path, { ...opt, method: 'POST', body })
    }

    /** 探活：连得上且返回 2xx 即视为在线。 */
    public async health(): Promise<boolean> {
        const res = await this.get('/health', { timeoutMs: Math.min(this.requestTimeout, 3000) })
        return res.ok
    }

    private static _globalInstance: DasepHttpClient | undefined

    /** 设置全局实例，由 dasep-remote-client 调用；传 undefined 即撤销。 */
    public static setGlobal(inst: DasepHttpClient | undefined) {
        DasepHttpClient._globalInstance = inst
    }

    /** 业务插件获取全局 http 客户端；本地单机模式下为 undefined。 */
    public static getGlobal(): DasepHttpClient | undefined {
        return DasepHttpClient._globalInstance
    }
}
