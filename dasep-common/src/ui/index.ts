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
export * from '../permission-approval/index.ts'
export * from '../types/dsh-tools.types.ts'
export * from '../types/dsh-rpc.types.ts'
// 资料库领域契约（纯类型，浏览器安全）与时间展示工具（纯函数，浏览器安全）
export * from '../knowledge/index.ts'
export * from '../utils/format-time.ts'
// IM 通道共用契约（纯类型 + 常量，浏览器安全）：助理页与后端 RPC 同源。
export * from '../im/index.ts'
// 插件安装 spec 归一化（纯函数，浏览器安全）：市场「插件」tab 安装框命令文本 → DSH spec。
export * from '../plugins/index.ts'
// 「用户已配置的 LLM」投影（纯函数 + 纯类型，浏览器安全）：数字员工向导模型下拉
// 经 '@dasep-ai/common' 取用 —— 漏了这里，浏览器端会报
// "does not provide an export named 'buildConfiguredLlmOptions'"（main 入口有、browser 子集没有）。
export * from '../digital-employee/configuredLlm.ts'
