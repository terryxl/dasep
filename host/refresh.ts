import type { DasepContext } from 'dasep-common'
import { DasepHttpClient, getSession, logCatch, logEnter, logExit, setSession } from 'dasep-common'
import { LoginSdk } from '../dasep-plugins/control-security/dasep-remote-client/src/sdk/login-sdk.ts'
import { readSaasConfig } from '../dasep-plugins/control-security/dasep-remote-client/src/sdk/saas-config.ts'
import { createKeychainRefreshTokenStore } from '../dasep-storage/src/secret/factory.ts'

/**
 * host —— refresh_token 凭据读写 + 刷新换 token 链路。
 *
 * ## 凭据降级到内存（不是明文文件）
 *
 * crypto.zh.md §6 禁止的是把 refresh_token「悄悄降级成明文文件」——那是 at-rest 泄露。
 * 而**降级到内存**（进程内 `ctx.dasepSecrets`）是安全的：进程退出即消失，不落盘，
 * 只是「本次会话可续期、无法跨进程」。这是宿主**显式**策略，钥匙串存储类本身仍保持
 * 「不可用即抛」的铁律不降级。
 *
 * 写策略：钥匙串可用 → 写钥匙串并清内存降级位（正式凭据归钥匙串）；
 * 钥匙串不可用/失败 → 降级写内存。读策略：内存降级位优先，钥匙串兜底，两个都查。
 *
 * 日志：四个导出函数的入口 / 出口 + 异常（含调用栈）都落 app.log（**绝不打印 token 明文**）。
 */

/** 降级到内存时 refresh_token 在 MemorySecretStore 里的键名 */
export const REFRESH_DEGRADED_KEY = 'refresh_token_degraded'

/**
 * 写 refresh_token：钥匙串优先，不可用/失败降级到内存。
 * 两个位置**互斥**（写了钥匙串就清内存降级位），避免双写不一致。
 */
export async function writeRefreshToken(ctx: DasepContext, token: string): Promise<{ stored: 'keychain' | 'memory' }> {
    const where = { file: 'host/refresh.ts', fn: 'writeRefreshToken' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where)
    const refreshBox = createKeychainRefreshTokenStore()
    try {
        if (refreshBox.isAvailable()) {
            await refreshBox.setRefreshToken(token)
            // 正式凭据已入钥匙串，清掉可能残留的内存降级位
            ctx.dasepSecrets?.delete(REFRESH_DEGRADED_KEY)
            logExit(ctx.dasepLogger, where, startedAt, { stored: 'keychain' })
            return { stored: 'keychain' }
        }
    } catch (err) {
        logCatch(ctx.dasepLogger, { ...where, fn: 'writeRefreshToken.keychain' }, err)
    }
    // 钥匙串不可用或写入失败 → 降级内存（进程内，不落盘，仅本次会话可续期）
    ctx.dasepSecrets?.set(REFRESH_DEGRADED_KEY, token)
    logExit(ctx.dasepLogger, where, startedAt, { stored: 'memory' })
    return { stored: 'memory' }
}

/** 读 refresh_token：内存降级位优先，钥匙串兜底，两个都查。 */
export async function readRefreshToken(ctx: DasepContext): Promise<string | undefined> {
    const mem = ctx.dasepSecrets?.get<string>(REFRESH_DEGRADED_KEY)
    if (mem && mem.length > 0) return mem
    const refreshBox = createKeychainRefreshTokenStore()
    try {
        if (refreshBox.isAvailable()) {
            const k = await refreshBox.getRefreshToken()
            if (k && k.length > 0) return k
        }
    } catch (err) {
        logCatch(ctx.dasepLogger, { file: 'host/refresh.ts', fn: 'readRefreshToken' }, err)
    }
    return undefined
}

/** 清 refresh_token：钥匙串 + 内存降级位都清（登出用）。 */
export async function clearRefreshToken(ctx: DasepContext): Promise<void> {
    const refreshBox = createKeychainRefreshTokenStore()
    try {
        if (refreshBox.isAvailable()) {
            await refreshBox.clearRefreshToken()
        }
    } catch (err) {
        logCatch(ctx.dasepLogger, { file: 'host/refresh.ts', fn: 'clearRefreshToken' }, err)
    }
    ctx.dasepSecrets?.delete(REFRESH_DEGRADED_KEY)
}

