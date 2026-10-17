/**
 * 执行判定 —— **授权 × 审批的联合入口**（§6.7 落点：每个按钮/操作 = 「是否可见」×「是否需要审核」）。
 *
 * ## 一句话语义（用户口径，2026-10-17）
 *
 * 每个可执行动作有两件事：**有没有权限**（授权，`assets[]` 的 `allow` / `deny` / 无条目）
 * 和 **要不要人批**（审批，`approvalPolicy.rules` 的 `approve`）。一次调用先判授权、再判审批：
 *
 * | 授权状态 | 审批判定 | 结果 |
 * |---|---|---|
 * | 无条目（**没配置**） | — | **直接拒绝**（unauthorized，不建单） |
 * | `deny`（显式拒绝） | — | **直接拒绝**（unauthorized，不建单） |
 * | `allow` | 规则 `approve` | **建单挂起**（可操作但需审核） |
 * | `allow` | 规则 `block` | **拒绝**（策略禁止，不建单） |
 * | `allow` | 未命中（`pass`） | **放行**（有权限且不需审核） |
 *
 * ## 授权判定的细节（与 `asset-eval.ts` / `createAuthorizationAccess` 的分工）
 *
 * - **deny 优先**：`assets[]` 里显式 `deny`（`mandatory`）压过一切 —— 即使同 assetId 有
 *   `allow` 也拒（§2.2 规则 2）。`createAuthorizationAccess.canUse` **不看 effect**
 *   （deny 条目也命中），所以 deny 检查在本模块用 `entries` 直接做，allow 检查复用
 *   `AuthorizationAccess`（含 agent-pack `includes` 展开授权）。
 * - **fail-closed（没配置 = 拒绝）**：`operation` / `skill` / `prompt-pack` 在授权清单里
 *   **没有条目** ⇒ 拒绝（对齐 mock「报表模块无条目 = 不可用」的语义 —— 删除没配置就拒）。
 * - **connector 容器级**：`deny` 一票否决（整系统不可用）；**无 `deny` 即视为可用**
 *   —— 裸连接器调用（`name === connectorId`，罕见形态）的可见性已由其下 operation 授权
 *   表达（页面进树的前提就是 operation 有授权），这里不重复 fail-closed，避免误伤
 *   「有 operation 授权但无 connector 条目」的正常系统。
 * - **agent-reply / policy-change**：本期不审（沿用 `decideApproval` 口径）。
 *
 * ## 与闸门的关系
 *
 * 执行闸门（dasep-skill-guard）用本模块替换原先只判审批的 `decideApproval` 调用：
 * `unauthorized` → `{ kind:'deny', reason: 无权限 }`（不建单）；其余动作沿用既有分支
 * （approve → 建单挂起 / block → deny / pass → 放行）。
 */

import { decideApproval, type ApprovalCatalogLookup } from './approval-eval.ts'
import type { ApprovalPolicyDto } from './approval-policy.dto.ts'
import type { ApprovalRule } from './approval-policy.types.ts'
import type { ApprovalSubject, MatchedRuleRef } from './approval-task.types.ts'
import type { AuthorizationAccess, AuthorizationEntry } from './authorization.types.ts'

/** 联合判定的最终动作（授权拒绝 + 审批五动作的合并）。 */
export type ExecutionAction = 'unauthorized' | 'pass' | 'approve' | 'block' | 'redact' | 'limit'

/** 联合判定结果。 */
export interface ToolExecutionVerdict {
    action: ExecutionAction
    /** `unauthorized` / `block` 的拒绝文案（给模型/前端展示） */
    reason?: string
    /** 命中规则摘要（「为什么问我」；未命中 = undefined） */
    matchedRule?: MatchedRuleRef
    /** 命中规则全文（建单要用 approver / options；未命中 = undefined） */
    rule?: ApprovalRule
}

