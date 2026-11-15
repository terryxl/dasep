/**
 * 进程级默认日志器（default logger）——库代码的统一回落点。
 *
 * 为什么需要：dasep-core 等库模块在调用方未注入 `opts.logger` 时，此前直接裸
 * `console.*`——无统一格式、不写日志文件（违背"所有日志写入定义目录"的约定）。
 * 本模块给每个进程提供一个**可被启动处绑定**的单例 logger：
 *
 *   - 进程启动处（host/bin/start-host.ts、scripts/dev-all.js、桌面壳等）调用
 *     `initDefaultLogger(realLogger)` 绑定真实落盘 logger（~/.dasep/logs/<日期>/app.log）；
 *   - 库模块用 `const log = opts.logger ?? getDefaultLogger('<scope>')` 统一取日志器；
 *     有注入用注入（宿主可为其配 child scope），没有则回落进程级默认 logger；
 *   - **未初始化时**返回 console 兜底（仅控制台、不写文件）并**一次性告警**——
 *     提醒进程启动处漏了 init，而不是静默吞日志。
 *
 * 分层约定（log.zh.md §3）：本模块只做「取用哪个 logger」的进程内决策，
 * 不 new 文件句柄、不直连 storage；落盘由启动处绑定 logger 的 ILogSink 承担。
 */

import type { ILogger, LogLevel } from './log.types.ts'

let root: ILogger | null = null
let warned = false

/**
 * 解析缓存：`root` 绑定前后切一次，之后的写入只做一次 Map 查表，
 * 不再每次 `root.child(scope)` 新建对象（日志是高频路径，不能把惰性化的代价转嫁给全进程）。
 */
let cacheForRoot: ILogger | null = null
const childCache = new Map<string, ILogger>()

/** 绑定进程级默认日志器（幂等；进程启动处调用一次）。 */
export function initDefaultLogger(logger: ILogger): void {
    root = logger
}

/**
 * 取进程级默认日志器（按 scope 派生）。库代码在无注入 logger 时回落这里。
 *
 * ⚠️ **必须惰性解析**：业务模块普遍写成模块顶层 `const log = getDefaultLogger('x')`，
 * 而这段代码在 import 求值时就跑，早于启动处的 `initDefaultLogger()`。早期实现此时
 * 直接返回 console 兜底**对象**并被模块永久持有 —— 之后即便绑定了落盘 logger，该模块的
 * 日志也永远只进 DevTools，不进 `app.log`（实测 `dasep-ui.chat-session` 在壳里运行一整天
 * 0 条落盘，正是这个原因，看门狗 warn 因此完全不可审计）。
 * 现在每次写日志时才解析 `root`：绑定前写 console，绑定后自动转为落盘，无需重启调用方。
 *
 * @param scope - 业务 scope（如 `dasep-archive` / `dasep-logs-upload`），未传用 `dasep`。
 */
export function getDefaultLogger(scope = 'dasep'): ILogger {
    return makeLazyLogger(() => {
        if (root !== null) {
            if (cacheForRoot !== root) {
                childCache.clear()
                cacheForRoot = root
            }
            const hit = childCache.get(scope)
            if (hit !== undefined) return hit
            const made = root.child(scope)
            childCache.set(scope, made)
            return made
        }
        if (!warned) {
            warned = true
            console.warn('[dasep-log] 进程未调用 initDefaultLogger()，日志仅输出控制台（不写文件）——请在进程启动处绑定')
        }
        return consoleFallback.child(scope)
    }, scope)
}

/**
 * 惰性 logger：所有方法在**调用时**才解析真实 logger，`child()` 同样惰性（模块顶层
 * `getDefaultLogger(...).child(...)` 也因而不会错过启动处的绑定）。
 */
function makeLazyLogger(resolve: () => ILogger, scope: string): ILogger {
    return {
        scope,
        trace: (message, fields) => resolve().trace(message, fields),
        debug: (message, fields) => resolve().debug(message, fields),
        info: (message, fields) => resolve().info(message, fields),
        warn: (message, fields) => resolve().warn(message, fields),
        error: (message, fields) => resolve().error(message, fields),
        child: (childScope) =>
            childScope ? makeLazyLogger(() => resolve().child(childScope), `${scope}.${childScope}`) : makeLazyLogger(resolve, scope),
    }
}

/** 构建 console 兜底 logger：格式统一（`[scope] level msg`），但不落盘。 */
function makeFallback(scope: string): ILogger {
    const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>): void => {
        const line = `[${scope}] ${level} ${message}${fields !== undefined && Object.keys(fields).length > 0 ? ` ${JSON.stringify(fields)}` : ''}`
        if (level === 'error') console.error(line)
        else if (level === 'warn') console.warn(line)
        else if (level === 'debug' || level === 'trace') console.debug(line)
        else console.log(line)
    }
    return {
        scope,
        trace: (message, fields) => emit('trace', message, fields),
        debug: (message, fields) => emit('debug', message, fields),
        info: (message, fields) => emit('info', message, fields),
        warn: (message, fields) => emit('warn', message, fields),
        error: (message, fields) => emit('error', message, fields),
        child: (childScope) => (childScope ? makeFallback(childScope.startsWith('dasep-') ? childScope : `${scope}.${childScope}`) : makeFallback(scope)),
    }
}

const consoleFallback = makeFallback('dasep')
