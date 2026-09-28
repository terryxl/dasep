/**
 * DSH（DeepSeek harness）宿主服务的**结构化最小声明**。
 *
 * dasep 插件被挂进 DSH 的同一个 cordis Context 后，才能拿到这两个服务。
 * 这里只声明 dasep 真正用到的那几个方法，不引入 DSH 的类型包——
 * 类型形状按 DSH 源码对齐：
 *  - `ctx.settings`    → packages/settings/settings/src/index.ts
 *  - `ctx.credentials` → packages/credentials/credentials/src/index.ts
 *
 * 全部成员可选：本地单机模式下这两个服务根本不存在，调用方必须先判空。
 */
export {};
//# sourceMappingURL=dsh-host.types.js.map