import type { DasepContext, DasepPluginAdmin, ILoggerErrorEvent } from 'dasep-common'
import { errText, initDefaultLogger, logEnter, logExit } from 'dasep-common'
import type { CreateDasepVectorsConfig } from '../dasep-storage/src/vector/factory.ts'
import { setupHostLogging, type HostLogging } from './log.ts'
import { bootstrapDasepContext, type BootstrapResult } from './bootstrap.ts'
import { loadPlugins, type LoadedPlugin } from './loader.ts'
import { installGlobalErrorHandler, type GlobalErrorHandler } from './errors.ts'
import {
    createConfigService,
    getRepoConfigDir,
    resolveConfigDir,
} from '../dasep-storage/src/config/factory.ts'

/** `startDasep` 一次启动的装配选项。 */
export interface StartDasepOptions {
    /** 仓库根（loader 解析插件 name 相对路径），默认 `process.cwd()`。 */
    root?: string
    /** 配置目录（setupHostLogging 与 bootstrapDasepContext 的 configDir 共用）；缺省走默认目录。 */
    configDir?: string
    /** 授权快照存储目录（bootstrap）。 */
    authorizationSnapshotDir?: string
    /** 摄取增量状态存储目录（bootstrap，doc-pipeline 指纹/lastScan 落盘）。 */
    docIngestStateDir?: string
    /** 知识库本地索引存储目录（bootstrap，BM25 + 溯源映射）。 */
    knowledgeIndexDir?: string
    /** 插件管理面（bootstrap，注入 `ctx.dasepPluginAdmin`）。 */
    pluginAdmin?: DasepPluginAdmin
    /** 个人偏好装配（bootstrap）：默认 true（getDbRoot），传字符串覆盖目录，false 不注入。 */
    preference?: boolean | string
    /** 向量装配（bootstrap）：`true` = 工厂读 `config/app.json` 的 vector 段，或传 {@link CreateDasepVectorsConfig} 覆盖。 */
    vectors?: CreateDasepVectorsConfig | boolean
    /** 本地 UI ws server 装配（bootstrap 透传）：默认 true；传 false 关闭（测试 / 无 UI 场景）。 */
    uiWs?: boolean | { host?: string; port?: number }
    /** 网络统一检测装配（bootstrap 透传）：默认 true；传 false 关闭（测试 / 单机无网）。 */
    network?: boolean | { baseUrl?: string; probeIntervalMs?: number; probeTimeoutMs?: number }
    /** 错误收口装配（bootstrap 透传）：默认 true；传 false 关闭（测试）。 */
    errorReport?: boolean | { enabled?: boolean; maxBatch?: number; intervalMs?: number; clientVersion?: string }
    /** 是否装配内存机密存储（bootstrap，默认 true）。 */
    secrets?: boolean
    /** 日志落点目录（默认 `getLogRoot()`；测试隔离 / 多 Profile 用）。 */
    logRoot?: string
    /** 插件 config 覆盖（键为插件 id，透传 loadPlugins）。 */
    pluginConfigs?: Record<string, Record<string, unknown>>
    /** manifest 文本；缺省读 `<root>/dasep.patch.yml`（透传 loadPlugins）。 */
    manifest?: string
    /** 致命错误回调（桌面壳弹窗 / 输出），透传 `installGlobalErrorHandler`。 */
    onFatal?: (error: unknown) => void
}

/** `startDasep` 的装配结果（含日志 / bootstrap 实例 / 插件加载结果）。 */
export interface StartDasepResult {
    logging: HostLogging
    bootstrap: BootstrapResult
    plugins: LoadedPlugin[]
    /** 已安装的全局错误处理器（宿主关闭时应 dispose）。 */
    errorHandler: GlobalErrorHandler
}

/**
 * host —— 宿主启动收口（桌面版打开 / 登录流程的第一步）。
 *
 * 三步一次接线（顺序即依赖序）：
 *  1. **日志** `setupHostLogging`：bootstrapLogger 建全局 sink + 宿主根 logger（scope `dasep-host`）；
 *     紧随其后（1.6）对本地配置 `~/.dasep/config` 做**播种 / 合并覆盖**——安装 / 升级补进模板
 *     新增项但绝不吃掉用户手改（`ensureConfigFiles()`，见 CHECKLIST.md §B）；
 *  2. **服务装配** `bootstrapDasepContext`：注入 `ctx.dasepLogger`（宿主）+ secrets / config /
 *     授权快照 / 插件管理面 / 向量面；
 *  3. **插件加载** `loadPlugins`：逐插件注入 `ctx.dasepLogger`（scope=pluginId）并挂载。
 *
 * 之后由桌面版按 CHECKLIST.md §I 继续调 `loginAndInit` / `initSession`（登录与初始化编排）。
 * 返回各步产物供宿主登记 / 清理（vectors 需 `close()`、logging.store 需 `flush()`）。
 *
 * 日志：入口 / 出口 + 每步耗时 / 结果都落 app.log；且**日志就绪即 `initDefaultLogger`**，
 * 这样本函数后续步骤（loader / bootstrap）里走进程级默认 logger 的库代码也写文件（不再裸 console）。
 */
