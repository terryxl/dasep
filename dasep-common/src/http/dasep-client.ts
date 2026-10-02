/**
 * SaaS 控制面 HTTP 客户端（工作节点侧）。
 *
 * 由 `dasep-remote-client` 创建**全局单例**并注入 cordis 上下文（`ctx.dasepHttp`）；
 * 其它业务插件通过 `DasepHttpClient.getGlobal()` 或 `ctx.dasepHttp` 取用。
 *
 * 本地单机模式（无 `dasep-remote-client` / 未登录）下没人创建它，
 * `getGlobal()` 返回 `undefined`，调用方据此走「跳过」分支。
 *
 * ## 租户标识在这一层统一附加
 *
 * 构造时传入的 {@link RequestIdentity}（商户 id + 部门 id + 用户 id）会被
 * **自动附加到每次请求**：商户与部门进 header
 * （`x-dasep-merchant-id` / `x-dasep-department-id`）与 JSON body 顶层，
 * 用户 id 只进摘要（不单独发头——它不是路由参数，是防冒用维度）。
 *
 * 为什么在这一层而不是让每个 API 方法自己加：
 * 1. **收口点唯一。** 每加一个端点就手写一遍租户标识，迟早有一个漏掉——
 *    而漏掉的后果是跨商户数据泄漏，且不报错。
 * 2. **漏不掉。** 想漏就得显式覆盖，既有代码写的是「不带租户」，不是「忘了带」。
 * 3. **调用方参数里没有这三个字段**，所以调用方**没有机会**指定别人的身份。
 *
 * ⚠️ 客户端带上租户标识**不等于**隔离成立：真正的隔离必须在云端按登录态做，
 * 且**不信任**客户端传来的值。这里带上去是让云端**能**隔离。
 */

import { getSession } from '../session/session.ts'
import {
    identityOf,
    validateIdentity,
    type RequestIdentity,
    type VectorScope,
} from '../types/session.types.ts'
import { computeMac, isExempt, MAC_ALG } from './request-mac.ts'

/** 请求摘要的头名。 */
export const MAC_HEADERS = {
    timestamp: 'x-dasep-ts',
    signature: 'x-dasep-signature',
    alg: 'x-dasep-sign-alg',
} as const

export interface DasepClientOption {
    baseUrl: string
    serviceToken: string
    requestTimeout: number
    /**
     * 调用身份（商户 + 部门 + 用户）。**默认从登录态取**，一般不用传。
     *
     * 只有两种情况要显式传：
     *  1. **登录请求本身**——此时还没有登录态（先有鸡还是先有蛋）；
     *  2. **服务级调用**——如安装上报，用 `svc:install` 这样的服务账号 id。
     *
     * 传了就以它为准，不传则**每次请求时**读当前登录态：
     * 登出/换账号立刻生效，不会拿旧身份继续发请求。
     */
    identity?: RequestIdentity
    /**
     * 供云端重算摘要的**共享密钥**（与用户令牌不同的那把）。
     *
     * 留空表示**不做摘要**（见下方警告）。只在本地单机模式成立——
     * 接了云端就应该有，否则请求会被云端拒。
     */
    requestMacKey?: string
    /**
     * 网络闸门：`request` 发起前调用，返回 `false`（离线）则**短路不发起**，
     * 直接返回 `{ ok:false, status:0, error:'网络离线…' }`。由宿主装配的
     * `ctx.dasepNetwork.isOnline` 注入；未传则不拦截（单机 / 无网络检测）。
     */
    networkGuard?: () => boolean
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
    /** 构造时显式指定的身份；不给则每次请求从登录态取。 */
    private readonly fixedIdentity?: RequestIdentity
    /** 请求摘要密钥（hex）。未配置时本地单机模式不发摘要头。 */
    private readonly macKey?: string
    /** 网络闸门（离线短路，见构造选项）。 */
    private readonly networkGuard?: () => boolean

    constructor(opt: DasepClientOption) {
        if (opt.identity) {
            const bad = validateIdentity(opt.identity)
            if (bad) throw new Error(`[dasep-http] 调用身份非法：${bad}`)
            // 拷贝一份：防调用方事后改原对象，导致已发请求的身份与预期不符
            this.fixedIdentity = { ...opt.identity }
        }
        if (opt.requestMacKey) {
            if (!/^[0-9a-fA-F]{64}$/.test(opt.requestMacKey)) {
                throw new Error(
                    '[dasep-http] requestMacKey 必须是 64 位十六进制（32 字节）',
                )
            }
        }
        // 去掉结尾斜杠，后面拼 path 时统一以 / 开头
        this.baseUrl = String(opt.baseUrl ?? '').replace(/\/+$/, '')
        this.serviceToken = opt.serviceToken
        this.requestTimeout = opt.requestTimeout
        this.macKey = opt.requestMacKey
        this.networkGuard = opt.networkGuard
    }

    /**
     * 本次请求用的身份：显式指定的优先，否则取当前登录态。
     *
     * 两者都没有时**抛错**而不是「不带租户也放行」——那等于默认所有请求
     * 都无租户约束，而漏掉租户的后果是跨商户泄漏。
     */
    identity(): RequestIdentity {
        if (this.fixedIdentity) return this.fixedIdentity
        const live = identityOf(getSession())
        if (!live) {
            throw new Error(
                '[dasep-http] 尚未登录且未显式指定身份：请先登录，或在构造时传 identity',
            )
        }
        return live
    }

