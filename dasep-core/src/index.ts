/**
 * dasep-core —— 宿主核心实现层（真实运行时，相对 dasep-common 的契约层）。
 * 只做再导出，具体实现在各子模块；本层可引入运行时依赖（如 `ws`）。
 */
export { WsClient, createWsLifecycle } from './ws/WebSocketLifecycle.ts'
export type { WsClientOptions } from './ws/WebSocketLifecycle.ts'
export { UIWsServer, DEFAULT_UI_WS_PORT } from './ws/UIWsServer.ts'
export type { UIWsServerOptions } from './ws/UIWsServer.ts'
export { UiMessageBus } from './ui/UiMessageBus.ts'
export type { UiTransport } from './ui/UiMessageBus.ts'
export { NetworkMonitor, createNetworkMonitor } from './network/NetworkMonitor.ts'
export type { NetworkMonitorOptions } from './network/NetworkMonitor.ts'
export { ErrorReporter, UI_DEDUP_MS } from './error/ErrorReporter.ts'
export type { ErrorReporterOptions } from './error/ErrorReporter.ts'
export { ProcessGuard } from './process/ProcessGuard.ts'
export type { ProcessGuardOptions, ProcessGuardRestartOptions, ProcessGuardExitInfo } from './process/ProcessGuard.ts'
