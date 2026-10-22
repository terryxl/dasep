import type {
    DasepContext,
    IAuthorizationSnapshotStore,
    IAppConfigStore,
    IMemorySecretStore,
    IPreferenceStore,
    DasepPluginAdmin,
    IDasepVectors,
    DasepEmbeddingSource,
    IConfigService,
    ILogger,
    IDocIngestStateStore,
    DasepKnowledgeIndexStore,
    DasepCommandService,
    UiMessageBridge,
    DasepNetworkMonitor,
    DasepErrorReporter,
} from 'dasep-common'
import { logEnter, logExit } from 'dasep-common'
import {
    normalizePreferenceConfig,
    createCommandService,
    BUILTIN_COMMANDS,
    NETWORK_ONLINE_EVENT,
    NETWORK_OFFLINE_EVENT,
    UI_KIND,
    UI_CHANNELS,
    type ConfigValue,
} from 'dasep-common'
import { createMemorySecretStore } from '../dasep-storage/src/secret/factory.ts'
import { createConfigService, createConfigStore } from '../dasep-storage/src/config/factory.ts'
import { createAuthorizationSnapshotStore } from '../dasep-storage/src/authorization/factory.ts'
import { createDocIngestStateStore } from '../dasep-storage/src/ingest/factory.ts'
import { createKnowledgeIndexStore } from '../dasep-storage/src/knowledge-index/factory.ts'
import { createPreferenceStore } from '../dasep-storage/src/preference/factory.ts'
import { createDasepVectors, type CreateDasepVectorsConfig } from '../dasep-storage/src/vector/factory.ts'
import { UiMessageBus } from '../dasep-core/src/ui/UiMessageBus.ts'
import { UIWsServer, DEFAULT_UI_WS_PORT } from '../dasep-core/src/ws/UIWsServer.ts'
import { NetworkMonitor } from '../dasep-core/src/network/NetworkMonitor.ts'
import { ErrorReporter } from '../dasep-core/src/error/ErrorReporter.ts'
import { getMerchantGlobalConfig } from '../dasep-core/src/config/merchant-config.ts'
import { FileErrorStore } from '../dasep-storage/src/error/file-error-store.ts'
import { getSession, identityOf } from 'dasep-common'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { load } from 'js-yaml'

/**
 * host —— 宿主装配层（非插件层，可依赖 `dasep-storage` 与各插件）。
 *
 * 桌面版启动时把「已写好的模型 / 授权 / 遥测链路 + dasep-manager 门面」真正接通：
 * 那些只有类型、没有生产者的 ctx 服务（dasepSecrets / dasepConfig /
 * dasepAuthorizationSnapshot / dasepPluginAdmin）在这里装配注入。
 *
 * ## 为什么是独立目录而不是插件
 *
 * 插件架构约束「插件唯一可依赖 `dasep-common`，不得 import `dasep-storage`」（§3.2）。
 * 但 secrets / config / 快照 store 的实例只能由 `dasep-storage` 的工厂创建，所以装配
 * 必须放在**插件之外的宿主层**——这里可以自由 import `dasep-storage` 与各插件，是
 * 桌面版启动路径上的胶水层。
 *
 * 单机 / 云端语义：装配的都是纯本地能力（内存机密、本机配置、授权快照），单机同样
 * 需要；`dasepVectors` 装配与插件加载器另作一期，不在此模块。
 */

