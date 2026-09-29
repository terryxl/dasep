/**
 * 模型配置相关云端 API 的 wire 报文（DTO）。
 *
 * 约定：**所有与云端 SaaS 往返的请求/响应结构，一律放 `dasep-common/src/dtos/`**
 * （按域分文件，如 `model-config.dto.ts`）。理由：
 *  - DTO 是**跨插件的协议事实**——remote-client 生产、model-router 消费、control-plane 定义，
 *    放 common 避免插件间 `import` 兄弟（R2），也避免同一报文在各插件重复声明后漂移。
 *  - 与 `types/` 的分工：`types/` 放**领域类型**（含内存形态，如 `DasepModelProfile` 明文）；
 *    `dtos/` 只放**线上报文**（与云端 JSON 一一对应）。wire 形态的领域类型
 *    （如 `CloudModelEntry` / `CloudModelBundle`）是两者的交汇，这里引用它而不重新定义。
 *
 * 口径见 `docs/dasep/CRYPTO.zh.md §4 阶段 3`、`docs/dasep/DASEP-API.zh.md`。
 */

import type { CloudModelBundle } from '../types/model.types.ts'

/**
 * `GET /api/v1/tenant/dek` 响应。
 *
 * 租户 DEK（32 字节）经 **base64** 传输（JSON 不方便放裸二进制）。
 * 客户端只放内存、零落盘；长度非 32 字节即视为报文损坏（`BAD_KEY_LENGTH` 同源语义）。
 */
export interface TenantDekDto {
    /** base64 编码的 32 字节租户 DEK。 */
    dek: string
}

/**
 * `GET /api/v1/models/config` 响应。
 *
 * 与领域层 `CloudModelBundle` 完全同形（三类模型 + 密文 Key + revision + tenantId），
 * 线上报文即领域 bundle，直接引用，不重新定义一份以免双份漂移。
 */
export type ModelsConfigDto = CloudModelBundle
