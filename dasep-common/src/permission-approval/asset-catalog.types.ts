/**
 * 资产目录契约（§6.3）：**连接器 → 模块 → 表单 → 操作** 四级。
 *
 * ## 与「授权」是两张表（§3.2 G6 / §6.3.3）
 *
 * - **目录 = 资产维度**：「这个世界上有哪些操作」—— 与**谁**无关，可整包缓存、
 *   可由本地 MCP 桥接现算（`tools/list`）。
 * - **授权 = 主体 × 资产维度**：「**这个人**能用哪些」—— 云端求值后下发，见
 *   `authorization.types.ts`。
 *
 * 混成一张表 ⇒ 要么判定时被迫带上「目录是否就绪」的状态过滤（慢且易错），
 * 要么目录得按用户重复下发 N 份。
 *
 * ## 四级之间**不做物理 join**
 *
 * `connectorId` / `moduleId` / `viewId` 是**引用**，**展示时才拼** ——
 * 审核卡标题「用友 U8 · 用友 ERP（生产） · 销售管理 · 导出订单」= 三处 join 的结果。
 * ⇒ **绝不在下发报文里把它们拼成一个 string 字段**（否则筛选 / i18n / 按系统或按模块
 * 批量授权全做不了）。
 *
 * ## 目录四类 ≠ 可授权五类（§6.2 裁决）
 *
 * `module` / `view` 是**组织维度**（树怎么分组、审核卡标题怎么拼、批量勾选的 UI 分组），
 * **不产生 `AuthorizationEntry`** —— 能不能用一律落在 `connector` 与 `operation` 两级。
 * **两件事、两张表，别混。**
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.3。
 */

import type { CapabilityKind } from '../schema/resource.types.ts'
import type { DataScope } from './authorization.types.ts'

/* ── ① 连接器目录（6.3.1）与模块目录（6.3.2） ────────────────────────────────── */

/** 连接器内的一个业务模块（如用友「总账」）。★ 名称只在此存一份，操作侧只引 id。 */
export interface ConnectorModule {
    /** 连接器内唯一 ⇒ 全局唯一 id = `` `${connectorId}.${moduleId}` `` */
    moduleId: string
    /** '销售管理' / '总账' / '应收管理' */
    name: string
    description?: string
}

/**
 * 一个连接器实例（= 一个业务系统的一个实例）。★ 资产维度。
 *
 * 真源：`connector_instance`（**实例**，`dasep-connector-core`）+
 * `adapter_profile`（**产品线**，`dasep-connector-suite`）。
 */
export interface ConnectorDescriptor {
    /** = `AuthorizationEntry.assetId`（`kind === 'connector'`），也 = MCP 工具名前缀 */
    connectorId: string
    /** ★ 业务系统（厂商产品线）—— **即 `adapter_profile` 的 id** */
    systemCode: string
    /** '用友 U8' / '金蝶云星空' / '飞书' / '泛微 OA' */
    systemName: string
    /** ★ 实例显示名 —— 同一系统可有多个实例（生产 / 测试） */
    instanceName: string
    /** ★ 本连接器暴露的模块 —— **模块名称的唯一真源**（`OperationDescriptor.moduleId` 引它） */
    modules: readonly ConnectorModule[]
    /** 人可读归属串（**只供展示**，别拿它匹配；匹配一律用 `connectorId` / `systemCode`） */
    displayPath?: string
}

/* ── ② 操作目录（6.3.3） ────────────────────────────────────────────────────── */

/** 风险刻度。资产侧（`OperationDescriptor.risk`）与单据侧（`ApprovalTask.risk`）**同一把尺**。 */
export type RiskLevel = 'low' | 'medium' | 'high'

/**
 * 业务动作语义。★ **审批策略写这个**（`ApprovalMatch.verb`）。
 *
 * ⚠️ **与表单闸门 `CapabilityKind` 是两张词表、多对多**（§6.9.2 ①）：
 * - `query` → `list` **与** `get` 两个 capability（读动作只有一个 `query`）；
 * - `create` ← `create` **与** `import`（批量导入 ≡ 批量新建）；
 * - `approve` / `exec` **没有对应的表单闸门**（只出现在审批闸门里）。
 *
 * ⇒ **`verb` 管「审批策略怎么写」；`capability` 管「按钮亮不亮」。**
 * ⇒ 因多对多**不能反推** ⇒ `OperationDescriptor.capability` **必须显式写**。
 */
export type OperationVerb =
    | 'query' // 读取：列表 + 详情（★ 二者同源；落到闸门才展开成 list / get）
    | 'create'
    | 'update'
    | 'delete'
    | 'export' // 导出 / 下载
    | 'approve' // 审批动作 —— **无表单闸门**
    | 'exec' // 其它执行（如触发流程）—— **无表单闸门**

/** 约定顺序即展示顺序（与 `CAPABILITY_KINDS` 同款）。 */
export const OPERATION_VERBS: readonly OperationVerb[] = [
    'query',
    'create',
    'update',
    'delete',
    'export',
    'approve',
    'exec',
] as const

/** 操作涉及的业务实体（审核单头部 + 风控用）。 */
export interface OperationBusiness {
    /** 业务实体类型：`'order'` / `'customer'` / `'invoice'` */
    type: string
    /** 上游实体名，如 `'订单'`（人可读） */
    entity?: string
    /** 哪个入参是单据号（如 `orderId`）—— 审核卡显示「批哪张单」 */
    idParam?: string
    /** 哪个入参是金额 */
    amountParam?: string
}

