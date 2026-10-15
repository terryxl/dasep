/**
 * tool-wrapper —— T8「工具级自动重试」的落地主体：包装 `ToolDefinition.execute`。
 *
 * ## 为什么重试在**工具实现层**，而不是 `tools/execute` 瀑布
 *
 * 文档 §4.4(b) 层 2 初稿写的是「在 `tools/execute` 包一层」。实际核对 vendor 源码后
 * 这个落法**不成立**，两条硬理由（结论已同步进 skill / 记忆）：
 *
 *  1. **cordis `waterfall` 的 `next()` 是一次性消耗品**：
 *     `vendor/cordis/src/events.ts` 的实现是
 *     `const cb = cbs.shift() ?? inner; return cb(...args)` —— 每调一次 `next()` 就
 *     **shift 掉一个内层监听器**。重试时再调 `next()`，拿到的不是「重新执行工具体」，
 *     而是「继续往更内层跳」（最终直接到无监听器的 `inner`）。**循环调 `next()` 重跑 =
 *     跳过内层策略**，语义完全错。
 *  2. **工具超时由外层 `guard/timeout-policy` 判死**：它是 base bundle 先注册的
 *     `tools/execute` wrapper，超时后**直接替换结果**为 `TOOL_TIMEOUT`（文档明说
 *     "without racing or abandoning the tool promise"）。在它内层做重试，外层一旦判死，
 *     重试循环根本走不完 —— 「超时 → 重试」在那一层天然做不到。
 *
 * ⇒ 重试只能落在**工具自己的 `execute`**：每次尝试都有自己完整的 HTTP 超时
 * （连接器的 `request_timeout_ms`），而工具级 `timeoutMs`（外层硬上限）按
 * `tool-timeout.ts` 的**重试预算**公式放大，保证外层不会在重试中途砍掉整轮。见
 * {@link computeRetryAwareTimeoutMs}。
 *
 * ## 三条护栏（文档明确要求）
 *
 *  1. **幂等**：只有「无副作用」或「幂等键跨回合安全」的工具才允许重试
 *     （{@link decideRetryability}）。层 1 没做就别开重试 —— 这是硬红线，不是建议。
 *  2. **次数上限**：`maxRetries`（默认 2，硬上限 `MAX_RETRIES_HARD_CAP`）。
 *  3. **总时长上限**：`totalBudgetMs`，超出即放弃剩余重试（防重试风暴）。
 *
 * ## 不引入 vendor 类型
 *
 * 插件层不 import `@deepseek-ai/dsh-tools`（与 `dasep-skill-guard` 同款惯例：结构化断言 +
 * `dasep-common` 契约）。{@link ResiliableTool} 只约束本模块真正用到的三个成员，
 * 其余字段经泛型原样保留 ⇒ 产物可直接交给 `ctx.tools.register()`。
 */

import type { ILogger } from 'dasep-common'
import { errText, getDefaultLogger } from 'dasep-common'
import { resolveRetryAwareTimeoutMs } from '../tool-timeout.ts'
import { classifyError } from './error-classify.ts'
import { deriveIdempotencyKey, IdempotencyRegistry, type IdempotencyKey } from './idempotency.ts'
import {
    backoffBudgetMs,
    decideBackoffMs,
    resolveRetryPolicy,
    sleepAbortable,
    abortError,
    type RetryPolicy,
} from './retry-policy.ts'

/** 包装器能看见的执行上下文（`ToolRunContext` 的最小子集；结构化，不引 vendor 类型）。 */
export interface ToolExecLike {
    /** caller 取消信号（DSH 的 `exec.signal`）。 */
    readonly signal?: AbortSignal
    /** 本次调用 id（幂等键的调用作用域成分）。 */
    readonly callId?: string
    /** 调用方 agent（取 `agent.id` 作会话归属，仅增熵用）。 */
    readonly agent?: unknown
}

/** 被包装工具的最小子集。 */
export interface ResiliableTool {
    readonly name: string
    execute(args: unknown, exec: ToolExecLike): Promise<unknown>
    /**
     * vendor 的「可并行」分类器（`ToolDefinition.isConcurrencySafe`）。
     * 语义：返回 `true` 才 opt-in 并行，且**不得修改父级状态** ⇒ 可当作「无副作用」判据。
     */
    isConcurrencySafe?(args: unknown): boolean
}

