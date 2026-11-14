/**
 * 前端日志桥（dasep-desktop / dsh）—— 实现 dasep-common 的 ILogSink（前端 RPC 桥）。
 *
 * 本文件**不再是 uiLogger 入口**：壳 / 插件前端统一从 `dasep-common` 取
 * `getDefaultLogger()`。壳启动处 `initDesktopLogging()` 把本文件创建的 sink 注入
 * 进程级默认 logger（与 Node 侧 `initDefaultLogger` 同源）：
 *
 *   initDefaultLogger(createLogger(createUiRpcLogSink(), 'dasep-ui'))
 *
 * ## 为什么必须经 RPC
 *
 * 前端跑在 **WebView（浏览器 realm）**：**没有文件系统、也没有 `ctx: DasepContext`**。
 * `ctx` 是 cordis context，只存在于 Node 进程内的插件作用域（DSH / host），前端拿不到。
 * 前后端之间只有 HTTP/RPC 一条通道 —— 所以这里把日志条目**批量、节流**地送到
 * `dasep/log/write`（DSH 进程内 dasep-tools 桥 → `ILogger` → `FileLogStore`）。
 *
 * ## 不丢日志的三层保证
 *
 * 1. **console 镜像**：每条都同时打 `console.*`（DevTools 立即可见，RPC 挂了也留痕）；
 * 2. **批量节流**：短窗口内多条合并成一次 RPC，避免高频操作打爆请求；
 * 3. **pagehide/visibilitychange 兜底**：页面隐藏/卸载时用 `navigator.sendBeacon`
 *    尽力把队列送出去（此时通常来不及等 fetch）。
 *
 * 任何一层失败都**不影响业务**（绝不 throw），失败只降级到 console 并限频告警。
 *
 * ## 用法（壳 / 插件前端）
 *
 * ```ts
 * import { getDefaultLogger } from '@dasep-ai/common'
 * const log = getDefaultLogger('dasep-ui.settings')
 * log.info('打开模型设置', { op: 'open', where: 'settings/ModelSettings.tsx#open' })
 * try { await addModel() } catch (e) {
 *   log.error('添加模型失败', { op: 'add', where: '...#addModel', fields: errorFields(e) })
 * }
 * ```
 *
 * `ILogger` 第二参数是 `Record<string, unknown>`（fields）。旧调用点传的
 * `{ op, where, fields }` 整体会进入 `entry.fields`；sink 负责把 `op` / `where`
 * （值为字符串时）提到 `DasepLogEntry` 顶层、解开嵌套的 `fields` 子键，保持落盘形状
 * 与迁移前一致。
 */

import { createLogger, getDefaultLogger, initDefaultLogger, type ILogEntry, type ILogSink, type DasepLogEntry, type DasepLogLevel } from '@dasep-ai/common'
import { createRpcClient, type DasepClient } from './client.ts'

/** 队列上限（超过丢最旧，绝不无限吃内存）。 */
const QUEUE_CAP = 500
/** 单次 RPC 最多送多少条。 */
const MAX_BATCH = 100
/** 入队后多久合并发送。 */
const FLUSH_DELAY_MS = 250
/** 落盘失败告警的限频间隔。 */
const WARN_THROTTLE_MS = 10_000

/**
 * 级别权重（与后端 dasep-common/log-level 的 RANK 对齐；前端不收 trace，故 RANK 无 trace 键，
 * trace 在 sink.write 里显式跳过、只打 console 不入队）。
 */
const RANK: Record<DasepLogLevel, number> = { debug: 1, info: 2, warn: 3, error: 4 }

/**
 * 前端日志阈值（与后端 FileLogStore 同一份 `config/app.json` 的 `logging.level`）。
 * - 默认 'info'（与后端默认一致）：拉取失败 / 未完成时行为与后端一致，阈值不打架；
 * - 启动时复用启动期必发的 `dasep-config/get`（host 在返回值里捎带 `logLevel`，
 *   真源同为 config/app.json）拉真实配置覆盖（见 {@link initUiLogLevel}）——§4.2 R5：
 *   不再为这一项单独发 `dasep/log/level`；
 * - 低于阈值的级别（默认 info 时 = debug）**只打 console、不入队 RPC**——
 *   后端本来也会按同一阈值丢弃，这里提前挡掉，省 RPC 通道与落盘量；
 * - error 恒入队（对齐后端 bypass 语义：error 无视等级阈值强制落盘）。
 */
let minRank = RANK.info
let levelInitStarted = false

/** 把任意抛出物展开成可序列化字段（含 stack，便于落盘后直接定位）。 */
export function errorFields(error: unknown, extra?: Record<string, unknown>): Record<string, unknown> {
    const base: Record<string, unknown> =
        error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : { error: String(error) }
    return extra ? { ...base, ...extra } : base
}

let rpcClient: DasepClient | null = null
/** 复用同一 RPC 调用器（无状态，创建便宜；缓存只为少一次对象分配）。 */
function rpc(): DasepClient {
    if (rpcClient === null) rpcClient = createRpcClient()
    return rpcClient
}

