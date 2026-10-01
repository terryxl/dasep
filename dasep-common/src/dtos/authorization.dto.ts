/**
 * 资产授权清单相关云端 API 的 wire 报文（DTO）。
 *
 * 约定与 `model-config.dto.ts` 同：**所有与云端 SaaS 往返的报文一律放
 * `dasep-common/src/dtos/`**。这里是「拉取当前用户授权 skill / connector / prompt
 * / agent-pack 清单」的线上报文。
 *
 * 口径见 `docs/dasep/plugin.zh.md §4 第 8 项`（rbac 授权判定唯一 owner）、
 * `docs/dasep/dasep-api.zh.md`。
 */

import type { AuthorizedAssetKind } from '../types/authorization.types.ts'

/**
 * `GET /api/v1/authorization/assets` 响应中的单条授权资产。
 *
 * 与领域层 `AuthorizationEntry` 同构（wire 即领域形态），此处引用类型不重复定义。
 */
export interface AuthorizedAssetDto {
    /** 稳定标识（安装 id / 资产 id） */
    assetId: string
    kind: AuthorizedAssetKind
    /** 展示名 */
    name: string
    /** 授权时间（云端下发） */
    grantedAt?: string
    /** 临时授权到期时间（ISO 8601）；缺省 = 永久 */
    expiresAt?: string
    /** 连接器 action 白名单；缺省 = 全部 action 可用 */
    actions?: readonly string[]
    /** agent-pack 内部资产 id 展开 */
    includes?: readonly string[]
}

/**
 * `GET /api/v1/authorization/assets` 响应（整包）。
 *
 * 按**当前用户**拉取，故头部带商户 / 部门 / 用户三 id（与 DasepHttpClient 的 scope
 * 头一致，云端可直接落库）；`revision` 是幂等依据，未变整包丢弃。
 */
export interface AuthorizedAssetsDto {
    merchantId: string
    departmentId: string
    userId: string
    /** 清单版本（幂等） */
    revision: string
    /** 拉取时间（ISO 8601） */
    fetchedAt: string
    assets: readonly AuthorizedAssetDto[]
}
