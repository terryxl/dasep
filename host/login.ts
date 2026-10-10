import type { DasepContext, LoginRequestDto, LoginResponseDto } from 'dasep-common'
import { DasepHttpClient, logCatch, logEnter, logExit, setSession } from 'dasep-common'
import { LoginSdk } from '../dasep-plugins/control-security/dasep-remote-client/src/sdk/login-sdk.ts'
import { readSaasConfig } from '../dasep-plugins/control-security/dasep-remote-client/src/sdk/saas-config.ts'
import {
    installModelSdk,
    installTelemetrySdk,
    installAuthorizationSdk,
} from '../dasep-plugins/control-security/dasep-remote-client/src/index.ts'
import { writeRefreshToken } from './refresh.ts'
import { initSession, type InitSessionResult } from './init.ts'

/**
 * host —— 登录桥（账号密码换 token → 凭据落位 → 登录态 → 全局客户端 → 云端 SDK → 初始化编排）。
 *
 * 桌面版登录入口。把「登录」这一件事从零到就绪收口到一处：
 *
 *  1. `LoginSdk.login(username, password)` → 云端返回 token + refreshToken + 身份 + 基础信息 + MAC 密钥
 *     （密码 HTTPS 明文上行，云端存加盐哈希；登录接口免 MAC——此时还没有可签名的东西）。
 *  2. **凭据落位**（crypto.zh.md §6）：
 *     - `token` → `ctx.dasepSecrets.setAccessToken()`（内存机密存储，短生命周期）
 *     - `refreshToken` → 钥匙串 `setRefreshToken()`（唯一需要 at-rest 保护的凭据）
 *  3. `setSession(...)`：写进程内登录态（身份 + 基础信息）——此后 HTTP 客户端 / 向量 / 审计
 *     都从这里取身份归属，不再各自持有副本。**令牌不进登录态**（归 secrets）。
 *  4. 建全局 `DasepHttpClient`：`setGlobal` + 注入 `ctx.dasepHttp`——带 token（Bearer）、
 *     固定身份与 MAC 密钥，之后的请求自动签名 + scope 头。
 *  5. 装配云端 SDK：`installModelSdk` / `installTelemetrySdk` / `installAuthorizationSdk`
 *     （基于全局客户端，云端连通才装配，本地单机自然跳过）。
 *  6. `initSession(ctx)`：模型配置拉取 + 授权清单刷新 + 遥测标记（单步失败不阻断）。
 *
 * 单机版**不登录**：`saas.baseUrl` 为空 → `LoginSdk` 直接返回 `ok:false`，宿主按「本地单机」
 * 处理，不装配云端链路。这正是单机与云端的唯一分叉点，之后 `initSession` 内部判空即可。
 *
 * 日志（ui-impl.zh.md §14）：入口 / 出口 + 每个关键步骤 + 异常（含调用栈）落 app.log。
 * **不打印密码 / token 明文**——fields 只放身份标识与布尔状态。
 */

export interface LoginOptions {
    /** 管控面地址；缺省读 `config/app.json` 的 `saas.baseUrl` */
    baseUrl?: string
    /** 登录请求超时（ms）；缺省读 `saas.requestTimeoutMs` */
    timeoutMs?: number
    /** 已构造的 HTTP 客户端（测试注入用）；缺省登录成功后新建 */
    httpClient?: DasepHttpClient
}

export interface LoginAndInitResult {
    ok: boolean
    /** 登录成功后的身份 + 凭据（凭据只在内存 / 钥匙串，不落明文盘） */
    session?: LoginResponseDto
    /** 登录成功后的初始化编排结果（`initSession`） */
    init?: InitSessionResult
    /** 失败原因（网络 / 非 2xx / 非 JSON / 云端拒绝） */
    error?: string
}

