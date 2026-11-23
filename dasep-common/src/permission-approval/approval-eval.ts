/**
 * 审批判定 —— 纯函数（§6.4 / §1.8「四层 × 五动作」的落地，与 `asset-eval.ts` 同款）。
 *
 * 输入：审批策略（**云端已按 §3.14(b)「更严者胜」收敛过**）+ 被审对象 + 入参 + 目录反查；
 * 输出：五动作之一 + 命中规则摘要（审核卡「为什么问我」）。
 *
 * ## 匹配语义（策略来自 `config/business-approval.json`，编译后与云端下发同形；
 *
 * `ApprovalMatch` 一层一个字段组（§6.4），**自上而下短路、命中即停**：
 *
 * | 层 | 字段组 | 匹配键的物理形态 |
 * |---|---|---|
 * | L1 | `asset` | `connector` → operation 的 `connectorId`（前缀）或 connector 主体；`operation` → `toolId` 精确；`skill` / `prompt` → 对应主体 id |
 * | L2 | `action` | operation 的 **action 段**（`toolId` 去掉 `${connectorId}.` 前缀，如 `yonyou-prod.voucher.export` → `voucher.export`） |
 * | L3 | `action` + `params` | L2 同 + 参数操作符后缀式（`rows|gte: 10000`）**全部满足** |
 * | L4 | `verb` / `risk` / `sensitiveFields` | operation 的 `verb` / `risk`（**目录反查**，见 `ApprovalCatalogLookup`）；`sensitiveFields` = args 顶层键命中任一字段即算 |
 *
 * 字段组**省略 / 空数组 = 任意**（该条件不参与判定）；`layer` 本身只用于
 * `MatchedRuleRef` 展示（「为什么问我」），不做分发。
 *
 * ## ⚠️ L4 依赖目录反查（缺 catalog 时的行为）
 *
 * L4 的 `verb` / `risk` 是**语义**，不在 `ApprovalSubject` 上（那里只有 `toolId`）——
 * 必须经 `ApprovalCatalogLookup` 反查 `OPERATIONS` 目录。**catalog 缺失 ⇒ L4 规则不命中**
 * （宁可退到 `defaultAction`，也不能拿"猜的 verb"去拦/放）；真实链路闸门恒传
 * `fetchUserPermissionSnapshot().operations` 构建的 catalog。
 *
 * ## 不支持的 kind（本期）
 *
 * `agent-reply` / `policy-change` 本期不判 —— 直接走 `defaultAction`（不建单）。
 */

import type { ApprovalAction, ApprovalMatch, ApprovalRule, ApprovalRuleLevel } from './approval-policy.types.ts'
import type { ApprovalPolicyDto } from './approval-policy.dto.ts'
import type { ApprovalSubject, MatchedRuleRef } from './approval-task.types.ts'
import type { OperationVerb, RiskLevel } from './asset-catalog.types.ts'

/** operation 的目录反查结果（L4 的 `verb` / `risk` 来源）。 */
export interface ApprovalOperationRef {
    connectorId: string
    /** action 段（`toolId` 去 `${connectorId}.` 前缀） */
    action: string
    verb: OperationVerb
    risk: RiskLevel
}

/** 目录反查（由调用方从拉取快照构建；判定器不碰 IO）。 */
export interface ApprovalCatalogLookup {
    lookupOperation(toolId: string): ApprovalOperationRef | undefined
}

/** 判定输入。 */
export interface ApprovalDecisionInput {
    subject: ApprovalSubject
    /** 本次调用入参（L3 参数级 / L4 敏感字段要用；缺省 = 无法参与参数判定） */
    args?: unknown
    /** operation 目录反查（L4 必需；缺省则 L4 规则不命中） */
    catalog?: ApprovalCatalogLookup
}

/**
 * 判定结果。
 *
 * ⚠️ 与 `ApprovalDecision`（审核**裁决记录**，`approval-task.types.ts`）**不是一回事**：
 * 这里是「要不要批」的**判定输出**，那里是批完后的**历史记录**。
 */
export interface ApprovalVerdict {
    /** 五动作之一（未命中规则 = `policy.defaultAction`） */
    action: ApprovalAction
    /** 命中规则摘要（「为什么问我」；未命中 = `undefined`） */
    matchedRule?: MatchedRuleRef
    /** 命中规则全文（建单要用 `approver` / `options`；未命中 = `undefined`） */
    rule?: ApprovalRule
}

