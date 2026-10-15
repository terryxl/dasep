/**
 * idempotency —— T7「幂等键约定」的唯一真源（与审批 `idempotencyKey` 统一）。
 *
 * 背景（docs/dasep/concurrency-and-tasks.zh.md §4.4(b) 层 1、§4.4 注意事项 16）：
 * **重试/重连/审批重放要能去重**，否则会「建两条记录、发两封邮件」。
 *
 * ## 键的构造（★ 与 `business-approval.zh.md` §3.3 的 `idempotencyKey` 同一套，别造两套）
 *
 * 按优先级取第一个可用来源：
 *  1. **业务单号**（`orderId` / `caseId` / `ticketId` …，由连接器 action 显式声明字段名）
 *     ⇒ `source: 'business-id'`，`crossTurnSafe: true` —— 它才是「同一次业务动作」的真身，
 *     跨回合/跨进程/审批重放都能去重；
 *  2. **显式幂等键参数**（调用方自己传了 `idempotency_key` / `idempotencyKey`）
 *     ⇒ `source: 'explicit'`，`crossTurnSafe: true`（调用方保证跨回合稳定）；
 *  3. **调用作用域键**（`callId + toolName + hash(args)`）
 *     ⇒ `source: 'call-scoped'`，`crossTurnSafe: false`。
 *
 * ## ⚠️ 为什么第 3 类「跨回合不安全」必须被显式标出来
 *
 * `callId` 只在同一次 DSH 生命周期内稳定。含它的键意味着：
 *  - 「同一回合内重试」→ **会**去重（同一 callId）；
 *  - 「换个回合再调同一个业务动作」→ **不会**去重 ⇒ **审批重放后可能重复副作用**。
 *
 * 所以凡是要跨回合重放的场景（审批续跑 / T10 失败一键重跑 / 定时任务幂等），
 * **必须**用业务单号做键；拿不到业务单号时，调用方应在 UI/文档里明说该动作不可安全重放。
 *
 * ## 本模块**不做**什么
 *
 * 不做持久化（进程内登记表 only）。跨重启的幂等需要落盘，属 T15/T4 那条线；
 * 这里只保证「同一进程内的重试去重」与「键的构造口径统一」。
 */

import { createHash } from 'node:crypto'

/** 幂等键的来源。 */
export type IdempotencyKeySource = 'business-id' | 'explicit' | 'call-scoped'

/** 一个推导出来的幂等键。 */
export interface IdempotencyKey {
    /** 稳定字符串键（可直接落日志/审计/未来落盘）。 */
    readonly key: string
    /** 键的来源。 */
    readonly source: IdempotencyKeySource
    /**
     * 跨回合/跨进程重放是否仍能去重。
     *
     * **只有**业务单号与显式幂等键为 `true`；`call-scoped` 恒为 `false`。
     * 重试护栏会读这个字段：`crossTurnSafe: false` + 有副作用的工具 ⇒ **不重试**。
     */
    readonly crossTurnSafe: boolean
    /** 命中的业务单号字段名（仅 `business-id` 时存在，便于排查）。 */
    readonly field?: string
}

/** 显式幂等键参数名（调用方主动传，优先级仅次于业务单号）。 */
export const EXPLICIT_KEY_FIELDS = ['idempotency_key', 'idempotencyKey'] as const

/**
 * 常见业务单号字段名 —— **供连接器 action 声明时引用，不自动启用**。
 *
 * ⚠️ 刻意不默认扫这些名字：`requestId` 这类字段在很多 API 里是「每次请求都新生成」的，
 * 拿它当幂等键**反而破坏去重**（每次都不一样 = 永远不去重）。是否把某个字段视为业务单号，
 * 是 action 实现者对自身业务语义的判断，必须显式声明。
 */
export const COMMON_BUSINESS_ID_FIELDS = [
    'orderId',
    'order_id',
    'bizNo',
    'biz_no',
    'tradeNo',
    'trade_no',
    'outTradeNo',
    'out_trade_no',
    'caseId',
    'case_id',
    'ticketId',
    'ticket_id',
    'taskId',
    'task_id',
    'documentId',
    'document_id',
] as const

/** {@link deriveIdempotencyKey} 的输入。 */
export interface DeriveKeyInput {
    /** 工具名（参与调用作用域键）。 */
    readonly toolName: string
    /** 工具参数（参与 hash；业务单号也从这里取）。 */
    readonly args: unknown
    /** DSH 的调用 id（参与调用作用域键；跨回合不稳定）。 */
    readonly callId?: string
    /** 会话/agent 归属（仅增加调用作用域键的熵，不参与语义）。 */
    readonly scope?: string
    /**
     * 本 action 声明的业务单号字段名（按顺序取第一个存在且非空的）。
     * 建议用 {@link COMMON_BUSINESS_ID_FIELDS} 里的名字。
     */
    readonly businessIdFields?: readonly string[]
}

