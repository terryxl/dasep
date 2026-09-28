/**
 * FileLogger — ILogger 的默认实现
 *
 * 定位：薄委托层。自身**不做任何 IO、不做等级判定**，
 * 只把调用转成 ILogEntry 交给注入的 ILogSink（通常是 FileLogStore）。
 *
 * 为什么放 dasep-common：本类只做参数整理与委托，是纯逻辑；
 * 真正的落盘在 dasep-storage 的 FileLogStore。这样插件拿到 ILogger 时
 * 依赖的仍只是契约层（LOG.zh.md §3 分层原则）。
 *
 * 用法（宿主组装，插件只消费）：
 *   const store = createFileLogStore()
 *   const logger = createLogger(store, 'dasep')
 *   logger.child('dasep-audit').info('已授权', { resourceId })
 */

import type { ILogConfig, ILogger, ILogSink, LogLevel } from './log.types.ts'
import { formatLine, isBypass, shouldWrite } from './log-level.ts'

export interface ILoggerOptions {
    /** 时间来源，默认 Date.now */
    clock?: () => number
}

export class FileLogger implements ILogger {
    readonly scope: string
    private readonly sink: ILogSink
    private readonly clock: () => number

    constructor(sink: ILogSink, scope: string, opts: ILoggerOptions = {}) {
        this.sink = sink
        this.scope = scope ?? "dasep"
        this.clock = opts.clock ?? Date.now
    }

    trace(message: string, fields?: Record<string, unknown>): void {
        this.write('trace', message, fields)
    }
    debug(message: string, fields?: Record<string, unknown>): void {
        this.write('debug', message, fields)
    }
    info(message: string, fields?: Record<string, unknown>): void {
        this.write('info', message, fields)
    }
    warn(message: string, fields?: Record<string, unknown>): void {
        this.write('warn', message, fields)
    }
    error(message: string, fields?: Record<string, unknown>): void {
        this.write('error', message, fields)
    }

    /** 派生子 logger。空 scope 返回自身，避免产生 `dasep.` 这种空段 */
    child(scope: string): ILogger {
        if (!scope) return this
        return new FileLogger(this.sink, `${this.scope}.${scope}`, { clock: this.clock })
    }

    private write(level: LogLevel, message: string, fields?: Record<string, unknown>): void {
        this.sink.write({
            ts: this.clock(),
            level,
            scope: this.scope,
            source: 'app',
            message,
            ...(fields && Object.keys(fields).length > 0 ? { fields } : {}),
        })
    }
}

/** 便捷工厂：给宿主组装用 */
export function createLogger(sink: ILogSink, scope: string, opts: ILoggerOptions = {}): ILogger {
    return new FileLogger(sink, scope, opts)
}

/**
 * 崩溃通道便捷方法：绕过等级过滤同步落盘。
 * 供宿主在 uncaughtException / unhandledRejection 里调用（LOG.zh.md §7）。
 */
export function writeCrash(sink: ILogSink, error: unknown, scope = 'sys'): void {
    const message = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error)
    sink.writeSync({
        ts: Date.now(),
        level: 'error',
        scope,
        source: 'sys',
        message,
    })
}

/** 预览一行日志（不落盘），供设置页"日志预览"与测试断言用 */
export function previewLine(
    config: ILogConfig,
    entry: { level: LogLevel; scope: string; message: string; ts?: number; fields?: Record<string, unknown> },
    pid?: number,
): string | null {
    const full = {
        ts: entry.ts ?? Date.now(),
        level: entry.level,
        scope: entry.scope,
        source: 'app' as const,
        message: entry.message,
        ...(entry.fields ? { fields: entry.fields } : {}),
    }
    if (!config.enabled) return null
    if (!isBypass(full) && !shouldWrite(config, full)) return null
    return formatLine(full, pid)
}
