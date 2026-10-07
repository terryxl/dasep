/** 进程守卫（dasep-core / process）——子进程拉起 + 保活 + 优雅停止。 */
export { ProcessGuard } from './ProcessGuard.ts'
export type {
    ProcessGuardOptions,
    ProcessGuardRestartOptions,
    ProcessGuardExitInfo,
} from './ProcessGuard.ts'
