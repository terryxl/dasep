/**
 * 全域数映（reflect）· 业务的表单 mock 件 —— 类型。
 *
 * ★★ **本文件只描述「将来云端 / 取数桥会给的东西」**（2026-10-15 收紧，用户拍板）：
 * mock 里**只有数据**，类型一律按 `dasep-common` 的契约走 —— 接云端时只换数据来源，不动类型。
 *
 * 一个「业务」（= 一张表单）对应一份本结构，它是**声明式视图三件套的输入打包**：
 *
 *   mock OpenAPI 文档 ─derive→ ResourceSpec ─┐
 *                                             ├─compose→ ResolvedView ─build*View→ PageModel → 渲染
 *   展示布局 layout ────────────────────────┤
 *   授权（目录 + assets）───────────────────┘
 *
 * 两块刻意分开：
 *  - `openapi`  「数据本来长什么样」（上游接口契约的**原料**，将来由连接器提供）
 *  - `layout`   「想怎么摆」（**本地意图**，见下）
 *
 * ## 两条「不在本结构里」的铁律
 *
 * 1. **权限不在这里**：操作闸门（`capabilities`）与字段策略（`readOnly` / `hidden` / `mask`）
 *    一律来自**授权求值** —— 目录在 `data/permission-catalog.ts#VIEWS`，当前用户授权在同文件
 *    `#ASSETS`，由 `dasep-common` 的 `viewAccess()` 求值后交给 `fixtureToViewConfig()`。
 *    原先写在这儿的 `permissions` 块已删除 —— 它是**第二条真源**，必与云端下发的授权漂移。
 * 2. **归属信息不在这里**：`system` / `module` / `title` 四个字段已删除（2026-10-15）——
 *    它们与目录（`ConnectorDescriptor.instanceName` / `ConnectorModule.name` / `ViewDescriptor.title`）
 *    是同一件事的第二份写法，**且已经漂移过**（fixture 写「用友 ERP」、目录写「用友 ERP（生产）」）。
 *    归属一律从 `ReflectTreeDto` 取（见 `data/reflect.ts#locateView()`）。
 *
 * 本文件只放类型与纯数据，**不引 React、不取数**；真实取数在 P1 的宿主取数桥（`host/dasep-views.ts`）。
 */

import type { OpenApiDocument, ViewConfig } from 'dasep-common/schema'

/**
 * 展示布局 —— 「想怎么摆」的部分，**本地展示意图**（`docs/dasep/unified-permission-rbac.zh.md` §6.9.3：
 * 不下发、不进授权模型，接云端后依然留在本地）。
 *
 * ★ **类型就是 `ViewConfig` 挖掉三个「求值产物」字段**（`resourceId` / `capabilities` / `fieldAccess`）——
 * 不再自造一套平行结构（原先的 `RfFormLayout` 已删）：平行结构必然与 `ViewConfig` 漂移。
 * 合并动作见 `data/reflect-forms/index.ts#fixtureToViewConfig()`：布局打底、授权覆盖。
 */
export type RfFormLayout = Omit<ViewConfig, 'resourceId' | 'capabilities' | 'fieldAccess'>

/** 一个业务的完整 mock 件。 */
export interface RfFormFixture {
    /**
     * 编译 `ResourceSpec` 时的 `serverId`（= 旧 `data/reflect.ts` 的业务 id）。
     *
     * 编译产物 `spec.id` 即页面用的 `viewId`（形如 `openapi:yonyou-gl-1_vouchers`）。
     * ⚠️ 本字段**只在 mock 装配期**用（把 openapi 编译成 `ResourceSpec`）；
     * 页面侧一律用 `ViewDescriptor.viewId`，不认识它。
     */
    businessId: string
    /** mock OpenAPI 3.0 文档（已解析好的 JS 对象，非字符串 / 非 URL） */
    openapi: OpenApiDocument
    /** 展示布局（本地意图） */
    layout: RfFormLayout
    /** 内存假数据行（P1 由取数桥替换） */
    rows: readonly Readonly<Record<string, unknown>>[]
}
