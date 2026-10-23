/**
 * 业务写类工具 → 统一审批中枢注册（dasep-business / backend / approval）。
 *
 * 本模块把 `business-catalog.ts`（判定真源）里的**写类操作**注册进 dasep-core 的
 * 统一审批中枢（`getApprovalCenter()` 单例）：注册后，模型对这些 `toolId` 的任何调用
 * 都会先过中枢的权限门（`permissions.allowedVerbs`）+ 审批门
 * （`decideApproval(policy, subject, args, catalog)`）。
 *
 * ## 注册时序约定
 *
 * - **装配方**（host 的 `dasep-approval-store`）先 `createApprovalCenter()` + `setApprovalCenter(center)`；
 * - **本 backend** 在 `apply()` 里惰性 `getApprovalCenter()` 取中枢注册业务写类声明；
 * - 中枢未就绪（`null`）⇒ `registerBusinessTools` 记 warn 并**跳过本次注册**（不抛、不静默绕过）。
 *   注册函数**幂等可重放**（同 toolId 后注册覆盖先注册）—— 中枢就绪后装配方应再调一次
 *   `registerBusinessTools(getApprovalCenter())`。
 *
 * `gate.invoke` 只消费 `policy` + `catalog` + `permissions`；`assets` / `operations` /
 * `connectors` / `views` 是给桌面执行层（同进程）从中枢取数用的 —— 骨架期每条声明都带全量
 * 判定真源（冗余可接受，桌面聚合时按 toolId / revision 去重）。
 */
import { getDefaultLogger } from '@dasep-ai/common'
import type { ApprovalCenter, ApprovalToolRegistration } from '@dasep-ai/core'
import { APPROVAL_POLICY } from '../data/approval-policy.ts'
import {
    BUSINESS_ASSETS,
    BUSINESS_CATALOG,
    BUSINESS_CONNECTORS,
    BUSINESS_OPERATIONS,
    BUSINESS_VIEWS,
} from '../data/business-catalog.ts'

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/approval/register.ts' }

/** 进程级默认 logger（惰性取用，与 backend/src/index.ts 同 scope）。 */
const log = () => getDefaultLogger('dasep-business-store')

/**
 * 构建业务写类工具声明 —— 遍历 `BUSINESS_OPERATIONS`，取写类工具：
 * `op.verb === 'update' || op.verb === 'delete'`（即 `op.writeLike` 且 capability ∈ update/delete；
 * `create` / `import` 本期不注册为审批监管工具 —— 与桌面旧闸门的监管范围一致）。
 *
 * 每条声明带全量判定真源（assets / operations / connectors / views），骨架期冗余可接受。
 */
export function buildBusinessWriteRegistrations(): ApprovalToolRegistration[] {
    return BUSINESS_OPERATIONS.filter(
        (op) => op.verb === 'update' || op.verb === 'delete',
    ).map((op): ApprovalToolRegistration => ({
        toolId: op.toolId,
        policy: APPROVAL_POLICY,
        catalog: BUSINESS_CATALOG,
        permissions: { allowedVerbs: [op.verb], maxRisk: 'high' },
        assets: BUSINESS_ASSETS,
        operations: BUSINESS_OPERATIONS,
        connectors: BUSINESS_CONNECTORS,
        views: BUSINESS_VIEWS,
    }))
}

/**
 * 把业务写类工具声明注册进审批中枢。
 *
 * @param center 审批中枢单例（`getApprovalCenter()`）；`null` = 中枢未装配。
 *
 * 中枢为 `null` 时：记 warn 说明「`dasep-approval-store` 应先装配；本次注册跳过，
 * 函数幂等可重放，中枢就绪后应再调用一次」并直接返回 —— 不抛错、不静默绕过审批。
 */
export function registerBusinessTools(center: ApprovalCenter | null): void {
    if (center === null) {
        log().warn(
            '审批中枢未就绪（getApprovalCenter() === null）：dasep-approval-store 应先装配并 setApprovalCenter；' +
                '本次业务写类工具注册跳过。注册函数幂等可重放，中枢就绪后应再调用一次 registerBusinessTools(getApprovalCenter())。',
            { where: `${WHERE.file}#registerBusinessTools` },
        )
        return
    }
    const registrations = buildBusinessWriteRegistrations()
    for (const registration of registrations) center.registry.register(registration)
    log().debug(`业务写类工具已注册进审批中枢：${registrations.length} 条`, {
        where: `${WHERE.file}#registerBusinessTools`,
        count: registrations.length,
        toolIds: registrations.map((r) => r.toolId),
    })
}
