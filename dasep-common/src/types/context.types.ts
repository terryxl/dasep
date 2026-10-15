import type { DasepHttpClient } from '../http/dasep-client.ts';
import type { ILogger } from '../log/log.types.ts';
import type { DasepModelConfigSdk, DasepModelRegistry } from './model.types.ts';
import type { DasepTelemetrySdk } from './telemetry.types.ts';
import type { DasepLogUploadSdk } from './log-upload.types.ts';
import type { DasepErrorReporter } from './error-reporter.types.ts';
import type { DasepAuthorizationSdk, DasepRbacService, IAuthorizationSnapshotStore } from '../permission-approval/authorization.types.ts';
import type { DasepPermissionSdk } from './permission.types.ts';
import type { DasepKnowledgeIngest, IDocIngestStateStore, DasepKnowledgeIndexStore } from '../doc/pipeline.types.ts';
import type { DasepRag } from '../doc/rag.types.ts';
import type { IDasepFacade, DasepPluginAdmin, DasepTelemetryCollector } from './facade.types.ts';
import type { IAppConfigStore } from './storage.types.ts';
import type { IMemorySecretStore } from './secret.types.ts';
import type { IDasepVectors } from './vector-store.types.ts';
import type { DshCredentialService, DshSettingsService, DshSystemPromptService } from './dsh-host.types.ts';
import type { IPreferenceStore } from './preference.types.ts';
import type { DasepCommandService } from '../command/command.types.ts';
import type { WebSocketLifecycle } from '../websocket/lifecycle.ts';
import type { UiMessageBridge } from '../ui/message.ts';
import type { DasepNetworkMonitor } from '../network/network.types.ts';

/**
 * dasep 插件看到的 cordis `Context` —— **结构化最小声明**。
 *
 * ## 为什么不 `import type { Context } from 'cordis'`
 *
 * dasep 插件挂进 DSH（DeepSeek harness）运行时，DSH 用 `@deepseek-ai/cordis@4`，
 * 而 dasep 仓库的 devDependency 是 `cordis@3`。若插件直接从 `cordis` 取 `Context` 类型，
 * 就会出现「类型面 v3 / 运行时 v4」的错位；将来若直接 import DSH 的包还会拿到第三套
 * 互相不兼容的 `Context` 类型。`Context` 还是 cordis 的 `@experimental` 面，不承诺稳定。
 *
 * 因此 dasep **自持一个结构化的 `DasepContext`**，不引用任何 cordis 类型：
 *  - 只声明 dasep 真正用到的成员（`logger` / `on` + 注入的服务），保持最小面；
 *  - 结构化类型与 cordis 主版本解耦，v3 / v4 的真实 Context 都能满足它；
 *  - 这正是 DSH 自己对宿主能力的推荐接法（见 `dsh-host.types.ts`）。
 *
 * ## 服务挂在对象上，不平铺进 ctx
 *
 * 注入的能力一律是 `ctx.<service>` 对象（`ctx.dasepTimer` / `ctx.dasepLogger` /
 * `ctx.dasepHttp` / `ctx.dasepModels` / `ctx.dasepVectors` / `ctx.dasepSettings` /
 * `ctx.dasepCredentials`），**不在 ctx 顶层平铺方法**。三个原因：
 *  1. 平铺等于把 DSH 某一版本的服务形状固化进本文件（见 {@link DasepContext.timer}）；
 *  2. DSH 的 mixin 是宿主可选行为，我们无权保证它一定装了；
 *  3. 顶层成员越少，`DasepContext` 对真实 Context 的结构化要求越松，
 *     宿主接入时需要满足的成员越少。
 *
 * ## 边界
 *
 * 这是**结构化子集**，不是 cordis 的完整 Context：
 *  - 本文件只保证 dasep 用到的成员有类型；插件若要用别的 cordis 成员，
 *    应先在本文件按“最小声明”补一条，而不是 `import type` 整个 cordis。
 *  - 宿主把真实的 cordis Context 传进插件 `apply(ctx, config)` 时，
 *    TypeScript 走的是结构化赋值：真实 Context 只要满足 `DasepContext` 的成员即可
 *    （v3/v4 都有 `logger` 与 `on`）。若将来真实 Context 的 `on` 泛型签名与本声明
 *    在宿主侧出现摩擦，只需在**宿主桥接处**加一次窄化 cast，不要把 cordis 类型引回插件面。
 */

