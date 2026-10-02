/**
 * 日志工厂（dasep-storage / log）
 *
 * 宿主启动时用这里的函数组装"配置 → sink → logger"，
 * 内部模块（file-log-store.ts）不感知配置文件。
 */

import {
    createLogger,
    DEFAULT_LOG_CONFIG,
    getLogRoot,
    normalizeLogConfig,
    type ConfigValue,
    type IConfigService,
    type ILogger,
    type ILogConfig,
    type ILogSink,
    type ILoggerErrorEvent,
} from 'dasep-common'
import { FileLogStore, type IFileLogStoreOptions } from './file-log-store.ts'

export type { IFileLogStoreOptions }

/** 创建日志存储的入参 */
export type LogFactoryOptions = Partial<IFileLogStoreOptions> & {
    config?: ILogConfig
    profileId?: string
    /** error 级钩子（透传 createLogger，供 ErrorReporter 收口；见 log/logger.ts）。 */
    onError?: (event: ILoggerErrorEvent) => void
}

/**
 * 创建文件日志存储（log.zh.md §3 / §6）。
 * 落点默认 getLogRoot()，多 Profile 传 profileId 走独立目录（§6.6 / L-11）。
 */
export function createFileLogStore(opts?: LogFactoryOptions): FileLogStore {
    return new FileLogStore({
        logRoot: opts?.logRoot ?? getLogRoot(opts?.profileId),
        config: opts?.config ?? DEFAULT_LOG_CONFIG,
        clock: opts?.clock,
        pid: opts?.pid ?? process.pid,
        quiet: opts?.quiet,
    })
}

/**
 * 从 ~/.dasep/config/app.json 的 logging 节点构造 ILogConfig。
 *
 * **两阶段时序**（log.zh.md §5 / config.zh.md §0 约束 5）：
 *   阶段一  FileLogStore 先用 DEFAULT_LOG_CONFIG 建起来（此时配置服务尚未就绪）
 *   阶段二  配置服务就绪后调本函数覆盖
 *
 * 入参刻意是 `IConfigService`（只有 `readGlobal`）而不是可写的 `IAppConfigStore`：
 * 后者带 `set`/`write`，等于把 app.json 的写能力递给日志工厂，
 * 与「app.json 系统只读」冲突。
 *
 * 读不到 / 字段非法时回落 DEFAULT_LOG_CONFIG，不抛错——
 * 日志配置坏掉不能阻止应用启动。
 */
export async function loadLogConfig(configService: IConfigService): Promise<ILogConfig> {
    try {
        const app = await configService.readGlobal<{ logging?: ConfigValue }>()
        return normalizeLogConfig(app?.logging)
    } catch {
        return DEFAULT_LOG_CONFIG
    }
}

/**
 * 一步组装日志：读 app.json → 建 store → 造根 logger。
 * 返回的 logger 供**宿主 / sys** 使用（scope 默认 `dasep`）。
 * 插件请走 {@link createPluginLogger}，别拿根 logger 再 child(pluginId)。
 */
export async function bootstrapLogger(
    configService: IConfigService,
    scope = 'dasep',
    opts?: LogFactoryOptions,
): Promise<{ store: FileLogStore; logger: ILogger }> {
    const config = await loadLogConfig(configService)
    const store = createFileLogStore({ ...opts, config })
    return { store, logger: createLogger(store, scope, { clock: opts?.clock, onError: opts?.onError }) }
}

/**
 * 给单个插件造 logger：**scope 固定为 pluginId**（如 `dasep-audit`）。
 *
 * 插件写日志的唯一正规入口（log.zh.md §3「把 ILogger 注入插件 ctx」）：
 *
 *   const { store } = await bootstrapLogger(configService)    // 宿主启动一次
 *   ctx.dasepLogger = createPluginLogger(store, 'dasep-audit')
 *
 * scope 用 pluginId 而非 `dasep.<pluginId>`：app.json 的 `logging.overrides`
 * 以插件 id 为键（§5.2），scope 与键同形用户才能不看文档就配对。
 * 插件内 `child('worker')` 得到 `dasep-audit.worker`，仍被 `dasep-audit` 覆盖
 * （resolveThreshold 逐级截前缀）。
 */
export function createPluginLogger(
    sink: ILogSink,
    pluginId: string,
    opts?: { clock?: () => number; onError?: (event: ILoggerErrorEvent) => void },
): ILogger {
    return createLogger(sink, pluginId, opts)
}
