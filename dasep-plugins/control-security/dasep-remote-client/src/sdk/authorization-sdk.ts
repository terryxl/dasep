/**
 * 云端授权清单 SDK（`DasepAuthorizationSdk` 的实现）。
 *
 * 基于 {@link DasepHttpClient} 发请求——这保证两点：
 *  - **自动带请求 MAC 摘要**（`request-mac`）：本请求路径 `/api/v1/authorization/assets`
 *    不含 `/vector/`、`/telemetry/` 免签段，`DasepHttpClient` 会给它算 HMAC-SHA256
 *    签名头（**授权清单须加密**，与遥测免签刻意不同）；
 *  - **统一带租户 scope 头 + Bearer**：`merchantId` / `departmentId` / `userId`
 *    由 `DasepHttpClient` 的身份注入，云端凭 scope 落库。
 *
 * 拉取失败原样上抛——`dasep-rbac` 的 `refreshAuthorizations` 据此转本地快照兜底。
 */

import {
    PATH_AUTHORIZED_ASSETS,
    type AuthorizedAssetsDto,
    type DasepAuthorizationSdk,
    type DasepHttpClient,
} from '@dasep-ai/common'

export interface AuthorizationSdkOptions {
    /** 控制面 HTTP 客户端（已带身份 + MAC 密钥）。 */
    client: DasepHttpClient
    /** 覆盖默认拉取路径（测试可注入 mock 端点）。 */
    path?: string
}

export class AuthorizationSdk implements DasepAuthorizationSdk {
    private readonly opts: AuthorizationSdkOptions

    constructor(opts: AuthorizationSdkOptions) {
        this.opts = opts
    }

    async fetchAuthorizedAssets(): Promise<AuthorizedAssetsDto> {
        const path = this.opts.path ?? PATH_AUTHORIZED_ASSETS
        const res = await this.opts.client.get<AuthorizedAssetsDto>(path)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 拉取授权清单失败（${path}）：${res.error}`)
        }
        if (!res.data || !Array.isArray(res.data.assets)) {
            throw new Error(`[dasep-remote-client] 拉取授权清单失败（${path}）：响应为空或结构非法`)
        }
        return res.data
    }
}
