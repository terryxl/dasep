import type { ILoggerErrorEvent } from '../log/logger.ts'

/**
 * 运行时错误收口契约（分级上抛 UI + 全量上云上报）。
 *
 * 实现由 `dasep-core/error/ErrorReporter` 承担，宿主装配注入 `ctx.dasepErrorReporter`，
 * 并作为 `ILogger.onError`（hostLogger + 各插件 logger）的代理收口点。消费方（logger 层）
 * 只需 `handleError`；host 在联网时调 `flush()` 补发断网缓冲。
 */
export interface DasepErrorReporter {
    /**
     * 收口一条 error 级日志：上抛 UI（限频去重 + 脱敏）+ 上报云端（脱敏 + 断网缓冲）。
     * 不抛错、不阻塞（内部自愈）。
     */
    handleError(event: ILoggerErrorEvent): void
    /** 联网补发断网缓冲（幂等）。 */
    flush(): Promise<void>
}