/** 副作用声明。 */
export type EffectKind =
    /** 无副作用（只读）：瞬态失败可直接重试，无需幂等键。 */
    | 'read'
    /** 有副作用（写）：**必须**有跨回合安全的幂等键才允许重试。 */
    | 'write'
    /** 由 `isConcurrencySafe(args)` 推断（默认）。 */
    | 'auto'

/** {@link withToolResilience} 的选项。 */
export interface ToolResilienceOptions {
    /** 重试策略覆盖（未给的字段取 {@link resolveRetryPolicy} 的默认）。 */
    readonly policy?: Partial<RetryPolicy>
    /** 本 action 声明的业务单号字段名（幂等键第一优先级）。 */
    readonly businessIdFields?: readonly string[]
    /** 副作用声明（默认 `auto`）。 */
    readonly effect?: EffectKind
    /** 幂等登记表（默认进程级单例 {@link defaultIdempotencyRegistry}）。 */
    readonly registry?: IdempotencyRegistry
    /** 日志器（默认 `getDefaultLogger('dasep-connector-core')`）。 */
    readonly logger?: ILogger
    /** 归属上下文（参与调用作用域键的熵；建议传会话 id）。 */
    readonly scope?: string
    /** 关掉重试（仍会做幂等键推导与登记）；用于「已知不幂等」的动作。 */
    readonly disableRetry?: boolean
}

/** 重试判定结论。 */
export interface RetryabilityDecision {
    /** 本次调用是否允许自动重试。 */
    readonly allowed: boolean
    /** 是否视为有副作用（决定是否登记幂等键）。 */
    readonly sideEffectful: boolean
    /** 不允许重试的原因（`allowed: false` 时存在，直接写进日志）。 */
    readonly reason?: string
}

/** 进程级默认登记表（跨工具共享；`options.registry` 可覆盖）。 */
export const defaultIdempotencyRegistry = new IdempotencyRegistry()

/**
 * 判定「这次调用能不能自动重试」—— 三条护栏里的第一条（幂等）。
 *
 * 规则：
 *  - 声明为 `read`（或 `auto` 且 `isConcurrencySafe(args) === true`）⇒ 无副作用 ⇒ **可重试**；
 *  - 声明为 `write`（或 `auto` 且分类器未 opt-in）⇒ 有副作用 ⇒ **仅当幂等键 `crossTurnSafe`** 时可重试；
 *    调用作用域键（含 `callId`）跨回合不稳定 ⇒ **不重试**（重试可能重复副作用）。
 *
 * ⚠️ `isConcurrencySafe` 是实现方的代码，可能抛错。vendor 的口径是「异常 = exclusive」，
 * 这里同样 fail-closed 到「有副作用」，宁可少重试也不重复扣款。
 *
 * @param tool - 被包装的工具（读其 `isConcurrencySafe`）。
 * @param args - 本次参数。
 * @param key - {@link deriveIdempotencyKey} 的结果。
 * @param effect - 副作用声明（默认 `auto`）。
 * @returns 判定结论（含原因，便于日志解释「为什么没重试」）。
 */
export function decideRetryability(
    tool: ResiliableTool,
    args: unknown,
    key: IdempotencyKey,
    effect: EffectKind = 'auto',
): RetryabilityDecision {
    let sideEffectful: boolean
    if (effect === 'read') sideEffectful = false
    else if (effect === 'write') sideEffectful = true
    else sideEffectful = !isConcurrencySafe(tool, args)

    if (!sideEffectful) return { allowed: true, sideEffectful }
    if (key.crossTurnSafe) return { allowed: true, sideEffectful }
    return {
        allowed: false,
        sideEffectful,
        reason: `有副作用且幂等键跨回合不安全（source=${key.source}）——按 T7/T8 契约不自动重试，请用业务单号声明 businessIdFields`,
    }
}