/** 联合判定输入。 */
export interface ToolExecutionInput {
    policy: ApprovalPolicyDto
    /** 授权读面（allow 判定；含 agent-pack includes 展开） */
    auth: AuthorizationAccess
    /** 授权清单原文（deny 优先判定用 —— `auth.canUse` 不看 effect） */
    entries: readonly AuthorizationEntry[]
    subject: ApprovalSubject
    /** 本次调用入参（L3 / L4 要用） */
    args?: unknown
    /** operation 目录反查（L4 必需） */
    catalog?: ApprovalCatalogLookup
}

/** 条目是否有效（`expiresAt` 命中则过期不可用；缺省 = 永久）。 */
function alive(entry: AuthorizationEntry): boolean {
    if (entry.expiresAt === undefined) return true
    const t = Date.parse(entry.expiresAt)
    return Number.isNaN(t) || t > Date.now()
}

/**
 * 授权检查 —— 「有没有权限」。
 *
 * 拒绝条件（任一命中即 unauthorized，不建单）：
 * 1. 该资产在 `entries` 里有**显式 `deny`**（`mandatory` 压过一切）；
 * 2. `operation` / `skill` / `prompt-pack` **没有任何条目**（fail-closed，没配置 = 拒绝）；
 * 3. operation / skill / prompt 的 allow 读面（含 agent-pack 展开）判定不可用。
 *
 * `connector` 容器级：只有显式 `deny` 才拒（一票否决）；无 deny = 可用。
 */
export function authorizedFor(
    subject: ApprovalSubject,
    auth: AuthorizationAccess,
    entries: readonly AuthorizationEntry[],
): boolean {
    const kindOf = (s: ApprovalSubject): AuthorizationEntry['kind'] | undefined => {
        switch (s.kind) {
            case 'operation':
                return 'operation'
            case 'skill':
                return 'skill'
            case 'prompt-pack':
                return 'prompt'
            case 'connector':
                return 'connector'
            default:
                return undefined
        }
    }
    const kind = kindOf(subject)
    if (kind === undefined) return true // agent-reply / policy-change：本期不审

    // ① deny 优先（显式 deny 压过一切；mandatory 语义 = 下层不可解）
    let id: string
    switch (subject.kind) {
        case 'operation':
            id = subject.toolId
            break
        case 'skill':
            id = subject.skillId
            break
        case 'prompt-pack':
            id = subject.packId
            break
        case 'connector':
            id = subject.connectorId
            break
        default:
            return true
    }
    for (const entry of entries) {
        if (entry.kind !== kind || !alive(entry) || entry.effect !== 'deny') continue
        if (entry.assetId === id || entry.name === id) return false
    }

    // ② connector 容器级：无 deny 即视为可用（可见性已由 operation 授权表达）
    if (subject.kind === 'connector') return true

    // ③ operation / skill / prompt-pack：fail-closed —— 无条目 = 拒绝
    switch (subject.kind) {
        case 'operation':
            return auth.canUse(subject.toolId)
        case 'skill':
            return auth.canUseBy('skill', subject.skillId)
        case 'prompt-pack':
            return auth.canUseBy('prompt', subject.packId)
        default:
            return true
    }
}

/**
 * 联合判定：授权（有没有权限）→ 审批（要不要批）。
 *
 * - `unauthorized`：无权限 / 被拒 —— **直接拒绝，不建单**（用户口径「没配置 / 被配置为 deny 就拒」）；
 * - 授权通过后透传 `decideApproval`：`approve`（建单挂起）/ `block`（策略拒绝）/ `pass`（放行）。
 */
export function decideToolExecution(input: ToolExecutionInput): ToolExecutionVerdict {
    const { policy, auth, entries, subject, args, catalog } = input
    if (!authorizedFor(subject, auth, entries)) {
        return { action: 'unauthorized', reason: '当前账号对该操作没有权限（未授权），已直接拒绝。' }
    }
    const verdict = decideApproval(policy, { subject, args, catalog })
    return {
        action: verdict.action,
        matchedRule: verdict.matchedRule,
        rule: verdict.rule,
    }
}