/**
 * 推导一次工具调用的幂等键。
 *
 * 顺序：业务单号 → 显式 `idempotency_key` → 调用作用域键。
 * 详见文件头「键的构造」。
 *
 * @param input - 工具名、参数与声明。
 * @returns 幂等键及其来源/跨回合安全性。
 */
export function deriveIdempotencyKey(input: DeriveKeyInput): IdempotencyKey {
    const bag = asRecord(input.args)

    // ① 业务单号（跨回合安全）
    for (const field of input.businessIdFields ?? []) {
        const value = bag?.[field]
        if (isNonEmptyScalar(value)) {
            return { key: `biz:${field}=${String(value)}`, source: 'business-id', crossTurnSafe: true, field }
        }
    }
    // ② 显式幂等键参数（跨回合安全，调用方保证）
    for (const field of EXPLICIT_KEY_FIELDS) {
        const value = bag?.[field]
        if (isNonEmptyScalar(value)) {
            return { key: `key:${String(value)}`, source: 'explicit', crossTurnSafe: true, field }
        }
    }
    // ③ 调用作用域键（⚠️ 跨回合不安全）
    const parts = [input.scope ?? '', input.callId ?? '', input.toolName, hashArgs(input.args)]
    return {
        key: `call:${sha256Hex(parts.join('\u0000')).slice(0, 32)}`,
        source: 'call-scoped',
        crossTurnSafe: false,
    }
}

/**
 * 审批场景的幂等键 —— 口径与 `business-approval.zh.md` §3.3 一致：
 * `ticketId + 参数指纹`。
 *
 * 单据 id 跨重启稳定 ⇒ `crossTurnSafe: true`，审批续跑/重放安全。
 *
 * @param ticketId - 单据 id（`PersistedApprovalTicket.ticketId`）。
 * @param args - 该单据要放行的原始调用参数。
 * @returns 幂等键（`source: 'business-id'`）。
 */
export function approvalIdempotencyKey(ticketId: string, args: unknown): IdempotencyKey {
    return {
        key: `approval:${ticketId}#${hashArgs(args)}`,
        source: 'business-id',
        crossTurnSafe: true,
        field: 'ticketId',
    }
}

/**
 * 参数指纹：**稳定**序列化后取 sha256 的前 32 位十六进制。
 *
 * 「稳定」= 对象键递归排序、丢弃 `undefined`/函数、数组保序、`Date` → ISO 字符串。
 * 不稳定的指纹会让同一份参数算出差别的键 ⇒ 幂等直接失效，所以这里是**正确性关键路径**。
 *
 * @param args - 任意可 JSON 化的参数。
 * @returns 32 位十六进制指纹。
 */
export function hashArgs(args: unknown): string {
    return sha256Hex(canonicalizeJson(args)).slice(0, 32)
}

/**
 * 稳定 JSON 序列化（键排序）。`undefined` / 函数 / symbol 被丢弃（与 `JSON.stringify` 一致）。
 *
 * @param value - 任意值。
 * @returns 键序无关的 JSON 文本。
 */
export function canonicalizeJson(value: unknown): string {
    return JSON.stringify(canonicalize(value)) ?? 'null'
}

function canonicalize(value: unknown): unknown {
    if (value === null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
        return value
    }
    if (typeof value === 'bigint') return value.toString()
    if (value instanceof Date) return value.toISOString()
    if (Array.isArray(value)) return value.map(item => canonicalize(item))
    if (typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const key of Object.keys(value as Record<string, unknown>).sort()) {
            const item = (value as Record<string, unknown>)[key]
            if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
            out[key] = canonicalize(item)
        }
        return out
    }
    // 函数 / symbol / undefined 落在 JSON 里是「不存在」
    return undefined
}

function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
}

function isNonEmptyScalar(value: unknown): boolean {
    if (typeof value === 'string') return value.trim().length > 0
    return typeof value === 'number' && Number.isFinite(value)
}

// ---------------------------------------------------------------------------
// 幂等登记表（进程内）
// ---------------------------------------------------------------------------

/** 登记表里一条记录的状态。 */
export type IdempotencyState = 'in-flight' | 'done' | 'failed'

/** 登记表里的一条记录。 */
export interface IdempotencyRecord {
    readonly key: string
    state: IdempotencyState
    /** 成功结果（`done` 时存在）。 */
    result?: unknown
    /** 失败原因（`failed` 时存在）。 */
    error?: unknown
    /** 首次进入时刻。 */
    readonly startedAt: number
    /** 终态时刻。 */
    settledAt?: number
    /** 本键被尝试的次数（含重试）。 */
    attempts: number
}

