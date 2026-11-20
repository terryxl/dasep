/**
 * 单据生成 —— `createApprovalTask` 纯函数（§6.5 的落地）。
 *
 * 输入：被审对象 + 命中规则（`decideApproval` 的输出）+ 调用上下文；
 * 输出：一张 `pending` 状态的 `ApprovalTask`（**跨天落盘**，字段全按 §6.5 / 施工单 §九）。
 *
 * ## 关键不变量
 *
 * - `idempotencyKey` = `hash(subject + argsSummary + 归属主体)` —— **同一操作一单一次**，
 *   闸门据此判「这次调用是否已经建过单」（配合表上唯一索引防重复弹 / 重复计票）。
 * - `expiresAt` = **绝对** ISO 时刻（`now + parseDuration(timeout)`）—— 跨天重启后
 *   相对时间已无意义（§3.13）；**绝不存「剩余多少小时」**。
 * - `tenantId = 'local'`（本地模式云占位字段，§6.7.1）。
 * - `approver.resolved` 为空数组 ⇒ 未配置审核人 ⇒ **fail-closed**：调用方（闸门）应
 *   拒绝建单并高优提示管理员，不能静默放行、也不能挂死（§6.5 ④）。
 *
 * ## 脱敏（argsSummary）
 *
 * 敏感参数按 L4 处理：`password / token / secret / apiKey / idCard / bankAccount`
 * 打码为 `***`，其余字段 JSON 序列化后截断（默认 200 字符）。
 */

import type { ApprovalRule } from './approval-policy.types.ts'
import type { ApprovalTask, ApprovalTaskBusiness, MatchedRuleRef } from './approval-task.types.ts'
import type { ApprovalSubject } from './approval-task.types.ts'
import type { RiskLevel } from './asset-catalog.types.ts'

/** 单号前缀：`AP-YYYYMMDD-####`（人读展示；唯一键是 `taskId`，单号不做跨进程唯一承诺）。 */
const TICKET_PREFIX = 'AP'

/** 脱敏字段：命中即整体打码（L4 敏感字段默认集）。 */
const MASKED_FIELDS = new Set(['password', 'token', 'secret', 'apiKey', 'idCard', 'bankAccount'])

/** 参数摘要默认截断长度。 */
const DEFAULT_ARGS_SUMMARY_LIMIT = 200

/** 建单输入（`decideApproval` 的判定结果 + 调用上下文）。 */
export interface CreateApprovalTaskInput {
    /** ★ 审什么 */
    subject: ApprovalSubject
    /** 会话 id（跨天恢复要能定位「回到哪个会话」） */
    sessionId: string
    /** 回合 id（跨天恢复要能定位「停在哪」） */
    turnId?: string
    /** 锚定 ToolCard（callId 透传） */
    callId?: string
    /** 被拦的物理工具名（`yonyou-prod.voucher.export` / `skill` / …） */
    toolName: string
    /** `'operation.invoke'` / `'skill.activate'` / … */
    taskKind: string
    risk: RiskLevel
    /** 租户（商户）id；缺省 `'local'`（单机/无登录态兜底）—— 云端由快照 `scope.merchantId` 注入 */
    tenantId?: string
    /** 发起人用户 id（快照 `scope.userId` 注入；无登录态 = 空串兜底） */
    userId?: string
    /** 发起人部门 id（快照 `scope.departmentId` 注入；无登录态 = 空串兜底） */
    departmentId?: string
    /** 原始入参（生成脱敏 `argsSummary`；缺省 = 无摘要） */
    args?: unknown
    /** 显式入参摘要（优先于从 `args` 生成） */
    argsSummary?: string
    /** 业务实体块（单据号 / 标题） */
    business?: ApprovalTaskBusiness
    /** 金额（导出 / 提交类） */
    amount?: { value: number; currency: string }
    /** 变更前后差异（修改类） */
    diff?: { before: string; after: string }
    /** 预览（导出类） */
    preview?: { label: string; content: string; truncated: boolean }
    /** 命中规则（决定 `approver` / `matchedRule`） */
    rule?: ApprovalRule
    matchedRule?: MatchedRuleRef
    /** 审核人解析结果（显式传入则优先；否则取 `rule.approver.resolve`） */
    approver?: { resolved: readonly string[]; spec: ApprovalRule['approver'] & object }
    /** 单据过期时长（优先 `rule.approver.timeout`；缺省 `'24h'`） */
    timeout?: string
    /** 发起时刻（epoch ms；缺省 `Date.now()`，测试可注入） */
    now?: number
}

/** 建单结果。 */
export interface CreatedApprovalTask {
    task: ApprovalTask
    /** 解析后的过期时长（ms，`expiresAt - askedAt`） */
    expiresInMs: number
}

/** 把 `'24h'` / `'90m'` / `'2d'` 解析为毫秒；非法输入抛错（fail-closed，调用方 catch → deny）。 */
export function parseDuration(text: string): number {
    const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/i.exec(text)
    if (m === null) throw new Error(`[approval-task-builder] 非法时长：${text}`)
    const value = Number(m[1])
    const unit = m[2].toLowerCase()
    const factor = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000
    return Math.round(value * factor)
}

/** 当日单号序列（进程内递增 + 日期缓存；跨进程不承诺唯一，见文件头）。 */
let ticketDate = ''
let ticketSeq = 0

/**
 * 生成人读单号：`AP-YYYYMMDD-####`（`####` 当日递增，从 1 起）。
 * @param now 基准时刻（epoch ms；缺省 `Date.now()`）
 */
