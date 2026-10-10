/**
 * 声明式资源视图 —— 契约层（纯类型 + 后续的纯函数，零 DOM、零 IO）。
 *
 * 三层：
 *  - `resource.types.ts`：数据契约 `ResourceSpec`（OpenAPI / MCP 机械编译而来）
 *  - `view.types.ts`    ：视图配置 `ViewConfig`（人工维护的「附加数据」）
 *  - `resolved.types.ts`：合并结果 `ResolvedView`（渲染器的唯一输入）
 *
 * 口径见 `docs/dasep/schema-form.zh.md`。
 */
export * from './resource.types.ts'
export * from './view.types.ts'
export * from './resolved.types.ts'
