/**
 * error-classify —— T8(a)「错误分类矩阵」的唯一真源。
 *
 * 背景（docs/dasep/concurrency-and-tasks.zh.md §4.4(a)）：
 * **不是所有失败都该重试**。无脑重试参数错的调用 = 白烧 token + 加大外部压力。
 * 本模块把「一次失败」映射为五个类别之一，并给出 `retryable` 结论。
 *
 * | 类别 | 判据 | 动作 |
 * |---|---|---|
 * | `transient` | TOOL_TIMEOUT / ECONNRESET / ETIMEDOUT / EAI_AGAIN / 5xx | ✅ 自动重试 |
 * | `rate-limited` | 429 / 服务端 Retry-After | ✅ 重试，**按服务端给的时长等** |
 * | `business` | 400 / 422 / 校验失败 / 断言失败 | ❌ 直接回模型（改参数） |
 * | `deterministic` | 401 / 403 / 404 / 权限拒绝 / 审批被拒 / 取消 | ❌ 改策略（重试 = 无意义循环） |
 * | `unknown` | 未识别异常 / OOM / 崩溃 | ⚠️ 不自动重试，标记 failed + 归因 |
 *
 * **判据优先顺序**（文档明确要求）：
 *  1. 结构化 `error.code`（DSH `ToolErrorInfo.code` 或 Node 的 `err.code`）—— 稳；
 *  2. 结构化 HTTP 状态（`status` / `statusCode` / `response.status`）—— 稳；
 *  3. 文本匹配 —— **仅兜底**，脆，不要指望它精确。
 *
 * 纯函数、零依赖（除 Node 内置类型），可直接单测。
 */

/** 五分类。取值与文档 §4.4(a) 表格一一对应。 */
export type ErrorClass = 'transient' | 'rate-limited' | 'business' | 'deterministic' | 'unknown'

/** 一次分类的结果。 */
export interface ClassifiedError {
    /** 归类结果。 */
    readonly class: ErrorClass
    /** 是否允许自动重试（`transient` / `rate-limited` 为 true，其余恒 false）。 */
    readonly retryable: boolean
    /** 结构化错误码（有则回填，供日志/审计关联）。 */
    readonly code?: string
    /** HTTP 状态码（有则回填）。 */
    readonly status?: number
    /** 人类可读消息（回模型/写日志用；已剥掉 `Error: ` 外壳）。 */
    readonly message: string
    /** 服务端要求的等待时长（毫秒）；仅 429 且带 Retry-After 时存在。 */
    readonly retryAfterMs?: number
}

/**
 * 结构化码 → 类别（**第一优先级**）。
 *
 * 命名同时收录三类来源：
 *  - DSH/PTC 的 `UPPER_SNAKE`（`TOOL_TIMEOUT`、`UNKNOWN_TOOL`、`ABORTED`）；
 *  - Node/libuv 的 `E*` 系统错误（`ECONNRESET`、`ETIMEDOUT`）；
 *  - 连接器自造的限流/业务码（`RATE_LIMITED`、`VALIDATION_FAILED`）。
 */
const CODE_CLASS: Readonly<Record<string, ErrorClass>> = {
    // ── 瞬态：外部抖动，重试大概率成功 ──────────────────────────────────
    TOOL_TIMEOUT: 'transient',
    ETIMEDOUT: 'transient',
    ECONNRESET: 'transient',
    ECONNREFUSED: 'transient',
    ECONNABORTED: 'transient',
    EPIPE: 'transient',
    EAI_AGAIN: 'transient',
    ERR_SOCKET_CONNECTION_TIMEOUT: 'transient',
    ESOCKETTIMEDOUT: 'transient',
    SERVER_ERROR: 'transient',
    BAD_GATEWAY: 'transient',
    SERVICE_UNAVAILABLE: 'transient',
    GATEWAY_TIMEOUT: 'transient',
    UPSTREAM_ERROR: 'transient',

    // ── 限流：可重试，但等多久由服务端说了算 ────────────────────────────
    RATE_LIMITED: 'rate-limited',
    TOO_MANY_REQUESTS: 'rate-limited',
    ERR_RATE_LIMIT: 'rate-limited',

    // ── 业务失败：参数/内容错，重试还是错 ──────────────────────────────
    VALIDATION_FAILED: 'business',
    INVALID_ARGUMENT: 'business',
    BAD_REQUEST: 'business',
    UNPROCESSABLE_ENTITY: 'business',
    ASSERTION_FAILED: 'business',
    SCHEMA_MISMATCH: 'business',

    // ── 确定性失败：权限/不存在/主动取消 —— 重试 = 无意义循环 ────────────
    PERMISSION_DENIED: 'deterministic',
    UNAUTHORIZED: 'deterministic',
    FORBIDDEN: 'deterministic',
    NOT_FOUND: 'deterministic',
    UNKNOWN_TOOL: 'deterministic',
    APPROVAL_REJECTED: 'deterministic',
    CONFLICT: 'deterministic',
    GONE: 'deterministic',
    EPERM: 'deterministic',
    EACCES: 'deterministic',
    ENOENT: 'deterministic',
    ENOTFOUND: 'deterministic',
    /**
     * ⚠️ 取消**绝不重试**：`ABORTED`/`CANCELLED` 只可能来自 caller 主动取消
     * （用户点停止、回合被中断）或外层 deadline。重试等于违抗取消意图。
     */
    ABORTED: 'deterministic',
    ABORT_ERR: 'deterministic',
    CANCELLED: 'deterministic',
    CANCELED: 'deterministic',

    // ── 不可判定：未知原因重试可能放大故障 ────────────────────────────
    ERR_OUT_OF_MEMORY: 'unknown',
    OUT_OF_MEMORY: 'unknown',
    INTERNAL_ERROR: 'unknown',
}