/** bootstrap 可选装配项。全字段可选：不传则对应 ctx 服务保持 undefined（单机精简）。 */
export interface BootstrapOptions {
    /**
     * 是否创建并注入内存机密存储 `ctx.dasepSecrets`（默认 true）。
     * 云端统管 Key 的真值落点，单机也用（自配 Key 走 credentials-local，此字段可留空）。
     */
    secrets?: boolean
    /** 配置存储目录。传入则注入 `ctx.dasepConfig`（JsonConfigStore，app section）。 */
    configDir?: string
    /** 授权快照存储目录。传入则注入 `ctx.dasepAuthorizationSnapshot`。 */
    authorizationSnapshotDir?: string
    /** 摄取增量状态存储目录。传入则注入 `ctx.dasepDocIngestState`（doc-pipeline 指纹/lastScan 落盘）。 */
    docIngestStateDir?: string
    /** 知识库本地索引存储目录。传入则注入 `ctx.dasepKnowledgeIndex`（BM25 + 溯源映射）。 */
    knowledgeIndexDir?: string
    /** 插件管理面（cordis runtime 能力，由宿主提供），注入 `ctx.dasepPluginAdmin`。 */
    pluginAdmin?: DasepPluginAdmin
    /**
     * 宿主根 logger（scope `dasep-host`，来自 {@link ../log.ts|setupHostLogging}）。
     * 提供则注入 `ctx.dasepLogger`；插件的 dasepLogger 由 loader 逐插件注入，不在此处。
     */
    logger?: ILogger
    /**
     * 个人偏好存储装配。默认 `true`（目录取 `getDbRoot()`，即 `~/.dasep/storage`，
     * 注入 `ctx.dasepPreference`——每次 LLM 调用注入偏好的来源）；传字符串覆盖目录；
     * 传 `false` 不注入。
     */
    preference?: boolean | string
    /** 向量聚合面装配。传 `true` 用默认（工厂读 `config/app.json` 的 `vector` 段建本地，
     * 云端由注入的 cloud 配置决定，缺省 InactiveVectorStore）；或传
     * {@link CreateDasepVectorsConfig} 覆盖。注入 `ctx.dasepVectors`。
     *
     * 本地=个人知识库（始终真建，Qdrant 优先 / sqlite 降级）；云端=商户级共享（连 SaaS
     * 向量接口，不直连向量库）；未接 SaaS 时云端为空句柄（active:false）。合并召回在
     * `ctx.dasepVectors.query`。单机本地 embedding 属摄取链（doc-pipeline）职责，不在装配。
     */
    vectors?: CreateDasepVectorsConfig | boolean
    /**
     * 本地 UI ws server 装配（UI 上抛真实传输，host 级）。默认 `true`（生产监听
     * `ui.localWsPort`，见 {@link resolveUiWsPort}）；传 `false` 不装配（测试 / 无 UI 场景，
     * 桥仍装配、UI 上抛回落进程内事件）；传对象覆盖 host / port。
     */
    uiWs?: boolean | { host?: string; port?: number }
    /**
     * 网络统一检测装配（`ctx.dasepNetwork`）。默认 `true`；传 `false` 不装配（测试 / 单机无网）；
     * 传对象覆盖探测目标（缺省读 `saas.baseUrl`）/ 间隔 / 阈值。
     */
    network?: boolean | { baseUrl?: string; probeIntervalMs?: number; probeTimeoutMs?: number }
    /**
     * 错误收口装配（`ctx.dasepErrorReporter`）。默认 `true`；传 `false` 不装配；
     * 传对象覆盖 uploadEnabled / maxBatch / intervalMs（缺省读 app.json `errorReport`）。
     */
    errorReport?: boolean | { enabled?: boolean; maxBatch?: number; intervalMs?: number; clientVersion?: string }
}

/** bootstrap 实际创建的实例，供宿主登记 / 清理用。 */
export interface BootstrapResult {
    dasepSecrets?: IMemorySecretStore
    dasepConfig?: IAppConfigStore
    dasepAuthorizationSnapshot?: IAuthorizationSnapshotStore
    dasepDocIngestState?: IDocIngestStateStore
    dasepKnowledgeIndex?: DasepKnowledgeIndexStore
    dasepPreference?: IPreferenceStore
    dasepVectors?: IDasepVectors
    dasepCommands?: DasepCommandService
    /** UI 上抛桥（发侧，宿主装配）。 */
    dasepUi?: UiMessageBridge
    /** 本地 UI ws server（host 装配，**不进 ctx**；宿主登记用于进程退出时 close）。 */
    dasepUiServer?: UIWsServer
    /** 网络统一检测（host 装配；宿主退出时 `stop()`）。 */
    dasepNetwork?: DasepNetworkMonitor
    /** 错误收口（host 装配 `dasep-core/error/ErrorReporter`，经 `ILogger.onError` 代理收口）。 */
    dasepErrorReporter?: DasepErrorReporter
}

