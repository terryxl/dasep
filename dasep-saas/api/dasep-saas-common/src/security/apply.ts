/**
 * 云端 API 服务基础安全统一装配（helmet + CORS 白名单 + 限流 + bodyLimit）。
 *
 * 各 API 服务（connector-hub / desktop-api / console-api）在 `main.ts` 里调一行即可：
 * ```ts
 * const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter({ logger: true }))
 * await applyBaseSecurity(app)
 * ```
 */
import helmet from '@fastify/helmet'
import cors from '@fastify/cors'
import type { NestFastifyApplication } from '@nestjs/platform-fastify'
import { loadSecurityOptions, type SecurityOptions } from './security.ts'
import { createRateLimiter } from './rate-limit.ts'

/** 默认允许的 HTTP 方法（含 OPTIONS 预检）。 */
const DEFAULT_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

/**
 * 装配基础安全：
 *  - helmet：安全响应头（隐藏 X-Powered-By 等；CSP 对纯 API 无意义，关闭）；
 *  - CORS：仅配置了 `CORS_ORIGINS` 白名单才开启（默认拒绝浏览器跨域，服务端调用不受影响）；
 *  - 限流：按 IP 基础限流（onRequest 钩子直接回 429，不进 NestJS 异常链）；不影响独立 WS 网关；
 *  - bodyLimit 由调用方在 FastifyAdapter 构造时传入（`security.bodyLimitBytes`）。
 */
export async function applyBaseSecurity(
    app: NestFastifyApplication,
    security: SecurityOptions = loadSecurityOptions(),
): Promise<void> {
    if (security.helmetEnabled) {
        await app.register(helmet, { contentSecurityPolicy: false })
    }
    if (security.corsOrigins.length > 0) {
        await app.register(cors, {
            origin: security.corsOrigins,
            methods: DEFAULT_METHODS,
            credentials: true,
        })
    }
    if (security.rateLimitEnabled) {
        const fastify = app.getHttpAdapter().getInstance()
        fastify.addHook('onRequest', createRateLimiter({ max: security.rateLimitMax, windowMs: security.rateLimitWindowMs }))
    }
}
