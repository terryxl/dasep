/**
 * 全域数映 · **授权求值 + 业务树派生**（纯函数，零 IO、零 DOM）—— 契约层共享逻辑。
 *
 * ★★ 一句话：**树 = 授权的投影**。「一张表单之所以出现在树里，是因为它的某个 MCP 工具被授权了」
 * —— 这正是「表单本质就是授权的 MCP」（`ViewDescriptor.bindings`）在界面上的样子。
 *
 * ## 为什么这段逻辑在 `dasep-common`（而不是页面侧）
 *
 * `docs/dasep/unified-permission-rbac.zh.md` §6.9.3 给的两条路都通、且**不互斥**：
 *
 * | 路 | 输入 | 用哪个 |
 * |---|---|---|
 * | 云端直接下发树 | `GET /api/v1/authorization/business-tree` → `ReflectTreeDto` | 客户端不调本模块 |
 * | 客户端本地派生 | `assets` + 目录（§6.2 / §6.3） | 调 `buildReflectTree()` |
 *
 * 两条路的**产物类型完全一样**，且都是纯函数 ⇒ 逻辑归契约层，mock / 云端 / 测试共用一份，
 * 免得「云端算一遍、客户端又算一遍，规则悄悄分叉」。**mock 侧因此只剩下数据**。
 *
 * ## 可见性规则（§6.9.1，三条全是「派生」不是「新事实」）
 *
 * | 层级 | 出现条件 |
 * |---|---|
 * | **表单** | 该用户在这份表单上有 `list` 能力 —— 没有 `list` 的表单**不进树** |
 * | **模块** | 其下 ≥1 个表单出现 —— **空模块不展示** |
 * | **系统** | 其下 ≥1 个模块出现；**无模块层**的系统看它自己有无可见表单 |
 *
 * ★ **不展示「被拒」的**：`deny` 在求值期压过 `allow`（§2.2），连接器级 `deny` 一票否决整系统。
 * ★ **fail-closed**：没在 `assets` 里出现过的操作 = 不可用。
 *
 * ⚠️ 两条硬约束（`reflect-tree.dto.ts` 文件头）：
 * 1. **别把树写死成第二份 mock** —— 树只能由本模块派生（或云端下发），不能手写常量；
 * 2. 树的 `capabilities` 与右侧 `compose()` 的授权必须**同一次求值、同一 `revision`**
 *    —— 所以本模块一次求值、两处共用，`revision` 由调用方一处给。
 *
 * ⚠️ 展示文案（中文「本部门及下级」之类）**不在这里** —— 契约层不放 UI 文案，见页面侧 `scopeLabel`。
 */

import type { CapabilityKind } from '../schema/resource.types.ts'
import { CAPABILITY_KINDS } from '../schema/resource.types.ts'
import type { AuthorizationEntry, DataScope, FieldPolicy } from './authorization.types.ts'
import type { ConnectorDescriptor, ViewDescriptor } from './asset-catalog.types.ts'
import type { ReflectModuleNode, ReflectSystemNode, ReflectTreeDto, ReflectViewNode } from './reflect-tree.dto.ts'

/** 派生树需要的全部输入（目录 + 授权 + 版本）。 */
export interface ReflectTreeInput {
    connectors: readonly ConnectorDescriptor[]
    views: readonly ViewDescriptor[]
    assets: readonly AuthorizationEntry[]
    /** ★ 与右侧 `assets` 同一版（§6.9.4）—— 树端点与 assets 端点共用它 */
    revision: string
}

/** 授权求值结果（一次算好，树与右侧共用，免得两次求值给出不同答案）。 */
export interface AssetEval {
    /** 显式 `allow` 的工具 */
    allowed: ReadonlySet<string>
    /** 显式 `deny` 的工具 */
    denied: ReadonlySet<string>
    /** 连接器级 `deny`（一票否决整系统） */
    connectorDenied: ReadonlySet<string>
    /** 工具 → 授权条目（读 `dataScope` / `fieldPolicy` 用） */
    entryOf: ReadonlyMap<string, AuthorizationEntry>
}