    /** 当前身份下的存储归属（商户 + 部门）。 */
    scope(): VectorScope {
        const id = this.identity()
        return { merchantId: id.merchantId, departmentId: id.departmentId }
    }

    /** 发起请求的用户 id，参与请求摘要。 */
    get userId(): string {
        return this.identity().userId
    }

    /** 拼完整 URL。path 允许带或不带前导斜杠。 */
    private urlOf(path: string): string {
        const p = path.startsWith('/') ? path : `/${path}`
        return `${this.baseUrl}${p}`
    }

    /**
     * 把租户范围并入请求体顶层。
     *
     * 只对**对象** body 生效：数组 body（批量写点）套对象就坏了，
     * 而那类请求靠 header 里的 scope 已经够。
     *
     * ⚠️ 调用方 body 里的 scope 字段若与本层不同，**抛错**而不是让调用方覆盖。
     * 一旦允许覆盖，隔离就形同虚设。
     */
    private withScope(body: unknown, scope: VectorScope): unknown {
        if (body === null || typeof body !== 'object' || Array.isArray(body)) return body
        const obj = body as Record<string, unknown>
        for (const k of ['merchantId', 'departmentId'] as const) {
            if (obj[k] !== undefined && obj[k] !== scope[k]) {
                throw new Error(
                    `[dasep-http] 请求体试图覆盖 ${k}（${obj[k]} ≠ ${scope[k]}）：` +
                    '租户范围只能由本层决定',
                )
            }
        }
        return { merchantId: scope.merchantId, departmentId: scope.departmentId, ...obj }
    }

    /**
     * 算请求摘要头。
     *
     * 摘要覆盖**最终发出的 path 与 body**——即加上 scope 之后的那份，
     * 否则云端按收到的内容重算会对不上。
     *
     * 免签路径（向量接口）返回空对象：照发不误，只是不带摘要头。
     */
    private macHeaders(
        id: RequestIdentity,
        method: string,
        path: string,
        body: unknown,
    ): Record<string, string> {
        if (!this.macKey) return {}
        if (isExempt(path)) return {}
        const timestamp = Math.floor(Date.now() / 1000)
        const signature = computeMac(
            {
                merchantId: id.merchantId,
                departmentId: id.departmentId,
                userId: id.userId,
                timestamp,
                method,
                path,
                body,
            },
            this.macKey,
        )
        return {
            [MAC_HEADERS.timestamp]: String(timestamp),
            [MAC_HEADERS.signature]: signature,
            [MAC_HEADERS.alg]: MAC_ALG,
        }
    }

    /** 发一次请求。GET 不带 body。 */
    public async request<T = unknown>(path: string, opt: DasepRequestOptions = {}): Promise<DasepRequestResult<T>> {
        // ⚠️ body 归一化放在 try **之外**：`withScope` 会对「调用方试图覆盖租户」
        // 抛错，那是**编程错误/安全边界被触碰**，不是网络故障。
        // 放在 try 里会被下面的 catch-all 吞成 `ok:false`，
        // 于是一次越权尝试看起来像「网络超时」——安全检查被降级成了可忽略的失败。
        const method = opt.method ?? 'GET'
        // 网络闸门：离线短路不发起（立即失败上抛，不挂起）。放在任何解析/构造前。
        if (this.networkGuard && !this.networkGuard()) {
            return { ok: false, status: 0, error: '网络离线（dasep 网络闸门拦截，不发起请求）' }
        }
        // 身份每次解析一次并透传下去：中途登出也不会让一半字段用旧身份
        const id = this.identity()
        const scope = { merchantId: id.merchantId, departmentId: id.departmentId }
        const finalBody = this.withScope(opt.body, scope)

        const timeoutMs = opt.timeoutMs ?? this.requestTimeout
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), timeoutMs)
        // 外部 signal 也接进来：DSH 侧取消时能一起收手
        const onAbort = () => controller.abort()
        opt.signal?.addEventListener('abort', onAbort)
        try {
            const headers: Record<string, string> = {
                accept: 'application/json',
                // 租户范围随每次请求上行，调用方无需（也无法）自己带
                'x-dasep-merchant-id': scope.merchantId,
                'x-dasep-department-id': scope.departmentId,
                // 摘要头须在 body 算完之后才能算，故合并进 headers
                ...this.macHeaders(id, method, path, finalBody),
                ...(finalBody === undefined ? {} : { 'content-type': 'application/json' }),
                ...(this.serviceToken ? { authorization: `Bearer ${this.serviceToken}` } : {}),
                ...(opt.headers ?? {}),
            }
            const res = await fetch(this.urlOf(path), {
                method,
                headers,
                ...(finalBody === undefined ? {} : { body: JSON.stringify(finalBody) }),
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

    /**
     * PUT 语义用「幂等写入」——Qdrant 的 upsert、建集合都是 PUT。
     * 单独加是因为 Qdrant 侧的集合创建与点写入都只能走 PUT，
     * 而绕开 `request` 直接 `fetch` 会丢掉本类的超时/abort/非 JSON 兜底。
     */
    public async put<T = unknown>(path: string, body?: unknown, opt: Omit<DasepRequestOptions, 'method' | 'body'> = {}): Promise<DasepRequestResult<T>> {
        return this.request<T>(path, { ...opt, method: 'PUT', body })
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
