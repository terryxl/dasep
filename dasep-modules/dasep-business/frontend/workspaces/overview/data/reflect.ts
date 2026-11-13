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
 * | `searchViews(systems, kw)` | `readonly LocatedView[]` | **左树过滤 / 聊天 `#` 检索共用**（转出 common） |
 *
 * ⚠️ 上一版那层 `RfSystem` / `RfModule` / `RfBusiness` 投影**已删除**（2026-10-15，用户拍板）：
 * 它把 `ReflectViewNode.title` 改名成 `name`、`connectorId` 改名成 `id`，纯粹是自造平行结构 ——
 * 接云端时反而是负担。现在左树组件**直接吃 `ReflectSystemNode[]`**。
 *
 * ⚠️ **本地只剩两类东西，都不是数据**：
 *  1. `scopeLabel()` —— 数据范围的中文文案；
 *  2. `RfActive` —— 页面选中态。
 *
 * ⚠️ 产品线图标映射（原 `iconOf()`）**已搬到 `src/components/systemIcons.tsx`** ——
 * 它是纯展示层的事，而且 `chat/HashMenu` 要用却**不能**引本文件（会拖 mock 进聊天主包）。
 *
 * ⚠️ **数据来源（P3 起）**：本文件是「一轮取数」，不是数据本身。
 *
 *  - `loadRealCatalog()` —— 拉后端 `dasep-business/business/reflectCatalog`（真源：
 *    `dasep_business_system` + 契约行 `module_scope` + **已提交契约**编译出的 `ResourceSpec`），
 *    成功后 `reflectSystems()` / `reflectCounts()` / `findView()` / `specOfViewId()` /
 *    `businessAccess()` / `formRefs()` **一律先看真实目录**；
 *  - 后端空目录（没登记系统 / 没有 committed 契约）或 RPC 失败 → 保持 `permission-catalog.ts`
 *    的 mock 目录（页面照旧有东西看，不白屏）。
 *
 * 页面侧只需在挂载处 `await loadRealCatalog()` 一次（`ReflectPage` 已做），形状不变。
 */

import {
    buildReflectTree,
    countTree,
    createDshRpc,
    evalAssets,
    locateView,
    viewAccess,
    type AuthorizationEntry,
    type ConnectorDescriptor,
    type DataScope,
    type LocatedView,
    type ReflectSystemNode,
    type ReflectTreeDto,
    type ReflectTreeInput,
    type ReflectViewNode,
    type ResourceSpec,
    type ViewAccess,
    type ViewDescriptor,
} from '@dasep-ai/common'
import {
    ASSETS,
    ASSETS_REVISION,
    businessOfViewId,
    CONNECTORS,
    specOfViewId as mockSpecOfViewId,
    VIEWS,
    viewOfBusiness,
} from './permission-catalog.ts'
import { fixtureOfBusiness, type RfFormFixture } from './reflect-forms/index.ts'

/** 能力闸门的展示文案（左树提示 / 按钮标题共用）—— 从目录透出，组件不必直接依赖 catalog。 */
export { capabilityLabel } from './permission-catalog.ts'

/**
 * `viewId` → 该表单的 `ResourceSpec`（右侧渲染的唯一契约来源）。
 *
 * ★ P3：真实目录优先（后端 `reflectCatalog` 下发的已提交契约），mock 作兜底。
 */
export function specOfViewId(viewId: string | undefined): ResourceSpec | undefined {
    if (viewId === undefined) return undefined
    if (REAL !== null) {
        const spec = REAL.specs.get(viewId)
        if (spec !== undefined) return spec
    }
    return mockSpecOfViewId(viewId)
}

/**
 * ★★ **表单检索** —— 「全域数映」左树过滤 与 聊天输入框 `#` 检索**共用的唯一方法**。
 *
 * 就是 `dasep-common` 的 `searchViews()`，此处只做**转出**：两处都从这个名字取，
 * 入口只有一个，不会出现「各写一套匹配、规则悄悄分叉」。
 *
 * 匹配口径：命中 `instanceName`（系统）/ `name`（模块）/ `title`（表单）任一层都算，
 * **命中上层则整棵保留**；空关键词 = 列全部。返回的是**树里的叶子**（带完整归属），
 * 所以「检不到 = 没授权」—— 与左树看到的范围完全一致。
 *
 * ```ts
 * searchViews(REFLECT_SYSTEMS, '用友')   // 整系统
 * searchViews(REFLECT_SYSTEMS, '总账')   // 命中模块名 ⇒ 该模块全部表单
 * searchViews(REFLECT_SYSTEMS, '凭证')   // 命中表单名
 * ```
 */
export { searchViews } from '@dasep-ai/common'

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

/* ────────────────────────────────────────────── 真实目录（P3：本次会话新增） */

