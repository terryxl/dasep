/**
 * 用户权限清单相关云端 API 的 wire 报文（DTO）。
 *
 * 约定与 `model-config.dto.ts` / `authorization.dto.ts` 同：**所有与云端 SaaS 往返的
 * 报文一律放 `dasep-common/src/dtos/`**。这里是「拉取当前用户全部系统级权限」的线上报文。
 *
 * 口径见 `docs/dasep/RAG-INGEST.zh.md`（知识库维护权限）+ `docs/dasep/PLUGIN.zh.md`。
 */

import type { PermissionKind } from '../types/permission.types.ts'

/**
 * `GET /api/v1/permissions` 响应中的单条权限。
 *
 * 与领域层 `PermissionDto` 同构（wire 即领域形态）。`name`/`description` 由云端下发，
 * 本地 `USER_PERMISSIONS` 常量表提供兜底口径。
 */
export interface PermissionDto {
    /** 权限码（见 `PermissionKind`）；后续新增权限并入枚举 + 云端下发 */
    code: PermissionKind
    /** 展示名 */
    name: string
    /** 权限点说明（可选） */
    description?: string
}

/**
 * `GET /api/v1/permissions` 响应（整包）。
 *
 * 按**当前用户**拉取，故头部带商户 / 部门 / 用户三 id（与 DasepHttpClient 的 scope
 * 头一致，云端可直接落库）；`revision` 是幂等依据，未变整包丢弃。
 */
export interface GetPermissionsDto {
    merchantId: string
    departmentId: string
    userId: string
    /** 清单版本（幂等） */
    revision: string
    /** 拉取时间（ISO 8601） */
    fetchedAt: string
    /** 权限清单（当前：维护私人/企业知识库；后续权限并入） */
    permissions: readonly PermissionDto[]
}
