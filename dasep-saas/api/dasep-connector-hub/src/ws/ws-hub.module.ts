/**
 * `WsHubModule` —— 云端 WS 长连接网关 + 取端点 API 的 NestJS 装配模块。
 *
 * 全部 WS 配置从环境变量读取（见下方 `loadWsConfig`）：
 *  - `WS_PORT`：WS 监听端口（默认 3002）；
 *  - `WS_TOKEN_SECRET`：连接 token 签名密钥（生产必配；未配置自动生成随机密钥 + warn，
 *    重启失效，仅联调）；
 *  - `WS_TOKEN_TTL_MS`：连接 token 有效期（默认 2h）；
 *  - `WS_HEARTBEAT_MS`：下发的建议心跳间隔（默认 30s）；
 *  - `WS_PUBLIC_URL`：对外 WS 地址（如 `wss://ws.dasep.example/ws`；未配置回落本地联调地址）；
 *  - `WS_TOKENS`：WS 握手静态 token→userId 映射（仅在未配 `WS_TOKEN_SECRET` 时作为回落鉴权）；
 *  - `WS_ACCESS_TOKENS`：取端点 API 的 access_token→userId 静态映射（联调用，生产接 token 校验服务）。
 *
 * 鉴权双通道：配置了 `WS_TOKEN_SECRET` → 优先验签；未配置 → 回落 `WS_TOKENS` 静态映射。
 */
import { Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { verifyWsToken } from './core/ws-token.ts'
import { WsHub, DEFAULT_WS_PORT } from './core/ws-hub.ts'
import {
    createStaticAuthenticator,
    createStaticAccessVerifier,
    parseTokensFromEnv,
    type AccessTokenVerifier,
} from './core/ws-authenticator.ts'
import { WsEndpointService, type WsEndpointServiceOptions } from './ws-endpoint.service.ts'
import { WsEndpointController } from './ws-endpoint.controller.ts'

interface WsEnvConfig {
    port: number
    /** 显式配置的签名密钥；undefined = 未配置。 */
    tokenSecret: string | undefined
    tokenTtlMs: number
    heartbeatMs: number
    publicWsUrl: string
    wsTokens: Record<string, string>
    accessTokens: Record<string, string>
}

function loadWsConfig(): WsEnvConfig {
    const warn = (msg: string): void => console.warn(msg)
    const port = toPositiveInt(process.env.WS_PORT, DEFAULT_WS_PORT)
    const secret = (process.env.WS_TOKEN_SECRET ?? '').trim() || undefined
    return {
        port,
        tokenSecret: secret,
        tokenTtlMs: toPositiveInt(process.env.WS_TOKEN_TTL_MS, 2 * 60 * 60 * 1000),
        heartbeatMs: toPositiveInt(process.env.WS_HEARTBEAT_MS, 30_000),
        publicWsUrl: (process.env.WS_PUBLIC_URL ?? '').trim() || `ws://127.0.0.1:${port}/ws`,
        wsTokens: parseTokensFromEnv(process.env.WS_TOKENS, warn),
        accessTokens: parseTokensFromEnv(process.env.WS_ACCESS_TOKENS, warn),
    }
}

function toPositiveInt(v: string | undefined, fallback: number): number {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

@Module({
    controllers: [WsEndpointController],
    providers: [
        {
            provide: WsHub,
            useFactory: (): WsHub => {
                const cfg = loadWsConfig()
                // 鉴权器：配了 WS_TOKEN_SECRET → 验签（生产形态）；否则回落 WS_TOKENS 静态映射（联调）。
                const authenticator =
                    cfg.tokenSecret
                        ? async (token: string) => {
                              const p = verifyWsToken(cfg.tokenSecret!, token)
                              return p ? { userId: p.uid } : null
                          }
                        : createStaticAuthenticator({ tokens: cfg.wsTokens })
                return new WsHub({ port: cfg.port, authenticator })
            },
        },
        {
            provide: WsEndpointService,
            useFactory: (): WsEndpointService => {
                const cfg = loadWsConfig()
                if (!cfg.tokenSecret) {
                    // 未配签名密钥：自动生成随机密钥 + warn（重启失效，仅联调；生产必须配置）。
                    console.warn('[ws] WS_TOKEN_SECRET 未配置，已自动生成临时密钥（重启失效）；生产环境务必配置')
                }
                const verifyAccessToken: AccessTokenVerifier = createStaticAccessVerifier({ tokens: cfg.accessTokens })
                const opts: WsEndpointServiceOptions = {
                    verifyAccessToken,
                    tokenSecret: cfg.tokenSecret ?? randomBytes(32).toString('hex'),
                    tokenTtlMs: cfg.tokenTtlMs,
                    publicWsUrl: cfg.publicWsUrl,
                    heartbeatMs: cfg.heartbeatMs,
                }
                return new WsEndpointService(opts)
            },
        },
    ],
    exports: [WsHub, WsEndpointService],
})
export class WsHubModule implements OnApplicationBootstrap, OnModuleDestroy {
    constructor(private readonly hub: WsHub) {}

    async onApplicationBootstrap(): Promise<void> {
        // 启动即监听；失败抛出让应用启动失败（fail-fast，装配方据此告警）。
        await this.hub.start()
    }

    onModuleDestroy(): void {
        this.hub.close()
    }
}
