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
export const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error'];
/** 1 MB（配置以 MB 为单位，内部换算成字节） */
export const MB = 1024 * 1024;
/**
 * 存储层内部默认参数——**配置缺项时的兜底**，不是配置的上限。
 * `normalizeLogConfig()` 在读不到 / 字段非法时用这里的值填充，
 * 这样 `config/app.json` 可以只写用户真正改过的项。
 *
 * 与 `app.json` 的 `logging.maxFileSizeMb` / `maxSegments` / `retentionDays`
 * 是「默认值 vs 生效值」的关系，不是互斥的两套参数。
 */
export const LOG_STORE_DEFAULTS = {
    /** 单个 app.log 大小上限：超出后切 app.1.log（LOG.zh.md §4） */
    maxFileSizeMb: 32,
    /** 每目录保留的历史段数，超出丢最旧 */
    maxSegments: 5,
    /** 按天保留天数 */
    retentionDays: 30,
    /** 有界内存兜底条数：磁盘已满时不该继续吃内存（LOG.zh.md §6.4） */
    ringBufferSize: 1000,
    /** 崩溃文件保留条数上限（crash.log 不进按天目录） */
    maxCrashEntries: 50,
    /** 目录创建权限（POSIX；Windows 走 ACL，见 LOG.zh.md §4） */
    dirMode: 0o700,
};
/** 各配置项的合法区间：越界时钳到边界而不是拒绝启动 */
export const LOG_CONFIG_BOUNDS = {
    maxFileSizeMb: { min: 1, max: 4096 },
    maxSegments: { min: 1, max: 100 },
    retentionDays: { min: 0, max: 3650 },
};
/** 崩溃日志文件名（单一文件，不进按天目录——排障要"最近一次"） */
export const CRASH_LOG_FILE = 'crash.log';
/** 当日主日志文件名 */
export const MAIN_LOG_FILE = 'app.log';
/** 历史轮转段文件名（app.1.log / app.2.log …） */
export const SEGMENT_LOG_FILE = 'app.1.log';
/** 当天日期指针文件（替代符号链接，规避 Windows symlink 权限问题） */
export const CURRENT_POINTER_FILE = 'current.txt';
/**
 * boot 早期兜底配置（LOG.zh.md §5.1 / CONFIG.zh.md §0.5）。
 *
 * `FileLogStore` 的创建早于 `configStore`，这一阶段只能读源码常量；
 * `configStore` 就绪后由宿主用 `config/app.json` 的 logging 节点覆盖。
 * 这个顺序是刻意的：日志配置不能挂靠任何插件，否则插件加载失败时日志也用不上。
 */
export const DEFAULT_LOG_CONFIG = {
    level: 'info',
    enabled: true,
    maxFileSizeMb: LOG_STORE_DEFAULTS.maxFileSizeMb,
    maxSegments: LOG_STORE_DEFAULTS.maxSegments,
    retentionDays: LOG_STORE_DEFAULTS.retentionDays,
    captureConsole: true,
};
//# sourceMappingURL=log.types.js.map