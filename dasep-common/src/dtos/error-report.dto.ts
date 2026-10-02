/**
 * 运行时错误上报的 wire 报文（POST `/api/v1/logs/errors`，单条）。
 *
 * ## 口径
 *  - **全量 Error 上云**：客户端所有 `error` 级日志经 logger 钩子收口上报，供"简端客户端"
 *    远程诊断（与对话链路遥测完全独立，不混）。
 *  - **上报前脱敏**：`message` / `stack` / `fields` 必须经 `sanitizeErrorText` / `sanitizeFields`
 *    过滤（token / DEK / 模型明文 Key / requestMacKey / mac 签名 / 敏感绝对路径）——
 *    **明文密钥等敏感量绝不出本机**。
 *  - **断网有限缓冲**：离线期间 error 存内存队列（上限），联网后补发（见 core/ErrorReporter）。
 *  - **租户标识**：`merchantId` / `departmentId` / `userId` 由 `DasepHttpClient` 的身份注入，
 *    与云端 scope 一致；DTO 显式携带供云端直接落库。
 */

/** 运行时错误上报（单条）。 */
export interface ErrorReportDto {
    /** 租户商户 Id（与云端 scope 一致）。 */
    merchantId: string
    /** 租户部门 Id（与云端 scope 一致）。 */
    departmentId: string
    /** 用户 Id（登录态）。 */
    userId: string
    /** 错误发生时刻（epoch ms）。 */
    ts: number
    /** 来源（插件 id，如 `dasep-manager` / `dasep-host` / `sys` / `dsh`）。 */
    scope: string
    /** 日志来源（`app` 插件手写 / `sys` 宿主拦截 / `dsh` DSH 内核）。 */
    source: 'app' | 'sys' | 'dsh'
    /** 错误码（可选；如 `NETWORK_OFFLINE` / `HTTP_500`）。 */
    code?: string
    /** 已脱敏的错误信息。 */
    message: string
    /** 已脱敏、截断的堆栈（可选）。 */
    stack?: string
    /** 已脱敏、截断的结构化字段（可选）。 */
    fields?: Record<string, unknown>
    /** 当前会话 Id（DSH 本地存储的会话 Id，原样透传；可选）。 */
    sessionId?: string
    /** 客户端版本（可选）。 */
    clientVersion?: string
}