/** subject 归一后的匹配键（内部用）。 */
interface NormalizedSubject {
    kind: ApprovalSubject['kind']
    /** L1 asset 的候选 id（connector / skill / prompt-pack / operation.toolId） */
    assetId?: string
    /** L1 connector 匹配用的前缀 id（operation 的 connectorId） */
    connectorId?: string
    /** L2 / L3 的 action 段 */
    action?: string
    /** L4 的 verb / risk（仅 operation，需目录反查） */
    verb?: OperationVerb
    risk?: RiskLevel
    /** operation 目录是否反查成功（false ⇒ L4 条件不参与 / 不命中） */
    hasCatalogRef?: boolean
}

/** 参数操作符后缀（`rows|gte`）；未知操作符 ⇒ 该条件不命中。 */
const PARAM_OPS = ['gte', 'lte', 'gt', 'lt', 'eq', 'neq', 'in', 'nin'] as const
type ParamOp = (typeof PARAM_OPS)[number]

function normalizeSubject(subject: ApprovalSubject, catalog?: ApprovalCatalogLookup): NormalizedSubject {
    switch (subject.kind) {
        case 'operation': {
            const ref = catalog?.lookupOperation(subject.toolId)
            if (ref !== undefined) {
                return {
                    kind: 'operation',
                    assetId: subject.toolId,
                    connectorId: ref.connectorId,
                    action: ref.action,
                    verb: ref.verb,
                    risk: ref.risk,
                    hasCatalogRef: true,
                }
            }
            // catalog 缺失：从 toolId 拆前缀兜底（`yonyou-prod.voucher.export` → connector=`yonyou-prod`, action=`voucher.export`）
            const dot = subject.toolId.indexOf('.')
            if (dot > 0) {
                return {
                    kind: 'operation',
                    assetId: subject.toolId,
                    connectorId: subject.toolId.slice(0, dot),
                    action: subject.toolId.slice(dot + 1),
                    hasCatalogRef: false,
                }
            }
            return { kind: 'operation', assetId: subject.toolId, hasCatalogRef: false }
        }
        case 'skill':
            return { kind: 'skill', assetId: subject.skillId }
        case 'connector':
            return { kind: 'connector', assetId: subject.connectorId, connectorId: subject.connectorId, action: subject.action }
        case 'prompt-pack':
            return { kind: 'prompt-pack', assetId: subject.packId }
        default:
            // agent-reply / policy-change：本期不判
            return { kind: subject.kind }
    }
}

/** L1 asset 字段组匹配。 */
function matchAsset(match: ApprovalMatch, sub: NormalizedSubject): boolean {
    const asset = match.asset
    if (asset === undefined) return true
    switch (asset.kind) {
        case 'connector':
            // 连接器级：operation 前缀匹配 或 connector 主体精确
            if (sub.kind === 'operation') return sub.connectorId === asset.id
            if (sub.kind === 'connector') return sub.connectorId === asset.id
            return false
        case 'operation':
            return sub.kind === 'operation' && sub.assetId === asset.id
        case 'skill':
            return sub.kind === 'skill' && sub.assetId === asset.id
        case 'prompt':
            return sub.kind === 'prompt-pack' && sub.assetId === asset.id
        default:
            // agent-pack 等：本模型不承载
            return false
    }
}

/** L2 / L3 的 action 段匹配。 */
function matchAction(match: ApprovalMatch, sub: NormalizedSubject): boolean {
    if (match.action === undefined) return true
    return sub.action === match.action
}

/** L3 参数级：操作符后缀式全部满足。 */
function matchParams(match: ApprovalMatch, args: unknown): boolean {
    const params = match.params
    if (params === undefined || Object.keys(params).length === 0) return true
    if (args === null || typeof args !== 'object') return false
    const record = args as Record<string, unknown>
    for (const [key, ruleValue] of Object.entries(params)) {
        const sep = key.lastIndexOf('|')
        const op: ParamOp = sep > 0 && (PARAM_OPS as readonly string[]).includes(key.slice(sep + 1))
            ? (key.slice(sep + 1) as ParamOp)
            : 'eq'
        const field = sep > 0 ? key.slice(0, sep) : key
        const actual = record[field]
        if (!satisfiesParam(actual, ruleValue, op)) return false
    }
    return true
}

