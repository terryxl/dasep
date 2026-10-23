export * from './message.ts'
export * from './bundle.types.ts'
export * from './bundle-registry.ts'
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
