/**
 * dasep-common —— 基础工具、常量、抽象接口类型（契约层）。
 * 定位：尽量零 runtime 依赖。不引入 sqlite/缓存实现，不实例化存储对象。
 * 存储的具体实现位于独立顶层包 `dasep-storage`。
 *
 * 本文件**只做再导出**：所有内部声明都放在各自的子模块里，
 * 根 index.ts 不承载具体实现代码。
 */
// ---------- 核心契约：类型 + 常量 + 路径 + 工具 + 客户端 ----------
export * from "./types/index.js";
export * from "./constants/index.js";
export * from "./paths/index.js";
export * from "./utils/index.js";
export * from "./http/index.js";
// ---------- 配置体系：契约 + 纯函数（口径见 docs/dev/CONFIG.zh.md）----------
export * from "./config/index.js";
// ---------- 日志体系：契约 + 纯函数 + ILogger 实现（口径见 docs/dev/LOG.zh.md）----------
export * from "./log/index.js";
//# sourceMappingURL=index.js.map