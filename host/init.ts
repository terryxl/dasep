import type { DasepContext, AuthorizationRefreshResult, ModelConfigRefreshResult, ModelSyncErrorKind } from 'dasep-common'
import { logCatch, logEnter, logExit } from 'dasep-common'
import { refreshModelConfig } from '../dasep-plugins/ai-capability/dasep-model-router/src/sections/install.ts'
import { refreshPermissions, type PermissionRefreshResult } from './permissions.ts'

/**
 * host —— 初始化桥（登录 / 桌面版打开后的编排）。
 *
 * 把「每次重启、登录后要主动调用的初始化」收口到一处，供桌面宿主在打开 / 登录流程
 * 里调用（CHECKLIST.md I 节）。编排原则：
 *
 *  - **经 ctx 服务 / 已装配函数编排，不感知底层是云端还是单机**——各动作内部自行判空：
 *    有 `ctx.dasepModelSdk` 才拉模型配置、有 `ctx.dasepRbac` 才刷授权，单机自动跳过。
 *  - **单步失败不阻断其它步骤**：记录到 `errors`，宿主据此决定是否提示用户，而不是
 *    让整个初始化崩溃。
 *  - 不静默假装成功：`errors` 非空即代表有未完成的初始化，宿主应展示。
 *
 * 日志（ui-impl.zh.md §14 / 用户要求）：函数入口 / 出口 + 每个关键步骤 + 异常（含调用栈）
 * 都落 `~/.dasep/logs/<日期>/app.log`，定位标签统一 `host/init.ts#initSession()`。
 */

/** 初始化结果，供宿主登记 / 展示。 */
export interface InitSessionResult {
    /** 实际执行的步骤（含跳过项，如 `model-config:skip` / `authorization:skip`）。 */
    steps: string[]
    /** 模型配置是否成功刷新（云端 SDK 存在且拉到 registry 时 true）。 */
    modelRefreshed: boolean
    /** 模型同步详情（revision / tenantId / 时间 / 失败分类），供桌面壳展示"上次同步"。 */
    modelSync?: ModelConfigRefreshResult
    /** 授权刷新结果（rbac 执行时存在；单机无 rbac 时 undefined）。 */
    authorization?: AuthorizationRefreshResult
    /** 权限拉取结果（有权限 SDK 时存在；单机无 remote-client 时 undefined）。 */
    permission?: PermissionRefreshResult
    /** 失败步骤清单：{ step, error }；非空即代表初始化未完全成功。 */
    errors: { step: string; error: unknown }[]
}

/**
 * 把模型同步失败分类登记为 {@link ModelSyncErrorKind}，供桌面壳向用户说明失败原因。
 * 按错误消息启发式识别：DEK / bundle 拉取失败多为网络；解密 AUTH_FAILED；解析类 MALFORMED。
 */
export function classifyModelSyncError(err: unknown): ModelSyncErrorKind {
    const msg = err instanceof Error ? err.message : String(err)
    const lower = msg.toLowerCase()
    if (msg.includes('AUTH_FAILED') || /auth/i.test(msg)) return 'AUTH_FAILED'
    if (/(fetch|network|refused|timeout|econn|etimedout|socket|abort)/i.test(lower)) return 'NETWORK'
    if (/(json|parse|malformed|syntax)/i.test(lower)) return 'MALFORMED'
    return 'UNKNOWN'
}

/**
 * 登录 / 桌面版打开后的初始化编排。
 *
 * 步骤：
 *  1. **模型配置**：`refreshModelConfig`（model-router）——有 `ctx.dasepModelSdk` 走云端
 *     拉取（取 DEK → 取 bundle → 解密 → 装配内存登记表 + 写 DSH settings）；单机走 DSH
 *     自配，标记 `skip`。
 *  2. **授权清单**：`ctx.dasepRbac.refresh()`——有 rbac（云端授权体系）刷授权清单到内存 +
 *     快照兜底；单机无 rbac 标记 `skip`。
 *  3. **权限清单**：`refreshPermissions`——有 `ctx.dasepPermissionSdk` 拉当前用户全部
 *     系统级权限（维护私人/企业知识库等）写内存；单机无 SDK 标记 `skip`。
 *  4. **遥测**：无主动动作（采集在会话期由 dasep-telemetry 消费，上报经 ctx.dasepTelemetrySdk），
 *     标记 `telemetry` 以记录初始化已走到这一步。
 */
export async function initSession(ctx: DasepContext): Promise<InitSessionResult> {
    const where = { file: 'host/init.ts', fn: 'initSession' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where)

    const result: InitSessionResult = { steps: [], modelRefreshed: false, errors: [] }

    // 1) 模型配置（云端主动拉取 / 单机 DSH 自配）
    if (ctx.dasepModelSdk) {
        result.steps.push('model-config')
        try {
            const sync = await refreshModelConfig(ctx)
            result.modelSync = sync ?? { ok: false, applied: false, syncedAt: Date.now(), errorKind: 'UNKNOWN' }
            result.modelRefreshed = !!sync?.applied
            ctx.dasepLogger?.info(
                `模型配置已拉取（云端 registry${sync?.applied ? '' : '，revision 未变跳过（幂等）'}）`,
            )
        } catch (error) {
            result.modelSync = {
                ok: false,
                applied: false,
                syncedAt: Date.now(),
                errorKind: classifyModelSyncError(error),
            }
            result.errors.push({ step: 'model-config', error })
            logCatch(ctx.dasepLogger, { ...where, fn: 'initSession.model-config' }, error, {
                kind: classifyModelSyncError(error),
            })
        }
    } else {
        result.steps.push('model-config:skip') // 单机：模型配置走 DSH 自带
        ctx.dasepLogger?.info('模型配置走 DSH 自带（单机，无云端 registry）')
    }

    // 2) 授权清单（云端授权体系刷新；单机无 rbac）
    if (ctx.dasepRbac) {
        result.steps.push('authorization')
        try {
            result.authorization = await ctx.dasepRbac.refresh()
            ctx.dasepLogger?.info('授权清单已刷新')
        } catch (error) {
            result.errors.push({ step: 'authorization', error })
            logCatch(ctx.dasepLogger, { ...where, fn: 'initSession.authorization' }, error)
        }
    } else {
        result.steps.push('authorization:skip') // 单机：无资源授权体系
        ctx.dasepLogger?.info('无授权清单（单机，无 rbac）')
    }

    // 3) 权限清单（云端主动拉取写内存；单机无 SDK 跳过）
    if (ctx.dasepPermissionSdk) {
        result.steps.push('permission')
        try {
            result.permission = await refreshPermissions(ctx)
            ctx.dasepLogger?.info('权限清单已拉取')
        } catch (error) {
            result.errors.push({ step: 'permission', error })
            logCatch(ctx.dasepLogger, { ...where, fn: 'initSession.permission' }, error)
        }
    } else {
        result.steps.push('permission:skip') // 单机：无权限管控
        ctx.dasepLogger?.info('无权限清单（单机，无权限管控）')
    }

    // 4) 遥测就绪标记（采集 / 上报在会话期进行）
    result.steps.push('telemetry')
    ctx.dasepLogger?.info('初始化编排完成（遥测就绪）')

    logExit(ctx.dasepLogger, where, startedAt, {
        steps: result.steps.join(','),
        errors: result.errors.length,
    })
    return result
}
