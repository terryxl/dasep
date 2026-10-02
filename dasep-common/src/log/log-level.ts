/**
 * 日志等级判定与行格式化（纯函数，无 IO）
 *
 * 行格式契约（log.zh.md §4）：
 *   - 编码 UTF-8 无 BOM、换行恒为 \n
 *   - 时间戳用**本机本地时间** YYYY-MM-DD HH:mm:ss.SSS，24 小时制
 *   - 首行带头；message 内换行（堆栈）原样透传
 *   - 行尾可选 [pid=N]（多进程/子进程归因）
 */

import {
    LOG_CONFIG_BOUNDS,
    LOG_LEVELS,
    LOG_STORE_DEFAULTS,
    type ILogConfig,
    type ILogEntry,
    type LogLevel,
} from './log.types.ts'

const RANK: Record<LogLevel, number> = { trace: 0, debug: 1, info: 2, warn: 3, error: 4 }

/** 解析等级字符串，非法值回落 info（配置被手改时不至于让日志全丢） */
export function parseLogLevel(raw: unknown, fallback: LogLevel = 'info'): LogLevel {
    if (typeof raw === 'string' && (LOG_LEVELS as readonly string[]).includes(raw)) {
        return raw as LogLevel
    }
    return fallback
}

/**
 * 读取正整数并钳到区间。越界钳边界而非抛错——手改坏一个数字不该让日志整个失效。
 * 缺失 / 非数值 / NaN 一律回落 default。
 */
function clampNum(
    raw: unknown,
    fallback: number,
    bounds: { min: number; max: number },
): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
    return Math.min(bounds.max, Math.max(bounds.min, Math.floor(raw)))
}

/**
 * 从 `config/app.json` 的 `logging` 节点构造**完整**的 ILogConfig。
 *
 * 全部字段容错：任何一项缺失或非法都只回落该项，不影响其余。
 * 输出永远满足 ILogConfig 的必填契约，storage 可以无脑取用。
 */
export function normalizeLogConfig(raw: unknown): ILogConfig {
    const src = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    return {
        level: parseLogLevel(src.level),
        // 只有显式 false 才关；其余（undefined / 0 / "" / null）都算开
        enabled: src.enabled === undefined ? true : src.enabled !== false && Boolean(src.enabled),
        maxFileSizeMb: clampNum(src.maxFileSizeMb, LOG_STORE_DEFAULTS.maxFileSizeMb, LOG_CONFIG_BOUNDS.maxFileSizeMb),
        maxSegments: clampNum(src.maxSegments, LOG_STORE_DEFAULTS.maxSegments, LOG_CONFIG_BOUNDS.maxSegments),
        retentionDays: clampNum(src.retentionDays, LOG_STORE_DEFAULTS.retentionDays, LOG_CONFIG_BOUNDS.retentionDays),
        captureConsole: src.captureConsole === undefined ? true : Boolean(src.captureConsole),
    }
}

/**
 * 该条目是否需要落盘。
 *
 * 阈值**只有全局一个**：`logging.level`。scope 只用于日志归属（哪行是谁写的），
 * 不参与等级判定——想单独调某个插件的日志量，改全局 level，不要改代码。
 *
 * **总开关 `enabled` 优先级最高**：关掉后连 error 也不落。
 * bypass 只绕过「等级阈值」，不绕过「总开关」——用户显式关日志就该真关掉。
 */
export function shouldWrite(config: ILogConfig, entry: ILogEntry): boolean {
    if (!config.enabled) return false
    return RANK[entry.level] >= RANK[config.level]
}

/**
 * 该条目是否走 bypass 通道：error 及以上无视**等级阈值**强制落盘（log.zh.md §5.1）。
 * 注意作用域——它不豁免 `enabled` 总开关。
 */
export function isBypass(entry: ILogEntry): boolean {
    return entry.level === 'error'
}

/** 补零 */
function p2(n: number): string {
    return n < 10 ? `0${n}` : String(n)
}

/** 取本机本地日期 `YYYY-MM-DD` */
export function localDate(ts: number): string {
    const d = new Date(ts)
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
}

/** 取本机本地时间 `YYYY-MM-DD HH:mm:ss.SSS`（24 小时制） */
export function localTimestamp(ts: number): string {
    const d = new Date(ts)
    return (
        `${localDate(ts)} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}` +
        `.${String(d.getMilliseconds()).padStart(3, '0')}`
    )
}

/** 字段序列化：只处理可安全 JSON 化的值，循环引用与抛错的 getter 直接跳过 */
function safeStringify(fields: Record<string, unknown>): string {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(fields)) {
        if (v instanceof Error) {
            out[k] = { name: v.name, message: v.message, stack: v.stack }
        } else if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'undefined') {
            continue
        } else {
            out[k] = v
        }
    }
    try {
        const s = JSON.stringify(out)
        return s && s !== '{}' ? ` ${s}` : ''
    } catch {
        return ' {"_unserializable":true}'
    }
}

/**
 * 格式化单条日志为一行（不含换行符）。
 * message 内的换行原样透传——堆栈本来就是多行的，转义反而更难读。
 */
export function formatLine(entry: ILogEntry, pid?: number): string {
    const head = `[${localTimestamp(entry.ts)}][${entry.level.toUpperCase()}][${entry.scope}]`
    const pidPart = pid !== undefined ? `[pid=${pid}]` : ''
    const fieldsPart = entry.fields ? safeStringify(entry.fields) : ''
    return `${head}${pidPart} ${entry.message}${fieldsPart}`
}
