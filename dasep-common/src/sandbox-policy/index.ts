/**
 * 沙箱策略（本机执行纪律 · 三档能力边界）：契约 + 矩阵加载 + 纯判定引擎。
 *
 * - 契约：`permission-matrix.types.ts`
 * - 加载：`permission-matrix.ts`（`~/.dasep/config/permission-matrix.json`，mtime 缓存 + 降级兜底）
 * - 判定：`permission-decision.ts`（纯函数：工具分组 / 命令分类 / 保护路径 → meet 合并 → 文案）
 *
 * ## ★ 目录名（2026-10-15，从 `permission/` 改名而来）
 *
 * 它回答的是「**这台机器上的 agent 能做什么**」—— **工具分组 / 命令分类 / 保护路径**三层，
 * 由**沙箱档位**（只读 / 工作区写 / 完全访问）驱动，真源是**本地平台策略文件**
 * `config/permission-matrix.json`（**绝不下发** —— 云端不管 agent 能不能跑 shell）。
 *
 * ⚠️ 与 `../permission-approval/`（**云端 RBAC**：这个员工能用哪些资产、哪些动作要人批）
 * **不是一回事**：两者只在 `tools/pre-execute` 的「五源 meet」**交汇**（任一不过即拦），
 * **交汇 ≠ 同源**；词表也不同 —— 这里是 `allow` / `ask` / `deny` / `hide` / `sandbox`，
 * 那里是 `pass` / `approve` / `redact` / `limit` / `block`。
 *
 * ★ 符号名与文件名**沿用 `Permission*` 不动**（`PermissionMatrix` / `loadPermissionMatrix` /
 * `permission-matrix.ts`）—— 它们是跨包 API（`dasep-skill-guard` 消费），改名是另一轮的事。
 *
 * 口径文档：`docs/dasep/permission-model.zh.md`；配置真源：`config/permission-matrix.json`。
 */

export * from './permission-matrix.types.ts'
export * from './permission-matrix.ts'
export * from './permission-decision.ts'