/** `begin` 的结论。 */
export type BeginOutcome =
    | { readonly kind: 'new' }
    /** 同键正在飞：**不要**再发一次（并发去重）。 */
    | { readonly kind: 'in-flight', readonly record: IdempotencyRecord }
    /** 同键已完成：可直接复用结果（重试去重 / T10 一键重跑的判据）。 */
    | { readonly kind: 'done', readonly record: IdempotencyRecord }

/** 登记表构造项。 */
export interface IdempotencyRegistryOptions {
    /** 记录保留时长（毫秒）。默认 24h（与 `dasep-workflow` 的 `idempotency_ttl_hours` 默认对齐）。 */
    readonly ttlMs?: number
    /** 时钟注入（测试用）。 */
    readonly now?: () => number
    /** 记录条数上限；超出时先清过期、再丢最旧。默认 1000。 */
    readonly maxEntries?: number
}

/**
 * 进程内幂等登记表 —— 「重试去重」与「并发同键去重」的唯一入口。
 *
 * 用法（在工具执行包装器里）：
 * ```
 * const decision = registry.begin(key)
 * if (decision.kind === 'done') return decision.record.result     // 复用，不再执行
 * if (decision.kind === 'in-flight') throw new Error('duplicate in-flight call')  // 并发去重
 * try { const r = await runOnce(); registry.settle(key, r); return r }
 * catch (e) { registry.fail(key, e); throw e }
 * ```
 *
 * ⚠️ 纯内存：DSH 进程重启即丢。跨重启幂等需落盘（T15/T4 线），本表只解决进程内问题。
 */
export class IdempotencyRegistry {
    private readonly records = new Map<string, IdempotencyRecord>()
    private readonly ttlMs: number
    private readonly now: () => number
    private readonly maxEntries: number

    constructor(options: IdempotencyRegistryOptions = {}) {
        this.ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1_000
        this.now = options.now ?? (() => Date.now())
        this.maxEntries = options.maxEntries ?? 1_000
    }

    /** 声明一次调用开始；返回「新 / 在飞 / 已完成」三态。 */
    begin(key: string): BeginOutcome {
        this.sweep()
        const existing = this.records.get(key)
        if (existing !== undefined) {
            if (existing.state === 'done') return { kind: 'done', record: existing }
            if (existing.state === 'in-flight') return { kind: 'in-flight', record: existing }
            // failed 的键允许重新尝试（失败不是终局：可能是瞬态，或用户改参数后重发）
        }
        const record: IdempotencyRecord = { key, state: 'in-flight', startedAt: this.now(), attempts: 1 }
        this.records.set(key, record)
        this.enforceCap()
        return { kind: 'new' }
    }

    /** 记一次成功（幂等键进入终态 `done`，此后同键直接复用）。 */
    settle(key: string, result: unknown): void {
        const record = this.records.get(key)
        const at = this.now()
        if (record === undefined) {
            this.records.set(key, { key, state: 'done', result, startedAt: at, settledAt: at, attempts: 1 })
            this.enforceCap()
            return
        }
        record.state = 'done'
        record.result = result
        record.settledAt = at
    }

    /** 记一次失败（**不是终态**：同键允许再次尝试，`attempts` 累加）。 */
    fail(key: string, error: unknown): void {
        const record = this.records.get(key)
        const at = this.now()
        if (record === undefined) {
            this.records.set(key, { key, state: 'failed', error, startedAt: at, settledAt: at, attempts: 1 })
            this.enforceCap()
            return
        }
        record.state = 'failed'
        record.error = error
        record.settledAt = at
        record.attempts += 1
    }

    /** 读一条记录（不产生副作用）。 */
    get(key: string): IdempotencyRecord | undefined {
        return this.records.get(key)
    }

    /** 当前记录条数（测试/观测用）。 */
    get size(): number {
        return this.records.size
    }

    /** 清理过期记录；返回清理条数。 */
    sweep(): number {
        const deadline = this.now() - this.ttlMs
        let removed = 0
        for (const [key, record] of this.records) {
            const stamp = record.settledAt ?? record.startedAt
            if (stamp < deadline) {
                this.records.delete(key)
                removed += 1
            }
        }
        return removed
    }

    /** 超过条数上限时丢最旧（先清过期，仍超则按 `startedAt` 淘汰）。 */
    private enforceCap(): void {
        if (this.records.size <= this.maxEntries) return
        this.sweep()
        if (this.records.size <= this.maxEntries) return
        const oldest = [...this.records.values()].sort((a, b) => a.startedAt - b.startedAt)
        const excess = this.records.size - this.maxEntries
        for (let index = 0; index < excess; index++) {
            const victim = oldest[index]
            if (victim !== undefined) this.records.delete(victim.key)
        }
    }
}