export interface RefreshOptions {
    /** 管控面地址；缺省读 `config/app.json` 的 `saas.baseUrl` */
    baseUrl?: string
    /** 刷新请求超时（ms） */
    timeoutMs?: number
    /** 已构造的 HTTP 客户端（测试注入用）；缺省刷新成功后新建 */
    httpClient?: DasepHttpClient
}

export interface RefreshResult {
    ok: boolean
    /** 刷新后的新 access_token（已写入内存机密存储） */
    token?: string
    /** 刷新后生效的请求摘要密钥（云端轮换时返回新值；否则沿用旧的） */
    requestMacKey?: string
    /** 失败原因（网络 / 云端拒绝 / 无 refresh_token） */
    error?: string
}

/**
 * 刷新换 token：读 refresh_token → 调 `/auth/refresh`（免 MAC）→ 更新凭据 + 登录态 + 重建客户端。
 * 身份沿用现有登录态（刷新不换身份）。
 */
export async function refreshSession(ctx: DasepContext, opts: RefreshOptions = {}): Promise<RefreshResult> {
    const where = { file: 'host/refresh.ts', fn: 'refreshSession' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where)

    const saas = readSaasConfig()
    const baseUrl = opts.baseUrl ?? saas.baseUrl

    const refreshToken = await readRefreshToken(ctx)
    if (!refreshToken) {
        ctx.dasepLogger?.warn('没有可用的 refresh_token（未登录或凭据已失效，请重新登录）')
        logExit(ctx.dasepLogger, where, startedAt, { result: 'no-refresh-token' })
        return { ok: false, error: '没有可用的 refresh_token（未登录或凭据已失效，请重新登录）' }
    }

    const sdk = new LoginSdk({ baseUrl, timeoutMs: opts.timeoutMs ?? saas.requestTimeoutMs })
    let res: Awaited<ReturnType<LoginSdk['refresh']>>
    try {
        res = await sdk.refresh(refreshToken)
    } catch (error) {
        // 网络层抛出：先落日志（含 stack），再原样上抛
        logCatch(ctx.dasepLogger, { ...where, fn: 'refreshSession.sdk.refresh' }, error, { baseUrl })
        logExit(ctx.dasepLogger, where, startedAt, { result: 'throw' })
        throw error
    }
    if (!res.ok || !res.data) {
        logCatch(ctx.dasepLogger, { ...where, fn: 'refreshSession.sdk.refresh' }, new Error(res.error ?? '未知错误'))
        logExit(ctx.dasepLogger, where, startedAt, { result: 'fail', reason: res.error ?? '未知错误' })
        return { ok: false, error: res.error ?? '刷新失败' }
    }
    const r = res.data

    // 1) 新 access_token → 内存机密存储
    ctx.dasepSecrets?.setAccessToken(r.token)

    // 2) 云端轮换 refresh_token / requestMacKey 则更新；不返回则沿用
    let requestMacKey = getSession()?.requestMacKey
    if (r.refreshToken && r.refreshToken.length > 0) {
        await writeRefreshToken(ctx, r.refreshToken)
    }
    if (r.requestMacKey) {
        requestMacKey = r.requestMacKey
    }

    // 3) 更新登录态（身份不变，仅可能更新 MAC key）
    const cur = getSession()
    if (cur) {
        setSession({ ...cur, requestMacKey })
    }

    // 4) 重建全局客户端（新 token + 新 MAC key + 现有身份）
    const client =
        opts.httpClient ??
        new DasepHttpClient({
            baseUrl,
            serviceToken: r.token,
            requestTimeout: opts.timeoutMs ?? saas.requestTimeoutMs,
            identity: { merchantId: cur?.merchantId ?? '', departmentId: cur?.departmentId ?? '', userId: cur?.userId ?? '' },
            requestMacKey,
            // 网络闸门：离线短路（不发起）。ctx.dasepNetwork 未装配 → 放行。
            networkGuard: () => ctx.dasepNetwork?.isOnline() ?? true,
        })
    DasepHttpClient.setGlobal(client)
    ctx.dasepHttp = client

    ctx.dasepLogger?.info(`[refresh] 刷新成功，换新 token（requestMacKey ${requestMacKey ? '已生效' : '沿用'}）`)
    logExit(ctx.dasepLogger, where, startedAt, { result: 'ok', macKeyRotated: Boolean(r.requestMacKey) })
    return { ok: true, token: r.token, requestMacKey }
}
