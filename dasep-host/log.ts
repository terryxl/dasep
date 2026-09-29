import type { IConfigService, ILogger, ILogSink } from 'dasep-common'
import { bootstrapLogger, type LogFactoryOptions } from '../dasep-storage/src/log/factory.ts'
import { createConfigService } from '../dasep-storage/src/config/factory.ts'

/**
 * host —— 宿主日志装配（LOG.zh.md §3）。
 *
 * 桌面版启动时 `setupHostLogging` 一步组装：读 app.json logging → 建 FileLogStore →
 * 造宿主根 logger（scope `dasep-host`）。**插件的 `ctx.dasepLogger` 不在这里注入**，由
 * 插件加载器 `loader.ts` 加载每个插件时，用同一 store 调 `createPluginLogger(store, pluginId)`
 * 逐插件注入（scope = pluginId，保证 `logging.overrides` 以插件 id 为键能配对）。
 *
 * 宿主自身（bootstrap / init / login / refresh）用返回的 `hostLogger`（scope `dasep-host`），
 * message 不再带 `[xxx]` 前缀——归属由 scope 承载。
 */

/** 宿主日志装配结果。 */
export interface HostLogging {
    /** 全局日志 sink（FileLogStore），loader 为每个插件 createPluginLogger 复用。 */
    store: ILogSink
    /** 宿主 / sys 用根 logger（scope = dasep-host）。 */
    hostLogger: ILogger
}

/**
 * 一步组装宿主日志。configDir 缺省时 createConfigService 走默认目录读 app.json。
 * 日志配置读不到 / 非法时回落 DEFAULT_LOG_CONFIG，不抛错（见 factory.loadLogConfig）。
 * opts 透传 createFileLogStore（如 `logRoot` 指定落点，测试 / 多 Profile 用）。
 */
export async function setupHostLogging(configDir?: string, opts?: LogFactoryOptions): Promise<HostLogging> {
    const cs = createConfigService(configDir ? { configDir } : {})
    const { store, logger } = await bootstrapLogger(cs, 'dasep-host', opts)
    return { store, hostLogger: logger }
}

export type { IConfigService }