/** 过期即不可用（`expiresAt` 缺省 = 永久）。 */
function alive(entry: AuthorizationEntry, at: number): boolean {
    if (entry.expiresAt === undefined) return true
    const t = Date.parse(entry.expiresAt)
    return Number.isNaN(t) || t > at
}

/**
 * 把授权清单求值成三张集合 + 一张索引（`deny` 与 `allow` 都留，判定时 `deny` 优先）。
 *
 * `at` 可注入（冒烟测试用固定时间，避免 `expiresAt` 造成的偶发）。
 */
export function evalAssets(assets: readonly AuthorizationEntry[], at: number = Date.now()): AssetEval {
    const allowed = new Set<string>()
    const denied = new Set<string>()
    const connectorDenied = new Set<string>()
    const entryOf = new Map<string, AuthorizationEntry>()

    for (const entry of assets) {
        if (!alive(entry, at)) continue
        if (entry.kind === 'connector') {
            if (entry.effect === 'deny') connectorDenied.add(entry.assetId)
            continue
        }
        if (entry.kind !== 'operation') continue
        if (entry.effect === 'deny') denied.add(entry.assetId)
        else {
            allowed.add(entry.assetId)
            // 后面出现的覆盖前面（同 assetId 只留一条）
            entryOf.set(entry.assetId, entry)
        }
    }
    return { allowed, denied, connectorDenied, entryOf }
}

/** 某工具当前可不可用（`deny` 压过 `allow`；未出现 = 不可用）。 */
export function toolAllowed(evaled: AssetEval, toolId: string): boolean {
    return evaled.allowed.has(toolId) && !evaled.denied.has(toolId)
}

/** 按 `CAPABILITY_KINDS` 的约定顺序排列（左树 / 按钮都靠它稳定）。 */
function orderCapabilities(caps: Iterable<CapabilityKind>): CapabilityKind[] {
    const set = new Set(caps)
    return CAPABILITY_KINDS.filter((kind) => set.has(kind))
}

/**
 * 一份表单的**完整授权读面**（右侧用）—— 与左树的 `capabilities` 同源、同一次求值。
 *
 * - `capabilities`：该用户在这份表单上可用的闸门（含 `list` 才进树）
 * - `capabilityFlags`：直接喂 `ViewConfig.capabilities`（`Partial<Record<…, boolean>>`）
 * - `dataScope` / `fieldPolicy`：取该表单 `list` 操作条目上的值（契约缺口，见页面侧 catalog 文件头）
 */
export interface ViewAccess {
    capabilities: readonly CapabilityKind[]
    capabilityFlags: Partial<Record<CapabilityKind, boolean>>
    dataScope?: DataScope
    fieldPolicy?: FieldPolicy
    /** 该表单里**被拒**的能力（用来解释「为什么没有那个按钮」，不展示被拒的对象本身） */
    deniedCapabilities: readonly CapabilityKind[]
}

const NO_ACCESS: ViewAccess = { capabilities: [], capabilityFlags: {}, deniedCapabilities: [] }

/**
 * 算一份表单的授权读面（`view` 不存在时返回「什么都没有」）。
 *
 * ⚠️ **读继承**（§6.9.2 ②）尚未在这里实现：`get` 缺席时该继承 `list`。
 * 契约侧的落点是「查 `get` 前先看清单里有没有显式 `get`」；目录 `bindings` 里都写了显式条目，
 * 所以本函数目前按「查得到才算」处理 —— 接云端清单时若只有 `list` 一条，这里要补继承。
 */