/**
 * ★★ **真实目录覆盖层** —— 后端 `reflectCatalog` 有成数据时，整页改吃真表，mock 退为兜底。
 *
 * 真源（后端 `backend/src/openapi-forge/reflect-catalog.ts`）：
 *   `dasep_business_system`（系统）→ 契约行 `module_scope`（模块）→ 已提交契约编译的
 *   `ResourceSpec`（表单）。前端这里**只做 `buildReflectTree()` + `evalAssets()`**，
 *   与 mock 走同一条派生链 —— 树仍然只有一份。
 *
 * 为什么放模块级变量而不是 React state：`findView()` / `specOfViewId()` / `formRefs()` 这些
 * 纯函数被页面、聊天 `#` 弹层、引用卡多处调用，签名不能变成 async。加载完成后整页重渲染一次即可。
 */
interface ReflectCatalogDto {
    revision: string
    connectors: ConnectorDescriptor[]
    views: ViewDescriptor[]
    assets: AuthorizationEntry[]
    specs: ResourceSpec[]
}

interface RealCatalog {
    tree: ReflectTreeDto
    counts: { systems: number; modules: number; businesses: number }
    views: readonly ViewDescriptor[]
    evaled: ReturnType<typeof evalAssets>
    /** `viewId` → 契约（后端已把 `spec.id` 对齐成 viewId） */
    specs: Map<string, ResourceSpec>
}

/** 与 backend BUSINESS_METHODS 同源（模块内约定，不跨包共享）。 */
const REFLECT_CATALOG_RPC = 'dasep-business/business/reflectCatalog'

let REAL: RealCatalog | null = null

/** 当前是否吃的是真实目录（false = mock 兜底）。 */
export function hasRealCatalog(): boolean {
    return REAL !== null
}

/**
 * 拉真实目录并切换（返回是否切换成真实数据）。
 *
 * - 后端空目录（没登记系统 / 没有 committed 契约）→ 保持 mock，页面照旧有东西看；
 * - RPC 失败（模块未装配等）→ 同样回落 mock，不白屏。
 */
export async function loadRealCatalog(): Promise<boolean> {
    try {
        const res = await createDshRpc().call<ReflectCatalogDto>(REFLECT_CATALOG_RPC)
        const views = res?.views ?? []
        if (views.length === 0) {
            REAL = null
            return false
        }
        const assets = res.assets ?? []
        const input: ReflectTreeInput = {
            connectors: res.connectors ?? [],
            views,
            assets,
            revision: res.revision ?? 'rev-local',
        }
        const tree = buildReflectTree(input)
        const counts = countTree(tree)
        REAL = {
            tree,
            counts: { systems: counts.systems, modules: counts.modules, businesses: counts.views },
            views,
            evaled: evalAssets(assets),
            specs: new Map((res.specs ?? []).map((spec) => [spec.id, spec])),
        }
        return true
    } catch {
        REAL = null
        return false
    }
}

/** 左树数据源：真实目录优先，否则 mock。 */
export function reflectSystems(): readonly ReflectSystemNode[] {
    return REAL?.tree.systems ?? REFLECT_SYSTEMS
}

/** 头部卡片计数：真实目录优先，否则 mock。 */
export function reflectCounts(): { systems: number; modules: number; businesses: number } {
    return REAL?.counts ?? REFLECT_COUNTS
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
    return locateView(REAL?.tree ?? REFLECT_TREE, viewId)
}

/** 当前选区标题（右侧顶部长条）。 */
export function reflectTitle(viewId: string | undefined): string {
    return findView(viewId)?.view.title ?? '全域数映'
}

/**
 * 结构化定位（`<quote data>` 三段码 / 引用卡的 `data`）→ 树叶子 `viewId`
 * —— `findView()` 的反向：**从数据源头跳回全域数映**时用（见 `store/reflectLocate.ts`）。
 *
 * 匹配口径与 `formRefs()` 写出去的那份**逐字对齐**：`system` = `connectorId`、
 * `module` = `moduleId`、`form` = `entity ?? businessId`。三个键都可缺省
 * （老消息可能只带了其中一两个），缺省即不参与过滤；多个叶子同时命中取第一个。
 *
 * ★ 只在**树**里找 ⇒ 找得到就意味着「你有权看这张表」；找不到 = 没授权 / 数据源头不在这套 mock 里，
 * 调用方据此给「定位不到」的提示，而不是把用户丢到一个空白页。
 */
