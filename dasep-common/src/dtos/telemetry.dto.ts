/**
 * 对话链路遥测的 wire 报文（POST `/api/v1/telemetry/conversation`）。
 *
 * ## 口径（产品定稿）
 *  - **不记录对话正文**：用户的提问、模型的回复都**不进 DTO**——避免业务会话数据上云
 *    （见 docs/dasep/DASEP.zh.md「云端不保存业务会话」的边界收窄说明）；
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
    tokens?: { input: number; output: number }
    /** 是否被中断（`assistant/message.interrupted`）。 */
    interrupted?: boolean
    /** 本请求发起的工具调用。 */
    tools: ToolCallTelemetryDto[]
}

/** 一段完整会话的链路遥测（会话结束时整包上报）。 */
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
}
