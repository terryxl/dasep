/**
 * 对话链路遥测的 wire 报文（POST `/api/v1/telemetry/conversation`）。
 *
 * ## 口径（产品定稿）
 *  - **不记录对话正文**：用户的提问、模型的回复都**不进 DTO**——避免业务会话数据上云
 *    （见 docs/dasep/dasep.zh.md「云端不保存业务会话」的边界收窄说明）；
 *  - **tool call**：成功只记 `name` + 耗时，`error` 为空；失败额外记 `error` 错误信息；
 *  - **无 traceId**：DSH 无原生 trace 概念，不引入自造链路标识；会话链路用 `sessionId`
 *    唯一标识（与 DSH 本地存储一致）；
 *  - **会话级聚合** `basic`（skills / connectors）供云端一眼查看，不用遍历明细反推。
 *
 * 字段全部来自 DSH 会话遥测（`ctx.sessionTelemetry` 的 ledger 记录镜像 session-log 事件），
 * 不新增 DSH 没有的 Id：`sessionId` / `userId` / `merchantId` / `departmentId` 均与
 * DSH 本地存储及云端 scope 一致。
 */

/** 单次工具调用的遥测（连接器 / tool）。 */
export interface ToolCallTelemetryDto {
    /** 工具 / 连接器名（来自 `tool/call.name`，如 `connector/mcp-x`、`mail`）。 */
    name: string
    /** 开始时间（epoch ms）。 */
    startedAt: number
    /** 结束时间（epoch ms）。 */
    endedAt: number
    /** 耗时（ms）。 */
    durationMs: number
    /** 是否失败（`tool/result.message.isError`）。 */
    isError: boolean
    /** 失败时记录错误信息（`tool/result.error`）；成功**不记录内容**。 */
    error?: string
}

/** 一次模型请求（step）的 token 消耗（字段对齐 DSH `TokenUsage` 的 camelCase 命名）。 */
export interface TokenUsageTelemetryDto {
    /** prompt 输入 tokens（`TokenUsage.inputTokens`）。 */
    input: number
    /** 输出 tokens（`TokenUsage.outputTokens`）。 */
    output: number
    /** 完整调用总 tokens（`TokenUsage.totalTokens`，适配器缺省时缺失）。 */
    total?: number
    /** 缓存命中 tokens（`TokenUsage.cacheReadTokens`）。 */
    cacheRead?: number
    /** 缓存写入 tokens（`TokenUsage.cacheWriteTokens`）。 */
    cacheWrite?: number
    /** reasoning tokens（`TokenUsage.reasoningTokens`，输出子集）。 */
    reasoning?: number
}

/** 单次模型请求（一个 step）的遥测。 */
export interface ModelRequestTelemetryDto {
    /** 会话内 turn 序号。 */
    turn: number
    /** turn 内 step 序号。 */
    step: number
    /** 大模型 provider（`request/header.header.config.provider`）。 */
    provider: string
    /** 模型（`request/header.header.config.model`）。 */
    model: string
    /** 请求开始（`step/start` time）。 */
    startedAt: number
    /** 请求结束（`step/end` time）。 */
    endedAt: number
    /** 耗时（ms）。 */
    durationMs: number
    /** token 消耗（`assistant/message.usage`）；适配器未上报时缺失。 */
    tokens?: TokenUsageTelemetryDto
    /** 是否被中断（`assistant/message.interrupted`）。 */
    interrupted?: boolean
    /** 本请求发起的工具调用。 */
    tools: ToolCallTelemetryDto[]
    /** 本次请求成本估算（美分；按 price_table 单价，缺单价表不算）。 */
    costCents?: number
}

/** 一个 turn（一轮用户交互：若干 step + 工具调用）的遥测。 */
export interface TurnTelemetryDto {
    /** turn 序号（DSH `turn/start.turn`）。 */
    turn: number
    /** turn 开始（`turn/start` time）。 */
    startedAt: number
    /** turn 结束（`turn/end` time）。 */
    endedAt: number
    /** 耗时（ms）。 */
    durationMs: number
    /** 本 turn 内模型请求（step）数。 */
    requests: number
    /** 本 turn 内工具调用数。 */
    tools: number
    /** turn 结束原因（DSH `turn/end.reason`：completed / interrupted 等）。 */
    reason?: string
    /** 是否被中断（turn/end reason 或任一步 interrupted）。 */
    interrupted?: boolean
    /** 本 turn token 汇总（各 step 求和）。 */
    tokens?: TokenUsageTelemetryDto
    /** 本 turn 成本估算（美分）。 */
    costCents?: number
}

/** 按时间窗口聚合的会话/请求汇总（供云端趋势/成本看板，替代遍历明细）。 */
export interface TelemetryWindowAggregateDto {
    merchantId: string
    departmentId: string
    userId: string
    /** 窗口粒度。 */
    window: 'minute' | 'hour' | 'day'
    /** 窗口键（minute=`2026-10-08T10:35` / hour=`2026-10-08T10` / day=`2026-10-08`）。 */
    windowKey: string
    /** 窗口内会话数（含 partial 快照去重）。 */
    sessions: number
    /** 窗口内模型请求数。 */
    requests: number
    /** 窗口内失败工具调用数（isError）。 */
    errorCount: number
    /** 错误率（errorCount/requests）。 */
    errorRate: number
    /** 请求总耗时（ms）。 */
    sumDurationMs: number
    /** prompt tokens 汇总。 */
    sumInputTokens: number
    /** 输出 tokens 汇总。 */
    sumOutputTokens: number
    /** 工具调用总数。 */
    tools: number
    /** 成本汇总（美分；缺单价表不算）。 */
    sumCostCents?: number
}

/** 一段完整会话的链路遥测（会话结束时整包上报；中途快照带 `partial: true`）。 */
export interface ConversationTelemetryDto {
    /** 租户商户 Id（与云端 scope 一致）。 */
    merchantId: string
    /** 租户部门 Id（与云端 scope 一致）。 */
    departmentId: string
    /** 用户 Id（DSH `enduser.id` / 登录态）。 */
    userId: string
    /** 会话 Id（**DSH 本地存储的会话 Id，原样透传**）。 */
    sessionId: string
    /** 会话开始时间（`header.createdAt`，epoch ms）。 */
    startedAt: number
    /** 会话结束时间（最后事件 / `shutdown`，epoch ms）。 */
    endedAt: number
    /** 会话级聚合信息。 */
    basic: {
        /** 本会话用到的 skill 名称（`user/message` 注入来源去重）。 */
        skills?: string[]
        /** 本会话用到的连接器 / 工具名（`tool/call.name` 去重）。 */
        connectors?: string[]
    }
    /** 每次模型请求明细。 */
    requests: ModelRequestTelemetryDto[]
    /** 每轮交互（turn）明细。 */
    turns: TurnTelemetryDto[]
    /** 会话首请求前等待（首个事件 → 首个 request/header，近似"启动/配置耗时"，ms）。 */
    sessionStartupMs?: number
    /** 会话级成本估算汇总（美分）。 */
    costCents?: number
    /** 中途快照标记：true = 定期防崩溃快照（非会话结束最终包），false/缺省 = 最终包。 */
    partial?: boolean
}