/**
 * 结构化码为 `E*` 系统错误但未在表中登记时的兜底：不认识的系统错误按
 * **瞬态**处理吗？——不。文档说「不可判定 ⇒ 不自动重试」，故未登记一律落到
 * `unknown`，由 {@link classifyError} 的文本兜底再试一层。
 */

/** HTTP 状态码 → 类别。 */
function classifyStatus(status: number): ErrorClass {
    if (status === 408 || status === 425) return 'transient' // 请求超时 / Too Early
    if (status === 429) return 'rate-limited'
    if (status >= 500) return 'transient' // 5xx 服务端故障
    if (status === 401 || status === 403 || status === 404 || status === 409 || status === 410) return 'deterministic'
    if (status >= 400) return 'business' // 400 / 422 等参数类
    return 'unknown'
}

/** 文本兜底规则（**第三优先级**，脆；顺序敏感，先特化后泛化）。 */
const TEXT_RULES: ReadonlyArray<readonly [RegExp, ErrorClass]> = [
    // 取消优先于一切（abort 文案里常夹带 "timeout"/"network" 等词，必须先判）
    [/\b(aborted|abort|cancell?ed|cancel signal|AbortError)\b/i, 'deterministic'],
    // 限流
    [/\b(429|rate ?limit|too many requests)\b/i, 'rate-limited'],
    // 瞬态
    [/\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ECONNABORTED|EPIPE)\b/, 'transient'],
    [/\b(5\d\d)\b.*\b(error|status|response|upstream|server)\b/i, 'transient'],
    [/\b(timeout|timed out|socket hang up)\b/i, 'transient'],
    // 确定性
    [/\b(401|403|404|409|410)\b.*\b(error|status|response)\b/i, 'deterministic'],
    [/\b(permission denied|forbidden|unauthorized|not found|unknown tool|approval rejected)\b/i, 'deterministic'],
    // 业务
    [/\b(400|422)\b.*\b(error|status|response)\b/i, 'business'],
    [/\b(invalid argument|validation failed|schema|assert(ion)? failed)\b/i, 'business'],
]

/** 从任意形状的错误里挖出结构化 `code`（字符串）。 */
function pickCode(error: Record<string, unknown>): string | undefined {
    // DSH ToolFailure: { message, info: { name, code, reason } }
    const info = error.info
    if (isRecord(info) && typeof info.code === 'string' && info.code.length > 0) return info.code
    // Node / fetch / SDK: { code }
    if (typeof error.code === 'string' && error.code.length > 0) return error.code
    if (typeof error.name === 'string' && ERROR_NAME_CODES.has(error.name)) return error.name
    return undefined
}

/** 这些 `Error.name` 自身就是稳定码（无 `code` 时用）。 */
const ERROR_NAME_CODES: ReadonlySet<string> = new Set([
    'AbortError',
    'TimeoutError',
    'ToolTimeoutError',
    'ToolNotFoundError',
])