export async function startDasep(
    ctx: DasepContext,
    opts: StartDasepOptions = {},
): Promise<StartDasepResult> {
    const where = { file: 'host/start.ts', fn: 'startDasep' }
    const startedAt = Date.now()

    // 1) 日志先于一切：后续装配 / 挂载的日志都依赖 sink 与宿主 logger。
    //    error 级钩子：经 ctx.dasepErrorReporter（bootstrap 装配）代理收口（分级上抛 UI + 批量上云）。
    //    bootstrap 前 error 未装配 → 代理判空跳过（落盘照常）。
    const onError = (event: ILoggerErrorEvent) => ctx.dasepErrorReporter?.handleError(event)
    const logging = await setupHostLogging(opts.configDir, {
        ...(opts.logRoot ? { logRoot: opts.logRoot } : {}),
        onError,
    })

    // 日志就绪即绑定进程级默认 logger（`getDefaultLogger` 的回落点）：
    // 让后续 loader / bootstrap / 各库模块（dasep-core 等）——以及 startup 期间的错误——
    // 都写进同一份 app.log，而不是 console 兜底。
    initDefaultLogger(logging.hostLogger)
    logEnter(logging.hostLogger, where, { root: opts.root ?? process.cwd(), configDir: opts.configDir ?? '(默认)' })

    // 1.5) 全局错误处理：日志就绪即挂——此后任何逃逸到顶层的未捕获异常 / rejection 都被兜底
    const errorHandler = installGlobalErrorHandler({
        sink: logging.store,
        logger: logging.hostLogger,
        onFatal: opts.onFatal,
    })

    // 1.6) 本地配置（`~/.dasep/config`）播种 / 合并：目标不存在按模板建；已存在则**合并覆盖**
    //      （用户已有值优先、模板新增默认键补入）——安装 / 升级都不会吃掉用户对 app.json 的手改
    //      （CHECKLIST.md §B）。失败只 warn 不阻断启动（配置问题不得阻断启动）。
    //      注意跳过仓库 `config/`：dev 未播种时 resolveConfigDir() 会回落到它，那是源码工作树，
    //      按模板键序改写会弄脏 git；dev 侧的合并由 dev-all 的 ensureRuntimeConfig() 负责。
    try {
        const configDir = resolveConfigDir(opts.configDir ? { configDir: opts.configDir } : {})
        if (configDir !== getRepoConfigDir()) {
            await createConfigService({ configDir }).ensureConfigFiles()
            logging.hostLogger.debug('本地配置播种/合并完成', { configDir })
        } else {
            logging.hostLogger.debug('本地配置播种跳过（仓库 config/ 直读，避免弄脏 git）')
        }
    } catch (error) {
        logging.hostLogger.warn(`本地配置播种/合并失败（不阻断启动）：${errText(error)}`)
    }

    // 2) 服务装配：宿主 logger 注入 ctx.dasepLogger，其余服务按 opts 注入
    const bootstrap = await bootstrapDasepContext(ctx, {
        secrets: opts.secrets,
        configDir: opts.configDir,
        authorizationSnapshotDir: opts.authorizationSnapshotDir,
        docIngestStateDir: opts.docIngestStateDir,
        knowledgeIndexDir: opts.knowledgeIndexDir,
        pluginAdmin: opts.pluginAdmin,
        preference: opts.preference,
        vectors: opts.vectors,
        uiWs: opts.uiWs,
        network: opts.network,
        errorReport: opts.errorReport,
        logger: logging.hostLogger,
    })

    // 3) 插件加载：每个插件子 ctx 注入 scope=pluginId 的 dasepLogger（挂同一 error 钩子），再挂载 apply
    const plugins = await loadPlugins(ctx, {
        root: opts.root,
        manifest: opts.manifest,
        configs: opts.pluginConfigs,
        logStore: logging.store,
        onError,
    })

    const failed = plugins.filter((p) => !p.ok)
    logExit(logging.hostLogger, where, startedAt, {
        plugins: plugins.length,
        failed: failed.length,
    })
    return { logging, bootstrap, plugins, errorHandler }
}
