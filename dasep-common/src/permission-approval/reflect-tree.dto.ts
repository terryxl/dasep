/**
 * 全域数映（reflect）授权业务树 —— 云端 API 的 wire 报文（DTO）。
 *
 * ★★ **一句话口径：一张表单之所以出现在树里，是因为它的某个 MCP 工具被授权了。**
 * —— 这正是「**表单本质就是授权的 MCP**」在模型上的意思（`ViewDescriptor.bindings`）。
 *
 * ## ★ 派生视图，不是新事实源
 *
 * 它 = `assets`（§6.2）× 目录（§6.3）的**投影**，没有自己独立的事实。
 * 端点建议 `GET /api/v1/authorization/business-tree`，与 assets **共用同一 `revision`**；
 * 客户端已持有 `assets` + 目录时**本地派生亦可**（两条路都通、不互斥）。
 *
 * ## ⚠️ 两条硬约束
 *
 * 1. **别把树写死成第二份 mock** —— 那就是第二个真源。
 * 2. 树的 `capabilities` 必须与 `assets` **同一次求值、同一 `revision`** 产生 ——
 *    否则会出现「树里有『导出』按钮，点进去却没有」这种鬼故事。
 *
 * ## 可见性规则（三条，全是「派生」不是「新事实」）
 *
 * | 层级 | 出现条件 |
 * |---|---|
 * | **表单** | `capabilities` **含 `list`** —— ★ 没有 `list` 的表单**不进树**（右侧渲染的就是列表页，进得去也出不来） |
 * | **模块** | 其下 ≥1 个表单出现 —— **空模块不展示** |
 * | **系统** | 其下 ≥1 个模块出现；**无模块层**的系统 ⇒ 其下 ≥1 个表单出现 |
 *
 * ★ **不展示「被拒」的东西**：树只表达「我能用什么」，不表达「谁被拒了什么」
 * （与 §3.2 G3 一致）。这与「控制台能看到 deny 清单」不矛盾 —— 那是管理面，这是员工面。
 *
 * ## 与右侧的关系：**分开读，但不是两套权限对象**
 *
 * | 面 | 读什么 | 粒度 |
 * |---|---|---|
 * | **左树**（本文件） | `capabilities`（已求值结果，如 `["list","export"]`） | **粗** —— 只够判「出不出现」+「有哪些按钮」 |
 * | **右侧** | `ResolvedView`（本地 `compose(ResourceSpec, ViewConfig)`，授权来自 `assets`） | **细** —— 动作级 + 字段级 |
 *
 * ⚠️ **树节点带的是「投影」（`capabilities`），不是「权限对象」** ——
 * 嵌完整 `AuthorizationEntry` 会与 `assets` 构成第二真源（违反 L-7）；
 * `fieldPolicy`（字段级）**绝不嵌**（一张表单几十个字段 × N 张表单 ⇒ 树体积爆炸）。
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.9。
 */

import type { CapabilityKind } from '../schema/resource.types.ts'

/** 全域数映左树（整包）。 */
export interface ReflectTreeDto {
    /** ★ 必须与 `assets` 同源（§6.9.4 硬约束） */
    revision: string
    /** 只含「下面还有可见表单」的系统 */
    systems: readonly ReflectSystemNode[]
}

/** 树的一级：业务系统（= 一个连接器实例）。 */
export interface ReflectSystemNode {
    /** = `ConnectorDescriptor.connectorId` */
    connectorId: string
    /** `'yonyou-u8'` */
    systemCode: string
    /** `'用友 U8'` */
    systemName: string
    /** `'用友 ERP（生产）'` */
    instanceName: string
    /** ★ **空数组 = 该系统没有「模块」这一层**（部分业务系统如此）⇒ 叶子见 `views` */
    modules: readonly ReflectModuleNode[]
    /**
     * ★ **无模块层**的系统：叶子直接挂这里（`modules` 为空数组时才有）。
     *
     * ⚠️ 补于 2026-10-15：`ConnectorDescriptor.modules` 允许为空、`ViewDescriptor.moduleId` 可空，
     * 但本 DTO 原先只有 `modules` ⇒ **无模块系统的叶子无处安放**（飞书 / 钉钉 / 企业微信都属此类），
     * 树会把它们的表单整片丢掉。故补这个可选字段。
     * **两条互斥**：`modules` 与 `views` 恰有一个非空（有模块层 ⇒ `views` 缺席）。
     */
    views?: readonly ReflectViewNode[]
}

/** 树的二级：系统模块。★ 纯分组 —— 模块**不落授权**（§6.2），其下动作按 `operation` 判。 */
export interface ReflectModuleNode {
    /** = `ConnectorModule.moduleId` */
    moduleId: string
    /** `'总账'` */
    name: string
    views: readonly ReflectViewNode[]
}

/** 树的叶子：一张表单（右侧点开的就是它）。 */
export interface ReflectViewNode {
    /** = `ViewDescriptor.viewId`（如 `'openapi:yonyou-gl-1/vouchers'`） */
    viewId: string
    /** `'凭证管理'` —— ★ 右侧标题取它（不是 id、也不是英文 tag） */
    title: string
    /** `ResolvedView` 形态（本轮只有 `'form'`） */
    kind: 'form'
    /**
     * ★ 该用户在这份表单上可用的能力闸门 = **右侧按钮的可见性**。
     *
     * ⚠️ 含 `list` 是**出现条件**（见文件头可见性规则），不只是内容。
     * ⚠️ 与 `assets` 必须**同一次求值、同一 `revision`**（文件头硬约束 2）。
     */
    capabilities: readonly CapabilityKind[]
}
