/**
 * dasep-core —— 宿主核心实现层（真实运行时，相对 dasep-common 的契约层）。
 * 只做再导出，具体实现在各子模块；本层可引入运行时依赖（如 `ws`）。
 */
export { WsClient, createWsLifecycle } from './ws/WebSocketLifecycle.ts'
export type { WsClientOptions } from './ws/WebSocketLifecycle.ts'
