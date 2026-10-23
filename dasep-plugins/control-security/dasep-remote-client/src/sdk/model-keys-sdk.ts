/**
 * 云端模型配置 SDK（`DasepModelConfigSdk` 的实现）。
 *
 * 基于 {@link DasepHttpClient} 发请求——这保证两点：
 *  - **自动带上请求 MAC 摘要**（`request-mac`）：本类请求路径（取 DEK、取模型配置）
 *    不含 `/vector/` 免签段，`DasepHttpClient` 会给它们算 HMAC-SHA256 签名头；
 *  - **统一带租户 scope 头 + Bearer**：与其它控制面 API 同一套传输层。
 *
 * 两个方法对应两个**独立远程 API**（`/api/v1/tenant/dek` 与 `/api/v1/models/config`，
 * 路径见 `dasep-common/constants/api-paths.ts`），互相独立、各自鉴权。
 * 取 DEK 失败原样上抛（调用方应阻断启动，见 CRYPTO §6），不静默回落。
 */

import {
    PATH_MODEL_CONFIG,
    PATH_TENANT_DEK,
    type CloudModelBundle,
    type DasepHttpClient,
    type DasepModelConfigSdk,
    type TenantDekDto,
} from '@dasep-ai/common'

export interface ModelKeysSdkOptions {
    /** 控制面 HTTP 客户端（已带身份 + MAC 密钥）。 */
    client: DasepHttpClient
    /** 覆盖默认取 DEK 路径（测试可注入 mock 端点）。 */
    dekPath?: string
    /** 覆盖默认取模型配置路径（测试可注入 mock 端点）。 */
    configPath?: string
}

export class ModelKeysSdk implements DasepModelConfigSdk {
    private readonly opts: ModelKeysSdkOptions

    constructor(opts: ModelKeysSdkOptions) {
        this.opts = opts
    }

    async getTenantDek(): Promise<Uint8Array> {
        const path = this.opts.dekPath ?? PATH_TENANT_DEK
        const res = await this.opts.client.get<TenantDekDto>(path)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 取租户 DEK 失败（${path}）：${res.error}`)
        }
        const dek = Buffer.from(res.data?.dek ?? '', 'base64')
        if (dek.length !== 32) {
            throw new Error(
                `[dasep-remote-client] 取租户 DEK 失败（${path}）：base64 解码后 ${dek.length} 字节 ≠ 32（报文损坏）`,
            )
        }
        return dek
    }

    async getModelsConfig(): Promise<CloudModelBundle> {
        const path = this.opts.configPath ?? PATH_MODEL_CONFIG
        const res = await this.opts.client.get<CloudModelBundle>(path)
        if (!res.ok) {
            throw new Error(`[dasep-remote-client] 取模型配置失败（${path}）：${res.error}`)
        }
        if (!res.data) {
            throw new Error(`[dasep-remote-client] 取模型配置失败（${path}）：响应为空`)
        }
        return res.data
    }
}
