/**
 * 业务判定数据聚合 —— 桌面执行层从**统一审批中枢**取数的唯一入口。
 *
 * ## 数据来源（fail-closed）
 *
 * 判定数据（授权 ASSETS / 审批策略 / 操作目录 / 连接器目录 / 视图目录）**不再由桌面自持**：
 * 由 `dasep-business/backend/src/approval/` 的判定真源在启动时写类工具声明
 * （`ApprovalToolRegistration`，每条带 `policy` + `assets` / `operations` /
 * `connectors` / `views`）注册进审批中枢注册表（`getApprovalCenter().registry`）。
 *
 * 本文件把注册表快照**聚合**成桌面判定侧一次性消费的整包。中枢未就绪 / 注册表为空 /
 * 没有任何内联 `policy` ⇒ **抛错（fail-closed）**：判定失败绝不静默放行。
 *
 * ## 与 dasep-core provider 的关系
 *
 * 聚合逻辑与 `dasep-core/src/approval/provider.ts#createLocalApprovalDataSource` **同构**；
 * 将来接云端时换成该 provider（或云端数据源），桌面判定侧（`table-query.ts` /
 * `permission-snapshot.ts`）零改动。
 *
 * @module data/business-approval-data
 */

// ⚠️ 从 dist 相对路径导入，不用包名（dasep-desktop 未把 dasep-core 列为依赖）；
// 写法与 host/dasep-approval-store.ts 一致。
import { getApprovalCenter } from '../../dasep-core/dist/index.js'
import type {
    ApprovalPolicyDto,
    AuthorizationEntry,
    ConnectorDescriptor,
    OperationDescriptor,
    ViewDescriptor,
} from 'dasep-common'

/**
 * 桌面判定侧一次性消费的「业务判定整包」。
 *
 * `revision` 取自 `policy.revision`（`ApprovalPolicyDto extends RevisionStamp`，
 * 授权清单与策略同版）。
 */
export interface BusinessDecisionData {
    /** 当前用户被授权了什么（`allow` / `deny`）。 */
    readonly assets: readonly AuthorizationEntry[]
    /** 目录四类之①：业务系统（连接器实例）+ 模块。 */
    readonly connectors: readonly ConnectorDescriptor[]
    /** 目录四类之③：树的叶子（表单）。 */
    readonly views: readonly ViewDescriptor[]
    /** 目录四类之④：一次操作 = 一个 MCP 工具 = 一次可审批动作。 */
    readonly operations: readonly OperationDescriptor[]
    /** ★ 审批策略（所有业务声明同源，取第一条）。 */
    readonly policy: ApprovalPolicyDto
    /** 与授权同源的版本戳（= `policy.revision`）。 */
    readonly revision: string
}

/**
 * 从审批中枢注册表聚合业务判定整包（**每次判定时调用**，骨架期不缓存）。
 *
 * - 中枢未就绪 / 注册表为空 / 无内联 policy ⇒ 抛 `[approval_unavailable]`（fail-closed）；
 * - 多业务声明的 assets / operations / connectors / views 按
 *   `assetId` / `toolId` / `connectorId` / `viewId` 去重，保持注册顺序稳定；
 * - `policy` 取**第一条**带内联 policy 的声明（所有业务声明同源）。
 */
export function businessDecisionData(): BusinessDecisionData {
    const center = getApprovalCenter()
    if (center === null || center.registry.size() === 0) {
        throw new Error('[approval_unavailable] 审批中枢未就绪 / 业务判定数据未注册，本次判定失败（fail-closed）。')
    }

    const snapshot = center.registry.snapshot()
    const assets: AuthorizationEntry[] = []
    const connectors: ConnectorDescriptor[] = []
    const views: ViewDescriptor[] = []
    const operations: OperationDescriptor[] = []
    const seenAssets = new Set<string>()
    const seenConnectors = new Set<string>()
    const seenViews = new Set<string>()
    const seenOperations = new Set<string>()
    let policy: ApprovalPolicyDto | undefined

    for (const registration of snapshot.values()) {
        if (registration.assets !== undefined) {
            for (const entry of registration.assets) {
                if (seenAssets.has(entry.assetId)) continue
                seenAssets.add(entry.assetId)
                assets.push(entry)
            }
        }
        if (registration.connectors !== undefined) {
            for (const connector of registration.connectors) {
                if (seenConnectors.has(connector.connectorId)) continue
                seenConnectors.add(connector.connectorId)
                connectors.push(connector)
            }
        }
        if (registration.views !== undefined) {
            for (const view of registration.views) {
                if (seenViews.has(view.viewId)) continue
                seenViews.add(view.viewId)
                views.push(view)
            }
        }
        if (registration.operations !== undefined) {
            for (const operation of registration.operations) {
                if (seenOperations.has(operation.toolId)) continue
                seenOperations.add(operation.toolId)
                operations.push(operation)
            }
        }
        if (policy === undefined && registration.policy !== undefined) {
            policy = registration.policy
        }
    }

    if (policy === undefined) {
        throw new Error('[approval_unavailable] 审批中枢未就绪 / 业务判定数据未注册，本次判定失败（fail-closed）。')
    }

    return { assets, connectors, views, operations, policy, revision: policy.revision }
}

/**
 * 按工具 id 取该声明的审批策略主体（供 mock-connector 建单取身份字段）。
 * 未注册 / 无内联 policy ⇒ `undefined`。
 */
export function businessPolicyOf(toolId: string): ApprovalPolicyDto | undefined {
    return getApprovalCenter()?.registry.get(toolId)?.policy
}
