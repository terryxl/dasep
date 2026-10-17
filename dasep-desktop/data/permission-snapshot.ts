/**
 * 拉取用户权限 —— mock 版入口（**唯一取数点**）。
 *
 * ## 职责
 *
 * 把「当前用户权限整包」从**数据来源层**取出来，喂给判定侧（F2 / F5）。
 * - 当前实现 = 同步返回 mock 常量（`permission-catalog.ts` 的授权 + 目录 +
 *   `approval-policy.ts` 的审批策略 + 共用信封）；
 * - 接云端时**只改这一个函数**（换成一次 `GET /api/v1/authorization/assets` +
 *   `GET /api/v1/approval/policy` 的 fetch + 合并），调用方与下游判定**零改动**。
 *
 * ## 形状（wire 即领域，§6.0 原则 3）
 *
 * 整包按对象模型**扁平展开**（不是嵌 `scope` 子对象）：头部 = `PermissionScope` +
 * `RevisionStamp`（`roles/teamIds/policyRevision` 已补），正文 = 授权清单 + 目录
 * 四类 + 审批策略。与 `AuthorizedAssetsDto` / `ApprovalPolicyDto` 的 wire 形状对齐，
 * 判定侧（`decideApproval`）按此入参。
 *
 * ## 为什么是"函数"而不是"常量"
 *
 * 语义上是**拉取动作**：未来要在这里做缓存 / revision 比对 / 快照落盘 / 失败降级，
 * 常量形态承载不了这些行为；现在先用纯同步 mock 把调用面定死。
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
import { APPROVAL_POLICY, POLICY_REVISION } from './approval-policy.ts'
import { ASSETS, CONNECTORS, CURRENT_SCOPE, OPERATIONS, VIEWS } from './permission-catalog.ts'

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

/**
 * 拉取当前用户权限整包（mock 同步版）。
 *
 * ⚠️ 返回值是**同一份对象模型**的投影，不是独立的数据副本 —— 判定侧只读消费，
 * 不做原地修改（写操作请走各自的 store）。
 */
export function fetchUserPermissionSnapshot(): UserPermissionSnapshot {
    return {
        scope: CURRENT_SCOPE,
        revision: POLICY_REVISION,
        assets: ASSETS,
        connectors: CONNECTORS,
        views: VIEWS,
        operations: OPERATIONS,
        approvalPolicy: APPROVAL_POLICY,
    }
}
