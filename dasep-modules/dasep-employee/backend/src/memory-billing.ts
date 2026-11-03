/**
 * P0-5 记忆面计费归集 —— 复用既有 `dasep_audit` 通道（绝不自建平行账本）。
 *
 * ## 为什么走审计表
 * `dasep_audit` 本来就是「员工动作双记」表（employeeId + userId + teamId + action +
 * detail_json + created_at），既有 list/过滤/审计页全部按它查。记忆面 LLM 调用
 * （群聊历史摘要 P0-2 / 长消息兜底 P0-3b / 自动蒸馏 P0-3 / 检索注入段 P1-2）是
 * 员工侧的「增强型后台动作」，落同一行、同一 action 命名空间（`memory/*`），
 * 审计页天然多一类可过滤事件，月度成本聚合直接 `GROUP BY` 这张表即可。
 *
 * ## token 口径（重要，别当精确账单读）
 * 员工侧记忆面 LLM 全部走壳注入的 `DistillLlm = (opts) => Promise<string>` ——
 * **只回文本、不带 usage**。因此这里没有真实 input/output tokens，一律按仓库既有
 * 估算口径 `CHARS_PER_TOKEN ≈ 3.6`（与 dasep-component chainEntries.ts:79 同源）
 * 由字符数折算，并在 detail_json 里打 `estimated: true`。
 * - inputTokens = estimateTokens(system + prompt 字符数)；
 * - outputTokens = estimateTokens(模型返回文本字符数)；
 * - memory/retrieve（P1-2 检索注入段）不调 LLM：outputTokens=0，inputTokens =
 *   注入段文本折算（这一段上下文确实烧进了模型输入，按 retrieve 事件计成本）。
 * 真实供应商 token 在 host 的 `dasep-token-usage.json` 账本（task-usage.ts 只读），
 * 两者口径不同、不要相加。
 *
 * ## 失败口径
 * 与既有审计同款：写失败只 warn、绝不阻断记忆面主流程（摘要/蒸馏/检索都是增强项）。
 */
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import type { IAuditStore } from './domain/index.ts'

const log = () => getDefaultLogger('dasep-employee.memory-billing')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/memory-billing.ts' }

/** 审计 action 命名（沿既有 `approval/decide-tool`、`chat/employee-reply-flush` 斜杠惯例）。 */
export const MEMORY_BILLING_ACTIONS = {
    /** P0-2 群聊历史摘要 LLM 合并；P0-3b 长消息兜底提炼（kind 区分）。 */
    summarize: 'memory/summarize',
    /** P0-3 长期记忆自动蒸馏（SELF.md / TEAM.md / 群员工 md）。 */
    distill: 'memory/distill',
    /** P1-2 FTS 检索注入段（不调 LLM，按注入上下文 token 计成本）。 */
    retrieve: 'memory/retrieve',
} as const

export type MemoryBillingAction = (typeof MEMORY_BILLING_ACTIONS)[keyof typeof MEMORY_BILLING_ACTIONS]

/** 仓库既有估算口径（dasep-component chainEntries.ts:79）：≈3.6 字符/token。 */
export const CHARS_PER_TOKEN = 3.6

/** 字符数 → 估算 token（向上取整到非负整数）。 */
export function estimateTokens(chars: number): number {
    if (!Number.isFinite(chars) || chars <= 0) return 0
    return Math.max(1, Math.round(chars / CHARS_PER_TOKEN))
}

/**
 * 一次记忆面计费事件（写入端窄入参；token 由本 helper 按字符估算填充）。
 *
 * - actorKind：员工侧自动触发（蒸馏/摘要/检索）= 'employee'；
 *   真人发长消息触发的兜底提炼 = 'human'（诚实归属触发人，employeeId 置 null）。
 * - kind：细分来源（detail_json 里保留，便于按来源看成本结构）：
 *   team-history / long-message / distill-self / distill-team / distill-member / retrieve。
 */
export interface MemoryBillingEvent {
    action: MemoryBillingAction
    actorKind: 'employee' | 'human'
    employeeId: string | null
    userId: string
    teamId?: string | null
    /** 目标描述（如 sessionId / teamId；可空）。 */
    target?: string | null
    /** 细分来源标签（落 detail_json.kind）。 */
    kind: string
    /** 输入侧字符数（system+prompt，或注入段文本）。 */
    inputChars: number
    /** 输出侧字符数（模型返回文本；retrieve 事件为 0）。 */
    outputChars: number
    /** 备注（非敏感，落 detail_json.note）。 */
    note?: string
}

/**
 * 落一条记忆面计费审计（fire-and-forget，写失败 warn 不阻断）。
 *
 * audit 未注入（装配降级）→ 静默跳过：记忆面成本归集是增强观测，不该因审计缺失
 * 反过来要求记忆面先跑通审计。
 */
export function recordMemoryBilling(audit: IAuditStore | null | undefined, ev: MemoryBillingEvent): void {
    if (audit === undefined || audit === null) return
    const inputTokens = estimateTokens(ev.inputChars)
    const outputTokens = estimateTokens(ev.outputChars)
    void audit
        .record({
            actorKind: ev.actorKind,
            employeeId: ev.employeeId,
            userId: ev.userId,
            teamId: ev.teamId ?? null,
            action: ev.action,
            target: ev.target ?? null,
            detailJson: JSON.stringify({
                billing: 'memory',
                kind: ev.kind,
                inputTokens,
                outputTokens,
                /** 估算口径标记：与 host 供应商上报的精确值区分。 */
                estimated: true,
                inputChars: Math.round(ev.inputChars),
                outputChars: Math.round(ev.outputChars),
                ...(ev.note === undefined ? {} : { note: ev.note }),
            }),
        })
        .catch((err: unknown) => {
            logCatch(log(), { ...WHERE, fn: 'recordMemoryBilling' }, err, { action: ev.action, kind: ev.kind })
        })
}
