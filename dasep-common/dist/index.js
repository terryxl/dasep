/**
 * dasep-common —— 基础工具、常量、抽象接口类型（契约层）。
 * 定位：尽量零 runtime 依赖。不引入 sqlite/缓存实现，不实例化存储对象。
 * 存储的具体实现位于独立顶层包 `dasep-storage`。
 */
// ---------- 本包核心契约：路径 + 常量 + 存储接口 ----------
export * from "./types/storage.types.js";
export * from "./constants/index.js";
export * from "./paths.js";
// ---------- 迁移自 plugins/dasep-common 的既有契约（保持导出兼容） ----------
export * from "./types/cordis-augment.js";
export * from "./types/dsh-host.types.js";
export * from "./types/connectors-types.js";
export * from "./types/model.types.js";
export * from "./http/dasep-client.js";
export * from "./utils/lifecycle.js";
//# sourceMappingURL=index.js.map