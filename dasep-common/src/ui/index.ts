export * from './message.ts'
export * from './bundle.types.ts'
export * from './bundle-registry.ts'
// 工作空间宿主单例（registerWorkspaceHost/getWorkspaceHost + 类型）：壳与模块前端分别打包
// 时，dasep-component 可能是独立实例；把 host 单例放本浏览器子集（dist/ui 经壳 vite alias
// 收敛为单一 URL），壳注册 / 模块读取都落到同一模块实例，实现跨壳/模块共享。
export * from './workspace-host.ts'
// 工作目录四级链纯解析（host 前端 useChatSession 等使用；纯字符串拼接、无 node 依赖，
// 纳入浏览器子集，供壳经 '@dasep-ai/common' 取用）。
export * from '../workspace/resolve.ts'
// 浏览器端日志体系（契约 + 纯函数 + ILogger 实现）：module-loader / log 服务等库代码
// 统一取用。全部浏览器安全（无 node 内置依赖），与 main 入口的 log 部分（src/log/index.ts）
// 对齐，让壳与模块前端在浏览器里共享同一份日志 API 与进程级默认 logger 单例。
export * from '../log/index.ts'

// ────────────────────────────────────────────────────────────────────────────
// 浏览器安全全集入口（dist/ui 被 dasep-desktop vite alias 为裸名 'dasep-common'，
// 壳与模块前端经根包名取用下面这些子域的运行时值与类型；全部无 node 内置依赖，
// 与 main 入口（src/index.ts）的同一批导出同源同实现）。
// 注意：main 入口里 node 侧内容（paths/http/crypto 等）**刻意不**在这里再导出，
// 以免把 node 内置模块拉进浏览器 bundle。
// ────────────────────────────────────────────────────────────────────────────
export * from '../chat/index.ts'
export * from '../rpc/index.ts'
export * from '../schema/index.ts'
// 权限/审批契约：逐个导出浏览器安全子模块，**不要**直接 export permission-approval/index.ts。
// 那个 index 连带导出 business-approval-config.ts（读 ~/.dasep/config/business-approval.json，
// import node:fs / node:path / ../paths/config.ts → node:os）。生产 build 会被 tree-shake 摇掉，
// 但 dev 模式逐模块预加载会真实求值它 → "__vite-browser-external:node:os" 报错。
// node 端经 main 入口 / './permission-approval' 仍可拿到 business-approval-config 全量。
export * from '../permission-approval/authorization.types.ts'
export * from '../permission-approval/permission-scope.types.ts'
export * from '../permission-approval/asset-catalog.types.ts'
export * from '../permission-approval/approval-policy.types.ts'
export * from '../permission-approval/approval-task.types.ts'
export * from '../permission-approval/approval-policy.dto.ts'
export * from '../permission-approval/reflect-tree.dto.ts'
export * from '../permission-approval/asset-eval.ts'
export * from '../permission-approval/approval-eval.ts'
export * from '../permission-approval/execution-eval.ts'
export * from '../permission-approval/approval-task-builder.ts'
export * from '../permission-approval/effect-runner.ts'
export * from '../permission-approval/self-confirm.ts'
export * from '../permission-approval/business-tools.ts'
export * from '../permission-approval/module-approval.types.ts'
// ⚠️ business-approval-config.ts 刻意不导出（node-only，见上）。
export * from '../types/dsh-tools.types.ts'
export * from '../types/dsh-rpc.types.ts'
// 资料库领域契约（纯类型，浏览器安全）与时间展示工具（纯函数，浏览器安全）
export * from '../knowledge/index.ts'
export * from '../utils/format-time.ts'
// 轮次 token 汇总（纯函数，浏览器安全）：主程序「第 N 轮问答」面板（ChainLog）要它。
// ⚠️ 漏了这一行会让壳 vite 构建直接失败（rollup: not exported by dist/ui/index.js），
// 因为 dasep-component 从裸名 '@dasep-ai/common' 取这句话。
export * from '../utils/turn-token-summary.ts'
// 文本归一化与近似比较（纯函数，零依赖，浏览器安全）：数字员工意图分类（模块 domain/intent.ts
// 的 isAcknowledgement / classifyIntent）从裸名 '@dasep-ai/common' 取 normalizeForMatch /
// bigramSimilarity。⚠️ 漏了这行 = dev 下模块加载报
// 「dist/ui/index.js does not provide an export named 'normalizeForMatch'」、生产被 vendor-shim
// tree-shake 同样缺件（keepExportsAtRuntime.ts 已同步保全）。
export * from '../utils/text-normalize.ts'
// IM 通道共用契约（纯类型 + 常量，浏览器安全）：助理页与后端 RPC 同源。
export * from '../im/index.ts'
// 插件安装 spec 归一化（纯函数，浏览器安全）：市场「插件」tab 安装框命令文本 → DSH spec。
export * from '../plugins/index.ts'
// 统一长会话分层模型（P0-1 骨架，纯类型 + 纯函数，浏览器安全）：主程序「设置-通用 · 长会话」
// 与数字员工 settings 共用同一形状的配置类型 / 默认值 / 逐字段清洗。壳与模块前端经裸名
// 'dasep-common'（vite alias → dist/ui）取用；node 端经 main 入口 / './long-conversation' 取用。
export * from '../long-conversation/index.ts'
// 「显式关闭技能」命令表（纯常量 + 纯函数，无进程内状态，浏览器安全）：
// 聊天输入框要用它拦截 `/关闭技能`，不把这条命令发给模型。⚠️ 只导这个无状态文件，
// **不要**把 `types/skill-ref-store.ts` 拉进 UI 入口 —— 那份 Map 是宿主进程的真源，
// 进浏览器包只会多一份永远为空的副本，还容易让人误以为两边共享。
export * from '../types/skill-cancel.ts'
// ⚠️ 「用户已配置的 LLM」投影（原 digital-employee/configuredLlm）**不在这里**：
// 那是数字员工向导专用的纯函数，2026-10-29 随整个员工领域层收回模块内
// （`dasep-modules/dasep-employee/backend/src/domain/configuredLlm.ts`）。
// 本包只放**所有模块都要用**的公共契约 —— 可选模块的代码不进公共包。