/**
 * 装配 dasep 服务到 ctx。重复调用幂等（已注入的不重复覆盖，除非 opts 重新传入对应项）。
 * 返回本次实际创建的实例；宿主可据此在退出时清理（secrets 无盘可清；vectors 需 `close()`）。
 */
export async function bootstrapDasepContext(
    ctx: DasepContext,
    opts: BootstrapOptions = {},
): Promise<BootstrapResult> {
    const result: BootstrapResult = {}

    // 宿主根 logger 注入：scope = dasep-host（宿主层日志入口；插件的由 loader 注入）
    if (opts.logger && !ctx.dasepLogger) {
        ctx.dasepLogger = opts.logger
    }

    const where = { file: 'host/bootstrap.ts', fn: 'bootstrapDasepContext' }
    const startedAt = Date.now()
    logEnter(ctx.dasepLogger, where)

    if (opts.secrets !== false && !ctx.dasepSecrets) {
        const s = createMemorySecretStore()
        ctx.dasepSecrets = s
        result.dasepSecrets = s
        ctx.dasepLogger?.info('内存机密存储已装配（DEK / access_token）')
    }

    if (opts.configDir && !ctx.dasepConfig) {
        const c = createConfigStore({ configDir: opts.configDir })
        ctx.dasepConfig = c
        result.dasepConfig = c
        ctx.dasepLogger?.info(`[bootstrap] 配置存储已装配（${opts.configDir}）`)
    }

    if (opts.authorizationSnapshotDir && !ctx.dasepAuthorizationSnapshot) {
        const a = createAuthorizationSnapshotStore({ storageDir: opts.authorizationSnapshotDir })
        ctx.dasepAuthorizationSnapshot = a
        result.dasepAuthorizationSnapshot = a
        ctx.dasepLogger?.info(`[bootstrap] 授权快照存储已装配（${opts.authorizationSnapshotDir}）`)
    }

    if (opts.docIngestStateDir && !ctx.dasepDocIngestState) {
        const i = createDocIngestStateStore({ storageDir: opts.docIngestStateDir })
        ctx.dasepDocIngestState = i
        result.dasepDocIngestState = i
        ctx.dasepLogger?.info(`[bootstrap] 摄取状态存储已装配（${opts.docIngestStateDir}）`)
    }

    if (opts.knowledgeIndexDir && !ctx.dasepKnowledgeIndex) {
        const k = createKnowledgeIndexStore({ storageDir: opts.knowledgeIndexDir })
        await k.load() // 重建内存倒排（损坏→空索引，不抛错）
        ctx.dasepKnowledgeIndex = k
        result.dasepKnowledgeIndex = k
        ctx.dasepLogger?.info(`[bootstrap] 知识库本地索引已装配（${opts.knowledgeIndexDir}）`)
    }

    if (opts.pluginAdmin) {
        ctx.dasepPluginAdmin = opts.pluginAdmin
        ctx.dasepLogger?.info('插件管理面已装配')
    }

    // 个人偏好：默认装配（getDbRoot），单机 / 云端都需要——每次 LLM 调用注入偏好。
    // 启动级开关 `preference.enabled=false` 则不装配（整个偏好系统禁用）。
    if (opts.preference !== false && !ctx.dasepPreference) {
        const prefEnabled = await resolvePreferenceEnabled(opts.configDir)
        if (!prefEnabled) {
            ctx.dasepLogger?.info('[bootstrap] 个人偏好已禁用（preference.enabled=false），不装配')
        } else {
            const dir = typeof opts.preference === 'string' ? opts.preference : undefined
            const p = createPreferenceStore(dir ? { storageDir: dir } : {})
            ctx.dasepPreference = p
            result.dasepPreference = p
            ctx.dasepLogger?.info(`[bootstrap] 个人偏好已装配（${p.filePath}）`)
        }
    }

    // 命令注册表：与 UI 解耦的纯命令契约（dasep-common/src/command）。
    // 装配即注册内置命令（/preference 等）；适配层（DSH inputTriggers / 自研 UI）
    // 作为 UI 侧消费方后置接入，命令本身不感知 UI。
    if (!ctx.dasepCommands) {
        const commands = createCommandService()
        for (const desc of BUILTIN_COMMANDS) commands.register(desc)
        ctx.dasepCommands = commands
        result.dasepCommands = commands
        ctx.dasepLogger?.info(
            `[bootstrap] 命令注册表已装配（${BUILTIN_COMMANDS.length} 条内置命令：${commands.groups().join(', ')}）`,
        )
    }

    // UI 上抛桥（发侧）：所有"往 UI 抛"的消息经 `ctx.dasepUi.push(dto)` 发出。
    // 传输：**本地 UI ws server**（host 装配，不进 ctx）——`push` 经 transport 广播给前端；
    // 同时发进程内事件 `dasep/ui/message`（订阅 / 降级兜底）。单机也需要（本地 UI 展示）。
    // 端口占用等启动失败 → 记 warn 降级：桥仍装配，UI 上抛回落进程内事件（不崩、不丢进程内）。
    if (!ctx.dasepUi) {
        let uiServer: UIWsServer | undefined
        if (opts.uiWs !== false) {
            try {
                const uiCfg = typeof opts.uiWs === 'object' ? opts.uiWs : {}
                const port = uiCfg.port ?? (await resolveUiWsPort(opts.configDir))
                uiServer = new UIWsServer({ host: uiCfg.host, port })
                await uiServer.start()
                ctx.dasepLogger?.info(`[bootstrap] 本地 UI ws server 已启动（${uiServer.host}:${uiServer.boundPort ?? uiServer.port}）`)
            } catch (err) {
                uiServer = undefined
                ctx.dasepLogger?.warn(
                    `[bootstrap] 本地 UI ws server 启动失败，UI 上抛回落进程内事件：${(err as Error)?.message ?? String(err)}`,
                )
            }
        }
        const ui = new UiMessageBus(
            (ev, dto) => ctx.emit(ev, dto),
            uiServer ? dto => uiServer.broadcast(dto) : null,
        )
        ctx.dasepUi = ui
        result.dasepUi = ui
        if (uiServer) result.dasepUiServer = uiServer
        ctx.dasepLogger?.info(
            uiServer ? '[bootstrap] UI 上抛桥已装配（本地 ws + 进程内事件）' : '[bootstrap] UI 上抛桥已装配（进程内事件，本地 ws 未启用）',
        )
    }

    // 网络统一检测（断网 / 联网恢复）：OS 网卡 + 云端探测聚合判定 online/offline。
    // 状态变化 → 上抛 UI（network.offline / network.online）+ emit `dasep/network/online|offline`
    // 事件（各模块订阅自己恢复 / 降级，如云端 ws 重连）。断网闸门 `isOnline()` 由
    // `DasepHttpClient.networkGuard` 注入（离线短路，不发起请求）。
    if (opts.network !== false && !ctx.dasepNetwork) {
        const netCfg = opts.network === true ? {} : (opts.network ?? {})
        const monitor = new NetworkMonitor({
            baseUrl: netCfg.baseUrl ?? (await resolveSaasBaseUrl(opts.configDir)),
            probeIntervalMs: netCfg.probeIntervalMs,
            probeTimeoutMs: netCfg.probeTimeoutMs,
        })
        const unsub = monitor.on('change', (status) => {
            const online = status === 'online'
            ctx.dasepUi?.push({
                kind: online ? UI_KIND.NETWORK_ONLINE : UI_KIND.NETWORK_OFFLINE,
                level: online ? 'info' : 'warn',
                title: online ? '网络已恢复' : '网络已断开',
                message: online ? '已重新联网，相关服务将自动恢复' : '已断网，云端请求将暂停',
                channel: UI_CHANNELS.system,
            })
            ctx.emit(online ? NETWORK_ONLINE_EVENT : NETWORK_OFFLINE_EVENT, { online })
            ctx.dasepLogger?.[online ? 'info' : 'warn'](
                `[bootstrap] 网络状态：${online ? 'online（联网，已恢复）' : 'offline（断网，云端请求暂停）'}（已上抛 UI + 事件）`,
            )
        })
        monitor.start()
        ctx.dasepNetwork = monitor
        result.dasepNetwork = monitor
        ctx.dasepLogger?.info('[bootstrap] 网络统一检测已装配（OS 网卡 + 云端探测）')
    }

    // 错误收口（分级上抛 UI + 批量上报云端）：经 `ILogger.onError` 代理（start.ts / loader 注入）
    // 收口所有 error。云端上报开关：**商户全局配置优先**（host 启动拉取，见 start-host.ts），
    // 未拉取/拉取失败回落 app.json `errorReport.enabled`，再回落默认 true（上传）。
    // 落盘缓冲 ~/.dasep/log/error.json（FileErrorStore）。仅本地上抛不受开关影响。
    if (opts.errorReport !== false && !ctx.dasepErrorReporter) {
        const cfg = opts.errorReport === true ? {} : (opts.errorReport ?? {})
        const errCfg = await resolveErrorReportConfig(opts.configDir)
        const localEnabled = cfg.enabled ?? errCfg.enabled
        const reporter = new ErrorReporter({
            pushUi: dto => ctx.dasepUi?.push(dto),
            getSdk: () => ctx.dasepLogSdk,
            getIdentity: () => {
                const id = identityOf(getSession())
                return id || undefined
            },
            isOnline: () => ctx.dasepNetwork?.isOnline() ?? true,
            onOnline: cb => {
                if (!ctx.dasepNetwork) return () => {}
                return ctx.dasepNetwork.on('change', s => { if (s === 'online') cb() })
            },
            logger: opts.logger,
            clientVersion: errCfg.clientVersion ?? cfg.clientVersion,
            store: await FileErrorStore.create(),
            uploadEnabled: localEnabled,
            // 商户全局配置（云端管控）优先；未拉取回落本地配置，默认 true=上传
            isUploadEnabled: () => getMerchantGlobalConfig()?.errorUploadEnabled ?? localEnabled ?? true,
            maxBatch: cfg.maxBatch ?? errCfg.maxBatch,
            intervalMs: cfg.intervalMs ?? errCfg.intervalMs,
        })
        reporter.start()
        ctx.dasepErrorReporter = reporter
        result.dasepErrorReporter = reporter
        ctx.dasepLogger?.info(
            `[bootstrap] 错误收口已装配（云端上报：${reporter.uploadEnabled ? '开启' : '关闭'}，批量 ${reporter.maxBatch} 条 / ${Math.round(reporter.intervalMs / 1000)}s）`,
        )
    }

    if (opts.vectors && !ctx.dasepVectors) {
        const cfg = opts.vectors === true ? {} : opts.vectors
        // embedding 源：显式传了用显式；否则读 config——**本机优先**：外置接口已配→external，
        // 未配但 saas.baseUrl 非空→预期云端企业 embedding→cloud；否则 none→本地库不启用
        let embedding = cfg.embedding
        if (embedding === undefined) {
            const cs = cfg.configService ?? createConfigService(opts.configDir ? { configDir: opts.configDir } : {})
            embedding = (await detectEmbeddingSource(cs)) ?? 'none'
        }
        const v = await createDasepVectors({ ...cfg, embedding })
        ctx.dasepVectors = v
        result.dasepVectors = v
        ctx.dasepLogger?.info(
            `[bootstrap] 向量面已装配（embedding 源：${describeEmbeddingSource(embedding)}）`,
        )
    }

    logExit(ctx.dasepLogger, where, startedAt, {
        services: Object.keys(result).join(','),
    })
    return result
}