export function viewAccess(viewId: string, views: readonly ViewDescriptor[], evaled: AssetEval): ViewAccess {
    const view = views.find((v) => v.viewId === viewId)
    if (view === undefined) return NO_ACCESS

    const granted: CapabilityKind[] = []
    const denied: CapabilityKind[] = []
    for (const binding of view.bindings) {
        // 目录侧就不是 tool 的绑定（`http` 直连）不参与授权判定 —— 按「随表单」处理
        if (binding.target !== 'tool') continue
        if (evaled.denied.has(binding.toolId)) denied.push(binding.capability)
        else if (evaled.allowed.has(binding.toolId)) granted.push(binding.capability)
    }

    const capabilities = orderCapabilities(granted)
    const capabilityFlags: Partial<Record<CapabilityKind, boolean>> = {}
    for (const kind of CAPABILITY_KINDS) capabilityFlags[kind] = capabilities.includes(kind)

    // `dataScope` / `fieldPolicy` 挂在 `list` 那条条目上（契约缺口，见页面侧 catalog 文件头）
    const listBinding = view.bindings.find((b) => b.capability === 'list' && b.target === 'tool')
    const listEntry = listBinding === undefined ? undefined : evaled.entryOf.get(listBinding.toolId)

    return {
        capabilities,
        capabilityFlags,
        dataScope: listEntry?.dataScope,
        fieldPolicy: listEntry?.fieldPolicy,
        deniedCapabilities: orderCapabilities(denied),
    }
}

/** 表单是否**进树**：有可用的 `list`（结构上没 `list` 的表单永远进不来）。 */
function viewVisible(view: ViewDescriptor, evaled: AssetEval): boolean {
    if (evaled.connectorDenied.has(view.connectorId)) return false
    return view.bindings.some((binding) => binding.capability === 'list' && toolAllowed(evaled, binding.toolId))
}

/**
 * ★ 由目录 + 授权派生全域数映树（输出就是可直接下发的 `ReflectTreeDto`）。
 *
 * `at` 可注入（冒烟测试用固定时间，避免 `expiresAt` 造成的偶发）。
 */
export function buildReflectTree(input: ReflectTreeInput, at: number = Date.now()): ReflectTreeDto {
    const { connectors, views, assets, revision } = input
    const evaled = evalAssets(assets, at)

    const visibleLeaf = (view: ViewDescriptor): ReflectViewNode | undefined => {
        if (!viewVisible(view, evaled)) return undefined
        const access = viewAccess(view.viewId, views, evaled)
        return {
            viewId: view.viewId,
            title: view.title,
            kind: 'form',
            capabilities: access.capabilities,
        }
    }

    const systems: ReflectSystemNode[] = []
    for (const connector of connectors) {
        if (evaled.connectorDenied.has(connector.connectorId)) continue // 一票否决

        const ownViews = views.filter((v) => v.connectorId === connector.connectorId && v.moduleId === undefined)
        const leaves = ownViews.map(visibleLeaf).filter((leaf): leaf is ReflectViewNode => leaf !== undefined)

        // 层级二：模块（空模块不展示）
        const modules: ReflectModuleNode[] = connector.modules.flatMap((mod) => {
            const modLeaves = views
                .filter((v) => v.connectorId === connector.connectorId && v.moduleId === mod.moduleId)
                .map(visibleLeaf)
                .filter((leaf): leaf is ReflectViewNode => leaf !== undefined)
            return modLeaves.length === 0 ? [] : [{ moduleId: mod.moduleId, name: mod.name, views: modLeaves }]
        })

        // 无模块层的系统：叶子直挂（`modules` 空 + `views` 非空）
        const hasModules = connector.modules.length > 0
        if (hasModules ? modules.length === 0 : leaves.length === 0) continue

        systems.push({
            connectorId: connector.connectorId,
            systemCode: connector.systemCode,
            systemName: connector.systemName,
            instanceName: connector.instanceName,
            modules,
            ...(hasModules ? {} : { views: leaves }),
        })
    }

    return { revision, systems }
}

/** 树规模（左栏头部卡片副标题：`N 个系统 · M 个业务`）。 */
export function countTree(tree: ReflectTreeDto): { systems: number; modules: number; views: number } {
    let modules = 0
    let views = 0
    for (const sys of tree.systems) {
        modules += sys.modules.length
        views += sys.modules.length === 0 ? (sys.views?.length ?? 0) : sys.modules.reduce((n, m) => n + m.views.length, 0)
    }
    return { systems: tree.systems.length, modules, views }
}