function satisfiesParam(actual: unknown, expected: string | number | readonly string[], op: ParamOp): boolean {
    switch (op) {
        case 'gte':
        case 'lte':
        case 'gt':
        case 'lt': {
            const a = typeof actual === 'number' ? actual : Number(actual)
            const e = Number(expected)
            if (!Number.isFinite(a) || !Number.isFinite(e)) return false
            return op === 'gte' ? a >= e : op === 'lte' ? a <= e : op === 'gt' ? a > e : a < e
        }
        case 'eq':
            return typeof actual === 'object' && actual !== null ? JSON.stringify(actual) === JSON.stringify(expected) : String(actual) === String(expected)
        case 'neq':
            return !(typeof actual === 'object' && actual !== null ? JSON.stringify(actual) === JSON.stringify(expected) : String(actual) === String(expected))
        case 'in': {
            const expectedArr = Array.isArray(expected) ? expected : [expected]
            if (Array.isArray(actual)) return actual.some((item) => expectedArr.some((e) => String(e) === String(item)))
            return expectedArr.some((e) => String(e) === String(actual))
        }
        case 'nin':
            return !satisfiesParam(actual, expected, 'in')
        default:
            return false
    }
}

/** L4 风险默认：verb / risk / sensitiveFields。 */
function matchRiskDefaults(match: ApprovalMatch, sub: NormalizedSubject, args: unknown): boolean {
    const hasVerb = match.verb !== undefined && match.verb.length > 0
    const hasRisk = match.risk !== undefined && match.risk.length > 0
    // verb / risk 需要目录反查：sub.verb / sub.risk 存在才可能命中
    if (hasVerb && (sub.verb === undefined || !sub.hasCatalogRef)) return false
    if (hasRisk && (sub.risk === undefined || !sub.hasCatalogRef)) return false
    if (hasVerb && sub.verb !== undefined && !match.verb!.includes(sub.verb)) return false
    if (hasRisk && sub.risk !== undefined && !match.risk!.includes(sub.risk)) return false

    const fields = match.sensitiveFields
    if (fields !== undefined && fields.length > 0) {
        if (args === null || typeof args !== 'object') return false
        const record = args as Record<string, unknown>
        if (!fields.some((field) => field in record)) return false
    }
    return true
}

/** 单条规则是否命中（四个字段组全部满足）。 */
function matchRule(rule: ApprovalRule, sub: NormalizedSubject, args: unknown): boolean {
    const m = rule.match
    return matchAsset(m, sub) && matchAction(m, sub) && matchParams(m, args) && matchRiskDefaults(m, sub, args)
}

/**
 * 短路匹配：自上而下第一条命中的规则。
 * @returns 命中的规则；`undefined` = 未命中（走 `policy.defaultAction`）。
 */
export function matchApprovalRule(
    policy: ApprovalPolicyDto,
    subject: ApprovalSubject,
    args?: unknown,
    catalog?: ApprovalCatalogLookup,
): ApprovalRule | undefined {
    const sub = normalizeSubject(subject, catalog)
    for (const rule of policy.rules) {
        if (matchRule(rule, sub, args)) return rule
    }
    return undefined
}

/**
 * 判定一次调用「要不要人批」。
 *
 * @returns `action` + `matchedRule`（命中规则摘要）+ `rule`（全文，建单用）。
 *          未命中 ⇒ `action = policy.defaultAction`、`matchedRule` / `rule` 为 `undefined`。
 */
export function decideApproval(policy: ApprovalPolicyDto, input: ApprovalDecisionInput): ApprovalVerdict {
    const { subject, args, catalog } = input
    const rule = matchApprovalRule(policy, subject, args, catalog)
    if (rule === undefined) {
        return { action: policy.defaultAction }
    }
    const matchedRule: MatchedRuleRef = {
        layer: rule.match.layer,
        ruleId: rule.ruleId,
        reason: rule.reason,
    }
    return { action: rule.action, matchedRule, rule }
}

/** 规则层级（导出给建单 / 展示用）。 */
export type { ApprovalRuleLevel }