/** 跑一次 `isConcurrencySafe`，异常按 vendor 口径 fail-closed 到 `false`（= 有副作用）。 */
function isConcurrencySafe(tool: ResiliableTool, args: unknown): boolean {
    if (typeof tool.isConcurrencySafe !== 'function') return false
    try {
        return tool.isConcurrencySafe(args) === true
    } catch {
        return false
    }
}

/**
 * 包装一个工具的 `execute`，为其加 T7（幂等键 + 登记）+ T8（瞬态/限流自动重试）。
 *
 * 工具其余字段（`output` / `presentCall` / `timeoutMs` …）经展开原样保留，
 * 故返回值可直接交给 `ctx.tools.register()`。**只包装 `execute`，不改任何其它语义。**
 *
 * @param tool - 连接器 action 组装好的工具定义。
 * @param options - 策略/幂等/日志选项。
 * @returns 同一形状的工具定义，`execute` 已具备韧性。
 */
export function withToolResilience<T extends ResiliableTool>(tool: T, options: ToolResilienceOptions = {}): T {
    const original = tool.execute
    const policy = resolveRetryPolicy(options.policy)
    const logger = options.logger ?? getDefaultLogger('dasep-connector-core')
    const registry = options.registry ?? defaultIdempotencyRegistry

    const execute = async (args: unknown, exec: ToolExecLike): Promise<unknown> => {
        const key = deriveIdempotencyKey({
            toolName: tool.name,
            args,
            ...(typeof exec?.callId === 'string' ? { callId: exec.callId } : {}),
            ...(options.scope !== undefined ? { scope: options.scope } : {}),
            ...(options.businessIdFields !== undefined ? { businessIdFields: options.businessIdFields } : {}),
        })
        const retryability = decideRetryability(tool, args, key, options.effect)
        const canRetry = retryability.allowed && options.disableRetry !== true
        // 幂等登记只对「有副作用」的调用做：读类登记只白占内存，且 done 复用对读类没意义
        // （读类重试本来就安全，复用旧结果反而可能掩盖「世界变了」）。
        const tracked = retryability.sideEffectful
        if (tracked) {
            const outcome = registry.begin(key.key)
            if (outcome.kind === 'done') {
                logger.info('幂等命中：复用已完成结果，跳过重复副作用', logFields(tool.name, key, { attempt: 0 }))
                return outcome.record.result
            }
            if (outcome.kind === 'in-flight') {
                // 并发同键：不重复发（否则两次扣款）。交给调用方当作失败重发。
                logger.warn('幂等拒绝：同键调用正在执行中', logFields(tool.name, key, { attempt: 0 }))
                throw new Error(`duplicate in-flight call for idempotency key (${key.source})`)
            }
        }

        const startedAt = Date.now()
        let attempt = 0
        for (;;) {
            if (exec?.signal?.aborted === true) throw abortError('tool call aborted before attempt')
            try {
                const result = await original(args, exec)
                if (tracked) registry.settle(key.key, result)
                if (attempt > 0) {
                    logger.info('工具调用在重试后成功', logFields(tool.name, key, { attempt, elapsedMs: Date.now() - startedAt }))
                }
                return result
            } catch (error: unknown) {
                if (tracked) registry.fail(key.key, error)
                const classified = classifyError(error)
                const giveUpReason = decideGiveUpReason({
                    classified,
                    canRetry,
                    retryability,
                    attempt,
                    policy,
                })
                if (giveUpReason !== undefined) {
                    // ★ throw 之前**必须**落一条 error（含 stack）：这是工具调用**最终失败**的出口，
                    //   上层（模型 / 前端）只会看到一句失败消息，真实错因只能从日志还原。
                    logger.error('工具调用最终失败（放弃重试）', logFields(tool.name, key, {
                        attempt,
                        reason: giveUpReason,
                        errorClass: classified.class,
                        code: classified.code ?? '',
                        status: classified.status ?? 0,
                        error: errText(error),
                    }))
                    throw error
                }
                const decision = decideBackoffMs(policy, attempt, classified.retryAfterMs)
                if (decision.abandon) {
                    // 服务端给了超出退避上限的 Retry-After —— 继续等没意义，直接失败（throw 前落 error）。
                    logger.error('工具调用最终失败（Retry-After 超出退避上限）', logFields(tool.name, key, {
                        attempt,
                        retryAfterMs: decision.delayMs,
                        maxBackoffMs: policy.maxBackoffMs,
                        error: errText(error),
                    }))
                    throw error
                }
                if (Date.now() - startedAt + decision.delayMs > policy.totalBudgetMs) {
                    // 重试风暴护栏：总时长预算不够再等一轮，放弃（throw 前落 error）。
                    logger.error('工具调用最终失败（重试总时长预算不足）', logFields(tool.name, key, {
                        attempt,
                        elapsedMs: Date.now() - startedAt,
                        totalBudgetMs: policy.totalBudgetMs,
                        error: errText(error),
                    }))
                    throw error
                }
                // 单次尝试失败但**会重试**：warn（不是 error —— 最终结果未定，error 留给放弃时的出口）。
                logger.warn('工具调用失败，按错误矩阵重试', logFields(tool.name, key, {
                    attempt: attempt + 1,
                    maxRetries: policy.maxRetries,
                    errorClass: classified.class,
                    code: classified.code ?? '',
                    status: classified.status ?? 0,
                    delayMs: decision.delayMs,
                    backoffSource: decision.source,
                    error: errText(error),
                }))
                await sleepAbortable(decision.delayMs, exec?.signal)
                attempt += 1
            }
        }
    }

    return { ...tool, execute }
}

