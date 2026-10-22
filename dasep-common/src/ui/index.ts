export * from './message.ts'
export * from './bundle.types.ts'
export * from './bundle-registry.ts'
// 浏览器端日志体系（契约 + 纯函数 + ILogger 实现）：module-loader / log 服务等库代码
// 统一取用。全部浏览器安全（无 node 内置依赖），与 main 入口的 log 部分（src/log/index.ts）
// 对齐，让壳与模块前端在浏览器里共享同一份日志 API 与进程级默认 logger 单例。
export * from '../log/index.ts'
