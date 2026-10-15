/**
 * 用户权限清单相关云端 API 的 wire 报文（DTO）。
 *
 * 约定与 `model-config.dto.ts` / `authorization.dto.ts` 同：**所有与云端 SaaS 往返的
 * 报文一律放 `dasep-common/src/dtos/`**。这里是「拉取当前用户全部系统级权限」的线上报文。
 *
 * 口径见 `docs/dasep/rag-ingest.zh.md`（知识库维护权限）、`docs/dasep/plugin.zh.md`、
 * `docs/dasep/unified-permission-rbac.zh.md` §6.1 / §6.8（头部纳入共用信封）。
 */

import type { PermissionKind } from '../types/permission.types.ts'
import type { PermissionScope, RevisionStamp } from '../permission-approval/permission-scope.types.ts'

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
 * 页面权限码（桌面版菜单 / 页面级展示控制；后续新增页面并入本联合类型 + 云端下发）。
 * 与 `PermissionKind`（系统级操作权限）是两个面：权限管「能不能做」，页面权限管「菜单/页面显不显示」。
 */
export type PagePermissionKind =
    | 'home' // 首页（模型设置等）
    | 'chat' // 对话
    | 'settings' // 设置

/**
 * `GetPermissionsDto.pages` 中的单条页面权限（wire 即领域形态）。
 *
 * `visible=false` 时桌面版对应菜单 / 页面不展示（fail-open：云端未下发或缺省时本地按全可见兜底）。
 */
export interface PagePermissionDto {
    /** 页面码（见 `PagePermissionKind`）；后续新增页面并入枚举 + 云端下发 */
    code: PagePermissionKind
    /** 展示名（云端下发，本地 `USER_PAGES` 兜底） */
    name: string
    /** 是否对当前用户可见（false → 桌面版菜单 / 页面不展示） */
    visible: boolean
    /** 页面说明（可选） */
    description?: string
}

/**
 * `GET /api/v1/permissions` 响应（整包）。
 *
 * 按**当前用户**拉取，故头部带商户 / 部门 / 用户三 id（**与 `DasepHttpClient` 的 scope
 * 头一致**，云端可直接落库）；`revision` 是幂等依据，未变整包丢弃。
 *
 * ★ 头部改为复用共用信封 `PermissionScope` + `RevisionStamp`（§6.1）——
 * **扁平展开**，既有五个头部字段**名与位置都不变** ⇒ 完全向后兼容；
 * `departmentPath` / `roles` / `teamIds` / `policyRevision` 为新增可选项。
 */
export interface GetPermissionsDto extends PermissionScope, RevisionStamp {
    /** 权限清单（当前：维护私人/企业知识库；后续权限并入） */
    permissions: readonly PermissionDto[]
    /**
     * 页面权限清单（桌面版菜单 / 页面展示控制）。
     * 可选：云端旧版本未下发时本地按「全部可见」兜底（`USER_PAGES` / `createPageAccess`）。
     */
    pages?: readonly PagePermissionDto[]
}
