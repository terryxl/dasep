/**
 * FileLogStore — ILogSink 的文件实现
 *
 * 口径见 docs/dasep/log.zh.md：
 *   - 按天目录：<logRoot>/YYYY-MM-DD/app.log（跨天自动翻转，进程跨夜长跑也生效）
 *   - 单文件大小上限：超出后切 app.1.log（防止 trace 级别打爆磁盘）
 *   - 崩溃通道：<logRoot>/crash.log，单一文件、**同步写**，绕过等级过滤
 *   - 写失败：降级到**有界**内存环，绝不把日志错误抛给业务主流程
 *   - disposer：dispose() 关句柄 + flush（log.zh.md §6.11）
 *
 * 只负责落盘，不管日志从哪来（log.zh.md §3）。
 *
 * 实现取向：与本仓库 JsonConfigStore / LruFileCache 一致，用同步 fs API。
 * 日志写入量级远小于业务 IO，且崩溃通道**必须**同步，同步实现可避免两套写入路径。
 */

import {
    appendFileSync,
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
    CRASH_LOG_FILE,
    CURRENT_POINTER_FILE,
    formatLine,
    isBypass,
    localDate,
    LOG_STORE_DEFAULTS,
    MAIN_LOG_FILE,
    MB,
    SEGMENT_LOG_FILE,
    shouldWrite,
    type ILogConfig,
    type ILogEntry,
    type ILogSink,
    type LogClock,
} from '@dasep-ai/common'

export interface IFileLogStoreOptions {
    /** 日志根目录（getLogRoot() 或 getLogRoot(profileId)） */
    logRoot: string
    config: ILogConfig
    /** 时钟注入点，默认 Date.now */
    clock?: LogClock
    /** 进程 id，用于行内 [pid=N] 归因 */
    pid?: number
    /** 静默兜底告警（测试时置 true 避免污染 stderr） */
    quiet?: boolean
}

export class FileLogStore implements ILogSink {
    private readonly logRoot: string
    private readonly clock: LogClock
    private readonly pid: number | undefined
    private readonly quiet: boolean
    private config: ILogConfig

    /** 当日目录缓存，跨天时失效 */
    private currentDay: string | null = null
    /** 当前 app.log 的 fd（-1 表示未打开） */
    private fd = -1
    private fdSize = 0
    /** 写失败时的有界兜底（磁盘已满时不该继续吃内存） */
    private ring: ILogEntry[] = []
    private disposed = false

    constructor(opts: IFileLogStoreOptions) {
        this.logRoot = opts.logRoot
        this.config = opts.config
        this.clock = opts.clock ?? Date.now
        this.pid = opts.pid
        this.quiet = opts.quiet ?? false
        // 总开关关闭时**连目录都不建**：否则"关掉日志"仍会在数据根目录留下空壳
        if (this.config.enabled) this.ensureRoot()
    }

    /** 热更配置（log.zh.md §5 进阶；基础版只在启动时调一次） */
    setConfig(config: ILogConfig): void {
        this.config = config
        // 从关闭切到开启时补建根目录（write 的 ensureFd 也会建，这里只是让
        // "开启后目录立刻可见"这件事在无写入的情况下也成立）
        if (config.enabled) this.ensureRoot()
    }

    getConfig(): ILogConfig {
        return this.config
    }

    // ---------- ILogSink ----------

    write(entry: ILogEntry): void {
        if (this.disposed) return
        // 总开关优先级最高：enabled=false 时连 error 也不落。
        // bypass 只绕过「等级阈值」，不绕过「总开关」——用户显式关掉日志就该真的关掉。
        if (!this.config.enabled) return
        // error 及以上走 bypass：无视等级阈值强制落盘（log.zh.md §5.1）
        if (!isBypass(entry) && !shouldWrite(this.config, entry)) return
        const day = localDate(entry.ts)
        try {
            this.ensureFd(day)
            if (this.fd < 0) return
            const line = this.line(entry)
            const bytes = Buffer.byteLength(line, 'utf8') + 1
            // 先判后写：让触发上限的这一行成为**新段的第一行**，
            // 而不是先写进旧段再轮转（那样最后一行会留在 app.1.log 里）
            const maxBytes = this.config.maxFileSizeMb * MB
            if (this.fdSize > 0 && this.fdSize + bytes > maxBytes) {
                this.rotate()
                if (this.fd < 0) return
            }
            writeSync(this.fd, line + '\n', null, 'utf8')
            this.fdSize += bytes
        } catch (err) {
            this.pushRing(entry, err)
        }
    }

