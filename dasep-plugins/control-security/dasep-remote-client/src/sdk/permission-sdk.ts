/**
 * 云端权限清单 SDK（`DasepPermissionSdk` 的实现）。
 *
 * 基于 {@link DasepHttpClient} 发请求——这保证两点：
 *  - **自动带请求 MAC 摘要**（`request-mac`）：本请求路径 `/api/v1/permissions` 不含
 *    `/vector/`、`/telemetry/` 免签段，`DasepHttpClient` 会给它算 HMAC-SHA256 签名头
 *    （**权限清单须加密**，与遥测免签刻意不同）；
 *  - **统一带租户 scope 头 + Bearer**：`merchantId` / `departmentId` / `userId` 由
 *    `DasepHttpClient` 的身份注入，云端凭 scope 落库。
 *
 * 拉取失败原样上抛——消费方（知识库维护插件 / 宿主）据此做降级提示。
 */

import {
    PATH_USER_PERMISSIONS,
    type DasepHttpClient,
    type DasepPermissionSdk,
    type GetPermissionsDto,
} from '@dasep-ai/common'

export interface PermissionSdkOptions {
    /** 控制面 HTTP 客户端（已带身份 + MAC 密钥）。 */
    client: DasepHttpClient
    /** 覆盖默认拉取路径（测试可注入 mock 端点）。 */
    path?: string
}

export class PermissionSdk implements DasepPermissionSdk {
    private readonly opts: PermissionSdkOptions

    constructor(opts: PermissionSdkOptions) {
        this.opts = opts
    }

    async fetchPermissions(): Promise<GetPermissionsDto> {
        const path = this.opts.path ?? PATH_USER_PERMISSIONS
        const res = await this.opts.client.get<GetPermissionsDto>(path)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 拉取权限清单失败（${path}）：${res.error}`)
        }
        if (!res.data || !Array.isArray(res.data.permissions)) {
            throw new Error(`[dasep-remote-client] 拉取权限清单失败（${path}）：响应为空或结构非法`)
        }
        return res.data
    }
}
