/**
 * 极简 IP 限流中间件（Fastify `onRequest` 钩子）。云端 API 服务通用。
 *
 * 为什么自研而非 `@fastify/rate-limit`：后者通过抛带 `statusCode=429` 的 FastifyError 限流，
 * 但 NestJS 接管了 fastify 错误处理（ExceptionsHandler），会把插件错误统一转成 500。
 * 自研中间件直接在钩子内 `reply.code(429)` 返回，不抛错、不进入 NestJS 异常链，
 * 状态码与响应体完全可控。内存实现适合单实例基础防护；多实例需换分布式存储（后续）。
 */

export interface RateLimiterOptions {
    /** 时间窗内单 IP 最大请求数。 */
    max: number
    /** 时间窗（ms）。 */
    windowMs: number
}

interface Bucket {
    count: number
    resetAt: number
}

/** 构造 Fastify `onRequest` 钩子（返回 `(req, reply, done)`）。超限直接回 429 + Retry-After。 */
export function createRateLimiter(opts: RateLimiterOptions) {
    const { max, windowMs } = opts
    const buckets = new Map<string, Bucket>()

    return function rateLimitHook(req: { ip?: string }, reply: {
        header: (k: string, v: string | number) => void
        code: (c: number) => { send: (body: unknown) => void }
    }, done: () => void): void {
        const key = req.ip ?? 'unknown'
        const now = Date.now()
        let bucket = buckets.get(key)
        if (!bucket || now >= bucket.resetAt) {
            bucket = { count: 0, resetAt: now + windowMs }
            buckets.set(key, bucket)
        }
        bucket.count++
        const remaining = Math.max(0, max - bucket.count)
        const resetInMs = Math.max(0, bucket.resetAt - now)
        reply.header('X-RateLimit-Limit', max)
        reply.header('X-RateLimit-Remaining', remaining)
        reply.header('X-RateLimit-Reset', resetInMs)
        if (bucket.count > max) {
            reply.header('Retry-After', Math.ceil(resetInMs / 1000))
            reply.code(429).send({ statusCode: 429, message: 'Too many requests' })
            return
        }
        // 周期性清理过期桶，防止 Map 无限增长
        if (buckets.size > 1000) {
            for (const [k, v] of buckets) {
                if (now >= v.resetAt) buckets.delete(k)
            }
        }
        done()
    }
}
