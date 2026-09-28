/**
 * 日志契约层（LOG.zh.md）
 *
 * 定位：类型 + 纯函数，**不做任何文件 IO**（IO 在 dasep-storage 的 FileLogStore）。
 *
 * 分层（LOG.zh.md §3）：
 *   - 插件：只用注入的 ILogger，禁止自己 new 文件句柄、禁止直连 storage
 *   - 宿主：组装 + 拦截（uncaughtException / console / DSH 输出）
 *   - storage：只负责落盘，不管日志从哪来
 */
/** 等级序：trace < debug < info < warn < error（LOG.zh.md §5.1） */
export declare const LOG_LEVELS: readonly ["trace", "debug", "info", "warn", "error"];
export type LogLevel = (typeof LOG_LEVELS)[number];
/**
 * 日志来源（LOG.zh.md §2）
 * - app：插件经 ILogger 手动写入
 * - sys：宿主统一拦截（未捕获异常 / rejection / console）
 * - dsh：DSH 内核输出（只读捕获）
 */
export type LogSource = 'app' | 'sys' | 'dsh';
/** 一条日志。source 决定归属，scope 决定覆盖粒度。 */
export interface ILogEntry {
    /** 写入时刻的毫秒时间戳（由 clock 决定，便于测试注入） */
    ts: number;
    level: LogLevel;
    /** 归属：插件为 `dasep.<pluginId>`，其余为 `sys` / `dsh` */
    scope: string;
    source: LogSource;
    message: string;
    /** 可选结构化字段，序列化后追加在行尾 */
    fields?: Record<string, unknown>;
}
/**
 * 日志配置（LOG.zh.md §5.2）
 *
 * 对应 `config/app.json` 的 `logging` 节点。字段**全部必填**：
 * 这是**归一化后**的形态，由 `normalizeLogConfig()` 产出，
 * 保证 storage 拿到的永远是完整配置（LOG_STORE_DEFAULTS 兜底不会出现半截值）。
 * 手工构造时请 `{ ...DEFAULT_LOG_CONFIG, level: 'debug' }`。
 */
export interface ILogConfig {
    /** 全局阈值 */
    level: LogLevel;
    /** 总开关。false 时连 error / 崩溃通道一起关（优先级高于 bypass） */
    enabled: boolean;
    /** 按 scope 覆盖，key 为完整 scope（`dasep-audit` / `dsh` / `sys`） */
    overrides?: Record<string, LogLevel>;
    /** 单个 `app.log` 上限（MB），超限轮转为 `app.1.log` */
    maxFileSizeMb: number;
    /** 每目录保留的历史段数，超出丢最旧 */
    maxSegments: number;
    /** 保留天数；0 表示不清理。由 janitor 水位任务消费 */
    retentionDays: number;
    /** 是否拦截 `console.*`（**宿主层消费**，storage 不读此字段） */
    captureConsole: boolean;
}
/** 落盘通道。bypass 条目（error+ 与崩溃）无视等级阈值强制落盘（LOG.zh.md §5.1） */
export interface ILogSink {
    /** 常规写：内部按等级过滤 */
    write(entry: ILogEntry): void;
    /** 崩溃写：绕过等级过滤，同步落盘（进程即将退出，异步写会丢栈） */
    writeSync(entry: ILogEntry): void;
    /** 刷缓冲 */
    flush(): Promise<void>;
    /** flush + 关句柄（LOG.zh.md §6.11 disposer） */
    dispose(): Promise<void>;
}
/** 插件与业务代码唯一拿到的写入接口 */
export interface ILogger {
    trace(message: string, fields?: Record<string, unknown>): void;
    debug(message: string, fields?: Record<string, unknown>): void;
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
    error(message: string, fields?: Record<string, unknown>): void;
    /** 派生带 scope 的子 logger（如 `dasep.child('dasep-audit')`） */
    child(scope: string): ILogger;
    /** 当前 scope */
    readonly scope: string;
}
/** 时钟注入点：跨天与轮转必须可测（LOG.zh.md §6.1） */
export type LogClock = () => number;
/** 1 MB（配置以 MB 为单位，内部换算成字节） */
export declare const MB: number;
/**
 * 存储层内部默认参数——**配置缺项时的兜底**，不是配置的上限。
 * `normalizeLogConfig()` 在读不到 / 字段非法时用这里的值填充，
 * 这样 `config/app.json` 可以只写用户真正改过的项。
 *
 * 与 `app.json` 的 `logging.maxFileSizeMb` / `maxSegments` / `retentionDays`
 * 是「默认值 vs 生效值」的关系，不是互斥的两套参数。
 */
export declare const LOG_STORE_DEFAULTS: {
    /** 单个 app.log 大小上限：超出后切 app.1.log（LOG.zh.md §4） */
    readonly maxFileSizeMb: 32;
    /** 每目录保留的历史段数，超出丢最旧 */
    readonly maxSegments: 5;
    /** 按天保留天数 */
    readonly retentionDays: 30;
    /** 有界内存兜底条数：磁盘已满时不该继续吃内存（LOG.zh.md §6.4） */
    readonly ringBufferSize: 1000;
    /** 崩溃文件保留条数上限（crash.log 不进按天目录） */
    readonly maxCrashEntries: 50;
    /** 目录创建权限（POSIX；Windows 走 ACL，见 LOG.zh.md §4） */
    readonly dirMode: 448;
};
/** 各配置项的合法区间：越界时钳到边界而不是拒绝启动 */
export declare const LOG_CONFIG_BOUNDS: {
    readonly maxFileSizeMb: {
        readonly min: 1;
        readonly max: 4096;
    };
    readonly maxSegments: {
        readonly min: 1;
        readonly max: 100;
    };
    readonly retentionDays: {
        readonly min: 0;
        readonly max: 3650;
    };
};
/** 崩溃日志文件名（单一文件，不进按天目录——排障要"最近一次"） */
export declare const CRASH_LOG_FILE = "crash.log";
/** 当日主日志文件名 */
export declare const MAIN_LOG_FILE = "app.log";
/** 历史轮转段文件名（app.1.log / app.2.log …） */
export declare const SEGMENT_LOG_FILE = "app.1.log";
/** 当天日期指针文件（替代符号链接，规避 Windows symlink 权限问题） */
export declare const CURRENT_POINTER_FILE = "current.txt";
/**
 * boot 早期兜底配置（LOG.zh.md §5.1 / CONFIG.zh.md §0.5）。
 *
 * `FileLogStore` 的创建早于 `configStore`，这一阶段只能读源码常量；
 * `configStore` 就绪后由宿主用 `config/app.json` 的 logging 节点覆盖。
 * 这个顺序是刻意的：日志配置不能挂靠任何插件，否则插件加载失败时日志也用不上。
 */
export declare const DEFAULT_LOG_CONFIG: ILogConfig;
//# sourceMappingURL=log.types.d.ts.map