/** 从任意形状的错误里挖出 HTTP 状态码。 */
function pickStatus(error: Record<string, unknown>): number | undefined {
    for (const key of ['status', 'statusCode'] as const) {
        const value = error[key]
        if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    const response = error.response
    if (isRecord(response)) {
        const value = response.status ?? response.statusCode
        if (typeof value === 'number' && Number.isFinite(value)) return value
    }
    return undefined
}

/**
 * 解析 Retry-After（秒数或 HTTP-date）为毫秒。
 *
 * 只认「服务端明确给的等待时长」；返回 `undefined` 表示没有该头，调用方应回落到
 * 指数退避。**不做上限裁剪** —— 裁剪口径在 retry-policy（它知道 maxBackoffMs）。
 * @param error - 任意形状的错误对象。
 * @returns 毫秒等待时长；缺失或无法解析时为 `undefined`。
 */
export function pickRetryAfterMs(error: unknown): number | undefined {
    if (!isRecord(error)) return undefined
    // 已解析成毫秒的（连接器 HTTP 客户端建议直接算好塞这里）
    if (typeof error.retryAfterMs === 'number' && Number.isFinite(error.retryAfterMs) && error.retryAfterMs >= 0) {
        return error.retryAfterMs
    }
    const raw = error.retryAfter ?? pickHeader(error, 'retry-after')
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw * 1000
    if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
    const trimmed = raw.trim()
    // 纯数字 = 秒（HTTP 规范）
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000)
    // HTTP-date
    const at = Date.parse(trimmed)
    if (!Number.isNaN(at)) return Math.max(0, at - Date.now())
    return undefined
}

/** 从 `error.headers` / `error.response.headers` 里取一个头（大小写不敏感）。 */
function pickHeader(error: Record<string, unknown>, name: string): unknown {
    for (const holder of [error.headers, isRecord(error.response) ? error.response.headers : undefined]) {
        if (!isRecord(holder)) continue
        for (const [key, value] of Object.entries(holder)) {
            if (key.toLowerCase() === name) return value
        }
    }
    return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null
}

/** 错误对象 → 人类可读消息（剥掉 Node 的 `Error: ` 外壳）。 */
function pickMessage(error: unknown): string {
    if (typeof error === 'string') return error
    if (isRecord(error) && typeof error.message === 'string' && error.message.length > 0) return error.message
    if (error instanceof Error && error.message.length > 0) return error.message
    try {
        const text = JSON.stringify(error)
        return text === undefined ? String(error) : text
    } catch {
        return String(error)
    }
}

/**
 * 把一次工具执行失败映射为 {@link ClassifiedError}。
 *
 * @param error - 工具 `execute` 抛出的任意值（Error / 结构化对象 / 字符串）。
 * @returns 分类结果；`retryable` 只有 `transient` / `rate-limited` 才为 true。
 */
export function classifyError(error: unknown): ClassifiedError {
    const message = pickMessage(error)
    const record = isRecord(error) ? error : undefined

    const code = record === undefined ? (error instanceof Error && ERROR_NAME_CODES.has(error.name) ? error.name : undefined) : pickCode(record)
    const status = record === undefined ? undefined : pickStatus(record)

    // ① 结构化 code（最稳）
    if (code !== undefined) {
        const byCode = CODE_CLASS[code.toUpperCase()]
        if (byCode !== undefined) return finish(byCode, code, status, message, error)
    }
    // ② 结构化 status
    if (status !== undefined) {
        return finish(classifyStatus(status), code, status, message, error)
    }
    // ③ 文本兜底（脆，但好过把一切当 unknown 而丢掉重试机会）
    for (const [pattern, cls] of TEXT_RULES) {
        if (pattern.test(message)) return finish(cls, code, status, message, error)
    }
    return { class: 'unknown', retryable: false, ...(code !== undefined ? { code } : {}), ...(status !== undefined ? { status } : {}), message }
}

function finish(
    cls: ErrorClass,
    code: string | undefined,
    status: number | undefined,
    message: string,
    raw: unknown,
): ClassifiedError {
    const retryAfterMs = cls === 'rate-limited' ? pickRetryAfterMs(raw) : undefined
    return {
        class: cls,
        retryable: cls === 'transient' || cls === 'rate-limited',
        ...(code !== undefined ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
        message,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    }
}

/**
 * 「这次调用值不值得重试」的**兜底判定**：`retryable` 且不是取消。
 *
 * 取消（`ABORTED` 家族）已被归入 `deterministic` ⇒ `retryable` 恒 false，所以
 * 这里只需转述。保留此函数是为了让调用点读起来明确「取消为什么不重试」。
 * @param classified - {@link classifyError} 的结果。
 */
export function isRetryableError(classified: ClassifiedError): boolean {
    return classified.retryable
}