/**
 * `ctx.logger`（DSH 内建 cordis logger）**已彻底移除**：业务日志一律走
 * {@link DasepContext.dasepLogger}（`ILogger`，scope 已含插件 id，见 log.zh.md §3）。
 * 真实 cordis Context 仍自带 `logger`，但结构化子集不再声明它，插件侧也不许用。
 */

/**
 * dasep 注入的 cordis 服务 + 插件用到的 cordis 内建面。
 * 五个 dasep 服务**全部可选**——本地单机模式下它们都不存在，调用方必须先判空。
 */
export interface DasepContext {
    /**
     * 订阅 cordis 事件，返回注销函数。
     * 结构化签名覆盖同步/异步/瀑布（waterfall，handler 第二参为 `next`）三种监听形态。
     * 注意：waterfall 监听器**必须调用 `next()`** 才会继续委托，否则短路整条链。
     */
    on(event: string, handler: (...args: any[]) => any): () => void
    /**
     * 发射 cordis 事件——hook-router 用它把翻译后的 dasep 钩子扇出给订阅方。
     *
     * 与 {@link DasepContext.on} 共用同一 emitter：插件在各自 apply 里 `ctx.on('before_invoke_skill', fn)`
     * 注册，`dasep-manager` 的 hook-router 在订阅 DSH 内核原生事件后翻译并经此 `emit` 扇出，
     * 订阅方天然命中。cordis 运行时本就有此能力，这里仅把类型暴露给 hook-router；
     * DSH 上游源码不需要任何改动。
     *
     * 未挂 DSH 事件源（单测 / 库模式）时 emit 为空操作即可；真实运行是同一个 cordis 上下文对象，
     * 调用面与 {@link DasepContext.on} 恒在同一个 emitter 上。
     */
    emit(event: string, ...args: any[]): void
    /**
     * 注入的日志器（log.zh.md §3）。
     *
     * 由宿主创建、**scope 已固定为本插件的 pluginId**（如 `dasep-audit`），
     * 插件要写子模块日志用 `ctx.dasepLogger.child('worker')`，scope 变 `dasep-audit.worker`。
     * scope 只影响日志行的归属标识，不影响等级——阈值全局唯一（见 log.zh.md §5.2）。
     *
     * 插件**禁止**自己 new 文件句柄或直连 `dasep-storage`。
     * 宿主未注入时（单测、库模式）为 undefined，调用前先判空或走 `console`。
     */
    dasepLogger?: ILogger
    /**
     * SaaS 控制面 HTTP 客户端（全局单例）。
     * 只有 `dasep-remote-client` 挂载并连通后才存在；
     * 本地单机模式（无 `dasep-remote-client`，不加载 saas 插件）下为 undefined。
     */
    dasepHttp?: DasepHttpClient
    /**
     * 工作节点当前可用模型登记表（三类模型的**内存权威副本**）。
     *
     * 云端统管 Key 的明文只在这里，不进 settings、不进 credentials、不落盘；
     * 进程退出即消失。LLM 的**非机密**路由档案（provider / baseURL / 模型名）另行
     * 投影进 {@link DasepContext.settings}，投影里的 `apiKeyEnv` 只是一个标记串。
     */
    dasepModels?: DasepModelRegistry

