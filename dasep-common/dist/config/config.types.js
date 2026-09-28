/**
 * 配置体系契约层（CONFIG.zh.md）
 *
 * 定位：只定义接口与纯函数（合并 / 校验），**不做任何文件 IO**。
 * 原因：本包定位是「零 runtime 依赖的契约层」，且文件 IO 归 dasep-storage 实现。
 *
 * 权威口径见 docs/dev/CONFIG.zh.md：
 *   - 本机全局配置 → ~/.dasep/config/app.json（系统只读，用户可自行手改文件）
 *   - 插件私有配置覆盖 → ~/.dasep/config/plugins/{pluginId}.json（稀疏，可写）
 *   - A 类云端策略   → 不落地任何本地文件（不在本契约范围内）
 *
 * 部署形态：dasep **只安装在用户自己的电脑上**，单机单用户。
 * 因此不存在「设备」这一层概念，也没有设备间配置同步；所有本地文件都是「本机」的。
 */
export {};
//# sourceMappingURL=config.types.js.map