let queue: DasepLogEntry[] = []
let timer: ReturnType<typeof setTimeout> | null = null
let sending = false
let lastWarnAt = 0
/** 落盘失败被丢弃的条数（仅统计，供控制台提示）。 */
let droppedTotal = 0

function scheduleFlush(): void {
    if (timer !== null) return
    timer = setTimeout(() => {
        timer = null
        void flushQueue()
    }, FLUSH_DELAY_MS)
}

/** 立即发送队列（不等待；重复调用安全）。 */
async function flushQueue(): Promise<void> {
    if (sending || queue.length === 0) return
    sending = true
    try {
        while (queue.length > 0) {
            const batch = queue.splice(0, MAX_BATCH)
            const res = await rpc().writeLog(batch)
            if (!res.ok) throw new Error(res.error ?? 'writeLog 未成功')
        }
    } catch (error) {
        droppedTotal += queue.length
        queue = []
        const now = Date.now()
        if (now - lastWarnAt > WARN_THROTTLE_MS) {
            lastWarnAt = now
            console.warn(
                `[dasep-ui-log] 日志经 RPC 落盘失败（已累计丢弃 ${droppedTotal} 条），后续仍走 console：`,
                error instanceof Error ? error.message : error,
            )
        }
    } finally {
        sending = false
    }
}

/**
 * 页面隐藏 / 卸载时的兜底发送：`sendBeacon` 不等待响应、由浏览器保证投递。
 * 走与 fetch 相同的 `/api/dasep/log/write` 路由与信封格式。
 */
function beaconFlush(): void {
    if (queue.length === 0) return
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') return
    const entries = queue.splice(0, MAX_BATCH)
    const body = JSON.stringify({
        type: 'client-request',
        rpcId: globalThis.crypto?.randomUUID?.() ?? String(Date.now()),
        method: 'dasep/log/write',
        payload: { args: { entries } },
    })
    try {
        navigator.sendBeacon('/api/dasep/log/write', new Blob([body], { type: 'application/json' }))
    } catch {
        /* 投递失败即放弃（页面正在卸载，无更优手段） */
    }
    if (queue.length > 0) scheduleFlush()
}

function consoleEmit(level: ILogEntry['level'], line: string, fields?: Record<string, unknown>): void {
    const args: unknown[] = fields ? [line, fields] : [line]
    if (level === 'error') console.error(...args)
    else if (level === 'warn') console.warn(...args)
    else if (level === 'debug' || level === 'trace') console.debug(...args)
    else console.log(...args)
}

/**
 * 把 dasep-common 的 ILogEntry 转成后端落盘形状 DasepLogEntry。
 *
 * - 丢弃 `source`（DasepLogEntry 形状 = {level, scope, message, ts, fields?, op?, where?}）；
 * - 从 `entry.fields` 提取 `op` / `where`（值为字符串时）到条目顶层，兼容旧
 *   `{ op, where, fields }` 调用点；
 * - 剩余键作为 `DasepLogEntry.fields`；旧调用点把结构化数据包在嵌套 `.fields` 子键下，
 *   若剩余键仅有 `.fields`（且为对象）则解开它，保持落盘形状与迁移前一致。
 */
function toDasepEntry(entry: ILogEntry): DasepLogEntry {
    const src = entry.fields ?? {}
    const op = typeof src.op === 'string' ? src.op : undefined
    const where = typeof src.where === 'string' ? src.where : undefined

    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(src)) {
        if (k === 'op' || k === 'where') continue
        rest[k] = v
    }

    let fields: Record<string, unknown> | undefined
    const restKeys = Object.keys(rest)
    if (restKeys.length === 1 && restKeys[0] === 'fields' && typeof rest.fields === 'object' && rest.fields !== null && !Array.isArray(rest.fields)) {
        // 旧调用点 { op, where, fields: inner }：解开嵌套，让落盘 fields = inner。
        fields = rest.fields as Record<string, unknown>
    } else if (restKeys.length > 0) {
        fields = rest
    }

    // write() 已在入队前把 'trace' 挡掉，故此处 level 收窄为 DasepLogLevel（assert）。
    const out: DasepLogEntry = { level: entry.level as DasepLogLevel, scope: entry.scope, message: entry.message, ts: entry.ts }
    if (fields !== undefined) out.fields = fields
    if (op !== undefined) out.op = op
    if (where !== undefined) out.where = where
    return out
}

/**
 * 组装前端 RPC 日志 sink：把 dasep-common 的 ILogEntry 批量经 RPC 落盘到
 * `~/.dasep/logs/<日期>/app.log`。WebView 无文件系统，这是唯一落盘通道。
 *
 * 进程内只会创建一个（{@link initDesktopLogging}），故队列 / timer 等状态挂在模块级。
 */