    /**
     * 向量存储的**聚合面**：本地、云端两个独立句柄 + 聚合检索。
     *
     * ## 为什么不是一个「已经选好后端」的实例
     *
     * 本地与云端**并存**，且并存是常态不是降级：本地存私人/高保密文档，
     * 云端存三方知识库与管理员指定目录的共享知识。两者可能**同时**被调用
     * （双写、两路都查），也可能**只调其中一路**（纯离线只写本地）。
     * 共用一个实例就必须维护「当前是谁」的状态，一并发就错，所以是两个句柄。
     *
     * 用法两种，取决于这批数据的性质：
     * ```ts
     * // 共享知识：只查云端（本机私有内容根本不该上行）
     * await ctx.dasepVectors!.query(q, { targets: ['cloud'] })
     * // 或直接用句柄做双写
     * await ctx.dasepVectors!.local.upsert(rows)
     * await ctx.dasepVectors!.cloud.upsert(rows)
     * ```
     *
     * ## 云端句柄永远存在，但可能不 active
     *
     * 单机版/没租户/没开通云端存储时，云端是**空操作句柄**（`capabilities.active === false`）：
     * 写入不生效、检索恒空。**不要写 `if (ctx.dasepVectors.cloud)`**——
     * 它不会为 null，这个判空是多余的；真要判断请看
     * `ctx.dasepVectors.cloud.capabilities.active`，好让状态面把「没开通」显式告诉用户。
     *
     * ## 已就绪的含义
     *
     * 宿主保证注入时两路都已 `open()`，调用方**直接用，不必自己 open**。
     * 代价是 Qdrant 探活（`auto` 模式，最长 2s）挪到了启动路径上；
     * 换来调用方不必处理「还没开好」的中间态。
     *
     * ## 能力差异看 capabilities，不看实现类型
     *
     * 各后端能力不等价（Qdrant/sqlite-vec **都无**关键词召回）。
     * 检索链据此决定跳不跳 BM25 段，且必须**显式告知用户**（§7 绝不静默降级）。
     *
     * 未注入时（无 embedding 模型 / 向量库未装 / 单测）为 undefined，
     * 调用前先判空或走「跳过检索」分支——**这个判空是必须的**。
     */
    dasepVectors?: IDasepVectors

    /** DSH 原生设置服务——LLM 的非机密路由档案写这里，落盘可重启。
     *  **官方注册名是 `settings`**：本契约统一以 dasep 前缀声明；真实 DSH 环境由
     *  service-bridge 桥接为 `dasepSettings`，本地单机（无 DSH）为 undefined。 */
    dasepSettings?: DshSettingsService

    /**
     * DSH 原生系统提示词服务——**提示词注入的官方接缝**（`dsh-prompt-inject` 消费）。
     *
     * 只在挂进 DSH（官方注册名 `systemPrompt`，桥接为 `ctx.dasepSystemPrompt`）后才存在；
     * 本地单机模式（未挂 DSH）为 undefined。
     * 把用户偏好注入每次大模型调用，就用 `ctx.dasepSystemPrompt.section()` 注册一段——
     * 不碰 hook-router，也完全不改 DSH 源码（见 dsh-capability.zh.md §2 注入面）。
     * **官方注册名是 `systemPrompt`**：本契约统一 dasep 前缀，真实 DSH 环境由
     * service-bridge 桥接为 `dasepSystemPrompt`（本地单机无此服务，判空）。
     */
    dasepSystemPrompt?: DshSystemPromptService
    /**
     * DSH 原生凭证服务——**只存用户自配**的 Key，不存云端统管 Key。
     *
     * 它的本地实现落 `$DSH_HOME/.credentials.yaml` **明文**，把云端统管 Key 写进去
     * 等于在用户机器上留一份可读可拷走的副本，违反 [`plugin.zh.md §0.1 L-6`]。
     * 云端统管 Key 走 `ctx.dasepModels` 的内存副本，调用时注入。
     * **官方注册名是 `credentials`（DSH 的 llm / connection / webhook 都消费它，
     * 不可改名）**：本契约统一 dasep 前缀声明；`dasep-model-router` 的桥
     * `provide('credentials', provider)` 是**面向 DSH 输出**（给官方 llm 消费），
     * 保持官方名；我们自己的消费一律读 `ctx.dasepCredentials`。
     */
    dasepCredentials?: DshCredentialService

    /**
     * cordis 服务注册能力（宿主 / 桥注入）。
     *
     * 把某个实现注册成指定服务名（如 `credentials`）——这是 dasep-model-router
     * 「包住 credentials-local、把内存优先的 provider 挂成 credentials 服务」所需的接缝。
     * 只声明 `provide(name, service)` 一个成员，不引用 cordis 类型；
     * 本地单机 / 未挂 DSH 时不存在，调用前先判空（R4）。
     */
    provide?(name: string, service: unknown): void

