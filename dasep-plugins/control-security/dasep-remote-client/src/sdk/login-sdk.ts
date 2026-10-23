/**
 * LoginSdk —— 登录 / 刷新接口。
 *
 * 独立于 {@link DasepHttpClient}：登录请求发生时**还没有** token / MAC 密钥 /
 * 身份（MAC 无从签名、Bearer 无从附加）；刷新请求时 access_token 已过期、
 * refresh_token 是唯一凭据——所以两者都**裸 fetch**、免 MAC
 * （路径在 `request-mac.ts` 的 `EXEMPT_API_PARTS` 里豁免）。
 *
 * 登录成功后，宿主持返回的 {@link LoginResponseDto} 做三件事：
 * `setSession`（登录态）→ 建全局 {@link DasepHttpClient}（`setGlobal` + `ctx.dasepHttp`）→
 * 装配云端 SDK（模型 / 遥测 / 授权）。见 `host/login.ts` 的 `loginAndInit`。
 * 刷新成功后，宿主把新 token 写回内存机密存储、重建客户端。见 `host/refresh.ts`。
 *
 * 账号密码只在登录请求体上行一次，换回 token 后即被丢弃，不落内存、不落盘
 * （密码由 HTTPS 明文上行，云端存加盐哈希——客户端不传哈希/加密串）。
 */

import { PATH_LOGIN, PATH_REFRESH, type LoginRequestDto, type LoginResponseDto, type RefreshResponseDto } from '@dasep-ai/common'
import { readSaasConfig } from './saas-config.ts'

export interface LoginSdkOptions {
    /** 管控面地址；缺省读 `config/app.json` 的 `saas.baseUrl` */
    baseUrl?: string
    /** 单次请求超时（ms）；缺省读 `saas.requestTimeoutMs` */
    timeoutMs?: number
}

/** 认证请求结果。网络/非 2xx 一律不抛，交调用方判空。 */
export interface AuthResult<T> {
    ok: boolean
    /** 成功后的响应体 */
    data?: T
    /** 失败原因（网络 / 非 2xx / 非 JSON） */
    error?: string
    /** 非 2xx 时的 HTTP 状态码 */
    status?: number
}

export class LoginSdk {
    private readonly baseUrl: string
    private readonly timeoutMs: number

    constructor(opts: LoginSdkOptions = {}) {
        const saas = readSaasConfig()
        this.baseUrl = String(opts.baseUrl ?? saas.baseUrl).replace(/\/+$/, '')
        this.timeoutMs = opts.timeoutMs ?? saas.requestTimeoutMs
    }

    /** 登录：账号密码换 token + 身份 + 基础信息 + MAC 密钥。 */
    async login(creds: LoginRequestDto): Promise<AuthResult<LoginResponseDto>> {
        if (!this.baseUrl) {
            return { ok: false, error: '未配置 saas.baseUrl，无法登录云端（本地单机无需登录）' }
        }
        if (!creds?.username?.trim() || !creds?.password) {
            return { ok: false, error: '登录需要 username 与 password' }
        }
        return this.postJson<LoginResponseDto>(PATH_LOGIN, creds)
    }

    /** 刷新：refresh_token 换新 token（access_token 过期后调用）。免 MAC。 */
    async refresh(refreshToken: string): Promise<AuthResult<RefreshResponseDto>> {
        if (!this.baseUrl) {
            return { ok: false, error: '未配置 saas.baseUrl，无法刷新令牌（本地单机无需刷新）' }
        }
        if (!refreshToken?.trim()) {
            return { ok: false, error: '刷新需要 refresh_token（未登录或凭据已失效，请重新登录）' }
        }
        return this.postJson<RefreshResponseDto>(PATH_REFRESH, { refreshToken })
    }

    /** 统一的免 MAC POST（登录 / 刷新共用）。 */
    private async postJson<T>(path: string, body: unknown): Promise<AuthResult<T>> {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), this.timeoutMs)
        try {
            const res = await fetch(`${this.baseUrl}${path}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify(body),
                signal: controller.signal,
            })
            const text = await res.text()
            let data: unknown
            if (text.length > 0) {
                try {
                    data = JSON.parse(text)
                } catch {
                    return { ok: false, status: res.status, error: `non-JSON response: ${text.slice(0, 200)}` }
                }
            }
            if (!res.ok) {
                return { ok: false, status: res.status, error: `HTTP ${res.status} ${res.statusText}` }
            }
            return { ok: true, data: data as T }
        } catch (err) {
            const aborted = err instanceof Error && err.name === 'AbortError'
            return {
                ok: false,
                error: aborted ? `请求超时（${this.timeoutMs}ms）` : (err as Error)?.message ?? String(err),
            }
        } finally {
            clearTimeout(timer)
        }
    }
}
