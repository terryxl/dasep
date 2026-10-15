/**
 * 审批策略契约（§6.4）：`ApprovalRule` + `ApproverSpec`。
 *
 * 语义真源是 `plugin.zh.md` §1.8（四层 × 五动作）与 `business-approval.zh.md`
 * §3.2 / §3.14(b)(c)。**本文件只定字段，不改语义。**
 *
 * ## ⚠️ 审批策略是「授权下发结果」的**唯一例外**（§6.0 原则 2）
 *
 * - **授权**下发的是**结果**（「这个人命中了哪些条目」）—— 客户端只需 `canUse` 判「能不能用」；
 * - **审批**下发的是**规则**（「什么操作要人批」）—— 因为**闸门在本地**（DSH 的
 *   `tools/pre-execute`），**不下发就没法判「这次要不要批」**。
 *
 * 两者形态不同是**刻意的**，不矛盾：授权规则集泄露的是「谁被拒了 / 商户的全部规则」
 * （§2.3 口径 B 禁止下发）；审批规则泄露的只是「什么要审批」——**这件事员工本来就该知道**。
 * ⚠️ 真正不能下发的是 `trace`（哪条 grant 命中）与「别人被拒了什么」，与审批规则无关。
 *
 * ## 三个「别搞混」（实现时最容易踩）
 *
 * | 别混 | 说明 |
 * |---|---|
 * | **授权 ≠ 审批**（L-7） | 授权在 `assets[]`（`allow` / `deny`），审批在 `rules[]`（`pass` / `approve` / …）。**一个已授权的连接器，仍然可以每次导出都要人批。** 别写进同一张表。 |
 * | **覆盖方向相反** | 授权：下层（个人）**可放宽**，但解不了 `mandatory`（§2.2）；审批：**更严者胜**，只有**用户级显式例外**可放宽，`block` **永不可放宽**（§3.14(b)）。★ **两套规则不能共用一段代码。** |
 * | **回合内同步档 ≠ 单据档** | `approval-store.ts` 的 `120s`（`APPROVAL_ASK_TIMEOUT_MS`）只服务**回合内**授权条；业务审核的 `timeout` 是**小时 / 天级**、且**跨天落盘**（§3.13）。别当成同一个超时。 |
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.4。
 */

import type { AuthorizedAssetKind } from './authorization.types.ts'
import type { OperationVerb, RiskLevel } from './asset-catalog.types.ts'

/**
 * 审批五动作（与 `plugin.zh.md` §1.8 同源）。
 *
 * ⚠️ 这是**另一个词表**，与「本地三档矩阵」的 `PermissionDecisionKind`
 * （`allow` / `ask` / `deny` / `hide` / `sandbox`）**不是一回事**：
 * 前者是**云端业务策略**（要不要人批），后者是**本地沙箱能力边界**。
 */
export type ApprovalAction =
    | 'pass' // 放行（不建单）
    | 'approve' // 需人批（★ 唯一会建单的动作）
    | 'redact' // 脱敏后放行
    | 'limit' // 截断后放行
    | 'block' // 直接拒（★ 不可放宽）

/** 约定顺序即展示顺序。 */
export const APPROVAL_ACTIONS: readonly ApprovalAction[] = [
    'pass',
    'approve',
    'redact',
    'limit',
    'block',
] as const

/**
 * 策略层级 —— §3.14(b)「更严者胜」的输入。
 *
 * ⚠️ **不是**主体层级（merchant → department → team → user）。它的语义是
 * 「这条规则由谁制定」，`user-exception` 是**唯一**可放宽 `approve` 的层级。
 */
export type ApprovalRuleLevel = 'platform' | 'tenant' | 'department' | 'user-exception'

/** 匹配层：自上而下短路，命中即停（§1.8）。 */
export type ApprovalMatchLayer = 'L1' | 'L2' | 'L3' | 'L4'