    /**
     * 内存机密存储（宿主注入）——明文 Key 的落点。
     *
     * 云端统管 Key 的真值只在这里，进程退出即消失、零落盘。由 dasep-model-router
     * 的 {@link MemoryFirstCredentialProvider} 消费；插件不直接 import `dasep-storage`，
     * 实例由宿主注入。
     */
    dasepSecrets?: IMemorySecretStore

    /**
     * 个人偏好存储（宿主注入，`~/.dasep/storage/PREFERENCE.md`）。
     *
     * `dasep-input-gate` 用它把偏好注入每次大模型调用的系统提示词
     * （`renderSync()` 同步取文本）。未注入（宿主未装配 / 单测）时该插件跳过注入并记日志。
     */
    dasepPreference?: IPreferenceStore

    /**
     * dasep 命令注册表（宿主注入，`dasep-common/src/command`）。
     *
     * 与 UI 完全解耦的纯命令契约：命令定义 + 注册 + 执行（成功/失败统一
     * {@link CommandResult}、intercept/action 两种模式）。UI 适配层（DSH
     * `inputTriggers` 或未来自研 UI）只消费注册表做菜单、提示与「是否拦截模型调用」
     * 的判定。未注入（宿主未装配 / 单测）时命令不可执行。
     */
    dasepCommands?: DasepCommandService

    /**
     * 云端模型配置 SDK（取租户 DEK + 取三类模型配置包，两个独立远程 API）。
     *
     * 由 `dasep-remote-client` 连通管控面后注入（基于 `ctx.dasepHttp`，自带请求 MAC）；
     * 本地单机模式（无 remote-client）下为 undefined。`dasep-model-router` 的
     * `refreshModelConfig` 消费它：取 DEK → 取 bundle → 解密 → 装配内存登记表。
     * 取到才刷新；undefined 则不刷新（本地自配 Key 路径）。
     */
    dasepModelSdk?: DasepModelConfigSdk

    /**
     * 云端对话链路遥测 SDK（上报一段完整会话的链路元数据，无对话正文）。
     *
     * 由 `dasep-remote-client` 连通管控面后注入（基于 `ctx.dasepHttp`）；**免 MAC 签名**
     * （遥测上报安全级别低，见 request-mac.ts EXEMPT_API_PARTS），仍带 scope + Bearer。
     * 本地单机模式（无 remote-client）下为 undefined。`dasep-telemetry` 采集聚合后
     * 在会话结束时消费它上报（`DasepTelemetrySdk.uploadConversation`）。
     */
    dasepTelemetrySdk?: DasepTelemetrySdk

    /**
     * 云端运行时错误上报 SDK（客户端全量 Error 上云，供远程诊断）。
     *
     * 由 `dasep-remote-client` 连通管控面后注入（基于 `ctx.dasepHttp`）；**免 MAC 签名**
     * （诊断数据安全级别低，见 request-mac.ts EXEMPT_API_PARTS），仍带 scope + Bearer。
     * 本地单机 / 未装配为 undefined——`dasep-core` ErrorReporter 判空只做本地上抛，不上报。
     */
    dasepLogSdk?: DasepLogUploadSdk

    /**
     * 运行时错误收口（host 装配 `dasep-core/error/ErrorReporter`，经 `ILogger.onError`
     * 代理收口）：分级上抛 UI（限频去重 + 脱敏）+ 全量上云上报（脱敏 + 断网缓冲）。
     * 未装配为 undefined——logger 的 onError 代理判空跳过。
     */
    dasepErrorReporter?: DasepErrorReporter

    /**
     * 统一门面（plugin.zh.md 服务表：`dasepFacade | dasep-manager | L0 | 全局`）。
     * 由 `dasep-manager` 在 onStart 装配并挂到 ctx；未挂 manager（单机精简 / 单测）时为
     * undefined，业务插件判空降级（R4）。
     */
    dasepFacade?: IDasepFacade

    /**
     * 全局覆写配置存储（`app_config`，经 {@link IAppConfigStore}，JsonConfigStore 实现）。
     * 宿主装配期注入（本地也是本机偏好 / 覆写配置的落点）；未注入时 facade 的配置读写
     * 降级（get 返回 fallback、set 拒绝）。
     */
    dasepConfig?: IAppConfigStore