export async function loginAndInit(
    ctx: DasepContext,
    creds: LoginRequestDto,
    opts: LoginOptions = {},
): Promise<LoginAndInitResult> {
    const where = { file: 'host/login.ts', fn: 'loginAndInit' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where, { username: creds.username, baseUrl: opts.baseUrl ?? '(config)' })

    const saas = readSaasConfig()
    const baseUrl = opts.baseUrl ?? saas.baseUrl

    // 1) 登录（免 MAC，裸 fetch；密码 HTTPS 明文上行）
    if (!baseUrl) {
        ctx.dasepLogger?.info('未配置 saas.baseUrl，跳过云端登录（本地单机）')
        logExit(ctx.dasepLogger, where, startedAt, { result: 'skip-no-baseUrl' })
        return { ok: false, error: '未配置 saas.baseUrl，无法登录云端（本地单机无需登录）' }
    }
    const sdk = new LoginSdk({ baseUrl, timeoutMs: opts.timeoutMs ?? saas.requestTimeoutMs })
    let res: Awaited<ReturnType<LoginSdk['login']>>
    try {
        res = await sdk.login(creds)
    } catch (error) {
        // 网络层抛出（fetch 失败等）：先落日志（含 stack + 调用栈），再原样上抛
        logCatch(ctx.dasepLogger, { ...where, fn: 'loginAndInit.sdk.login' }, error, { baseUrl })
        logExit(ctx.dasepLogger, where, startedAt, { result: 'throw', stage: 'sdk.login' })
        throw error
    }
    if (!res.ok || !res.data) {
        logCatch(ctx.dasepLogger, { ...where, fn: 'loginAndInit.sdk.login' }, new Error(res.error ?? '未知错误'), {
            baseUrl,
        })
        logExit(ctx.dasepLogger, where, startedAt, { result: 'fail', reason: res.error ?? '未知错误' })
        return { ok: false, error: res.error ?? '登录失败' }
    }
    const s = res.data
    ctx.dasepLogger?.info(`[login] 云端鉴权通过（merchantId=${s.merchantId} userId=${s.userId}）`)

    // 2) 凭据落位（crypto.zh.md §6）：
    //    token → 内存机密存储（短生命周期）；refreshToken → 钥匙串优先、不可用降级内存
    //    （降级到内存非 at-rest，进程退出即消失，仅本次会话可续期；见 refresh.ts）
    ctx.dasepSecrets?.setAccessToken(s.token)
    const stored = await writeRefreshToken(ctx, s.refreshToken)
    ctx.dasepLogger?.info(`[login] refresh_token 已落位（${stored.stored === 'keychain' ? '钥匙串' : '内存降级'}）`)

    // 3) 写进程内登录态（身份 + 基础信息；令牌不进登录态，归 secrets）
    setSession({
        merchantId: s.merchantId,
        departmentId: s.departmentId,
        userId: s.userId,
        requestMacKey: s.requestMacKey,
        loggedInAt: Date.now(),
        name: s.name,
        departmentName: s.departmentName,
        companyName: s.companyName,
        employeeNo: s.employeeNo,
    })

    // 4) 建全局 HTTP 客户端（自动 MAC + scope 头 + Bearer）
    const client =
        opts.httpClient ??
        new DasepHttpClient({
            baseUrl,
            serviceToken: s.token,
            requestTimeout: opts.timeoutMs ?? saas.requestTimeoutMs,
            identity: { merchantId: s.merchantId, departmentId: s.departmentId, userId: s.userId },
            requestMacKey: s.requestMacKey,
            // 网络闸门：离线短路所有经此全局 client 的请求（不发起）。ctx.dasepNetwork 未装配 → 放行。
            networkGuard: () => ctx.dasepNetwork?.isOnline() ?? true,
        })
    DasepHttpClient.setGlobal(client)
    ctx.dasepHttp = client

    // 5) 装配云端 SDK（基于全局客户端；云端连通才装配）。
    //    把登录用的 baseUrl 显式传入——SDK 装配与登录同一地址，不重复读 config。
    installModelSdk(ctx, { baseUrl, timeoutMs: opts.timeoutMs ?? saas.requestTimeoutMs })
    installTelemetrySdk(ctx, { baseUrl })
    installAuthorizationSdk(ctx, { baseUrl })

    // 6) 初始化编排（模型配置 / 授权 / 遥测；单步失败不阻断）
    const init = await initSession(ctx)

    ctx.dasepLogger?.info(`[login] 登录成功：身份 ${s.merchantId}/${s.userId}，凭据已落位、云端 SDK 已装配`)
    if (init.errors.length > 0) {
        ctx.dasepLogger?.warn(
            `[login] 初始化编排有 ${init.errors.length} 个步骤失败（不阻断登录）：${init.errors.map(e => e.step).join(', ')}`,
        )
    }

    logExit(ctx.dasepLogger, where, startedAt, { result: 'ok', initErrors: init.errors.length })
    return { ok: true, session: s, init }
}
