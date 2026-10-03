/**
 * WS 连接专用 token 的签发与验证（HMAC-SHA256 签名，无状态）。仅 connector-hub 使用
 * （取端点 API 签发、WS 握手验签），故放在 connector-hub 而非 saas-common。
 *
 * 闭环：客户端经加密 HTTP 取端点 → `signWsToken` 签发短期 token（绑定 userId + 过期）；
 * WS 握手 → `verifyWsToken` 验签 → 解析 userId。同一 `WS_TOKEN_SECRET` 多实例互通，
 * 无共享存储。payload 只放非敏感字段（uid/exp/iat）。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

/** token 内嵌 payload（非敏感）。 */
export interface WsTokenPayload {
    /** 用户 Id。 */
    uid: string
    /** 过期时间（epoch ms）。 */
    exp: number
    /** 签发时间（epoch ms）。 */
    iat: number
}

/** 签发选项。 */
export interface SignWsTokenOptions {
    /** token 有效期（ms），默认 2h。 */
    ttlMs?: number
}

/** 签发 WS 连接 token。格式：`base64url(payload).base64url(hmac-sha256(secret, payload))`。 */
export function signWsToken(secret: string, userId: string, opts: SignWsTokenOptions = {}): string {
    const now = Date.now()
    const exp = now + (opts.ttlMs ?? 2 * 60 * 60 * 1000)
    const body = Buffer.from(JSON.stringify({ uid: userId, exp, iat: now } as WsTokenPayload)).toString('base64url')
    return `${body}.${hmac(secret, body)}`
}

/** 验证 WS 连接 token：验签 + 过期检查。成功返回 payload；失败返回 null（调用方拒绝连接）。 */
export function verifyWsToken(secret: string, token: string): WsTokenPayload | null {
    const dot = token.indexOf('.')
    if (dot <= 0) return null
    const body = token.slice(0, dot)
    const sig = token.slice(dot + 1)
    if (!body || !sig) return null
    const expected = hmac(secret, body)
    // 签名定长比较（timingSafeEqual），防时序侧信道
    if (!safeEqual(expected, sig)) return null
    try {
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as WsTokenPayload
        if (typeof payload?.uid !== 'string' || typeof payload?.exp !== 'number') return null
        if (Date.now() >= payload.exp) return null
        return payload
    } catch {
        return null
    }
}

function hmac(secret: string, body: string): string {
    return createHmac('sha256', secret).update(body).digest('base64url')
}

function safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a)
    const bb = Buffer.from(b)
    return ab.length === bb.length && timingSafeEqual(ab, bb)
}