    /**
     * 插件状态查询 / 启停（宿主注入，能力来自 cordis runtime）。
     * 未注入时 facade 的 `plugins` 判空降级（只读状态由桌面宿主负责）。
     */
    dasepPluginAdmin?: DasepPluginAdmin

    /**
     * 遥测采集入口（`dasep-telemetry` 注入）。facade 的 `acceptTelemetryEvent` 转发给它；
     * 未注入则丢弃并记日志，manager 不代采集。
     */
    dasepTelemetry?: DasepTelemetryCollector

    /**
     * 云端授权清单 SDK（拉取当前用户全部授权资产：skill / connector / prompt /
     * agent-pack）。
     *
     * 由 `dasep-remote-client` 连通管控面后注入（基于 `ctx.dasepHttp`，**自动带请求
     * MAC 加密签名** + scope 头 merchantId/departmentId/userId）；本地单机模式
     * （无 remote-client）下为 undefined。`dasep-rbac` 的 `refreshAuthorizations`
     * 消费它：登录 / 打开系统时主动拉取。
     */
    dasepAuthorizationSdk?: DasepAuthorizationSdk

    /**
     * 云端权限清单 SDK（拉取当前用户全部系统级权限：维护私人/企业知识库等）。
     *
     * 由 `dasep-remote-client` 连通管控面后注入（基于 `ctx.dasepHttp`，**自动带请求
     * MAC 加密签名** + scope 头 merchantId/departmentId/userId）；本地单机模式
     * （无 remote-client）下为 undefined。消费方（知识库维护插件 / 宿主）在登录 /
     * 打开系统时调用 `fetchPermissions()` 拉取并写入内存（`ctx.dasepSecrets` 的
     * `USER_PERMISSIONS_KEY`），再经 `createPermissionAccess` 纯函数判定。
     * **后续新增系统级权限一律并入本 API**。
     */
    dasepPermissionSdk?: DasepPermissionSdk

    /**
     * WebSocket 生命周期实例（`dasep-core` 的 `WsClient` 实现，`dasep-remote-client`
     * 连通管控面后装配注入）。
     *
     * 消费方只经 {@link WebSocketLifecycle} 接口使用（connect / send / close / on）；
     * **下行消息已由 remote-client 解析为 {@link WsInboundEnvelope} 并广播（事件名 =
     * envelope.type；已知业务 type 按 type 广播，未知走 `dasep/notify/message` 兜底），
     * 消费插件用 `ctx.on` 订阅，不直接读 ws 原始消息**。本地单机模式（无 remote-client）
     * 下为 undefined，消费方判空降级。
     */
    dasepWs?: WebSocketLifecycle

    /**
     * UI 上抛桥（宿主装配）：插件调 `ctx.dasepUi.push(dto)` 把消息发到桌面 UI 通道
     * （自研 React，dasep-desktop），UI 按 `kind` 渲染、按 `channel` 定位。
     * 见 `dasep-common/src/ui/message.ts`。未装配（单机无 UI 桥）为 undefined，判空跳过。
     */
    dasepUi?: UiMessageBridge

    /**
     * 网络统一检测（宿主装配）：`online / offline` 单一权威状态；断网时网络请求经
     * `isOnline()` 闸门短路；状态变化发 `dasep/network/online|offline` 事件 + 上抛 UI。
     * 见 `dasep-common/src/network/network.types.ts`。未装配为 undefined，消费方判空降级。
     */
    dasepNetwork?: DasepNetworkMonitor

    /**
     * 摄取增量状态落盘 store（指纹 + lastScan，宿主注入）。
     *
     * doc-pipeline 用它读写指纹/上次扫描时间，防重启全量重扫。未注入时 doc-pipeline
     * 用内存指纹（进程内去重，重启全扫），显式降级说明。
     */
    dasepDocIngestState?: IDocIngestStateStore

    /**
     * 知识库本地索引 store（BM25 倒排 + source→chunkIds 映射，宿主注入）。
     *
     * knowledge-ingest 用它建关键词召回段与溯源映射；remove 按源删。未注入时
     * knowledge-ingest 本地关键词段不可用（显式降级），语义向量仍入库。
     */
    dasepKnowledgeIndex?: DasepKnowledgeIndexStore