/** 单次失败的处置结论：返回 `undefined` = 继续重试；返回字符串 = 放弃（内容是原因）。 */
function decideGiveUpReason(input: {
    classified: ReturnType<typeof classifyError>
    canRetry: boolean
    retryability: RetryabilityDecision
    attempt: number
    policy: RetryPolicy
}): string | undefined {
    const { classified, canRetry, retryability, attempt, policy } = input
    if (!classified.retryable) return `error-class=${classified.class}`
    if (!canRetry) return retryability.reason ?? 'retry disabled by policy'
    if (attempt >= policy.maxRetries) return `attempts-exhausted(maxRetries=${policy.maxRetries})`
    return undefined
}

/** 统一日志字段（便于检索：工具名 + 键 + 尝试次数）。 */
function logFields(toolName: string, key: IdempotencyKey, extra: Record<string, unknown>): Record<string, unknown> {
    return {
        where: 'dasep-connector-core/tool-wrapper',
        tool: toolName,
        idempotencyKey: key.key,
        keySource: key.source,
        crossTurnSafe: key.crossTurnSafe,
        ...extra,
    }
}

/**
 * 算出「开了重试的工具」应声明的 `timeoutMs`（T1 与 T8 的衔接）。
 *
 * 真源在 `tool-timeout.ts#resolveRetryAwareTimeoutMs`（T1 契约的家）；这里是
 * 「重试策略 → 预算参数」的便捷转接，省得每个调用点自己拼 `backoffBudgetMs`。
 *
 * ⚠️ 不这么做会出的怪现象：外层 `guard/timeout-policy` 在工具 `timeoutMs` 到点时把
 * 整轮判死 —— 若该值小于「所有尝试 + 所有退避」的最坏耗时，**重试会在半路被砍**，
 * 表现为「日志说重试了，但工具根本没重跑」。
 *
 * @param requestTimeoutMs - 单次尝试的 HTTP 超时（连接器的 `request_timeout_ms`）。
 * @param policy - 归一化后的重试策略。
 * @param headroomMs - 额外余量（默认 10s，与 `tool-timeout.ts` 的 headroom 同源）。
 * @returns 足以容纳「全部尝试 + 全部退避」的 `timeoutMs`。
 */
export function computeRetryAwareTimeoutMs(
    requestTimeoutMs: number,
    policy: RetryPolicy,
    headroomMs?: number,
): number {
    return resolveRetryAwareTimeoutMs({
        requestTimeoutMs,
        maxRetries: policy.maxRetries,
        backoffBudgetMs: backoffBudgetMs(policy),
        ...(headroomMs !== undefined ? { headroomMs } : {}),
    })
}
