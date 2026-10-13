/**
 * 前端日志桥（dasep-desktop / dsh）—— 把 UI 侧「操作 / 配置 / 异常」落到
 * `~/.dasep/logs/<日期>/app.log`。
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
 * ## 用法
 *
 * ```ts
 * const log = uiLogger('dasep-ui.settings')
 * log.info('打开模型设置', { op: 'open', where: 'settings/ModelSettings.tsx#open' })
 * try { await addModel() } catch (e) { log.error('添加模型失败', { op: 'add', where: '...#addModel', fields: errorFields(e) }) }
 * ```
 */

import { createRpcClient, type DasepClient } from './client.ts'
import type { DasepLogEntry, DasepLogLevel } from 'dasep-common'

/** 队列上限（超过丢最旧，绝不无限吃内存）。 */
const QUEUE_CAP = 500
/** 单次 RPC 最多送多少条。 */
const MAX_BATCH = 100
/** 入队后多久合并发送。 */
const FLUSH_DELAY_MS = 250
/** 落盘失败告警的限频间隔。 */
const WARN_THROTTLE_MS = 10_000

/** 级别权重（与后端 dasep-common/log-level 的 RANK 对齐）。 */
const RANK: Record<DasepLogLevel, number> = { debug: 1, info: 2, warn: 3, error: 4 }

/**
 * 前端日志阈值（与后端 FileLogStore 同一份 `config/app.json` 的 `logging.level`）。
 * - 默认 'info'（与后端默认一致）：拉取失败 / 未完成时行为与后端一致，阈值不打架；
 * - 启动时经 `dasep/log/level` RPC 拉真实配置覆盖（见 {@link initUiLogLevel}）；
 * - 低于阈值的级别（默认 info 时 = debug）**只打 console、不入队 RPC**——
 *   后端本来也会按同一阈值丢弃，这里提前挡掉，省 RPC 通道与落盘量；
 * - error 恒入队（对齐后端 bypass 语义：error 无视等级阈值强制落盘）。
 */
let minRank = RANK.info
let levelInitStarted = false

/** 一条日志的可选定位信息（用户要求「日志要含操作 + 所在文件类方法」）。 */
export interface UiLogOptions {
    /** 操作名（add / remove / update / config / open / click …）。 */
    op?: string
    /** 所在文件 / 类 / 方法（如 `settings/ModelSettings.tsx#addModel`）。 */
    where?: string
    /** 结构化字段（`Error` 建议先过 {@link errorFields}）。 */
    fields?: Record<string, unknown>
}

/** 前端 logger（签名对齐 `ILogger`，额外带操作与定位）。 */
export interface UiLogger {
    readonly scope: string
    debug(message: string, options?: UiLogOptions): void
    info(message: string, options?: UiLogOptions): void
    warn(message: string, options?: UiLogOptions): void
    error(message: string, options?: UiLogOptions): void
    /** 派生带子 scope 的 logger（`dasep-` 前缀视为绝对 scope）。 */
    child(scope: string): UiLogger
}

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
        void flushUiLog()
    }, FLUSH_DELAY_MS)
}

/** 立即发送队列（不等待；重复调用安全）。 */
export async function flushUiLog(): Promise<void> {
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

function consoleEmit(level: DasepLogLevel, line: string, fields?: Record<string, unknown>): void {
    const args: unknown[] = fields ? [line, fields] : [line]
    if (level === 'error') console.error(...args)
    else if (level === 'warn') console.warn(...args)
    else if (level === 'debug') console.debug(...args)
    else console.log(...args)
}

/**
 * 写一条前端日志（底层入口）。先镜像 console，再按全局阈值决定是否入队等 RPC 落盘。
 * @param level - 级别（trace 不收，前端用不到）。
 * @param scope - 归属 scope（建议 `dasep-ui.<模块>`）。
 */
export function uiLog(level: DasepLogLevel, scope: string, message: string, options: UiLogOptions = {}): void {
    const s = scope.trim() || 'dasep-ui'
    consoleEmit(level, `[${s}] ${message}`, options.fields)
    // 级别过滤：低于全局阈值（config/app.json `logging.level`）不入队——后端同阈值兜底，
    // 这里提前省 RPC；error 恒落盘（对齐后端 bypass）。
    if (level !== 'error' && RANK[level] < minRank) return
    const entry: DasepLogEntry = { level, scope: s, message, ts: Date.now() }
    if (options.fields !== undefined) entry.fields = options.fields
    if (options.op !== undefined) entry.op = options.op
    if (options.where !== undefined) entry.where = options.where
    if (queue.length >= QUEUE_CAP) {
        queue.shift()
        droppedTotal++
    }
    queue.push(entry)
    scheduleFlush()
}

/**
 * 启动时拉一次后端生效的全局日志级别（`config/app.json` `logging.level`），覆盖前端阈值。
 * 幂等：重复调用只发起一次；失败 / 未完成时保持默认 info（与后端默认一致）。
 * 前端入口（main）应尽早调用一次。
 */
export function initUiLogLevel(): void {
    if (levelInitStarted) return
    levelInitStarted = true
    void rpc()
        .getLogLevel()
        .then((res) => {
            const level = res?.level
            if (level && RANK[level] !== undefined) minRank = RANK[level]
        })
        .catch(() => {
            /* 保持默认 info */
        })
}

/** 取一个前端 logger（按模块 scope）。 */
export function uiLogger(scope: string): UiLogger {
    const s = scope.trim() || 'dasep-ui'
    const make = (cur: string): UiLogger => ({
        scope: cur,
        debug: (m, o) => uiLog('debug', cur, m, o),
        info: (m, o) => uiLog('info', cur, m, o),
        warn: (m, o) => uiLog('warn', cur, m, o),
        error: (m, o) => uiLog('error', cur, m, o),
        child: (childScope) => make(childScope.startsWith('dasep-') ? childScope : `${cur}.${childScope}`),
    })
    return make(s)
}

/** 记录异常（自动展开 stack），供 catch 分支统一调用。 */
export function uiLogError(scope: string, message: string, error: unknown, options: UiLogOptions = {}): void {
    uiLog('error', scope, `${message}：${error instanceof Error ? error.message : String(error)}`, {
        ...options,
        fields: errorFields(error, options.fields),
    })
}

/** **throw 之前先落日志**（含调用栈），再抛出。 */
export function loggedThrowUi(scope: string, message: string, options: UiLogOptions = {}): never {
    const error = new Error(message)
    uiLog('error', scope, `抛错：${message}`, { ...options, fields: errorFields(error, options.fields) })
    throw error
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
        uiLog('error', 'dasep-ui', `未捕获错误：${event.message}`, {
            where: `${event.filename || 'unknown'}:${event.lineno}:${event.colno}`,
            fields: errorFields(event.error ?? new Error(event.message)),
        })
    })

    window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
        const reason = (event as PromiseRejectionEvent).reason
        uiLog('error', 'dasep-ui', `未处理的 Promise 拒绝：${reason instanceof Error ? reason.message : String(reason)}`, {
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
