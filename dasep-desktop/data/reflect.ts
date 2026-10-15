/**
 * 全域数映（reflect）—— **取数入口**（ⓘ 接云端时，只改本文件）。
 *
 * ★★ 页面**只消费 `dasep-common` 的契约类型**，本文件不做任何「投影」：
 *
 * | 导出 | 类型（全部来自 common） | 云端对应端点（§6.9.3） |
 * |---|---|---|
 * | `REFLECT_TREE` | `ReflectTreeDto` | `GET /api/v1/authorization/business-tree` |
 * | `REFLECT_SYSTEMS` | `readonly ReflectSystemNode[]` | 同上（`REFLECT_TREE.systems` 原样转发） |
 * | `businessAccess(viewId)` | `ViewAccess` | `AuthorizedAssetsDto` + 目录，本地求值 |
 * | `specOfViewId(viewId)` | `ResourceSpec` | 表单契约目录 |
 *
 * ⚠️ 上一版那层 `RfSystem` / `RfModule` / `RfBusiness` 投影**已删除**（2026-10-15，用户拍板）：
 * 它把 `ReflectViewNode.title` 改名成 `name`、`connectorId` 改名成 `id`，纯粹是自造平行结构 ——
 * 接云端时反而是负担。现在左树组件**直接吃 `ReflectSystemNode[]`**。
 *
 * ⚠️ **本地只剩两类东西，都不是数据**：
 *  1. `iconOf()` / `scopeLabel()` —— 产品线图标映射与中文文案（展示层的事）；
 *  2. `RfActive` —— 页面选中态。
 *
 * ⚠️ 本文件目前**同步返回 mock**；接云端时把它改成 async 取数（`REFLECT_TREE` / `SPECS` /
 * `ASSETS` / `CURRENT_SCOPE` 各对应一个端点），组件侧只在挂载处加一次 loading —— 形状不变。
 */

import {
    buildReflectTree,
    countTree,
    evalAssets,
    locateView,
    viewAccess,
    type DataScope,
    type LocatedView,
    type ReflectSystemNode,
    type ReflectTreeDto,
    type ReflectTreeInput,
    type ViewAccess,
} from 'dasep-common/permission-approval'
import {
    ASSETS,
    ASSETS_REVISION,
    businessOfViewId,
    CONNECTORS,
    VIEWS,
} from './permission-catalog.ts'
import { fixtureOfBusiness, type RfFormFixture } from './reflect-forms/index.ts'

/** 能力闸门的展示文案（左树提示 / 按钮标题共用）—— 从目录透出，组件不必直接依赖 catalog。 */
export { capabilityLabel } from './permission-catalog.ts'

/** `viewId` → 该表单的 `ResourceSpec`（右侧渲染的唯一契约来源）。 */
export { specOfViewId } from './permission-catalog.ts'

/** 页面选中态 —— **只认 `viewId`**（系统 / 模块只负责展开，不产生选中态）。 */
export interface RfActive {
    /** = `ReflectViewNode.viewId` */
    viewId?: string
}

/** 树的全部输入（一处给全，页面 / 测试共用）—— ★ 这就是「云端那几份数据」的汇合点。 */
export const REFLECT_INPUT: ReflectTreeInput = {
    connectors: CONNECTORS,
    views: VIEWS,
    assets: ASSETS,
    revision: ASSETS_REVISION,
}

/** ★ 一次求值：树与右侧共用（§6.9.4「同一 revision」）。 */
const EVALUATED = evalAssets(ASSETS)

/**
 * ★ 派生出的授权树 —— **页面只认它**。
 *
 * 形状与云端 `GET /api/v1/authorization/business-tree` 的响应**完全一致**：
 * 云端直接下发树时，本常量换成那次 fetch 的结果即可，组件一行不改。
 */
export const REFLECT_TREE: ReflectTreeDto = buildReflectTree(REFLECT_INPUT)

/** 左树数据源 —— `ReflectTreeDto.systems` **原样转发**，不投影、不改名。 */
export const REFLECT_SYSTEMS: readonly ReflectSystemNode[] = REFLECT_TREE.systems

/** 系统 / 模块 / 业务总数（左栏头部卡片副标题）—— **只数可见的**（= 授权的投影）。 */
const TREE_COUNTS = countTree(REFLECT_TREE)

/** 左栏头部卡片用（「N 个系统 · M 个业务」；业务 = 一张表单 = 一个树叶子）。 */
export const REFLECT_COUNTS = {
    systems: TREE_COUNTS.systems,
    modules: TREE_COUNTS.modules,
    businesses: TREE_COUNTS.views,
} as const

/** 产品线（`systemCode`）→ 图标（`ICONS` 的键）。★ 本地展示映射，**不是数据**。 */
const ICON_BY_SYSTEM: Readonly<Record<string, string>> = {
    yonyou: 'db',
    oa: 'filetext',
    feishu: 'chat',
    dingtalk: 'bell',
    kingdee: 'chart',
    wecom: 'merge',
}

/** 取某系统在图上的图标键（认不出的产品线回落 `db`）。 */
export function iconOf(systemCode: string): string {
    return ICON_BY_SYSTEM[systemCode] ?? 'db'
}

/** 数据范围的人话（页面顶栏提示用）。★ 本地文案，**不属于契约**。 */
export function scopeLabel(scope: DataScope | undefined): string | undefined {
    if (scope === undefined) return undefined
    switch (scope.kind) {
        case 'all':
            return '全部数据'
        case 'self':
            return '仅本人'
        case 'dept':
            return scope.includeSubtree === true ? '本部门及下级' : '本部门'
        case 'named':
            return `范围：${scope.tag}`
    }
}

/**
 * 按 `viewId` 在树里定位（标题 / 面包屑 / 引用载荷补全都用它）—— 找不到返回 `undefined`。
 *
 * 直接复用 common 的 `locateView()`，页面不必自己遍历树。
 */
export function findView(viewId: string | undefined): LocatedView | undefined {
    return locateView(REFLECT_TREE, viewId)
}

/** 当前选区标题（右侧顶部长条）。 */
export function reflectTitle(viewId: string | undefined): string {
    return findView(viewId)?.view.title ?? '全域数映'
}

/**
 * 树叶子（`viewId`）→ mock 契约件。
 *
 * ⚠️ 这一层归一只在本文件做：`reflect-forms/index.ts` **不认识** `viewId`（它按 businessId 索引），
 * 而 `viewId` 由目录侧的 `deriveFromOpenApiDocument` 产出 —— 两边的桥就是 `businessOfViewId()`。
 * 放在这里还顺手避免了 `reflect-forms` 反向 import `permission-catalog` 造成的循环依赖。
 */
export function reflectFormOf(viewId: string | undefined): RfFormFixture | undefined {
    return viewId === undefined ? undefined : fixtureOfBusiness(businessOfViewId(viewId))
}

/** 某张表单的授权读面（右侧渲染按钮 / 字段策略用）—— 与左树同源同版。 */
export function businessAccess(viewId: string | undefined): ViewAccess {
    return viewAccess(viewId ?? '', VIEWS, EVALUATED)
}
