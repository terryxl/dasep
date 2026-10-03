/**
 * `WsEndpointService` —— 取端点（签发 WS 连接 token）服务。
 *
 * 闭环：客户端经加密 HTTP GET `/api/v1/ws/endpoint`（Bearer access_token）
 *   → 校验登录态（`verifyAccessToken`，解析 userId）
 *   → 用 `WS_TOKEN_SECRET` 签名签发短期连接 token（`signWsToken`）
 *   → 返回 `{ wsUrl, token, expiresAt, heartbeatIntervalMs }`
 *   → 客户端用 `wsUrl` + `token` 建连，WS 网关验签放行。
 */
import { Injectable, Logger } from '@nestjs/common'
import type { WsEndpointDto } from '@dasep/saas-common'
import { signWsToken } from './core/ws-token.ts'
import type { AccessTokenVerifier } from './core/ws-authenticator.ts'

export interface WsEndpointServiceOptions {
    /** access_token 校验器（静态映射联调用；生产接云端 token 校验服务）。 */
    verifyAccessToken: AccessTokenVerifier
    /** WS 连接 token 签名密钥（env `WS_TOKEN_SECRET`）。 */
    tokenSecret: string
    /** 连接 token 有效期（ms；env `WS_TOKEN_TTL_MS`）。 */
    tokenTtlMs: number
    /** 对外 WS 地址（env `WS_PUBLIC_URL`，如 `wss://ws.dasep.example/ws`）。 */
    publicWsUrl: string
    /** 心跳间隔（ms；env `WS_HEARTBEAT_MS`，与客户端默认对齐）。 */
    heartbeatMs: number
}

@Injectable()
export class WsEndpointService {
    private readonly log = new Logger(WsEndpointService.name)

    constructor(private readonly opts: WsEndpointServiceOptions) {}

    /** 校验 access_token 并解析 userId；无效返回 null（调用方回 401）。 */
    async resolveUserId(accessToken: string): Promise<string | null> {
        if (!accessToken) return null
        try {
            return await this.opts.verifyAccessToken(accessToken)
        } catch (err) {
            this.log.error(`access_token 校验异常：${(err as Error)?.message ?? String(err)}`)
            return null
        }
    }

    /** 为 userId 签发连接信息（短期签名 token）。 */
    issue(userId: string): WsEndpointDto {
        const ttl = this.opts.tokenTtlMs
        const token = signWsToken(this.opts.tokenSecret, userId, { ttlMs: ttl })
        return {
            wsUrl: this.opts.publicWsUrl,
            token,
            expiresAt: Date.now() + ttl,
            heartbeatIntervalMs: this.opts.heartbeatMs,
        }
    }
}
