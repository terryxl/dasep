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
export { NodeServiceProcess, IPC_HANDSHAKE_PREFIX } from './process/node-service-process.ts'
export type { NodeServiceProcessOptions } from './process/node-service-process.ts'
export { WorkerPool } from './process/worker-pool.ts'
export type { WorkerPoolOptions } from './process/worker-pool.ts'
export { detectArchiveTools } from './archive/tools.ts'
export { compressDir, decompressArchive, archiveFileName } from './archive/compress.ts'
export { uploadDayLogsToSaaS } from './logs/upload.ts'
export { refreshMerchantGlobalConfig, getMerchantGlobalConfig, getMerchantConfigUpdatedAt } from './config/merchant-config.ts'
export { resolveSaasBaseUrl } from './config/saas-base.ts'
export {
    resolveDeploymentMode,
    isSaasDeployment,
    DEPLOYMENT_MODE_ENV,
    DEFAULT_DEPLOYMENT_MODE,
} from './config/deployment-mode.ts'
export type { DeploymentMode } from './config/deployment-mode.ts'
export { createDasepToolsController } from './tools/dasep-tools-controller.ts'
export type { DasepToolsController, DasepToolsControllerOptions } from './tools/dasep-tools-controller.ts'
export { resolveInside, readTextFile, writeTextFile, statOf } from './fs/text-file.ts'
export { registerModuleChannel } from './rpc/module-channel.ts'
export type { ModuleRpcContext, ModuleRpcMethods, ModuleRpcHandler, ModuleRpcWebServer, ModuleRpcConnection, DasepSessionPurgePort, DasepSessionPurgeRequest, DasepSessionPurgeResult } from './rpc/module-channel.ts'
export * from './approval/index.ts'
export type { RefreshMerchantConfigOptions, RefreshMerchantConfigResult } from './config/merchant-config.ts'
export type { UploadDayLogsOptions, UploadDayLogsResult, ArchiveToolInfo, ArchiveToolKind, CompressOptions, CompressResult, DecompressOptions, DecompressResult, MerchantGlobalConfig } from '@dasep-ai/common'