/**
 * 操作的一个入参模式（**L3 参数级判据的字段来源**）。
 *
 * ⚠️ 与 `OperationSpec`（`schema/resource.types.ts`）不同：那份描述「怎么发出去」
 * （参数位置 / 分页 / 结果路径），本类型只描述「这个参数长什么样、敏不敏感」。
 */
export interface OperationParam {
    name: string
    type: 'string' | 'number' | 'boolean' | 'enum' | 'array'
    /** 敏感字段（命中 ⇒ 默认 `redact`，§1.8 L4） */
    sensitive?: boolean
    /** 参与 L3 阈值 / 正则匹配的候选（如 `rows`） */
    patternable?: boolean
}

/**
 * 一次业务操作（= 一个 MCP 工具 = 一个**可授权动作**）。★ 资产维度，与主体无关。
 *
 * 用户点名的那些 —— 查看订单列表 / 订单详情 / 修改 / 导出 / 审批订单 —— 就是这个目录的每一条。
 */
export interface OperationDescriptor {
    /** = `AuthorizationEntry.assetId`（`kind === 'operation'`），也 = MCP 工具名 */
    toolId: string
    connectorId: string
    /** 连接器内的动作名（如 `'order.export'`）；`toolId` = `` `${connectorId}.${action}` `` */
    action: string
    /**
     * ★ 归属模块 id（**名称在 `ConnectorDescriptor.modules` 里，不在此重复**）。
     * 三处消费它：树二级分组 / 审核卡标题 / 策略匹配。
     */
    moduleId?: string
    /**
     * ★ 这份动作贡献哪个「**表单能力闸门**」（`CapabilityKind`）—— 表单按钮可见性的链接点。
     * **必须显式写**（`verb` 与 `capability` 多对多，不能反推，§6.9.2 ①）。
     */
    capability?: CapabilityKind

    /** 人可读（工具列表 / 审核卡标题）：`'导出订单'` */
    displayName: string
    /** `'按条件导出订单明细为 Excel'` */
    description?: string

    /** 业务语义（审核单头部 + 风控） */
    business?: OperationBusiness

    /** ★ 读动作只有一个 `query`（`list` 与 `get` 都是它） */
    verb: OperationVerb
    /** 写类 ⇒ 默认走 L4 的 `approve`（§1.8） */
    writeLike: boolean
    risk: RiskLevel
    defaultDataScope: DataScope

    /** 参数模式（L3 判据的字段来源） */
    params?: readonly OperationParam[]

    /** ★ 上游是否支持细粒度数据过滤（§5.2 约束 4 的接入评估结论） */
    upstreamScopeSupport?: 'yes' | 'no' | 'unknown'
}

/* ── ③ 表单目录（6.3.4） ────────────────────────────────────────────────────── */

/**
 * 表单的一个能力 → 一个动作（MCP 工具）的绑定。
 *
 * ★ **这就是「表单本质就是授权的 MCP」的落点** —— 它是
 * `ResourceSpec.ops[k].target`（`OperationTarget`）的归一投影。
 */
export interface ViewBinding {
    /** 表单闸门键（`'list'` / `'export'` / …） */
    capability: CapabilityKind
    /** DASEP 侧规范名（= `OperationDescriptor.toolId` = `AuthorizationEntry.assetId`） */
    toolId: string
    /**
     * = `OperationTarget.kind`：
     * `'tool'` → MCP（**是可授权对象**）；`'http'` → 直连（**不是**可授权对象，按「随表单」处理）。
     */
    target: 'tool' | 'http'
}

/**
 * 一份表单的目录条目 —— **全域数映左树的叶子**。
 *
 * ★ **不是新事实**：它是对既有 `ResourceSpec`（`schema/resource.types.ts`）的**目录投影**
 * —— 表单契约早就在了（由 OpenAPI / MCP 机械推导）。本类型只补两件事：
 * **归属**（`connectorId` / `moduleId`；`ResourceSpec` 里没有）与
 * **可授权化**（`bindings`）。
 *
 * ★ **表单不落授权**（§6.2 裁决）：可达性**纯由 `bindings` 派生** ——
 * 其下有 ≥1 个 `toolId` 被 `allow`，且其中**含 `list`**（§6.9.1，没有 `list` 不进树）。
 * 「整张表单放行 / 全禁」在**云端求值期**把 `bindings` 下的 operation 一次性展开即可
 * ⇒ 客户端模型**不需要** `kind: 'view'` 授权条目。
 */
export interface ViewDescriptor {
    /** = `ResourceSpec.id`（如 `'openapi:yonyou-gl-1/vouchers'`）；也 = reflect 的 `businessId` */
    viewId: string
    /** ★ 归属：属于哪个连接器 —— `ResourceSpec` 里没有，须由连接器侧登记 */
    connectorId: string
    /** 可空 —— 部分业务系统**没有「模块」这一层** */
    moduleId?: string
    /** = `ResourceSpec.title`（`'凭证管理'`）。★ reflect 硬约束：列表标题取它（不是 id、也不是英文 tag） */
    title: string
    /** = `ResourceSpec.source.kind`：这份契约从哪来 */
    source: 'openapi' | 'mcp' | 'manual'
    /** ★ 本表单支持的能力闸门（= `ResourceSpec.ops` 的键集；`CapabilityKind` 的子集） */
    capabilities: readonly CapabilityKind[]
    /** ★★ 「表单本质就是授权的 MCP」的落点 —— 每个能力绑到哪个动作 */
    bindings: readonly ViewBinding[]
}
