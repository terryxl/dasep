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
import type { ILogConfig, ILogger, ILogSink, LogLevel } from './log.types.ts';
export interface ILoggerOptions {
    /** 时间来源，默认 Date.now */
    clock?: () => number;
}
export declare class FileLogger implements ILogger {
    readonly scope: string;
    private readonly sink;
    private readonly clock;
    constructor(sink: ILogSink, scope: string, opts?: ILoggerOptions);
    trace(message: string, fields?: Record<string, unknown>): void;
    debug(message: string, fields?: Record<string, unknown>): void;
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
    error(message: string, fields?: Record<string, unknown>): void;
    /** 派生子 logger。空 scope 返回自身，避免产生 `dasep.` 这种空段 */
    child(scope: string): ILogger;
    private write;
}
/** 便捷工厂：给宿主组装用 */
export declare function createLogger(sink: ILogSink, scope: string, opts?: ILoggerOptions): ILogger;
/**
 * 崩溃通道便捷方法：绕过等级过滤同步落盘。
 * 供宿主在 uncaughtException / unhandledRejection 里调用（LOG.zh.md §7）。
 */
export declare function writeCrash(sink: ILogSink, error: unknown, scope?: string): void;
/** 预览一行日志（不落盘），供设置页"日志预览"与测试断言用 */
export declare function previewLine(config: ILogConfig, entry: {
    level: LogLevel;
    scope: string;
    message: string;
    ts?: number;
    fields?: Record<string, unknown>;
}, pid?: number): string | null;
//# sourceMappingURL=logger.d.ts.map