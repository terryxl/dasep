/**
 * tool-timeout —— T1「工具必须声明超时」的统一约定（dasep-plugins 唯一真源）。
 *
 * 背景（docs/dasep/concurrency-and-tasks.zh.md §4.3 / §五·3）：
 * DSH 的 guard/timeout-policy 只认工具声明里的 `timeoutMs` —— **未声明 = 无期限**。
 * 一个挂死的 HTTP 调用会永久占住该 step（比「没有全局看门狗」更现实的风险）。
 *
 * 使用约定（所有经本包桥接成 Agent 工具的 action 一律走这里，禁止绕过）：
 *  1. action 声明了 `timeout_ms`（业务自己的合理上限）→ 用声明值；
 *  2. 没声明 → 用 {@link DEFAULT_TOOL_TIMEOUT_MS}（5 分钟）兜底 —— 宁可误砍长 HTTP，
 *     也不能留一个永久挂起的工具；
 *  3. 确需长跑的 action（跑批 / 大导出）显式给大值，但**必须**同时声明
 *     `expected_cadence_ms`（心跳：预计多久该有进展，喂给 T6 看门狗算「该不该告警」）。
 *     ⚠️ 两件事别混：`timeoutMs` 是硬上限（到点必然失败），`expectedCadenceMs` 是软预期
 *     （只影响告警时机）。别拿 timeoutMs 顶心跳 —— 长任务需要「允许一直跑」的
 *     timeoutMs + 「多久没动静要提醒」的 expectedCadenceMs 两个独立值。
 *  4. 工具 `timeoutMs` 必须 ≥ 该 action 的 HTTP 客户端超时（`request_timeout_ms`）+ 余量：
 *     否则 HTTP 还没超时工具就被砍，错误归因会错乱。
 *  5. ★ **开了重试的工具（T8）必须把整个重试预算算进去** —— 见
 *     {@link resolveRetryAwareTimeoutMs}。`timeoutMs` 是**外层** guard/timeout-policy 的
 *     硬上限，它不理解「我正在重试」：若小于「所有尝试 + 所有退避」之和，重试会在半路被砍，
 *     现象是**日志说重试了、工具却根本没重跑**（最难排查的一类）。
 *     接线：`resolveToolTimeoutMs(spec, { maxRetries, requestTimeoutMs, backoffBudgetMs })`，
 *     其中 `backoffBudgetMs` 来自 `retry-policy.ts#backoffBudgetMs(policy)`。
 */

/** 未声明超时的工具的统一兜底上限：5 分钟（毫秒）。 */
export const DEFAULT_TOOL_TIMEOUT_MS = 300_000

/** 与 DEFAULT_TOOL_TIMEOUT_MS 的最小余量：工具上限必须比 HTTP 超时至少多出这么多。 */
export const TOOL_TIMEOUT_HEADROOM_MS = 10_000

/**
 * 单次尝试的 HTTP 超时兜底（毫秒）—— 与 `cordis.yml` 的 `request_timeout_ms` 默认对齐。
 * 只在「开了重试、但既没声明 tool_timeout_ms 也没声明 timeout_ms」时用于估算预算。
 */
export const DEFAULT_HTTP_TIMEOUT_MS = 30_000

/** action 的业务侧超时/心跳声明（cordis.yml 配置或 action 元数据，均可缺省）。 */
export interface ActionTimingSpec {
    /** 业务 HTTP/动作自身的超时（毫秒）；缺省视为已有 DEFAULT 兜底的 HTTP 层超时。 */
    timeout_ms?: number
    /** 工具硬上限（毫秒）；缺省按规则推导，见 {@link resolveToolTimeoutMs}。 */
    tool_timeout_ms?: number
    /** 心跳：预计每 N ms 应有进展（软预期，供看门狗用）；仅长任务需要。 */
    expected_cadence_ms?: number
}

/**
 * 重试预算（T8 衔接用）—— **纯算术输入**：本模块**不** import `retry-policy.ts`，
 * 避免「契约层」反向依赖「策略层」。退避之和由调用方从 `backoffBudgetMs(policy)` 取。
 */
export interface RetryBudgetSpec {
    /** 重试次数上限（不含首次尝试）⇒ 总尝试数 = `maxRetries + 1`。 */
    readonly maxRetries: number
    /** 单次尝试的 HTTP/动作超时（毫秒）。 */
    readonly requestTimeoutMs: number
    /** 全部退避等待之和（毫秒）；由 `retry-policy.ts#backoffBudgetMs(policy)` 给出。 */
    readonly backoffBudgetMs: number
    /** 额外余量（毫秒）；缺省用 {@link TOOL_TIMEOUT_HEADROOM_MS}。 */
    readonly headroomMs?: number
}

