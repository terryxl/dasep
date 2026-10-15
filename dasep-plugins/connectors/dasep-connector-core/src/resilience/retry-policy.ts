/**
 * retry-policy —— T8(b)「工具级自动重试」的退避与预算策略（唯一真源）。
 *
 * 背景（docs/dasep/concurrency-and-tasks.zh.md §4.4(b) 层 2）：
 *  - 只对**瞬态/限流**重试（分类见 `error-classify.ts`）；
 *  - 最多重试 2 次，**指数退避（1s / 3s）+ 抖动**；
 *  - 429 服从 `Retry-After`，**别用固定退避**；
 *  - **必须有的护栏**：重试次数 + 总时长双上限（防"重试风暴"）。
 *
 * 与模型层重试（`llm/llm/src/retry-policy.ts`：5 次 / 500ms 起 / 10s 上限 / 0.1 抖动）
 * 的口径差异：工具重试**更保守**（2 次 vs 5 次）—— 一次工具调用可能带真实副作用，
 * 而模型请求是纯读。别把两套参数互相抄。
 *
 * 纯函数 + 一个 abort 感知的 sleep，无外部依赖。
 */

import type { ClassifiedError } from './error-classify.ts'

/** 一条重试策略（全部字段必填；由 {@link resolveRetryPolicy} 归一化产出）。 */
export interface RetryPolicy {
    /** **重试**次数上限（不含首次尝试）⇒ 总尝试数 = `maxRetries + 1`。 */
    readonly maxRetries: number
    /** 首次重试前的等待（毫秒）。 */
    readonly initialDelayMs: number
    /** 退避倍率：第 n 次重试等待 `initialDelayMs × multiplier^n`（文档指定 1s→3s ⇒ 3）。 */
    readonly multiplier: number
    /** 单次退避等待的硬上限（毫秒）；`Retry-After` 也受此约束（超过即放弃，见下）。 */
    readonly maxBackoffMs: number
    /** 抖动比例（0.1 = ±10%），防同时重试的「惊群」。 */
    readonly jitterRatio: number
    /** 一整轮重试（含首次尝试与所有等待）的总时长预算（毫秒）；超出即放弃剩余重试。 */
    readonly totalBudgetMs: number
}

/**
 * 默认策略 —— 与 `dasep-connector-core` 的 cordis.yml 默认值对齐
 * （`max_retry: 2` / `max_backoff_ms: 30000`）。
 *
 * `totalBudgetMs` 取 3 分钟：足够覆盖「2 次重试 + 各 30s 退避 + 若干次 30s HTTP 超时」，
 * 又不至于让一个坏调用把整条链拖住太久（配合工具 `timeoutMs` 硬上限双保险）。
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
    maxRetries: 2,
    initialDelayMs: 1_000,
    multiplier: 3,
    maxBackoffMs: 30_000,
    jitterRatio: 0.1,
    totalBudgetMs: 180_000,
}

/**
 * 由（可能来自 cordis.yml 的）部分配置归一化出一条策略。
 *
 * 非法值（负数/NaN/非有限）一律**回落到默认**，不抛错 —— 配置写错不该让插件装配失败，
 * 但也不该静默变成「无限重试」。`maxRetries` 另受 {@link MAX_RETRIES_HARD_CAP} 限制。
 *
 * @param overrides - cordis.yml / action 元数据里的部分配置。
 * @returns 一条字段完整、取值合法的策略。
 */
export function resolveRetryPolicy(overrides: Partial<RetryPolicy> = {}): RetryPolicy {
    const maxRetries = clampInt(overrides.maxRetries, DEFAULT_RETRY_POLICY.maxRetries, 0, MAX_RETRIES_HARD_CAP)
    const initialDelayMs = positive(overrides.initialDelayMs, DEFAULT_RETRY_POLICY.initialDelayMs)
    const multiplier = Math.max(1, positive(overrides.multiplier, DEFAULT_RETRY_POLICY.multiplier))
    const maxBackoffMs = positive(overrides.maxBackoffMs, DEFAULT_RETRY_POLICY.maxBackoffMs)
    const jitterRatio = clampNumber(overrides.jitterRatio, DEFAULT_RETRY_POLICY.jitterRatio, 0, 1)
    return {
        maxRetries,
        initialDelayMs,
        multiplier,
        maxBackoffMs,
        jitterRatio,
        // 总预算至少要能容纳「最坏一次完整退避」，否则配置过小会让重试永不生效（静默失效）。
        totalBudgetMs: Math.max(positive(overrides.totalBudgetMs, DEFAULT_RETRY_POLICY.totalBudgetMs), maxBackoffMs),
    }
}

/**
 * 重试次数的**硬上限**（无论配置写多少都不会越过）。
 *
 * 这不是配置项，是熔断线：一个会持续失败的外部系统，重试 5 次以上只会加重它的负担。
 * 要更长重试请改进**幂等 + 断点续跑**（T7/T15），不是在原地硬转。
 */
