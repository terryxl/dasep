/**
 * **本人确认**（self-confirm）—— 同一轮里由发起人自己点一次「允许」的低风险写操作。
 *
 * ## 与「审批单（approve）」的分工
 *
 * | 形态 | 谁决定 | 落点 | 典型场景 |
 * |---|---|---|---|
 * | `approve` | 别人（审核人 / 跨用户） | `ApprovalTask` 单子，等裁决 | 删除 / 修改 / 高风险新建 |
 * | `self-confirm` | **发起人本人** | 当次调用的「允许一次」，不建单 | 低频、低风险的新建 / 导入 |
 *
 * ⚠️ **一个策略两种出口**：是否需要确认仍由 `ApprovalPolicyDto` 决定（同一条 `approve` 规则），
 * 只是当规则里的 `approver.resolve === 'user:self'` 时，闸门把「建单」换成「问本人一次」。
 * 所以「哪些工具要确认 / 谁来确认」是可配置的策略问题，不是写死在代码里的名单。
 *
 * ## 一次性 & 绑定
 *
 * 确认键 = `capabilityId + 行主键 + 参数摘要` 的哈希：
 * - 换了行（`id` 变了）⇒ 新键，必须重新确认；
 * - 换了参数（`patch` / `body` 变了）⇒ 新键，必须重新确认；
 * - 同一键**只放行一次**（消费即失效），不存在「点过允许就永久放行」的静默状态。
 *
 * 判定/确认记录落在**服务端**（DSH 进程的审批中枢，`approval-store`），不写前端 localStorage：
 * 进程重启即失效，符合「一次性」的语义。
 *
 * ## 强制升级：删除 / 修改**永远**走审批单
 *
 * 即使某条规则把 approver 写成 `user:self`，`update` / `delete` 也不走本人确认 ——
 * 用户口径（2026-11-19）：删改必须有人批。见 {@link selfConfirmOf} 里的 `FORCED_APPROVE_VERBS`。
 *
 * @module dasep-common/permission-approval/self-confirm
 */
import type { ApprovalSubject } from './approval-task.types.ts'
import { buildArgsSummary, hashString } from './approval-task-builder.ts'

/** 策略里表示「由发起人本人确认」的审核人解析值。 */
export const SELF_CONFIRM_APPROVER = 'user:self' as const

/** 必须走审批单、不允许降级成本人确认的动作（删改一律有人批）。 */
const FORCED_APPROVE_VERBS: readonly string[] = ['update', 'delete']

/** 本人确认的判定结果。 */
export interface SelfConfirmTarget {
    /** 一次性确认键（含能力 + 行主键 + 参数摘要）。 */
    readonly key: string
    /** 人读动作名（新建 / 导入 / 执行…）。 */
    readonly label: string
    /** 绑定了哪一行（空串 = 新建，没有行主键）。 */
    readonly rowId: string
    /** 参数摘要（进确认文案 + 审计记录）。 */
    readonly argsSummary: string
}

/**
 * 取「本次调用要不要问本人一次」的判定结果。
 *
 * @param verdict 联合判定结果（`action === 'approve'` 才会走到这里）
 * @param subject 判定主体（能力 id 的来源）
 * @param args 本次工具入参（用于提行主键 / 参数摘要）
 * @param verb 目录里这个动作的动词（缺省从工具名末段推）
 * @returns `undefined` = 不是本人确认形态（照常建单 / 放行）
 */
export function selfConfirmOf(
    verdict: { action: string; rule?: { approver?: { resolve?: string }; match?: { verb?: readonly string[] } } },
    subject: ApprovalSubject,
    args: unknown,
    verb?: string,
): SelfConfirmTarget | undefined {
    if (verdict.action !== 'approve') return undefined
    if (verdict.rule?.approver?.resolve !== SELF_CONFIRM_APPROVER) return undefined
    const rawVerb = (verb ?? verdict.rule?.match?.verb?.[0] ?? '').toLowerCase()
    // 删改强制走审批单 —— 规则写了 user:self 也不降级
    if (FORCED_APPROVE_VERBS.includes(rawVerb)) return undefined
    const record = toRecord(args)
    const rowId = record.id === undefined || record.id === null ? '' : String(record.id).trim()
    return {
        key: buildSelfConfirmKey(subject, args, rawVerb),
        label: VERB_LABEL[rawVerb] ?? '执行',
        rowId,
        argsSummary: buildArgsSummary(args) ?? '',
    }
}

/** 入参归一成裸对象（非对象一律当空对象，绝不猜）。 */
function toRecord(args: unknown): Record<string, unknown> {
    return args !== null && typeof args === 'object' && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {}
}

const VERB_LABEL: Readonly<Record<string, string>> = {
    create: '新增',
    import: '导入',
    export: '导出',
    update: '修改',
    delete: '删除',
}

/**
 * 生成一次性确认键：`<能力>|<行主键>|<参数摘要>` 的哈希。
 *
 * 三个因子缺一不可 —— 只绑能力会让「换个行」也能蹭到上次的允许；
 * 只绑能力+行会让「换个参数」静默通过。
 */
export function buildSelfConfirmKey(
    subject: ApprovalSubject,
    args: unknown,
    verb?: string,
): string {
    const record = toRecord(args)
    const rowId = record.id === undefined || record.id === null ? '' : String(record.id).trim()
    const capability = subject.kind === 'operation' ? subject.toolId : `${subject.kind}:${(subject as { id?: string }).id ?? ''}`
    const digest = buildArgsSummary(args) ?? ''
    return `self-confirm:${hashString([capability, rowId, digest, (verb ?? '').toLowerCase()].join('|'))}`
}

/** 服务端确认记录（审计用；不参与放行判定）。 */
export interface SelfConfirmRecord {
    readonly key: string
    readonly subject: string
    readonly rowId: string
    readonly argsSummary: string
    readonly sessionId: string
    readonly callId: string
    readonly askedAt: number
    /** 过期时间戳（毫秒）。 */
    readonly expiresAt: number
}

/** 确认记录默认有效期：一次调用窗口足够（10 分钟）。 */
export const SELF_CONFIRM_TTL_MS = 10 * 60 * 1000
