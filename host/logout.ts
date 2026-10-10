import type { DasepContext } from 'dasep-common'
import { logCatch, logEnter, logExit } from 'dasep-common'
import { DasepHttpClient, clearSession } from 'dasep-common'
import { clearRefreshToken } from './refresh.ts'
import { disposeModelCredentials } from '../dasep-plugins/ai-capability/dasep-model-router/src/sections/install.ts'

/**
 * host —— 登出清理桥。
 *
 * 把「登出 / 会话结束」这一件事收口到一处，清空**所有内存明文与登录态**，保证无
 * at-rest 副本（crypto.zh.md §6）。清理项：
 *
 *  1. **refresh_token**：钥匙串 + 内存降级位都清（`clearRefreshToken`）。
 *  2. **内存机密存储**：`ctx.dasepSecrets.clearAll()`——access_token / 租户 DEK / 三类
 *     模型明文 Key / 授权清单 / 权限清单全部清空。
 *  3. **内存凭据桥**：`disposeModelCredentials`——`MemoryFirstCredentialProvider` 注销
 *     引用，之后的请求不再走云端统管 Key。
 *  4. **登录态**：`clearSession()`——身份 / MAC 密钥等进程内状态置空。
 *  5. **全局 HTTP 客户端**：`DasepHttpClient.setGlobal(undefined)`——后续请求不再自动
 *     携带 token / MAC / scope 头。
 *  6. **WebSocket 客户端**：`ctx.dasepWs?.close()`——断开长连接（终态，停心跳与重连）。
 *
 * 清理不抛错（每步内部 catch 记 warn，避免登出因某步失败而中断）；调用方无需 try。
 * 登出后如需再登录，走 `loginAndInit` 重新走一遍完整装配。
 */
export async function logoutSession(ctx: DasepContext): Promise<void> {
    const where = { file: 'host/logout.ts', fn: 'logoutSession' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where)
    ctx.dasepLogger?.info('[logout] 登出：清理凭据与内存明文')

    try {
        await clearRefreshToken(ctx)
    } catch (err) {
        logCatch(ctx.dasepLogger, { ...where, fn: 'logoutSession.clearRefreshToken' }, err)
    }

    ctx.dasepSecrets?.clearAll()
    disposeModelCredentials(ctx)
    ctx.dasepWs?.close()
    ctx.dasepWs = undefined
    clearSession()
    DasepHttpClient.setGlobal(undefined)
    ctx.dasepHttp = undefined

    ctx.dasepLogger?.info('[logout] 已清理：内存明文、refresh_token、登录态、全局客户端')
    logExit(ctx.dasepLogger, where, startedAt)
}