    /**
     * RAG 检索服务（`dasep-rag-bridge` 装配后注入）。
     *
     * 上层（skill / agent 的 RAG 调用）经 `query(q)` 走「语义 ⊕ 关键词 → 融合 → 可选
     * rerank → 溯源回显」召回链。未装配时上层走无 RAG 降级（不崩）。
     */
    dasepRag?: DasepRag

    /**
     * 知识库入库服务（`dasep-knowledge-ingest` 装配后注入）。
     *
     * doc-pipeline 切片产出后调 `ingest(doc)`（embedding + 向量 + BM25 + 溯源登记）；
     * 文件删除调 `remove(sourcePath)`。未装配时 doc-pipeline 记日志显式降级。
     */
    dasepKnowledgeIngest?: DasepKnowledgeIngest

    /**
     * 授权清单的**本地快照**（落盘兜底，`dasep-storage` 实现，宿主注入）。
     *
     * 云端拉取成功 → `save(dto)`；云端失败 → `load()` 读快照写内存。未注入时
     * `refreshAuthorizations` 跳过快照路径（纯云端，失败即显式降级提示）。
     */
    dasepAuthorizationSnapshot?: IAuthorizationSnapshotStore

    /**
     * 授权判定服务（`dasep-rbac` 装配后挂在 ctx，供 `dasep-skill-guard` 等消费）。
     *
     * 判定读内存权威副本（`ctx.dasepSecrets` 的授权清单），不做 IO。`canUse` 未拉取
     * 清单时返回 false（fail-closed）；`refresh()` 是登录 / 打开系统的调用点。
     * 未装配（rbac 未加载 / 单测）时为 undefined，消费方先判空。
     */
    dasepRbac?: DasepRbacService

    /**
     * 后台任务异常上抛通道（**宿主注入**）。
     *
     * ## 为什么需要它
     *
     * 周期/延迟任务的回调是**脱离调用栈**的：宿主包住 `apply()` 的 try/catch 抓不到它。
     * 而裸 `setInterval` 回调里抛出的异常会变成 uncaughtException —— Node 默认
     * **直接终止整个进程**，即「一个后台任务崩掉拖垮 agent 进程」。
     *
     * 所以约定是：捕获异常 → **经本通道交给宿主**处置（计数、熔断、落审计、决定退出），
     * 同时保证异常绝不逃逸进定时器回调。**判定严重性是宿主的职责，不是定时器的。**
     *
     * ## 契约
     *  - 宿主实现**不得抛异常**；即便抛了也会被吞掉，绝不连锁。
     *  - 本方法**同步调用**，不等待。宿主若要异步上报请自行排队。
     *  - 未注入（单测 / 库模式）时退化为 `logger.error` 记录，保证不静默丢错。
     */
    reportError?(info: DasepTaskErrorInfo): void

    /* —— 定时器（DSH vendor-timer 提供；本地单机模式没有，故全部可选）—— */
    /**
     * 定时器**服务本体**。用它，不要用 ctx 上平铺的 mixin。
     *
     * DSH 的 `vendor-timer` 里 `timer` 是注册的服务（`super(ctx, 'timer')`），
     * `timeout/interval/throttle/debounce` 只是它额外 mixin 到 ctx 的转发方法
     * （`ctx.mixin('timer', [...])`）。两者等价，但**服务是稳定面**：
     * mixin 列表里含已废弃的 `setTimeout/setInterval`，且属于 DSH 某一版本的具体
     * 形状，把它们平铺进 `DasepContext` 等于把该版本固化进我们的类型面——
     * 与本文件消除 cordis 版本耦合的初衷相反。DSH 改 mixin 形状时，
     * 依赖 `ctx.dasepTimer.timeout` 不会编译失败。
     *
     * 另外 mixin 是**有条件**的：宿主没 `ctx.mixin(...)` 时 ctx 上就没有这些方法，
     * 而 `ctx.dasepTimer` 一定在（经 service-bridge 桥接）。平铺声明等于假设了一个我们无权保证的前提。
     *
     * ⚠️ 业务代码仍不建议直接调 `ctx.dasepTimer.*`（本地单机模式没有此服务），
     * 用 `everyInterval()` / `onceAfter()`（见 utils/timer.ts），无 DSH 时自动回退。
     */
    readonly dasepTimer?: DasepTimer
}