/** 树里某个叶子（= 一张表单）连同它的归属路径 —— 标题 / 面包屑 / 引用载荷补全都用它。 */
export interface LocatedView {
    system: ReflectSystemNode
    /** 无模块层的系统为 `undefined` */
    module?: ReflectModuleNode
    view: ReflectViewNode
}

/** 按 `viewId` 在树里定位（找不到返回 `undefined`，调用方据此走空态）。 */
export function locateView(tree: ReflectTreeDto, viewId: string | undefined): LocatedView | undefined {
    if (viewId === undefined) return undefined
    for (const system of tree.systems) {
        for (const mod of system.modules) {
            const view = mod.views.find((v) => v.viewId === viewId)
            if (view !== undefined) return { system, module: mod, view }
        }
        const direct = system.views?.find((v) => v.viewId === viewId)
        if (direct !== undefined) return { system, view: direct }
    }
    return undefined
}

/* ------------------------------------------------------------------ */
/* 表单检索：左树过滤 与 聊天框 `#` 检索 **共用的唯一一个方法**。      */
/* ------------------------------------------------------------------ */

/** 一个系统下的全部叶子（按「模块 → 表单」的显示顺序；无模块层系统直挂 `views`）。 */
function leavesOf(system: ReflectSystemNode): LocatedView[] {
    const out: LocatedView[] = []
    for (const mod of system.modules) for (const view of mod.views) out.push({ system, module: mod, view })
    for (const view of system.views ?? []) out.push({ system, view })
    return out
}

/**
 * 摊平树的全部叶子（= 全部可见表单），顺序与左树自上而下一致。
 *
 * ⚠️ 只摊「已经进树的」叶子 —— 没授权的表单本来就不在树里（`buildReflectTree` 的产物），
 * 这里不会把它们变出来。授权是上游的事，本函数只做遍历。
 */
export function flattenViews(systems: readonly ReflectSystemNode[]): readonly LocatedView[] {
    return systems.flatMap(leavesOf)
}

/**
 * ★★ **按关键词检索表单** —— 「全域数映」左树过滤与聊天输入框 `#` 检索**共用这一个方法**。
 *
 * 为什么必须共用：两处各写一套匹配，迟早会分叉（「左树搜得到、`#` 搜不到」这类鬼故事），
 * 而且「能被检索到」本身就是一种可见性 —— 它必须跟树同源，不能是第二个真源。
 *
 * 匹配规则（**命中上层则整棵保留**，与左树过滤口径一致）：
 * 1. 系统实例名（`instanceName`）命中 ⇒ 该系统下**全部**表单；
 * 2. 否则模块名（`name`）命中 ⇒ 该模块下**全部**表单；
 * 3. 否则表单名（`title`）命中。
 *
 * 大小写不敏感；`keyword` 为空白 ⇒ 等同于 {@link flattenViews}（列全部）。
 * 排序沿用树序（不另排序）—— 与左树看到的顺序一致，用户才认得出来。
 */
export function searchViews(systems: readonly ReflectSystemNode[], keyword: string): readonly LocatedView[] {
    const kw = keyword.trim().toLowerCase()
    if (kw === '') return flattenViews(systems)

    const out: LocatedView[] = []
    for (const system of systems) {
        if (system.instanceName.toLowerCase().includes(kw)) {
            out.push(...leavesOf(system))
            continue
        }
        for (const mod of system.modules) {
            const wholeModule = mod.name.toLowerCase().includes(kw)
            for (const view of mod.views) {
                if (wholeModule || view.title.toLowerCase().includes(kw)) out.push({ system, module: mod, view })
            }
        }
        for (const view of system.views ?? []) {
            if (view.title.toLowerCase().includes(kw)) out.push({ system, view })
        }
    }
    return out
}
