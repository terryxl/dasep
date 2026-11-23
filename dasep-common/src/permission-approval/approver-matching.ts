/**
 * 审核人匹配（P1-4）：一张单的 `approver.resolved` 与「当前主体」是否对得上。
 *
 * ## 为什么需要它
 *
 * 之前本地只有一个人，`store.listPending()` **全量返回**，谁看都是同一张单；
 * 一旦配置把 `self.resolve` 改成 `role:admin`（或 SaaS 下发跨人规则），
 * 不做匹配就会把"别人的单"混进「待我审批」——用户点同意等于替人越权裁决。
 *
 * ## 支持的解析值（与 `ApproverSpec.resolve` 的写法一致）
 *
 * | 值 | 命中条件 |
 * |---|---|
 * | `user:current` | 恒真（"当前登录人"就是调用方；本地单用户、SaaS 已按 token 求值） |
 * | `user:<id>` | `scope.userId === id` |
 * | `role:<role>` | `scope.roles` 含该角色 |
 * | `team:<id>` | `scope.teamIds` 含该团队 |
 * | `merchant:<id>` / `tenant:<id>` | `scope.merchantId === id` |
 * | `department:<id>` / `dept:<id>` / `department-manager` | `departmentId` 等于该值，或等于 `scope.departmentId` |
 * | 其它 | **不匹配**（fail-closed：认不出的写法绝不放行） |
 *
 * @module permission-approval/approver-matching
 */

import type { PermissionScope } from './permission-scope.types.ts'

/** 单条解析值是否命中当前主体。 */
export function matchesApproverToken(token: string, scope: PermissionScope): boolean {
    const raw = typeof token === 'string' ? token.trim() : ''
    if (raw === '') return false
    if (raw === 'user:current') return true

    const colon = raw.indexOf(':')
    const kind = colon === -1 ? '' : raw.slice(0, colon).trim().toLowerCase()
    const value = colon === -1 ? '' : raw.slice(colon + 1).trim()
    if (value === '') return false

    switch (kind) {
        case 'user':
            return value === scope.userId
        case 'role':
            return (scope.roles ?? []).includes(value)
        case 'team':
            return (scope.teamIds ?? []).includes(value)
        case 'merchant':
        case 'tenant':
            return value === scope.merchantId
        case 'department':
        case 'dept':
            return value === scope.departmentId
        default:
            // 不带前缀的主数据角色（如 `department-manager`）：只认"部门主管"这一种写法
            if (raw === 'department-manager' || raw === 'dept-manager') return scope.departmentId !== ''
            return false
    }
}

/**
 * 一张单是否属于「当前主体」可审。
 *
 * - `resolved` 为空数组 ⇒ **不匹配**（未配置审核人 = 谁都批不了，fail-closed）；
 * - 任一条命中即匹配（多审核人 = 或关系）。
 */
export function matchesApprover(resolved: readonly string[], scope: PermissionScope): boolean {
    if (resolved.length === 0) return false
    return resolved.some((token) => matchesApproverToken(token, scope))
}