/* ── 定时器（Timer）───────────────────────────────────────────────────────────
 * 由 DSH 的 `@deepseek-ai/vendor-timer` 以**服务**形式提供（**官方注册名 `timer`**）。
 * dasep **不自带**定时器实现；这里是结构化最小声明，只描述调用面。
 * 本契约统一以 dasep 前缀声明（`ctx.dasepTimer`）；真实 DSH 环境由 service-bridge
 * 桥接 `timer → dasepTimer`，本地单机（无 DSH）为 undefined。
 *
 * 全部方法都经 cordis `ctx.effect()` 包装：**context 销毁时自动清理定时器**，
 * 不存在裸 setInterval 的泄漏。这是复用它而非自己写 setInterval 的主要理由。
 *
 * ⚠️ 整个服务**可选**：本地单机模式（不挂 DSH）下没有它。
 * 业务代码不要直接调 `ctx.dasepTimer.*`，用 `everyInterval()`（见 utils/timer.ts），
 * 它在无 DSH 时退回自带清理的实现，两条路径都保证不泄漏。
 * ------------------------------------------------------------------------ */

/** ctx.effect() 包装的定时器注销函数。 */
export type TimerDisposer = () => void

/** `throttle` / `debounce` 返回的包装函数，额外带 `dispose()`。 */
export type WithDispose<T extends (...args: any[]) => any> = T & { dispose: TimerDisposer }

export interface DasepTimer {
    /**
     * 跑一次：回调形态返回注销函数；Promise 形态等待 `delay` 毫秒。
     * Promise 形态在 context 销毁时以 `Context has been disposed` 拒绝。
     */
    timeout(callback: () => void, delay: number): TimerDisposer
    timeout(delay: number): Promise<void>
    /**
     * 周期跑：回调形态返回注销函数；
     * **迭代器形态 `ctx.dasepTimer.interval(delay)` 返回 `AsyncIterableIterator`**，
     * 适合 `for await (const _ of ctx.dasepTimer.interval(ms))` 的扫描循环写法。
     */
    interval(callback: () => void, delay: number): TimerDisposer
    interval<R = any>(delay: number): AsyncIterableIterator<void, R, void>
    /** 返回节流后的函数，尾随调用可由 `noTrailing` 关掉。 */
    throttle<F extends (...args: any[]) => void>(callback: F, delay: number, noTrailing?: boolean): WithDispose<F>
    /** 返回去抖后的函数。 */
    debounce<F extends (...args: any[]) => void>(callback: F, delay: number): WithDispose<F>
    // 注意：DSH 上还有 `setTimeout` / `setInterval`，但**已标 @deprecated**，
    // 刻意不在此声明 —— 免得 dasep 侧误用。
}

/** 后台周期/延迟任务失败的元信息。宿主注入的 {@link DasepContext.reportError} 消费它。 */
export interface DasepTaskErrorInfo {
    /** 任务种类。 */
    kind: 'interval' | 'timeout' | 'throttled'
    /** 周期 / 延迟（毫秒）。 */
    delayMs: number
    /** 原始错误（保持原样，不包装，宿主可自行 instanceof 判定）。 */
    cause: unknown
}

/**
 * dasep 自定义钩子名（由 dasep 运行时/桥 发射，DSH 上游不自带这些名字）。
 * 与插件 package.json 的 `dsh.hooks` 清单一一对应。
 */
export type DshHookName =
    | 'before_prompt'
    | 'after_prompt'
    | 'before_invoke_skill'
    | 'after_invoke_skill'
    | 'before_invoke_connector'
    | 'after_invoke_connector'
    | 'on_error';

/**
 * dasep 钩子事件载荷。type 决定钩子种类；其余字段按钩子不同而异。
 */
export interface DshHookPayload {
    type: DshHookName;
    /** 事件发生时间戳(ms) */
    ts: number;
    /** 会话/请求标识，可选 */
    sessionId?: string;
    /** 钩子相关上下文（prompt 文本、skill 名、connector 名、错误信息等） */
    [key: string]: unknown;
}

