/**
 * 权限体系（三档能力边界）：契约 + 矩阵加载 + 纯判定引擎。
 *
 * - 契约：`permission-matrix.types.ts`
 * - 加载：`permission-matrix.ts`（`~/.dasep/config/permission-matrix.json`，mtime 缓存 + 降级兜底）
 * - 判定：`permission-decision.ts`（纯函数：工具分组 / 命令分类 / 保护路径 → meet 合并 → 文案）
 *
 * 口径文档：`docs/dasep/permission-model.zh.md`；配置真源：`config/permission-matrix.json`。
 */

export * from './permission-matrix.types.ts'
export * from './permission-matrix.ts'
export * from './permission-decision.ts'
