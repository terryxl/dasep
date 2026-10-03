/**
 * 云端 API 服务基础安全配置（从环境变量读取，不写死）。供各 API 服务（connector-hub /
 * desktop-api / console-api）统一使用。
 *
 * 全部项可被 env 覆盖，生产按需收紧：
 *  - `CORS_ORIGINS`：受信来源白名单（逗号分隔）。**未配置则不开启 CORS**——
 *    默认拒绝浏览器跨域（桌面客户端 / 服务端调用不发 Origin，不受影响）；
 *  - `HELMET_ENABLED`：安全响应头（默认 true；CSP 对纯 API 无意义，装配层已关闭）；
 *  - `RATE_LIMIT_ENABLED` / `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW_MS`：基础限流；
 *  - `BODY_LIMIT_BYTES`：请求体大小上限。
 */

export interface SecurityOptions {
    /** 受信来源白名单；为空表示不开启 CORS（默认拒绝浏览器跨域）。 */
    corsOrigins: string[]
    /** 是否启用安全响应头（@fastify/helmet）。 */
    helmetEnabled: boolean
    /** 是否启用基础限流。 */
    rateLimitEnabled: boolean
    /** 限流：时间窗内最大请求数。 */
    rateLimitMax: number
    /** 限流时间窗（ms）。 */
    rateLimitWindowMs: number
    /** 请求体大小上限（字节）。 */
    bodyLimitBytes: number
}

/** 从环境变量读取安全配置；非法数值回落默认，不抛错（配置写坏不阻断启动）。 */
export function loadSecurityOptions(env: NodeJS.ProcessEnv = process.env): SecurityOptions {
    const corsOrigins = (env.CORS_ORIGINS ?? '')
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    return {
        corsOrigins,
        helmetEnabled: env.HELMET_ENABLED !== 'false',
        rateLimitEnabled: env.RATE_LIMIT_ENABLED !== 'false',
        rateLimitMax: toPositiveInt(env.RATE_LIMIT_MAX, 100),
        rateLimitWindowMs: toPositiveInt(env.RATE_LIMIT_WINDOW_MS, 60_000),
        bodyLimitBytes: toPositiveInt(env.BODY_LIMIT_BYTES, 1_048_576),
    }
}

function toPositiveInt(v: string | undefined, fallback: number): number {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}