/** dasep 全部订阅钩子（与 DshHookName 同步，供桥/插件枚举用） */
export const DSH_HOOKS: readonly DshHookName[] = [
    'before_prompt',
    'after_prompt',
    'before_invoke_skill',
    'after_invoke_skill',
    'before_invoke_connector',
    'after_invoke_connector',
    'on_error',
] as const;

/* ── DSH 内核原生事件载荷（hook-router 订阅源 → 翻译成 dasep 钩子）────────────
 * 这些是 DSH 原生事件名，dasep 不发明。来源：deepseek-harness
 * `packages/core/scope/src/scoped-events.generated.ts` + `session/known-event-types.ts`。
 * DSH 类型不在 dasep 依赖里，故仅用 unknown 标注关键字段。带 `next` 的是瀑布事件，
 * 监听器必须调用 `next()` 才会继续委托。
 * ------------------------------------------------------------------------ */

/** `agent/pre-step`（瀑布）：每个 step 发起前，可拦截/改写。 */
export interface DshAgentPreStepEvent {
    agent?: unknown
    messages?: unknown[]
    turn: number
    step: number
    signal?: unknown
    next?: () => Promise<unknown>
}

/** `turn/end`：一个 turn 结束。 */
export interface DshTurnEndEvent {
    agent?: unknown
    turn: number
}

/** `tools/pre-execute`（瀑布）：工具执行前，dasep-guardrail 的文件写/出网前移就挂这里。 */
export interface DshToolsPreExecuteEvent {
    name: string
    arguments?: unknown
    agent?: unknown
    next?: () => Promise<unknown>
}

/** `tools/result`：工具执行结果。 */
export interface DshToolsResultEvent {
    name: string
    arguments?: unknown
    agent?: unknown
    result: unknown
}

/** `agent/error`：agent 步骤出错。 */
export interface DshAgentErrorEvent {
    agent?: unknown
    turn: number
    step: number
    error: unknown
}

/** `agent/request-error`（瀑布）：模型请求失败，可在此重试/改路由。 */
export interface DshAgentRequestErrorEvent {
    agent?: unknown
    turn: number
    step: number
    provider: string
    failure: unknown
    retryPolicy?: unknown
    signal?: unknown
    next?: () => Promise<unknown>
}

/**
 * dasep 全部事件名。`on(event: string, ...)` 的调用面已由 {@link DasepContext.on} 覆盖，
 * 这里集中登记，供 hook-router 订阅 / 插件枚举、便于查表。
 *
 * 事件分三类：
 *  1. dasep 自有钩子（`DshHookName`）——由 dasep 运行时/桥发射；
 *  2. DSH 内核原生事件（`AGENT_*` / `TURN_*` / `TOOLS_*`，见上）——dasep 不发明，
 *     hook-router 订阅它们再翻译成 dasep 钩子；
 *  3. 框架/桥事件（`APPROVAL_ASKED` / `START` / `STOP` / `DSH_RAW` / `SAAS_ONLINE`）。
 */
export const DASE_EVENTS = {
    /** DSH 内核原生事件（hook-router 订阅源）。 */
    AGENT_PRE_STEP: 'agent/pre-step',
    AGENT_ERROR: 'agent/error',
    AGENT_REQUEST_ERROR: 'agent/request-error',
    TURN_END: 'turn/end',
    TOOLS_PRE_EXECUTE: 'tools/pre-execute',
    TOOLS_RESULT: 'tools/result',
    /** SaaS 客户端上线通知：`dasep-remote-client` 连通并注入 `ctx.dasepHttp` 后发射，
     *  供比它更早挂载的插件（如 dasep-manager）补跑云端逻辑，免除插件加载顺序要求。 */
    SAAS_ONLINE: 'dasep/saas-online',
    /** dsh 统一事件（原始报文传输层）：桥/运行时可只发这一个，再由 hook-router 扇出为各独立钩子。 */
    DSH_RAW: 'dsh',
    APPROVAL_ASKED: 'approval/asked',
    /** 框架启动/停止（dasep 自有约定；真实 cordis 发 ready/dispose，见 `onStart`/`onStop`）。 */
    START: 'start',
    STOP: 'stop',
} as const;
