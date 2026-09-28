/**
 * 日志等级判定与行格式化（纯函数，无 IO）
 *
 * 行格式契约（LOG.zh.md §4）：
 *   - 编码 UTF-8 无 BOM、换行恒为 \n
 *   - 时间戳用**本机本地时间** YYYY-MM-DD HH:mm:ss.SSS，24 小时制
 *   - 首行带头；message 内换行（堆栈）原样透传
 *   - 行尾可选 [pid=N]（多进程/子进程归因）
 */
import { type ILogConfig, type ILogEntry, type LogLevel } from './log.types.ts';
/** 解析等级字符串，非法值回落 info（配置被手改时不至于让日志全丢） */
export declare function parseLogLevel(raw: unknown, fallback?: LogLevel): LogLevel;
/**
 * 从 `config/app.json` 的 `logging` 节点构造**完整**的 ILogConfig。
 *
 * 全部字段容错：任何一项缺失或非法都只回落该项，不影响其余。
 * 输出永远满足 ILogConfig 的必填契约，storage 可以无脑取用。
 */
export declare function normalizeLogConfig(raw: unknown): ILogConfig;
/**
 * 解析某 scope 生效的阈值。
 *
 * 匹配顺序（**从最具体到最宽泛**，先命中先返回）：
 *   1. 全等：`dasep-audit.worker`
 *   2. 逐级截前缀：`dasep-audit`（覆盖 `dasep-audit.worker` / `dasep-audit.db.query`）
 *   3. 末段兜底：`dasep-audit`（覆盖宿主误加 `dasep.` 根前缀形成的 `dasep.dasep-audit`）
 *
 * 为什么不能只做全等：插件 scope 由 `logger.child()` 逐段拼接而成，
 * 而 `app.json` 里手写的是插件 id（LOG.zh.md §58：`overrides` 的键写 `dasep-audit`）。
 * 只全等的话，文档给的配置永远匹配不上实际 scope，配置形同虚设。
 */
export declare function resolveThreshold(config: ILogConfig, scope: string): LogLevel;
/**
 * 该条目是否需要落盘。
 * **总开关 `enabled` 优先级最高**：关掉后连 error 也不落。
 * bypass 只绕过「等级阈值」，不绕过「总开关」——用户显式关日志就该真关掉。
 */
export declare function shouldWrite(config: ILogConfig, entry: ILogEntry): boolean;
/**
 * 该条目是否走 bypass 通道：error 及以上无视**等级阈值**强制落盘（LOG.zh.md §5.1）。
 * 注意作用域——它不豁免 `enabled` 总开关。
 */
export declare function isBypass(entry: ILogEntry): boolean;
/** 取本机本地日期 `YYYY-MM-DD` */
export declare function localDate(ts: number): string;
/** 取本机本地时间 `YYYY-MM-DD HH:mm:ss.SSS`（24 小时制） */
export declare function localTimestamp(ts: number): string;
/**
 * 格式化单条日志为一行（不含换行符）。
 * message 内的换行原样透传——堆栈本来就是多行的，转义反而更难读。
 */
export declare function formatLine(entry: ILogEntry, pid?: number): string;
//# sourceMappingURL=log-level.d.ts.map