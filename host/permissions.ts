import { USER_PERMISSIONS_KEY, type DasepContext } from 'dasep-common'
import { logCatch, logEnter, logExit } from 'dasep-common'

/**
 * host —— 权限清单初始化桥（登录 / 桌面版打开后的编排）。
 *
 * 拉取当前用户全部系统级权限（当前含维护私人/企业知识库；后续权限并入同一 API），
 * 写入内存权威副本（`ctx.dasepSecrets` 的 `USER_PERMISSIONS_KEY`），供知识库维护插件
 * 用 `createPermissionAccess` 判定。
 *
 * 设计：
 *  - **不抛错**：云端失败返回 `degraded`（调用方据此提示），不阻断 initSession 其它步骤；
 *  - **无 SDK 即 skip**（本地单机无 remote-client，无权限管控，私人知识库默认可用）；
 *  - **写入依赖 `ctx.dasepSecrets`**，未注入时只记日志，本次函数内仍可判定（降级不静默）。
 *
 * 日志：入口 / 出口 + 异常（含调用栈）落 app.log。
 */

/** 权限拉取结果，供宿主登记 / 展示。 */
export interface PermissionRefreshResult {
    /** cloud=云端拉到并写内存；degraded=云端失败；skip=无 SDK（单机） */
    source: 'cloud' | 'degraded' | 'skip'
    /** 权限码数量（cloud 时才有） */
    count?: number
    /** 云端失败原因（degraded 时透传） */
    error?: unknown
}

/**
 * 登录 / 打开系统后主动拉取权限清单并写内存。
 *
 * @returns 拉取结果；`source` 为 `degraded`/`skip` 时调用方应显式处理（提示 / 单机放行）。
 */
export async function refreshPermissions(ctx: DasepContext): Promise<PermissionRefreshResult> {
    const where = { file: 'host/permissions.ts', fn: 'refreshPermissions' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where)

    const sdk = ctx.dasepPermissionSdk
    if (!sdk) {
        ctx.dasepLogger?.info('无权限清单 SDK（单机，无权限管控）')
        logExit(ctx.dasepLogger, where, startedAt, { source: 'skip' })
        return { source: 'skip' }
    }
    try {
        const dto = await sdk.fetchPermissions()
        if (ctx.dasepSecrets) {
            ctx.dasepSecrets.set(USER_PERMISSIONS_KEY, dto)
        } else {
            ctx.dasepLogger?.warn('内存机密存储未注入（ctx.dasepSecrets），权限清单仅本次函数内可判定')
        }
        ctx.dasepLogger?.info(`权限清单已拉取（${dto.permissions.length} 项，revision=${dto.revision}）`)
        logExit(ctx.dasepLogger, where, startedAt, { source: 'cloud', count: dto.permissions.length })
        return { source: 'cloud', count: dto.permissions.length }
    } catch (error) {
        logCatch(ctx.dasepLogger, where, error)
        logExit(ctx.dasepLogger, where, startedAt, { source: 'degraded' })
        return { source: 'degraded', error }
    }
}
