/**
 * 声明式资源视图 —— 契约层（纯类型 + 纯函数，零 DOM、零 IO、零依赖）。
 *
 * 三层：
 *  - `resource.types.ts`：数据契约 `ResourceSpec`（OpenAPI / MCP 机械编译而来）
 *  - `view.types.ts`    ：视图配置 `ViewConfig`（人工维护的「附加数据」）
 *  - `resolved.types.ts`：合并结果 `ResolvedView`（渲染器的唯一输入）
 *
 * 流水线（每步都是纯函数，可单独测）：
 *   OpenAPI 文档 ─ derive-openapi ─► ResourceSpec ─ compose ─► ResolvedView ─► 渲染器
 *                     ↑ inline-refs（$ref 消解 + allOf 展平）
 *                     ↑ widget-map（type/format → 控件 / 单元格渲染器的默认映射）
 *
 * 口径见 `docs/dasep/schema-form.zh.md`。
 */
export * from './resource.types.ts'
export * from './view.types.ts'
export * from './resolved.types.ts'
export * from './page-model.types.ts'

export * from './widget-map.ts'
export * from './openapi.types.ts'
export * from './inline-refs.ts'
export * from './derive-openapi.ts'
export * from './compose.ts'
export * from './page-model.ts'
