/**
 * 审批策略相关云端 API 的 wire 报文（DTO）。
 *
 * 约定与 `model-config.dto.ts` / `authorization.dto.ts` 同：**所有与云端 SaaS 往返的报文
 * 一律放 `dasep-common/src/dtos/`**。
 *
 * ## 端点与版本
 *
 * 建议 `GET /api/v1/approval/policy`；★ 与 `/api/v1/authorization/assets`
 * **共用同一 `revision`**（§6.0）—— 否则 §3.5 的权限热更新会因两个版本号各自漂移
 * 而**静默失效**。`policyRevision` 是本包**额外**的细粒度版本（只重发策略时用）。
 *
 * ## 为什么审批要下发「规则」而授权只下发「结果」
 *
 * 见 `types/approval-policy.types.ts` 文件头（§6.0 原则 2）—— 一句话：
 * **闸门在本地**，拿不到规则就没法判「这次要不要批」。
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.4 / §6.6。
 */

import type { ApprovalAction, ApprovalRule } from './approval-policy.types.ts'
import type { PermissionScope, RevisionStamp } from './permission-scope.types.ts'

/**
 * `GET /api/v1/approval/policy` 响应（整包）。
 *
 * 头部用**扁平展开**（`extends PermissionScope, RevisionStamp`），与既有的
 * `AuthorizedAssetsDto` / `GetPermissionsDto` **保持同一形状** ——
 * 一个仓库里两种 DTO 头部长得不一样，是以后必踩的坑；且 `wire 即领域`（§6.0 原则 3）。
 */
export interface ApprovalPolicyDto extends PermissionScope, RevisionStamp {
    /**
     * 本用户生效的规则集。
     * ★ **云端已按 §3.14(b)「更严者胜」收敛过**，客户端只做**短路匹配**（自上而下、命中即停）。
     */
    rules: readonly ApprovalRule[]
    /**
     * 未命中任何规则时的默认动作。
     *
     * ★ **不含 `'approve'`** —— 默认动作不该是「全都要批」：没有审核人就会**死锁**（§6.6）。
     * 策略缺失时的降级链：**平台默认策略**（只含 L4 风险默认：写 / 导出 ⇒ `approve`）
     * → 仍拿不到 ⇒ **只读放行、写类 `block`** + 提示管理员。
     * ⚠️ **绝不能「全 `pass`」** —— 那是把审核体系变成装饰。
     */
    defaultAction: Exclude<ApprovalAction, 'approve'>
    /**
     * 通知渠道（下发，但本地本期**只实现 `desktop`**）。
     *
     * 通道是**注册式**的（`plugin.zh.md` §1.8）：桌面端 / IM / 外部 OA / 云端各自
     * `registerAnswerer(channel)`。⇒ 本期**不写**未注册渠道的占位实现。
     */
    notify?: { channels: readonly string[]; remindAfter?: string }
}
