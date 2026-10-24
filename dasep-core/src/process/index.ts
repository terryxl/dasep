/** 进程守卫（dasep-core / process）——子进程拉起 + 保活 + 优雅停止。 */
export { ProcessGuard } from './ProcessGuard.ts'
export type {
    ProcessGuardOptions,
    ProcessGuardRestartOptions,
    ProcessGuardExitInfo,
} from './ProcessGuard.ts'
export { NodeServiceProcess, IPC_HANDSHAKE_PREFIX } from './node-service-process.ts'
export type { NodeServiceProcessOptions } from './node-service-process.ts'
export { WorkerPool } from './worker-pool.ts'
export type { WorkerPoolOptions } from './worker-pool.ts'