    /**
     * 崩溃写：同步落盘 + fsync。
     * 进程即将退出，异步写会丢栈，所以必须同步（log.zh.md §6.9）。
     */
    writeSync(entry: ILogEntry): void {
        if (this.disposed) return
        // 同 write：总开关最高优先级。崩溃通道的"排障底线"由 LOG_STORE_DEFAULTS
        // 与宿主层保证（默认 enabled=true），而不是靠突破用户的显式关闭。
        if (!this.config.enabled) return
        const day = localDate(entry.ts)
        try {
            mkdirSync(this.dayDir(day), { recursive: true, mode: LOG_STORE_DEFAULTS.dirMode })
            appendSyncDurable(join(this.logRoot, CRASH_LOG_FILE), this.line(entry) + '\n')
            this.trimCrash()
            this.updatePointer(day)
        } catch (err) {
            this.pushRing(entry, err)
        }
    }

    async flush(): Promise<void> {
        if (this.fd < 0) return
        try {
            fsyncSync(this.fd)
        } catch {
            /* 刷盘失败不影响业务 */
        }
    }

    async dispose(): Promise<void> {
        if (this.disposed) return
        this.disposed = true
        this.closeFd()
    }

    // ---------- 清理 ----------

    /**
     * 按天清理：删除 N 天前的日期目录。
     * @param retentionDays 覆盖配置值；省略时用 `config.retentionDays`（来自 app.json）
     * @returns 被删除的目录名
     *
     * 由 `dasep-janitor` 的磁盘水位任务调用。按 log.zh.md §6.7 容忍删除失败
     * （Windows 上文件被 tail/编辑器占用会 EBUSY），跳过继续、不中断整个任务。
     */
    prune(retentionDays?: number): string[] {
        const days = retentionDays ?? this.config.retentionDays
        if (days < 1) return []
        const cutoffDay = localDate(this.clock() - days * 86400_000)
        const removed: string[] = []
        let entries: string[]
        try {
            entries = readdirSync(this.logRoot)
        } catch {
            return []
        }
        for (const name of entries) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue
            // ISO 日期串可直接字典序比较
            if (name >= cutoffDay) continue
            try {
                rmSync(join(this.logRoot, name), { recursive: true, force: true })
                removed.push(name)
            } catch {
                // Windows 上被外部工具（记事本 tail / 编辑器）占用的文件删不掉：跳过，不中断整个清理
            }
        }
        return removed
    }

    /** 取出兜底环中的条目（磁盘恢复后由调用方决定如何处理） */
    drainRing(): ILogEntry[] {
        return this.ring.splice(0, this.ring.length)
    }

    get pendingFallbackCount(): number {
        return this.ring.length
    }

    // ---------- 内部 ----------

    private line(entry: ILogEntry): string {
        return formatLine(entry, this.pid)
    }

    private dayDir(day: string): string {
        return join(this.logRoot, day)
    }

    private ensureRoot(): void {
        try {
            mkdirSync(this.logRoot, { recursive: true, mode: LOG_STORE_DEFAULTS.dirMode })
        } catch {
            /* 根目录建不出来时靠 write 的兜底 */
        }
    }

    private closeFd(): void {
        if (this.fd < 0) return
        try {
            closeSync(this.fd)
        } catch {
            /* ignore */
        }
        this.fd = -1
        this.fdSize = 0
    }

    /** 复用当日句柄；跨天时切到新目录 */
    private ensureFd(day: string): void {
        if (this.currentDay === day && this.fd >= 0) return
        this.closeFd()
        const dir = this.dayDir(day)
        mkdirSync(dir, { recursive: true, mode: LOG_STORE_DEFAULTS.dirMode })
        const file = join(dir, MAIN_LOG_FILE)
        this.currentDay = day
        this.fdSize = fileSize(file)
        this.fd = openSync(file, 'a')
        this.updatePointer(day)
    }

    /**
     * 大小轮转：app.log → app.1.log，新开 app.log。
     * 段数超限时丢最旧（不做 .gz 压缩，log.zh.md §10）。
     */
    private rotate(): void {
        const dir = this.dayDir(this.currentDay ?? localDate(this.clock()))
        const maxSegments = this.config.maxSegments
        this.closeFd()

        const main = join(dir, MAIN_LOG_FILE)
        const seg1 = join(dir, SEGMENT_LOG_FILE)
        if (existsSync(seg1)) {
            for (let i = maxSegments - 1; i >= 1; i--) {
                const from = join(dir, `app.${i}.log`)
                if (!existsSync(from)) continue
                try {
                    renameSync(from, join(dir, `app.${i + 1}.log`))
                } catch {
                    /* ignore */
                }
            }
        }
        if (existsSync(main)) {
            try {
                renameSync(main, seg1)
            } catch {
                /* ignore */
            }
        }
        // 清扫越界段：maxSegments 被调小后（如 5 → 2），旧的 app.3/4/5.log
        // 再也没有轮转会碰它们，会一直占着磁盘直到整个日期目录被 prune。
        this.sweepStaleSegments(dir, maxSegments)
        this.fdSize = 0
        try {
            this.fd = openSync(main, 'a')
        } catch (err) {
            this.pushRing(
                {
                    ts: this.clock(),
                    level: 'error',
                    scope: 'sys',
                    source: 'sys',
                    message: '日志轮转后重开文件失败',
                },
                err,
            )
        }
    }

    /** 删除 `app.{n}.log` 中 n > maxSegments 的残留段 */
    private sweepStaleSegments(dir: string, maxSegments: number): void {
        let names: string[]
        try {
            names = readdirSync(dir)
        } catch {
            return
        }
        for (const name of names) {
            const m = /^app\.(\d+)\.log$/.exec(name)
            if (!m) continue
            if (Number(m[1]) <= maxSegments) continue
            try {
                rmSync(join(dir, name), { force: true })
            } catch {
                // 被外部工具占用就留着，下轮再试；不中断轮转
            }
        }
    }

    /** 崩溃文件超过上限时只留最近若干条 */
    private trimCrash(): void {
        const p = join(this.logRoot, CRASH_LOG_FILE)
        try {
            const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean)
            if (lines.length <= LOG_STORE_DEFAULTS.maxCrashEntries) return
            writeFileSync(p, lines.slice(-LOG_STORE_DEFAULTS.maxCrashEntries).join('\n') + '\n', 'utf8')
        } catch {
            /* ignore */
        }
    }

    /**
     * 纯文本指针替代符号链接：Windows 建 symlink 需管理员或开发者模式（log.zh.md §4）。
     */
    private updatePointer(day: string): void {
        try {
            const p = join(this.logRoot, CURRENT_POINTER_FILE)
            if (existsSync(p) && readFileSync(p, 'utf8').trim() === day) return
            writeFileSync(p, day + '\n', 'utf8')
        } catch {
            /* 指针是便利设施，失败无所谓 */
        }
    }

    /**
     * 写失败兜底：进有界内存环，**绝不把日志错误抛给业务主流程**。
     * 磁盘已满时进程内存是最不能被吃掉的资源，所以有界 + 丢最旧。
     */
    private pushRing(entry: ILogEntry, err: unknown): void {
        this.ring.push(entry)
        if (this.ring.length > LOG_STORE_DEFAULTS.ringBufferSize) {
            this.ring.splice(0, this.ring.length - LOG_STORE_DEFAULTS.ringBufferSize)
        }
        if (this.quiet) return
        // 兜底也要有痕迹，否则静默丢日志无从排查
        try {
            const msg = err instanceof Error ? err.message : String(err)
            process.stderr.write(`[dasep-log] 写日志失败，已降级到内存环：${msg}\n`)
        } catch {
            /* stderr 都写不了就放弃 */
        }
    }
}

function fileSize(p: string): number {
    try {
        return statSync(p).size
    } catch {
        return 0
    }
}

/** 同步追加并 fsync：崩溃通道专用，保证进程退出前数据落盘 */
export function appendSyncDurable(file: string, text: string): void {
    const fd = openSync(file, 'a')
    try {
        writeSync(fd, text, null, 'utf8')
        fsyncSync(fd)
    } finally {
        closeSync(fd)
    }
}