/**
 * 由 action 的业务声明推导工具声明用的 `timeoutMs`。
 *
 * 规则（按序）：
 *  1. 显式 `tool_timeout_ms` → 直接用（调用方自己负责 ≥ HTTP 超时）；
 *  2. 只有 `timeout_ms` → 取其 + {@link TOOL_TIMEOUT_HEADROOM_MS} 余量；
 *  3. 都没有 → {@link DEFAULT_TOOL_TIMEOUT_MS}。
 *
 * 若同时给了 `retry`（{@link RetryBudgetSpec}），结果再**与重试预算取最大值**：
 * 有重试就该容得下全部尝试，否则重试会静默失效（规则 5）。
 *
 * 返回值恒为正整数，可直接填进 DSH Tool 声明的 `timeoutMs` 字段。
 *
 * @param spec - action 的超时/心跳声明。
 * @param retry - 可选的重试预算；给了就按「容得下重试」放大。
 * @returns 工具 `timeoutMs`（正整数毫秒）。
 */
export function resolveToolTimeoutMs(spec: ActionTimingSpec = {}, retry?: RetryBudgetSpec): number {
    const base = resolveBaseToolTimeoutMs(spec)
    if (retry === undefined) return base
    return Math.max(base, resolveRetryAwareTimeoutMs(retry))
}

/** 不计重试预算时的基础推导（规则 1–3）。 */
function resolveBaseToolTimeoutMs(spec: ActionTimingSpec): number {
    if (typeof spec.tool_timeout_ms === 'number' && Number.isFinite(spec.tool_timeout_ms) && spec.tool_timeout_ms > 0) {
        return Math.ceil(spec.tool_timeout_ms)
    }
    if (typeof spec.timeout_ms === 'number' && Number.isFinite(spec.timeout_ms) && spec.timeout_ms > 0) {
        return Math.ceil(spec.timeout_ms) + TOOL_TIMEOUT_HEADROOM_MS
    }
    return DEFAULT_TOOL_TIMEOUT_MS
}

/**
 * 算出「开了重试的工具」需要多大的 `timeoutMs` 才能让重试跑完（T1 × T8 的接缝）。
 *
 * 公式：`(maxRetries + 1) × requestTimeoutMs + backoffBudgetMs + headroom`。
 *
 * 为什么是**相加**而不是取最大：外层 `guard/timeout-policy` 从**第一次尝试开始**计时，
 * 中间每次退避等待也消耗这段计时，故必须把所有尝试与所有等待都算进去。
 *
 * @param spec - 重试预算（见 {@link RetryBudgetSpec}）。
 * @returns 足以容纳「全部尝试 + 全部退避」的毫秒数（正整数）。
 */
export function resolveRetryAwareTimeoutMs(spec: RetryBudgetSpec): number {
    const attempts = Math.max(1, Math.floor(finiteOr(spec.maxRetries, 0)) + 1)
    const perAttempt = Math.max(1, Math.ceil(finiteOr(spec.requestTimeoutMs, DEFAULT_HTTP_TIMEOUT_MS)))
    const backoff = Math.max(0, Math.ceil(finiteOr(spec.backoffBudgetMs, 0)))
    const headroomMs = spec.headroomMs ?? TOOL_TIMEOUT_HEADROOM_MS
    const headroom = Math.max(0, Math.ceil(finiteOr(headroomMs, TOOL_TIMEOUT_HEADROOM_MS)))
    return perAttempt * attempts + backoff + headroom
}

/**
 * 断言一段构造 Tool 声明的代码**真的带了 timeoutMs**（T1 的强制闸门）。
 *
 * 用在 connector tool-bridge 的注册出口上：未来任何新连接器 action 漏声明，
 * 在注册期即抛错（fail-fast），而不是上线后某次慢请求把 step 永久挂起。
 *
 * 传入 `retry` 时**同时校验「超时容得下重试」**（规则 5）—— 这是最容易漏的一环：
 * 工具声明了超时、也开了重试，但超时值没跟着重试预算放大，于是重试永远跑不完。
 *
 * @param toolName - 工具名（仅用于报错定位）。
 * @param timeoutMs - 待校验的超时值。
 * @param retry - 可选的重试预算；给了就一并校验覆盖关系。
 * @returns 原值（正整数）。
 * @throws 值不是正数、或小于重试预算时抛错（注册期失败 = 插件装配失败，问题在启动即暴露）。
 */
export function assertToolTimeoutMs(toolName: string, timeoutMs: unknown, retry?: RetryBudgetSpec): number {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new Error(`tool "${toolName}" 缺少有效 timeoutMs（T1 约定：凡注册 Tool 必带超时，用 resolveToolTimeoutMs 推导）`)
    }
    if (retry !== undefined) {
        const needed = resolveRetryAwareTimeoutMs(retry)
        if (timeoutMs < needed) {
            throw new Error(
                `tool "${toolName}" 的 timeoutMs=${timeoutMs} 容不下重试预算 ${needed}（T8 约定：` +
                `(maxRetries+1)×requestTimeoutMs + backoff + headroom；用 resolveToolTimeoutMs(spec, retry) 推导）`,
            )
        }
    }
    return timeoutMs
}

function finiteOr(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
