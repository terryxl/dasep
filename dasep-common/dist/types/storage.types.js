/**
 * dasep 存储抽象接口（契约层，只写类型，无实现）。
 *
 * 具体实现位于独立顶层包 `dasep-storage`；本包（dasep-common）只定义契约。
 * 插件/业务代码仅依赖这里的类型，运行时由宿主（desktop/cli）注入实现实例，
 * 插件禁止直接 import `dasep-storage` 或自己 new sqlite。
 */
export {};
//# sourceMappingURL=storage.types.js.map