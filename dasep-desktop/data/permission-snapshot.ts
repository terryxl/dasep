/**
 * 拉取用户权限 —— mock 版入口（**唯一取数点**）。
 *
 * ## 职责
 *
 * 把「当前用户权限整包」从**统一审批中枢**取出来，喂给判定侧（F2 / F5）。
 * - 当前实现 = 从审批中枢注册表聚合判定整包（`data/business-approval-data.ts`）：
 *   授权清单 + 目录四类 + 审批策略全部来自 backend 判定真源注册进中枢的声明；
 * - 接云端时**只改 `businessDecisionData()` 的数据源**（换成云端 fetch / provider），
 *   调用方与下游判定**零改动**。
 *
 * ## 形状（wire 即领域，§6.0 原则 3）
 *
 * 整包按对象模型**扁平展开**（不是嵌 `scope` 子对象）：头部 = `PermissionScope` +
 * `RevisionStamp`（`roles/teamIds/policyRevision` 已补），正文 = 授权清单 + 目录
 * 四类 + 审批策略。与 `AuthorizedAssetsDto` / `ApprovalPolicyDto` 的 wire 形状对齐，
 * 判定侧（`decideApproval`）按此入参。
 *
 * ## 未就绪语义（fail-closed）
 *
 * 中枢未就绪 / 判定数据未注册 ⇒ `businessDecisionData()` 抛 `[approval_unavailable]`，
 * 拉取失败 —— 判定侧不静默放行。
 */

import type {
    ApprovalPolicyDto,
    AuthorizationEntry,
    ConnectorDescriptor,
    OperationDescriptor,
    PermissionScope,
    RevisionStamp,
    ViewDescriptor,
} from 'dasep-common'
import { businessDecisionData } from './business-approval-data.ts'

/** 当前用户权限整包（拉取入口的返回形状，云端同构）。 */
export interface UserPermissionSnapshot {
    /** 主体范围（含 `roles` / `teamIds`，§6.1） */
    scope: PermissionScope
    /** 版本戳（`revision` 与授权同源；`policyRevision` 只重发策略时变） */
    revision: RevisionStamp
    /** 当前用户被授权了什么（`allow` / `deny`，5 类 kind） */
    assets: readonly AuthorizationEntry[]
    /** 目录四类之①：业务系统（连接器实例）+ 模块 */
    connectors: readonly ConnectorDescriptor[]
    /** 目录四类之③：树的叶子（表单） */
    views: readonly ViewDescriptor[]
    /** 目录四类之④：一次操作 = 一个 MCP 工具 = 一次可审批动作 */
    operations: readonly OperationDescriptor[]
    /** ★ 审批策略（rules + defaultAction + notify）—— 闸门判定「这次要不要批」的输入 */
    approvalPolicy: ApprovalPolicyDto
}

/** `businessDecisionData()` 的入参形状（与聚合整包同构）。 */
export interface BusinessDecisionInput {
    readonly assets: readonly AuthorizationEntry[]
    readonly connectors: readonly ConnectorDescriptor[]
    readonly views: readonly ViewDescriptor[]
    readonly operations: readonly OperationDescriptor[]
    readonly policy: ApprovalPolicyDto
}

/**
 * 纯函数：把「判定整包」收敛成用户权限快照。
 *
 * - `scope` / `revision` **从 policy 推导**（`ApprovalPolicyDto` 已 extends
 *   `PermissionScope` + `RevisionStamp`：merchantId/departmentId/departmentPath/userId/
 *   userName/roles/teamIds 与 revision/policyRevision/fetchedAt 一一取自 policy）；
 * - 消费方（`host/dasep-skill-guard.ts`、`tools/office/kb.ts`）签名不变，零改动。
 */
export function userPermissionSnapshotOf(data: BusinessDecisionInput): UserPermissionSnapshot {
    const policy = data.policy
    const scope: PermissionScope = {
        merchantId: policy.merchantId,
        departmentId: policy.departmentId,
        departmentPath: policy.departmentPath,
        userId: policy.userId,
        userName: policy.userName,
        roles: policy.roles,
        teamIds: policy.teamIds,
    }
    const revision: RevisionStamp = {
        revision: policy.revision,
        policyRevision: policy.policyRevision,
        fetchedAt: policy.fetchedAt,
    }
    return {
        scope,
        revision,
        assets: data.assets,
        connectors: data.connectors,
        views: data.views,
        operations: data.operations,
        approvalPolicy: policy,
    }
}

/**
 * 拉取当前用户权限整包。
 *
 * ⚠️ 中枢未就绪 / 判定数据未注册 ⇒ `businessDecisionData()` 抛错（fail-closed），
 * 不返回半成品快照。
 */
export function fetchUserPermissionSnapshot(): UserPermissionSnapshot {
    const data = businessDecisionData()
    return userPermissionSnapshotOf({
        assets: data.assets,
        connectors: data.connectors,
        views: data.views,
        operations: data.operations,
        policy: data.policy,
    })
}
