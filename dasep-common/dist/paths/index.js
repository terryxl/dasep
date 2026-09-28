/**
 * 路径导出（dasep-common / paths）
 *
 * 根目录状态集中在 root.ts，各子目录 getter 按消费模块分文件。
 * 宿主与 storage 统一从包根 `dasep-common` 导入，无需关心内部结构。
 */
export * from "./root.js";
export * from "./config.js";
export * from "./db.js";
export * from "./cache.js";
export * from "./temp.js";
export * from "./log.js";
//# sourceMappingURL=index.js.map