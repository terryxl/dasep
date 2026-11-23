/**
 * 操作风险等级的**唯一解析口径**（P1-2）。
 *
 * ## 为什么要有这个文件
 *
 * 同一个 toolId 的风险等级此前在两个地方各推一遍，而且口径不同：
 * - `backend/src/data/business-catalog.ts#buildOperationsOf`：写类**一律 `high`**
 *   （`create` 也当高危 ⇒ 本地低风险新增永远显示"高危"，`user:current` 的轻审核形同虚设）；
 * - `desktop/host/forge-operation-catalog.ts`：`defaultRiskOf`（delete=high / create|update=medium / list|get=low）
 *   ⇒ 同一个工具在页面按钮与对话窗口拿到两个不同的风险等级。
 *
 * 现在统一成一条链（优先级从高到低）：
 *
 * 1. **契约声明** `x-risk-level`（`read | write | danger`，也容忍 `low|medium|high`）—— 事实，最可信；
 * 2. **本地配置** `config/business-approval.json` 的 `defaults.<verb>.risk` —— 用户可手改的默认值；
 * 3. **内置兜底**（本文件的 `RISK_OF_VERB` / `RISK_OF_CAPABILITY`）。
 *
 * ⚠️ 风险等级**只影响"这张单有多重"（卡片标注、排序、文案）**，不影响"要不要审"：
 * 要不要审由策略的 `verb` / `action` 决定（`defaults.risk` 不进 `match`，见
 * `compileApprovalPolicy` 的注释）。所以这里调错只会让标注难看，不会放宽权限。
 *
 * @module permission-approval/risk-level
 */

import type { CapabilityKind } from '../schema/resource.types.ts'
import type { OperationVerb, RiskLevel } from './asset-catalog.types.ts'
import { loadBusinessApprovalConfig } from './business-approval-config.ts'

/** 契约里的三档风险词表（`normalize.ts` 写进 `x-risk-level` 的就是这个）。 */
export const CONTRACT_RISK_LEVELS = ['read', 'write', 'danger'] as const

export type ContractRiskLevel = (typeof CONTRACT_RISK_LEVELS)[number]

/** 契约三档 → 契约五档级别里的三档。 */
const LEVEL_OF_CONTRACT_RISK: Record<ContractRiskLevel, RiskLevel> = {
    read: 'low',
    write: 'medium',
    danger: 'high',
}

/** 动词 → 兜底风险（内置表；配置与契约都没给时才用）。 */
export const RISK_OF_VERB: Record<OperationVerb, RiskLevel> = {
    query: 'low',
    export: 'low',
    create: 'medium',
    update: 'medium',
    delete: 'high',
    approve: 'high',
    exec: 'high',
}

/** 能力 → 兜底风险（与 `defaultRiskOf` 同口径，但由本文件统一维护）。 */
const RISK_OF_CAPABILITY: Record<CapabilityKind, RiskLevel> = {
    list: 'low',
    get: 'low',
    create: 'medium',
    update: 'medium',
    delete: 'high',
    export: 'low',
    import: 'medium',
}

const ALL_LEVELS: readonly RiskLevel[] = ['low', 'medium', 'high']

/** 任意写法的风险值 → 三档；不认识返回 `undefined`（**不瞎猜**）。 */
export function toRiskLevel(raw: unknown): RiskLevel | undefined {
    if (typeof raw !== 'string') return undefined
    const v = raw.trim().toLowerCase()
    if (v === '') return undefined
    if (v === 'read') return 'low'
    if (v === 'write' || v === 'normal') return 'medium'
    if (v === 'danger') return 'high'
    return (ALL_LEVELS as readonly string[]).includes(v) ? (v as RiskLevel) : undefined
}

/** 从契约文档里读某个操作声明的风险：`paths.<path>.<method>.x-risk-level`。 */
export function contractRiskOf(doc: unknown, method: string, path: string): RiskLevel | undefined {
    if (doc === null || typeof doc !== 'object') return undefined
    const paths = (doc as Record<string, unknown>)['paths']
    if (paths === null || typeof paths !== 'object') return undefined
    const item = (paths as Record<string, unknown>)[path]
    if (item === null || typeof item !== 'object') return undefined
    const op = (item as Record<string, unknown>)[method.trim().toLowerCase()]
    if (op === null || typeof op !== 'object') return undefined
    return toRiskLevel((op as Record<string, unknown>)['x-risk-level'])
}

/** 配置里 `defaults.<verb>.risk`（mtime 缓存，手改文件即生效）。 */
export function riskHintOfVerb(verb: OperationVerb): RiskLevel | undefined {
    return loadBusinessApprovalConfig().defaults[verb]?.risk
}

/** 内置兜底：按 verb（没有 verb 再按 capability）。 */
export function defaultRiskOf(verb?: OperationVerb, capability?: CapabilityKind): RiskLevel {
    if (verb !== undefined) return RISK_OF_VERB[verb] ?? 'medium'
    return defaultRiskOfCapability(capability)
}

/** 内置兜底：只按 capability（部署清单只有 kind 的场合用它）。 */
export function defaultRiskOfCapability(capability?: CapabilityKind): RiskLevel {
    if (capability !== undefined) return RISK_OF_CAPABILITY[capability] ?? 'medium'
    return 'medium'
}

/** 解析一个操作的风险等级（契约 → 配置 → 内置）。 */
export function resolveOperationRisk(input: {
    verb?: OperationVerb
    capability?: CapabilityKind
    /** 契约声明值（`x-risk-level`，可以是 `read/write/danger` 或 `low/medium/high`） */
    declared?: unknown
}): RiskLevel {
    const fromContract = toRiskLevel(input.declared)
    if (fromContract !== undefined) return fromContract
    const hint = input.verb !== undefined ? riskHintOfVerb(input.verb) : undefined
    if (hint !== undefined) return hint
    return defaultRiskOf(input.verb, input.capability)
}