/**
 * 从 `config/app.json` 判定可用 embedding 源（决定本地向量库 active）。
 *
 * 规则（**本机优先**）：`embedding.external` 配了 baseUrl → `external`（本地外置接口，
 * SaaS 用户也可在本机配，优先于云端企业 embedding）；否则 `saas.baseUrl` 非空 → `cloud`
 * （接入云端，预期登录后 registry 有企业 embedding）；否则无 embedding 源 → 返回 `undefined`
 * （调用方传 'none'，本地库不启用、显式降级）。
 *
 * 导出供测试与宿主独立判定。
 */
export async function detectEmbeddingSource(cs: IConfigService): Promise<DasepEmbeddingSource | undefined> {
    const g = await cs.readGlobal()
    // `embedding.external`：配了 baseUrl → external（本地外置接口，单机 RAG 靠它）
    const emb = g['embedding'] as Record<string, unknown> | undefined
    const ext = emb && typeof emb === 'object' ? (emb['external'] as Record<string, unknown> | undefined) : undefined
    if (ext && typeof ext === 'object') {
        const baseUrl = ext['baseUrl']
        if (typeof baseUrl === 'string' && baseUrl) {
            const src: DasepEmbeddingSource = { kind: 'external', baseUrl }
            if (typeof ext['apiKey'] === 'string' && ext['apiKey']) {
                ;(src as { apiKey?: string }).apiKey = ext['apiKey'] as string
            }
            if (typeof ext['model'] === 'string' && ext['model']) (src as { model?: string }).model = ext['model'] as string
            if (typeof ext['dimensions'] === 'number' && ext['dimensions']) {
                ;(src as { dimensions?: number }).dimensions = ext['dimensions'] as number
            }
            return src
        }
    }
    // 否则 `saas.baseUrl` 非空 → 接入云端，预期登录后 registry 有企业 embedding → cloud
    const saas = g['saas'] as Record<string, unknown> | undefined
    const saasBase = saas && typeof saas === 'object' ? saas['baseUrl'] : undefined
    if (typeof saasBase === 'string' && saasBase) return { kind: 'cloud' }
    return undefined
}