export function createUiRpcLogSink(): ILogSink {
    return {
        write(entry: ILogEntry): void {
            // 1) console 镜像（任何后续过滤都不影响 DevTools 留痕）
            consoleEmit(entry.level, `[${entry.scope}] ${entry.message}`, entry.fields)
            // 2) 等级过滤：trace 只 console 不入队（前端用不到；RANK 无 trace 键需显式跳过）。
            if (entry.level === 'trace') return
            // error 恒入队（对齐后端 bypass）；其余低于全局阈值不入队。
            if (entry.level !== 'error' && RANK[entry.level] < minRank) return
            // 3) 转形状 + 入队
            const out = toDasepEntry(entry)
            if (queue.length >= QUEUE_CAP) {
                queue.shift()
                droppedTotal++
            }
            queue.push(out)
            scheduleFlush()
        },
        writeSync(entry: ILogEntry): void {
            // WebView 无同步 RPC（无法阻塞等响应），退化为异步 write。
            this.write(entry)
        },
        flush(): Promise<void> {
            return flushQueue()
        },
        async dispose(): Promise<void> {
            if (timer !== null) {
                clearTimeout(timer)
                timer = null
            }
            // 尽力把队列里剩余条目送一次（flushQueue 成功即排干；失败也会清空 queue）。
            await flushQueue()
        },
    }
}

/**
 * 启动时拉一次后端生效的全局日志级别（`config/app.json` `logging.level`），覆盖前端阈值。
 * 幂等：重复调用只发起一次；失败 / 未完成时保持默认 info（与后端默认一致）。
 */
export function initUiLogLevel(): void {
    if (levelInitStarted) return
    levelInitStarted = true
    // §4.2 R5：不再单独发 `dasep/log/level`。启动期 `getDesktopConfig()` 本来就会被多个
    // store 触发（client.ts 有模块级 TTL + 并发单飞），host 在 config/get 里捎带 logLevel，
    // 这里复用同一次请求即可，省掉一次启动关键路径往返。
    // 旧版 host 不返回该字段时保持默认 info（与后端默认一致，前后端阈值不打架）。
    void rpc()
        .getDesktopConfig()
        .then((cfg) => {
            const level = cfg?.logLevel
            if (typeof level === 'string' && RANK[level as DasepLogLevel] !== undefined) {
                minRank = RANK[level as DasepLogLevel]
            }
        })
        .catch(() => {
            /* 保持默认 info */
        })
}

/**
 * 壳启动处调用：把前端 RPC sink 绑成进程级默认 logger，并拉一次全局日志级别。
 * 幂等性由 {@link initUiLogLevel} 保证；`initDefaultLogger` 重复调用只是覆盖单例（无害）。
 */
export function initDesktopLogging(): void {
    initDefaultLogger(createLogger(createUiRpcLogSink(), 'dasep-ui'))
    initUiLogLevel()
}

/**
 * 安装全局前端错误拦截（`window.onerror` / `unhandledrejection`）+ 卸载兜底。
 *
 * 与 Node 侧的 `installGlobalErrorHandler`（host/errors.ts）对称：那边兜住逃逸到进程顶层的，
 * 这边兜住逃逸到「没人 catch」的 —— 前端所有未捕获异常都能落盘。
 * 幂等：重复调用只装一次。
 */
export function installUiErrorHandlers(): void {
    if (typeof window === 'undefined') return
    const w = window as Window & { __dasepUiLogInstalled?: boolean }
    if (w.__dasepUiLogInstalled) return
    w.__dasepUiLogInstalled = true

    window.addEventListener('error', (event: ErrorEvent) => {
        // Chromium 的 ResizeObserver 良性告警（2026-11-14）：同一帧内多个 observer 造成
        // 尺寸变化时，浏览器会丢弃本轮多余通知、下一帧重投并自行收敛，功能不受影响。
        // 它由浏览器内部投递（filename/lineno/colno 全是 0，堆栈只到本文件的 new Error），
        // 没有可定位的调用方；虚拟列表 / 第三方库内部也各自挂 RO，应用侧无法根除。
        // 若按「未捕获异常」上报会连续刷 ERROR 淹没真正的问题，故此处直接忽略。
        // 自家能修的循环源见 `hooks/useAutoResizeTextarea.ts`（RO 回调内同步写尺寸）。
        if (
            event.message === 'ResizeObserver loop completed with undelivered notifications.' ||
            event.message === 'ResizeObserver loop limit exceeded'
        ) {
            return
        }
        getDefaultLogger('dasep-ui').error(`未捕获错误：${event.message}`, {
            where: `${event.filename || 'unknown'}:${event.lineno}:${event.colno}`,
            fields: errorFields(event.error ?? new Error(event.message)),
        })
    })

    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
        const reason = (event as PromiseRejectionEvent).reason
        getDefaultLogger('dasep-ui').error(`未处理的 Promise 拒绝：${reason instanceof Error ? reason.message : String(reason)}`, {
            op: 'unhandledrejection',
            fields: errorFields(reason),
        })
    })

    // 页面隐藏 / 卸载：把队列里剩余的日志尽力送出去
    window.addEventListener('pagehide', beaconFlush)
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') beaconFlush()
    })
}
