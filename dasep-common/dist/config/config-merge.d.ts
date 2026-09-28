/**
 * 配置合并与校验（纯函数，无 IO）
 *
 * 口径见 docs/dev/CONFIG.zh.md §4 生效优先级、§5 稀疏存储约定。
 */
import type { ConfigValue, IConfigMergeResult, IPluginConfigSchema } from './config.types.ts';
/**
 * 把 schema 默认值与稀疏覆盖合并成生效配置。
 *
 * 关键约定（CONFIG.zh.md §5）：
 *   - 只写差异：未出现在覆盖里的 key 一律取 schema 默认值
 *   - 删除即回落：覆盖里没有该 key = 用默认值，无「置空」语义
 *   - 未知 key / 类型不符：剔除该项 + 记入 rejected，**不静默接受、不自动转型**
 */
export declare function mergePluginConfig<T extends Record<string, ConfigValue>>(schema: IPluginConfigSchema, override: Record<string, ConfigValue> | null | undefined): IConfigMergeResult<T>;
/**
 * 校验待写入的覆盖补丁（写入路径用，比读取路径严格）。
 * 非法项直接抛错——写入时静默丢数据比报错更糟。
 * @returns 规范化后的补丁；值为 undefined 的 key 会被剔除（由调用方转成删除）
 */
export declare function validatePatch(schema: IPluginConfigSchema, patch: Record<string, ConfigValue | undefined>): Record<string, ConfigValue>;
//# sourceMappingURL=config-merge.d.ts.map