/**
 * 读 `preference.enabled`（启动级开关）。优先级：
 *   1. 桌面端设置覆盖——`~/.dasep/dasep-desktop/config.yml` 的 `preferenceEnabled`
 *      （用户经「设置 · 我的偏好」写入，见 store/preferenceSettingsStore.ts）；
 *   2. app.json 的 `preference.enabled`（默认 true，作为默认）；
 *   3. 读不出 / 无 configDir 一律视为启用（不抛错、不静默禁用——
 *      配置写坏不拖垮个人偏好）。
 */
async function resolvePreferenceEnabled(configDir?: string): Promise<boolean> {
    // 1) 桌面端设置覆盖（config.yml 的 preferenceEnabled 优先）
    try {
        const cfgPath = desktopConfigPath()
        if (existsSync(cfgPath)) {
            const parsed: unknown = load(readFileSync(cfgPath, 'utf8'))
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const v = (parsed as Record<string, unknown>).preferenceEnabled
                if (typeof v === 'boolean') return v
            }
        }
    } catch {
        // 配置读不出：回落 app.json，不致命
    }
    // 2) 回落 app.json 的 preference.enabled（默认 true）
    if (!configDir) return true
    try {
        const cs = createConfigService({ configDir })
        const app = await cs.readGlobal<{ preference?: ConfigValue }>()
        return normalizePreferenceConfig(app?.preference).enabled
    } catch {
        return true
    }
}