export function viewIdOfRef(ref: {
    readonly system?: string
    readonly module?: string
    readonly form?: string
    readonly businessId?: string
}): string | undefined {
    for (const sys of reflectSystems()) {
        if (ref.system !== undefined && sys.connectorId !== ref.system) continue
        const leaves: { leaf: ReflectViewNode; moduleId: string | undefined }[] = [
            ...sys.modules.flatMap((mod) => mod.views.map((leaf) => ({ leaf, moduleId: mod.moduleId }))),
            // 无模块层的系统（飞书 / 钉钉 / 企业微信）：叶子直挂在系统上
            ...(sys.views ?? []).map((leaf) => ({ leaf, moduleId: undefined })),
        ]
        for (const { leaf, moduleId } of leaves) {
            if (ref.module !== undefined && ref.module !== '' && (moduleId ?? '') !== ref.module) continue
            // ★ 真实目录：`#` 引用写出去的 `form` 就是 viewId（没有 mock 的 businessId 一层）
            if (REAL !== null) {
                if (ref.form !== undefined && leaf.viewId !== ref.form) continue
                return leaf.viewId
            }
            const businessId = businessOfViewId(leaf.viewId)
            if (ref.businessId !== undefined && businessId !== ref.businessId) continue
            if (ref.form !== undefined) {
                const meta = businessId === undefined ? undefined : viewOfBusiness(businessId)
                // 与写出去的口径同一条：`entity ?? businessId`
                const code = meta?.entity ?? businessId
                if (code !== ref.form) continue
            }
            return leaf.viewId
        }
    }
    return undefined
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

/**
 * ★ 真实目录的表单件（P3）：契约来自 `reflectCatalog` 的 `specs`，本件只提供「空首帧 + 默认布局」，
 * 行数据由 `reflectQuery` 拉（见 `ReflectFormView` 的取数分支）。
 *
 * mock 有 fixture 时优先用 mock 那份（`ReflectMain` 的 `reflectFormOf() ?? realFormOf()`）——
 * 接真表后 mock 仍然只在「后端空目录」时出现，两者不会同时在树上。
 */
export function realFormOf(viewId: string | undefined): RfFormFixture | undefined {
    if (viewId === undefined || REAL === null || !REAL.specs.has(viewId)) return undefined
    return {
        businessId: viewId,
        // 真实契约在 `specs` 里（`specOfViewId` 取），fixture.openapi 不参与编译
        openapi: {} as RfFormFixture['openapi'],
        // 全默认布局：列 / 搜索 / 表单都由 `compose()` 按契约自动出
        layout: {},
        rows: [],
    }
}

/** 某张表单的授权读面（右侧渲染按钮 / 字段策略用）—— 与左树同源同版。 */
export function businessAccess(viewId: string | undefined): ViewAccess {
    if (REAL !== null) return viewAccess(viewId ?? '', REAL.views, REAL.evaled)
    return viewAccess(viewId ?? '', VIEWS, EVALUATED)
}

/**
 * 聊天输入框 `#` 表单引用所需的元数据（标题 + 来源抬头 + `<mcp data>` 三段码）。
 *
 * 形状与 `src/components/chat/formRef.ts` 的 `FormRef` **结构一致**（那边只做文本编解码，
 * 不 import 数据层，免得把整份 mock 目录拖进聊天主包）。字段口径与权限目录 / 工具名同源：
 * `system` = `connectorId`、`module` = `moduleId`、`form` = `entity ?? businessId`。
 *
 * 从**树叶子**出发而不是直接遍历 `SYSTEM_SEEDS`：`#` 检索的就是这棵树（= 授权的投影），
 * 引用范围必须与「左树 / 检索结果」逐字一致 —— 没授权的表单不该能被引用进提示词。
 */
export interface ReflectFormRef {
    readonly title: string
    readonly sourceLabel: string
    readonly data: {
        readonly system: string
        readonly kind: 'mcp'
        readonly module?: string
        readonly form: string
    }
}

/** 全部可引用的表单（按树的显示顺序）。 */
export function formRefs(): readonly ReflectFormRef[] {
    // ★ 真实目录：`form` 直接写 viewId（后端 `reflectQuery` 就按它找回契约），与 mock 分支各自自洽
    if (REAL !== null) {
        const out: ReflectFormRef[] = []
        const pushReal = (view: ReflectViewNode, sys: ReflectSystemNode, moduleId?: string): void => {
            out.push({
                title: view.title,
                sourceLabel: `全域数映·${sys.instanceName}·${view.title}`,
                data: {
                    system: sys.connectorId,
                    kind: 'mcp',
                    ...(moduleId === undefined ? {} : { module: moduleId }),
                    form: view.viewId,
                },
            })
        }
        for (const system of reflectSystems()) {
            for (const mod of system.modules) for (const view of mod.views) pushReal(view, system, mod.moduleId)
            for (const view of system.views ?? []) pushReal(view, system)
        }
        return out
    }
    const out: ReflectFormRef[] = []
    const push = (view: ReflectViewNode, systemDisplay: string): void => {
        const businessId = businessOfViewId(view.viewId)
        const seed = businessId === undefined ? undefined : viewOfBusiness(businessId)
        if (seed === undefined) return
        out.push({
            title: view.title,
            // 抬头是「来源页·三方系统·表单」：同一张「凭证管理」在多个 ERP 里都有，
            // 只写「全域数映·凭证管理」看不出数据从哪个系统来（`<mcp src>` 直接用它）。
            // 三方系统段 = 左树显示名（`instanceName`），名字动态取自树节点，不另起名。
            sourceLabel: `全域数映·${systemDisplay}·${view.title}`,
            data: {
                system: seed.connectorId,
                kind: 'mcp',
                ...(seed.moduleId === undefined ? {} : { module: seed.moduleId }),
                form: seed.entity ?? seed.businessId,
            },
        })
    }
    for (const system of REFLECT_SYSTEMS) {
        for (const mod of system.modules) for (const view of mod.views) push(view, system.instanceName)
        // 无模块层的系统（飞书 / 钉钉 / 企业微信）：叶子直挂系统
        for (const view of system.views ?? []) push(view, system.instanceName)
    }
    return out
}