export function nextTicketCode(now?: number): string {
    const d = new Date(now ?? Date.now())
    const y = d.getFullYear()
    const mo = String(d.getMonth() + 1).padStart(2, '0')
    const da = String(d.getDate()).padStart(2, '0')
    const date = `${y}${mo}${da}`
    if (date !== ticketDate) {
        ticketDate = date
        ticketSeq = 0
    }
    ticketSeq += 1
    return `${TICKET_PREFIX}-${date}-${String(ticketSeq).padStart(4, '0')}`
}

/** 稳定字符串哈希（djb2；幂等键只需要稳定，不需要密码学强度）。 */
export function hashString(text: string): string {
    let hash = 5381
    for (let i = 0; i < text.length; i += 1) {
        hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0
    }
    return (hash >>> 0).toString(36)
}

/** 把入参生成为脱敏摘要（敏感字段打码 + 截断）。 */
export function buildArgsSummary(args: unknown, limit: number = DEFAULT_ARGS_SUMMARY_LIMIT): string | undefined {
    if (args === undefined || args === null) return undefined
    let text: string
    if (typeof args === 'string') {
        text = args
    } else if (typeof args === 'object') {
        const record = args as Record<string, unknown>
        const redacted: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(record)) {
            redacted[key] = MASKED_FIELDS.has(key) ? '***' : value
        }
        text = JSON.stringify(redacted)
    } else {
        text = String(args)
    }
    if (text.length <= limit) return text
    return `${text.slice(0, limit)}…`
}

function makeId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID()
    }
    return `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 建单幂等键：`hash(subject + 参数摘要 + 归属主体)` —— **同一业务操作一单一次**。
 *
 * ## 为什么**不含** sessionId / turnId
 *
 * 2026-11-19 用户口径（B 方案）：同一个人在不同会话里发起**同一条业务操作**
 * （同能力、同参数、同一归属主体），应该共用同一张单 —— 在 A 会话建的单，
 * 在 B 会话再点一次不该又建一张，更不该出现"两张单各批一次、执行两次"。
 *
 * 归属主体（`ownerKey`，形如 `tenantId:userId`）必须进键：
 * 去掉 session 后若也不带主体，不同用户的相同参数会撞成同一张单 —— 那是越权复用。
 *
 * ⚠️ 键只由「操作内容 + 归属主体」决定，**参数微改即换键**（防绕过）；
 * 消费仍靠 `consumed_at` 一次性标记，不因键复用而变成可反复执行。
 *
 * 导出给闸门/派发侧：C3d 短路（`findLive`）前必须用**同一把钥匙**查「是否已有活单」，
 * 否则 key 不一致会导致重复建单绕过唯一索引。
 */
export function buildApprovalIdempotencyKey(
    subject: ApprovalSubject,
    argsSummary: string | undefined,
    ownerKey?: string,
): string {
    return hashString(
        [JSON.stringify(subject), argsSummary ?? '', ownerKey ?? ''].join('|'),
    )
}

/**
 * 建单：从判定结果 + 调用上下文生成一张 `pending` 单据。
 *
 * @throws 审核人未解析（`resolved` 为空）或 `timeout` 非法 —— 调用方（闸门）catch 后
 *         fail-closed 拒绝本次调用，不回放。
 */
export function createApprovalTask(input: CreateApprovalTaskInput): CreatedApprovalTask {
    const now = input.now ?? Date.now()

    // 审核人：显式 > 命中规则；解析不出 ⇒ fail-closed
    const spec = (input.approver?.spec ?? input.rule?.approver) as ApprovalRule['approver'] & object | undefined
    const resolved = input.approver?.resolved ?? (spec !== undefined ? [spec.resolve] : [])
    if (spec === undefined || resolved.length === 0) {
        throw new Error('[approval-task-builder] 未配置审核人（approver 缺失），拒绝建单：请检查审批策略')
    }

    const timeout = input.timeout ?? input.rule?.approver?.timeout ?? '24h'
    const expiresInMs = parseDuration(timeout)
    const askedAt = now
    const expiresAt = new Date(now + expiresInMs).toISOString()

    const argsSummary = input.argsSummary ?? buildArgsSummary(input.args)

    // 幂等键：hash(subject + 参数摘要 + 归属主体) —— 跨会话复用同一张单，参数微改即换键（防绕过）
    const ownerKey = [input.tenantId ?? 'local', input.userId ?? ''].join(':')
    const idempotencyKey = buildApprovalIdempotencyKey(input.subject, argsSummary, ownerKey)

    const task: ApprovalTask = {
        taskId: makeId(),
        ticketCode: nextTicketCode(now),
        tenantId: input.tenantId ?? 'local',
        userId: input.userId ?? '',
        departmentId: input.departmentId ?? '',
        subject: input.subject,
        ...(input.matchedRule !== undefined ? { matchedRule: input.matchedRule } : {}),
        sessionId: input.sessionId,
        ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
        ...(input.callId === undefined ? {} : { callId: input.callId }),
        toolName: input.toolName,
        askedAt,
        taskKind: input.taskKind,
        ...(input.business === undefined ? {} : { business: input.business }),
        ...(input.amount === undefined ? {} : { amount: input.amount }),
        risk: input.risk,
        ...(argsSummary === undefined ? {} : { argsSummary }),
        // ★ 完整入参（执行依据，不脱敏/不截断）—— 批准后由 runner 重放，见 ApprovalTask.args 注释
        ...(input.args === undefined ? {} : { args: input.args }),
        ...(input.diff === undefined ? {} : { diff: input.diff }),
        ...(input.preview === undefined ? {} : { preview: input.preview }),
        status: 'pending',
        // 新建单的乐观锁版本号（落库同值；`updateStatus` 要拿它做期望值）
        revision: 0,
        approver: { resolved, spec },
        idempotencyKey,
        expiresAt,
    }

    return { task, expiresInMs }
}