/** 桌面端偏好配置 yml 的绝对路径（与 dasep-config-file#resolveConfigPath 同口径：env 优先）。 */
function desktopConfigPath(): string {
    const fromEnv = process.env.DASEP_DESKTOP_CONFIG
    if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
    return join(homedir(), '.dasep', 'dasep-desktop', 'config.yml')
}

/** 日志用：把 DasepEmbeddingSource 或 'none' 描述成人话（不写 embedding 明文） */
function describeEmbeddingSource(src: DasepEmbeddingSource | 'none'): string {
    const kind = typeof src === 'string' ? src : src?.kind
    if (kind === 'none') return 'none（本地库不启用）'
    if (kind === 'cloud') return 'cloud（云端企业 embedding）'
    return 'external（本地外置接口）'
}

/**
 * 读云端 baseUrl（网络探测目标）：`config/app.json` 的 `saas.baseUrl`；读不出 / 无 configDir
 * 回落 `undefined`（单机只做 OS 网卡判定，不做云端探测）。不抛错。
 */
async function resolveSaasBaseUrl(configDir?: string): Promise<string | undefined> {
    if (!configDir) return undefined
    try {
        const cs = createConfigService({ configDir })
        const g = await cs.readGlobal<{ saas?: { baseUrl?: string } }>()
        const b = g?.saas?.baseUrl
        if (typeof b === 'string' && b) return b
    } catch {
        // 读失败回落 undefined（单机无云）
    }
    return undefined
}