/**
 * 四层匹配条件。**一层一个字段组**：`layer` 声明「这次按哪层判」，
 * 对应字段组为空则视作「任意」。
 */
export interface ApprovalMatch {
    layer: ApprovalMatchLayer
    /** L1 实例级；已泛化为**任意资产引用**（§1.6.2：技能 / 提示词包也走同一套规则） */
    asset?: { kind: AuthorizedAssetKind; id: string }
    /** L2 动作级：`'order.export'` */
    action?: string
    /**
     * L3 参数模式级：`{ 'rows|gte': 1000 }`（**操作符后缀式**，与 §1.8 示例同形）。
     * 支持的键形如 `rows|gte` / `region|in`；值可为标量或数组。
     */
    params?: Readonly<Record<string, string | number | readonly string[]>>
    /** L4 风险默认：**写类动作**（`[]` / 省略 = 任意） */
    verb?: readonly OperationVerb[]
    /** L4 风险默认：风险等级（`[]` / 省略 = 任意） */
    risk?: readonly RiskLevel[]
    /** L4 风险默认：命中这些敏感字段即算 */
    sensitiveFields?: readonly string[]
}

/**
 * 审核人解析规格（§3.14(c)）。
 *
 * ⚠️ **这是「谁来批」的规则，不是「哪个通道批」** —— 通道是 §1.8 的**注册式回答器**
 * （桌面端 / IM / 外部 OA / 云端各自注册，见 `plugin.zh.md` §1.8）。
 */
export interface ApproverSpec {
    /** 主解析：角色 / 具名用户 / 主数据角色 —— `'role:sales-manager'` / `'user:u_1024'` / `'department-manager'` */
    resolve: string
    /** 上溯租户兜底：`'tenant-approver'`（`resolve` 解析不出人时用） */
    fallback?: string
    /** 升级：`'2h'` → `'role:sales-director'`（超时前先升级，避免直接落到 `timeout`） */
    escalate?: { after: string; to: string }
    /**
     * ⚠️ **跨天！** 回合内同步档才用分钟级；**单据档必须按小时 / 天**（§3.13）。
     * 例：`'24h'`。配合 `ApprovalTask.expiresAt`（**绝对**时刻）使用。
     */
    timeout: string
    /** fail-closed。当前唯一合法值；保留字段以便未来对低风险只读放宽 */
    onTimeout: 'reject'
}

/** `redact` / `limit` 的处置参数（五动作里唯一带参的两个）。 */
export interface ApprovalRuleOptions {
    /** `redact`：这些字段**保留原值**（其余按 `mask` 处理） */
    keepFields?: readonly string[]
    /** `redact`：`'full'` = 全遮蔽；`'partial'` = 保留部分字符 */
    mask?: 'full' | 'partial'
    /** `limit`：截断到多少行 */
    limitRows?: number
}

/**
 * 一条审批规则。
 *
 * ★ **云端已按 §3.14(b)「更严者胜」收敛过**，客户端只做**短路匹配**
 * （自上而下、命中即停）—— 客户端不做层级裁决。
 */
export interface ApprovalRule {
    /** 审计 + 审核卡「为什么问我」的稳定键 */
    ruleId: string
    match: ApprovalMatch
    action: ApprovalAction
    /** 人可读 —— 落 `ApprovalTask.matchedRule.reason` */
    reason: string
    /** 授权条 / 审核卡展示文案（zh / en；前端优先取 `zh`） */
    displayReason?: { readonly en: string; readonly [locale: string]: string }
    /** `redact` / `limit` 的处置参数 */
    options?: ApprovalRuleOptions
    /** 命中的审核人解析规则（`action === 'approve'` 时必需） */
    approver?: ApproverSpec
    /** ★ 策略层级（§3.14(b)「更严者胜」的输入） */
    level: ApprovalRuleLevel
    /** 平台 / 租户级硬约束（下层**不可放宽**；`block` 永不可放宽） */
    mandatory?: boolean
}
