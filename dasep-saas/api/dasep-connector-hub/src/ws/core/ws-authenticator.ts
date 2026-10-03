/**
 * 云端 WS 鉴权器。
 *
 * 本轮为基础能力：提供 `WsAuthenticator` 接口 + 静态映射实现（联调 / 本地开发用，
 * 从 `WS_TOKENS` 环境变量读 `{ "token": "userId" }`）。生产形态后续对接云端
 * 连接 token 签发 / 校验服务（与取端点 API 配套），鉴权器接口不变、替换实现即可。
 */
import type { WsAuthenticator, WsPrincipal } from './ws.types.ts'

/** 静态映射配置：`{ token: userId }`。 */
export interface StaticTokenAuthConfig {
    tokens?: Record<string, string>
}

/**
 * 构造基于静态映射的鉴权器（联调用）。
 * 校验通过返回 `{ userId }`；未命中返回 null（连接被拒）。
 */
export function createStaticAuthenticator(config: StaticTokenAuthConfig = {}): WsAuthenticator {
    const tokens = config.tokens ?? {}
    return async (token: string): Promise<WsPrincipal | null> => {
        if (!token) return null
        const userId = tokens[token]
        return userId ? { userId } : null
    }
}

/** 从环境变量 `WS_TOKENS`（JSON `{ "token": "userId" }`）解析静态映射；非法 JSON 记警告并回落空表。 */
export function parseTokensFromEnv(env: string | undefined, warn: (msg: string) => void): Record<string, string> {
    if (!env) return {}
    try {
        const parsed = JSON.parse(env) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, string>
        }
        warn('[ws] WS_TOKENS 非法：期望 JSON 对象 { "token": "userId" }，已回落空表')
        return {}
    } catch {
        warn('[ws] WS_TOKENS 非法 JSON，已回落空表')
        return {}
    }
}

/**
 * access_token 校验器：校验调用方登录态并解析 userId（取端点 API 用）。
 * 生产形态应对接云端 token 校验服务（desktop-api / auth），本实现为静态映射联调用
 * （env `WS_ACCESS_TOKENS`：`{ "accessToken": "userId" }`）。
 */
export type AccessTokenVerifier = (accessToken: string) => Promise<string | null>

/** 构造基于静态映射的 access_token 校验器（联调用）。 */
export function createStaticAccessVerifier(config: StaticTokenAuthConfig = {}): AccessTokenVerifier {
    const tokens = config.tokens ?? {}
    return async (accessToken: string): Promise<string | null> => {
        if (!accessToken) return null
        return tokens[accessToken] ?? null
    }
}
