/**
 * 路径导出（dasep-common / paths）
 *
 * 根目录状态集中在 root.ts，各子目录 getter 按消费模块分文件。
 * 宿主与 storage 统一从包根 `dasep-common` 导入，无需关心内部结构。
 */
export * from './root.ts';
export * from './config.ts';
export * from './db.ts';
export * from './cache.ts';
export * from './temp.ts';
export * from './log.ts';
//# sourceMappingURL=index.d.ts.map