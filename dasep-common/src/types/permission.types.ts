/**
 * 用户权限（permission）契约层。
 *
 * 与资产授权清单（authorization）是**两个不同的面**：
 *  - 资产授权（`authorization`）回答「这个用户能不能用某个 skill / connector / prompt
 *    / agent-pack」；
 *  - **权限（`permission`）回答「这个用户能行使哪些系统级操作」**——当前为知识库维护
 *    权限。后续新增的系统级操作权限**一律并入本 API**（往 `PermissionKind` 联合 +
 *    云端下发加码即可，结构不变）。
 *
 * ## 当前权限点
 *
 *  | code | 意义 |
 *  |---|---|
 *  | `maintain-personal-knowledge` | 维护**私人知识库**：可扫描 / 入库 / 召回员工私人知识库目录（本地向量库） |
 *  | `maintain-enterprise-knowledge` | 维护**企业知识库**：可扫描 / 入库 / 召回上云部门/租户级知识库目录（云端托管向量库），一般仅管理员授权 |
 *
 * ## 拉取口径
 *
 * 登录 / 打开系统时主动拉取（**MAC 加密 API**，路径不含免签段），整包存内存权威副本
 * （`ctx.dasepSecrets` 的 `USER_PERMISSIONS_KEY`）。知识库维护插件在读写对应知识库前
 * 判定：无对应权限即拒绝（fail-closed，不静默放行）。
 *
 * ## 存储口径（本文件只管契约与纯函数，不管 IO）
 *
 *  - **内存**：直接用现有内存存储的 `set/get`（`ctx.dasepSecrets`），整包存
 *    `GetPermissionsDto`；判定用 `createPermissionAccess` 纯函数在取出的数据上构建。
 *  - **不新建内存 store 类**，与授权清单一致。
 */

import type { GetPermissionsDto, PagePermissionDto, PagePermissionKind, PermissionDto } from '../dtos/permission.dto.ts'

/**
 * 权限码。当前两个（知识库维护）；**后续系统级权限一律并入本联合类型 + 云端下发**。
 */
export type PermissionKind =
    | 'maintain-personal-knowledge'
    | 'maintain-enterprise-knowledge'

/** 已知权限码的顺序即约定顺序。 */
export const USER_PERMISSION_KINDS: readonly PermissionKind[] = [
    'maintain-personal-knowledge',
    'maintain-enterprise-knowledge',
] as const

/** 内存中权限清单的 set/get key（与 `ctx.dasepSecrets` 配合使用）。 */
export const USER_PERMISSIONS_KEY = 'dasep.userPermissions'

/**
 * 已知页面权限码的顺序即约定顺序（与 `PagePermissionKind` 同步维护）。
 * 新增桌面版页面：并入本数组 + 云端下发 `GetPermissionsDto.pages` 即可，结构不变。
 */
export const PAGE_PERMISSION_KINDS: readonly PagePermissionKind[] = [
    'home',
    'chat',
    'settings',
] as const

/** 页面权限的本地兜底口径（code → name/描述）。云端下发通常带 name/visible，这里是缺省全可见兜底。 */
export const USER_PAGES: readonly {
    code: PagePermissionKind
    name: string
    visible: boolean
    description: string
}[] = [
    {
        code: 'home',
        name: '首页',
        visible: true,
        description: '首页（模型设置等）',
    },
    {
        code: 'chat',
        name: '对话',
        visible: true,
        description: 'AI 对话页面',
    },
    {
        code: 'settings',
        name: '设置',
        visible: true,
        description: '系统设置',
    },
] as const

/** 权限点的展示元数据（code → name/描述）。云端下发通常带 name，这里是本地兜底口径。 */
export const USER_PERMISSIONS: readonly {
    code: PermissionKind
    name: string
    description: string
}[] = [
    {
        code: 'maintain-personal-knowledge',
        name: '维护私人知识库',
        description: '可维护（扫描/入库/召回）员工私人知识库目录（本地向量库）',
    },
    {
        code: 'maintain-enterprise-knowledge',
        name: '维护企业知识库',
        description: '可维护（扫描/入库/召回）上云部门/租户级知识库目录（云端托管向量库），一般仅管理员授权',
    },
] as const

/**
 * 权限判定读面（**纯函数，不吃 IO**）。
 *
 * 在 `ctx.dasepSecrets.get(USER_PERMISSIONS_KEY)` 取出的数据上构建；每次判定先取再查。
 * 清单按当前用户拉取，故判定不传 userId。
 */
export interface PermissionAccess {
    /** 全部权限条目 */
    list(): readonly PermissionDto[]
    /** 是否持有某权限码 */
    has(code: PermissionKind): boolean
    /** 是否持有任一权限码 */
    hasAny(codes: readonly PermissionKind[]): boolean
    /** 清单版本（幂等） */
    revision(): string
    /** 权限码数量 */
    size(): number
}

/** 从内存取出的权限条目构建读面。重复 code 时后者覆盖前者（Set 语义）。 */
export function createPermissionAccess(
    permissions: readonly PermissionDto[],
    revision = '',
): PermissionAccess {
    const codes = new Set(permissions.map((p) => p.code))
    return {
        list: () => permissions,
        has: (code) => codes.has(code),
        hasAny: (codes_) => codes_.some((c) => codes.has(c)),
        revision: () => revision,
        size: () => codes.size,
    }
}

/**
 * 云端权限清单 SDK。
 *
 * 契约定义在 dasep-common；实现由管控面链路提供（`dasep-remote-client` 的 permission
 * 域），基于 `DasepHttpClient`，**自动带 MAC 加密签名** + scope 头（merchantId /
 * departmentId / userId）。消费方（知识库维护插件 / 宿主）在登录 / 打开系统时调用
 * `fetchPermissions()` 拉取并写入内存。
 */
export interface DasepPermissionSdk {
    /** 拉取当前用户（identity scope）的全部权限清单 */
    fetchPermissions(): Promise<GetPermissionsDto>
}

/**
 * 页面权限判定读面（**纯函数，不吃 IO**）——桌面版菜单 / 页面展示控制用。
 *
 * 从 `GetPermissionsDto.pages`（或内存清单）取出后构建；**云端未下发（undefined）时
 * 按全部可见兜底（fail-open）**，有清单时按 `visible` 判定。返回顺序稳定（PAGE_PERMISSION_KINDS）。
 */
export interface PageAccess {
    /** 全部页面权限条目（缺省时返回 USER_PAGES 兜底表） */
    list(): readonly PagePermissionDto[]
    /** 某页面是否对当前用户可见（缺省 true；未知页面码按 true 兜底，不误伤新页面） */
    visible(code: PagePermissionKind): boolean
    /** 可见页面数量 */
    visibleCount(): number
}

/** 从 `GetPermissionsDto.pages` 构建读面；传入 undefined（云端未下发）时按全可见兜底。 */
export function createPageAccess(pages: readonly PagePermissionDto[] | undefined): PageAccess {
    const list = pages !== undefined && pages.length > 0 ? pages : USER_PAGES
    const visibleCodes = new Set(list.filter((p) => p.visible).map((p) => p.code))
    return {
        list: () => list,
        visible: (code) => visibleCodes.has(code),
        visibleCount: () => visibleCodes.size,
    }
}
