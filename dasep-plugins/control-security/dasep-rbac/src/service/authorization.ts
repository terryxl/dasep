/**
 * dasep-rbac —— 授权拉取编排与判定（授权判定唯一 owner，plugin.zh.md §4 第 8 项）。
 *
 * ## 读入路径只有两条（A 类数据，DB-4 离线兜底）
 *
 * 登录 / 打开系统时调 `refreshAuthorizations(ctx)`：
 *  1. **云端成功** → `ctx.dasepSecrets.set(AUTHORIZED_ASSETS_KEY, dto)`（内存权威副本）
 *     + `ctx.dasepAuthorizationSnapshot?.save(dto)`（本地快照兜底）；
 *  2. **云端失败** → `ctx.dasepAuthorizationSnapshot?.load()` 读快照 → 写内存；
 *     若连快照都没有（首次 / 从未成功过）→ 返回 `source:'none'`，调用方显式降级提示。
 *
 * 业务每次判定（`DasepRbacService.canUse`）**只读内存**：从 `ctx.dasepSecrets.get`
 * 取出整包 → `createAuthorizationAccess` 构建读面 → 查。不做任何 IO。
 *
 * ## 为什么用现有内存 set/get，而不新建 store
 *
 * 授权清单不是机密，但也无需专门的存储类：内存直接用 `ctx.dasepSecrets` 的通用
 * set/get（`AUTHORIZED_ASSETS_KEY`），快照只补一个落盘 store。判定逻辑是纯函数，
 * 在 get 出的数据上工作。这样存储面保持最薄。
 */

import {
    AUTHORIZED_ASSETS_KEY,
    createAuthorizationAccess,
    type AuthorizedAssetsDto,
    type AuthorizationRefreshResult,
    type DasepAuthorizationSdk,
    type DasepContext,
    type DasepRbacService,
} from '@dasep-ai/common'

/**
 * 拉取并装配当前用户授权清单。
 *
 * 成功路径写内存（权威副本）+ 快照；失败路径走快照兜底；两者都拿不到时返回
 * `source:'none'`。未注入 SDK（本地单机）直接返回 `source:'none'`（不视为错误）。
 */
export async function refreshAuthorizations(ctx: DasepContext): Promise<AuthorizationRefreshResult> {
    const sdk: DasepAuthorizationSdk | undefined = ctx.dasepAuthorizationSdk
    const secrets = ctx.dasepSecrets
    const snapshot = ctx.dasepAuthorizationSnapshot

    if (!sdk) {
        ctx.dasepLogger?.debug('无授权清单 SDK（本地单机 / 未登录），跳过拉取')
        return { source: 'none', degraded: false }
    }

    try {
        const dto = await sdk.fetchAuthorizedAssets()
        if (secrets) secrets.set(AUTHORIZED_ASSETS_KEY, dto)
        try {
            snapshot?.save(dto)
        } catch (e) {
            // 快照写失败不阻断：内存已就位，离线兜底下次登录再补
            ctx.dasepLogger?.warn('授权清单快照写盘失败：' + (e instanceof Error ? e.message : String(e)))
        }
        return { source: 'cloud', revision: dto.revision, count: dto.assets.length, degraded: false }
    } catch (err) {
        const fallback = snapshot?.load()
        if (fallback) {
            if (secrets) secrets.set(AUTHORIZED_ASSETS_KEY, fallback)
            ctx.dasepLogger?.warn(
                '[dasep-rbac] 授权清单云端拉取失败，已回退本地快照（离线兜底）：' +
                    (err instanceof Error ? err.message : String(err)),
            )
            return {
                source: 'snapshot',
                revision: fallback.revision,
                count: fallback.assets.length,
                degraded: true,
                error: err,
            }
        }
        ctx.dasepLogger?.error(
            '[dasep-rbac] 授权清单云端拉取失败且无本地快照，授权判定将 fail-closed：' +
                (err instanceof Error ? err.message : String(err)),
        )
        return { source: 'none', degraded: true, error: err }
    }
}

/**
 * 装配授权判定服务（`ctx.dasepRbac`）。
 *
 * `canUse` 只读内存；`ready` 反映是否已拉取到清单。未装配 sdk / secrets 时
 * `refresh` 走 none、`canUse` 恒 false（fail-closed）。
 */
export function buildRbacService(ctx: DasepContext): DasepRbacService {
    const access = (): ReturnType<typeof createAuthorizationAccess> | undefined => {
        const dto = ctx.dasepSecrets?.get<AuthorizedAssetsDto>(AUTHORIZED_ASSETS_KEY)
        if (!dto || !Array.isArray(dto.assets)) return undefined
        return createAuthorizationAccess(dto.assets, dto.revision)
    }

    return {
        canUse(kind, name) {
            const a = access()
            return a !== undefined && a.canUseBy(kind, name)
        },
        ready() {
            return access() !== undefined
        },
        refresh: () => refreshAuthorizations(ctx),
    }
}