export const MAX_RETRIES_HARD_CAP = 4

/** 一次退避决策。 */
export interface BackoffDecision {
    /** 建议等待时长（毫秒）。`abandon` 为 true 时该值无意义。 */
    readonly delayMs: number
    /** 等待时长的来源：服从服务端 `Retry-After`，还是本地指数退避。 */
    readonly source: 'retry-after' | 'exponential'
    /**
     * 是否应**放弃重试**。
     *
     * 只有一种情形：服务端 `Retry-After` 要求的等待**超过**本地 `maxBackoffMs`。
     * 此时**不缩短等待去撞限流**（那等于挑衅），而是把失败如实交回模型/用户。
     */
    readonly abandon: boolean
}

/**
 * 计算第 `attempt` 次重试的等待时长。
 *
 * 规则：
 *  1. 有 `Retry-After`（仅 429 会带）⇒ **直接用它**，不吃本地退避；
 *     若它超过 `maxBackoffMs` ⇒ `abandon: true`（等不起，放弃）；
 *  2. 否则指数退避 `initialDelayMs × multiplier^attempt`，再 clamp 到 `maxBackoffMs`；
 *  3. 最后叠加 ±`jitterRatio` 抖动（下限 1ms，避免退化成 0）。
 *
 * @param policy - 归一化后的策略（见 {@link resolveRetryPolicy}）。
 * @param attempt - 第几次重试（`0` = 首次失败后的第一次重试）。
 * @param retryAfterMs - 服务端明确要求的等待时长（毫秒），通常来自 {@link ClassifiedError.retryAfterMs}。
 * @returns 退避决策；调用方须先看 `abandon`。
 */
export function decideBackoffMs(policy: RetryPolicy, attempt: number, retryAfterMs?: number): BackoffDecision {
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
        if (retryAfterMs > policy.maxBackoffMs) {
            return { delayMs: retryAfterMs, source: 'retry-after', abandon: true }
        }
        return { delayMs: Math.round(retryAfterMs), source: 'retry-after', abandon: false }
    }
    const base = Math.min(policy.maxBackoffMs, policy.initialDelayMs * Math.pow(policy.multiplier, Math.max(0, attempt)))
    const jitter = base * policy.jitterRatio
    const delayMs = Math.max(1, Math.round(base - jitter + Math.random() * jitter * 2))
    return { delayMs, source: 'exponential', abandon: false }
}

/**
 * 估算「最坏情况下所有退避等待」的总耗时（毫秒，不含各次尝试自身的耗时）。
 *
 * 用途：**T1 的衔接** —— 工具 `timeoutMs` 是外层 `guard/timeout-policy` 的硬上限
 * （见 `tool-timeout.ts`）。若一个工具开了重试，`timeoutMs` 必须能容纳
 * 「所有尝试 + 所有退避」，否则外层会在重试进行到一半时把整轮砍掉，
 * 表现为「重试根本没发生」的诡异现象。
 *
 * @param policy - 归一化后的策略。
 * @returns 退避总预算（毫秒）。
 */
export function backoffBudgetMs(policy: RetryPolicy): number {
    let total = 0
    for (let attempt = 0; attempt < policy.maxRetries; attempt++) {
        total += Math.min(policy.maxBackoffMs, policy.initialDelayMs * Math.pow(policy.multiplier, attempt))
    }
    return Math.round(total)
}

/** 一轮重试的总尝试次数（首次 + 重试）。 */
export function totalAttempts(policy: RetryPolicy): number {
    return policy.maxRetries + 1
}

/** 静默（毫秒）。 */
function nextTick(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * abort 感知的等待：`signal` 期间被取消则**立即**以 `AbortError` 结束，不空转到超时。
 *
 * 为什么必须 abort 感知：用户点「停止」后还要睡 30s 退避，是不可接受的交互体验 ——
 * 而且外层 `guard/timeout-policy` 也会在工具 `timeoutMs` 到点时判死，静默等待纯属浪费。
 *
 * @param ms - 等待毫秒数。
 * @param signal - caller 的取消信号（`exec.signal`）。
 * @throws 取消时抛 `AbortError`（`name === 'AbortError'`），让上层按取消归因，而非当作重试失败。
 */
export async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) throw abortError()
    if (ms <= 0) return
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
        }, ms)
        const onAbort = (): void => {
            clearTimeout(timer)
            reject(abortError())
        }
        signal?.addEventListener('abort', onAbort, { once: true })
    })
}

/** 造一个与 DOM/Node 语义一致的取消错误（分类器会把它归为 `deterministic` ⇒ 不重试）。 */
export function abortError(message = 'the operation was aborted'): Error {
    const error = new Error(message)
    error.name = 'AbortError'
    return error
}

function positive(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function clampNumber(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, value))
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    return Math.min(max, Math.max(min, Math.round(value)))
}
