import type { ILogger, ILogSink } from 'dasep-common'
import { writeCrash } from 'dasep-common'

/**
 * host —— 全局错误处理（log.zh.md §7「系统统一拦截」）。
 *
 * 桌面版启动时由 `startDasep` 在日志装配后挂载：所有**逃逸到顶层**的未捕获异常 /
 * rejection 都汇到这里，是「每个 throw 都留痕」的最终兜底点（业务层 catch 就地写、
 * 故意 throw 由抛出方写，逃逸的由这里统一写）。分级策略见 log.zh.md §7。
 *
 * 注意：`uncaughtException` 之后进程状态不可靠，本实现默认记完日志后 `exit(1)`；
 * 桌面壳可在 `onFatal` 回调里先弹窗 / 输出，再决定是否自行接管恢复。
 */

/** 致命错误统一处理：崩溃通道 + app error 日志 + 通知桌面壳 + 退出。纯函数，可单测。 */
export function handleFatalError(
    sink: ILogSink,
    logger: ILogger | undefined,
    error: unknown,
    opts: { onFatal?: (error: unknown) => void; exit?: (code?: number) => void } = {},
): void {
    // 1) 崩溃通道：同步写 crash.log（绕过等级过滤），scope=sys（log.zh.md §7）
    writeCrash(sink, error, 'sys')

    // 2) app 日志：宿主 scope 记 error，标明 sys 归属（message 不带 [host] 前缀）
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    logger?.error(`[sys] 未捕获致命错误：${detail}`)

    // 3) 通知桌面壳（弹窗 / 输出）；壳处理自身抛错不阻断后续退出
    try {
        opts.onFatal?.(error)
    } catch {
        // 壳处理失败不应阻断崩溃收尾
    }

    // 4) 默认退出（uncaughtException 后状态不可靠）；壳可在 onFatal 内自行接管恢复
    const exit = opts.exit ?? process.exit
    exit(1)
}

/** `installGlobalErrorHandler` 的入参。 */
export interface GlobalErrorHandlerOptions {
    /** 日志 sink（来自 `setupHostLogging`），崩溃通道写它。 */
    sink: ILogSink
    /** 宿主根 logger（scope `dasep-host`），app error 日志写它。 */
    logger?: ILogger
    /** 致命错误回调（桌面壳弹窗 / 输出）。返回后默认仍会 `exit(1)`。 */
    onFatal?: (error: unknown) => void
    /** 测试注入：退出函数，默认 `process.exit`。 */
    exit?: (code?: number) => void
}

/** 已安装的全局错误处理器句柄（dispose 移除监听）。 */
export interface GlobalErrorHandler {
    dispose(): void
}

/**
 * 挂载 `uncaughtException` / `unhandledRejection` 到崩溃收尾（log.zh.md §7）。
 * 返回句柄供宿主在关闭时 dispose；重复调用会叠加监听，宿主应只装一次。
 */
export function installGlobalErrorHandler(opts: GlobalErrorHandlerOptions): GlobalErrorHandler {
    const onUncaught = (error: unknown) => handleFatalError(opts.sink, opts.logger, error, opts)
    const onRejection = (reason: unknown) => handleFatalError(opts.sink, opts.logger, reason, opts)
    process.on('uncaughtException', onUncaught)
    process.on('unhandledRejection', onRejection)
    return {
        dispose() {
            process.off('uncaughtException', onUncaught)
            process.off('unhandledRejection', onRejection)
        },
    }
}
