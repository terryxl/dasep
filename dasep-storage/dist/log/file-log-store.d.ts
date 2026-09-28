/**
 * FileLogStore — ILogSink 的文件实现
 *
 * 口径见 docs/dev/LOG.zh.md：
 *   - 按天目录：<logRoot>/YYYY-MM-DD/app.log（跨天自动翻转，进程跨夜长跑也生效）
 *   - 单文件大小上限：超出后切 app.1.log（防止 trace 级别打爆磁盘）
 *   - 崩溃通道：<logRoot>/crash.log，单一文件、**同步写**，绕过等级过滤
 *   - 写失败：降级到**有界**内存环，绝不把日志错误抛给业务主流程
 *   - disposer：dispose() 关句柄 + flush（LOG.zh.md §6.11）
 *
 * 只负责落盘，不管日志从哪来（LOG.zh.md §3）。
 *
 * 实现取向：与本仓库 JsonConfigStore / LruFileCache 一致，用同步 fs API。
 * 日志写入量级远小于业务 IO，且崩溃通道**必须**同步，同步实现可避免两套写入路径。
 */
import { type ILogConfig, type ILogEntry, type ILogSink, type LogClock } from 'dasep-common';
export interface IFileLogStoreOptions {
    /** 日志根目录（getLogRoot() 或 getLogRoot(profileId)） */
    logRoot: string;
    config: ILogConfig;
    /** 时钟注入点，默认 Date.now */
    clock?: LogClock;
    /** 进程 id，用于行内 [pid=N] 归因 */
    pid?: number;
    /** 静默兜底告警（测试时置 true 避免污染 stderr） */
    quiet?: boolean;
}
export declare class FileLogStore implements ILogSink {
    private readonly logRoot;
    private readonly clock;
    private readonly pid;
    private readonly quiet;
    private config;
    /** 当日目录缓存，跨天时失效 */
    private currentDay;
    /** 当前 app.log 的 fd（-1 表示未打开） */
    private fd;
    private fdSize;
    /** 写失败时的有界兜底（磁盘已满时不该继续吃内存） */
    private ring;
    private disposed;
    constructor(opts: IFileLogStoreOptions);
    /** 热更配置（LOG.zh.md §5 进阶；基础版只在启动时调一次） */
    setConfig(config: ILogConfig): void;
    getConfig(): ILogConfig;
    write(entry: ILogEntry): void;
    /**
     * 崩溃写：同步落盘 + fsync。
     * 进程即将退出，异步写会丢栈，所以必须同步（LOG.zh.md §6.9）。
     */
    writeSync(entry: ILogEntry): void;
    flush(): Promise<void>;
    dispose(): Promise<void>;
    /**
     * 按天清理：删除 N 天前的日期目录。
     * @param retentionDays 覆盖配置值；省略时用 `config.retentionDays`（来自 app.json）
     * @returns 被删除的目录名
     *
     * 由 `dasep-janitor` 的磁盘水位任务调用。按 LOG.zh.md §6.7 容忍删除失败
     * （Windows 上文件被 tail/编辑器占用会 EBUSY），跳过继续、不中断整个任务。
     */
    prune(retentionDays?: number): string[];
    /** 取出兜底环中的条目（磁盘恢复后由调用方决定如何处理） */
    drainRing(): ILogEntry[];
    get pendingFallbackCount(): number;
    private line;
    private dayDir;
    private ensureRoot;
    private closeFd;
    /** 复用当日句柄；跨天时切到新目录 */
    private ensureFd;
    /**
     * 大小轮转：app.log → app.1.log，新开 app.log。
     * 段数超限时丢最旧（不做 .gz 压缩，LOG.zh.md §10）。
     */
    private rotate;
    /** 删除 `app.{n}.log` 中 n > maxSegments 的残留段 */
    private sweepStaleSegments;
    /** 崩溃文件超过上限时只留最近若干条 */
    private trimCrash;
    /**
     * 纯文本指针替代符号链接：Windows 建 symlink 需管理员或开发者模式（LOG.zh.md §4）。
     */
    private updatePointer;
    /**
     * 写失败兜底：进有界内存环，**绝不把日志错误抛给业务主流程**。
     * 磁盘已满时进程内存是最不能被吃掉的资源，所以有界 + 丢最旧。
     */
    private pushRing;
}
/** 同步追加并 fsync：崩溃通道专用，保证进程退出前数据落盘 */
export declare function appendSyncDurable(file: string, text: string): void;
//# sourceMappingURL=file-log-store.d.ts.map