/**
 * 读错误上报配置：`config/app.json` 的 `errorReport` 节点
 * （`enabled` / `maxBatch` / `intervalMs` / `clientVersion`）。
 * 读不出 / 无 configDir 回落默认（enabled true / 10 条 / 5 分钟）。不抛错。
 */
async function resolveErrorReportConfig(
    configDir?: string,
): Promise<{ enabled: boolean; maxBatch: number; intervalMs: number; clientVersion?: string }> {
    let enabled = true
    let maxBatch = 10
    let intervalMs = 300_000
    let clientVersion: string | undefined
    if (configDir) {
        try {
            const cs = createConfigService({ configDir })
            const g = await cs.readGlobal<{ errorReport?: { enabled?: boolean; maxBatch?: number; intervalMs?: number; clientVersion?: string } }>()
            const c = g?.errorReport
            if (c) {
                if (typeof c.enabled === 'boolean') enabled = c.enabled
                if (typeof c.maxBatch === 'number' && c.maxBatch > 0) maxBatch = Math.floor(c.maxBatch)
                if (typeof c.intervalMs === 'number' && c.intervalMs > 0) intervalMs = Math.floor(c.intervalMs)
                if (typeof c.clientVersion === 'string' && c.clientVersion) clientVersion = c.clientVersion
            }
        } catch {
            // 读失败回落默认
        }
    }
    return { enabled, maxBatch, intervalMs, clientVersion }
}

/**
 * 读本地 UI ws 端口：`config/app.json` 的 `ui.localWsPort`（合法端口号），缺省
 * {@link DEFAULT_UI_WS_PORT}。读不出 / 无 configDir 一律回落默认（不抛错）。
 */
async function resolveUiWsPort(configDir?: string): Promise<number> {
    if (!configDir) return DEFAULT_UI_WS_PORT
    try {
        const cs = createConfigService({ configDir })
        const g = await cs.readGlobal<{ ui?: { localWsPort?: number } }>()
        const p = g?.ui?.localWsPort
        if (typeof p === 'number' && Number.isInteger(p) && p > 0 && p < 65536) return p
    } catch {
        // 配置读失败回落默认端口
    }
    return DEFAULT_UI_WS_PORT
}
