# ctx 注入对象清单（ctx-injections）

> **权威清单**：DASEP 插件 / 宿主代码里能拿到的所有 `ctx.<service>` 注入对象——对象名、类型、用途、装配点、来源。
> 新增插件要消费某个能力时，先查本表再写 `ctx.dasepXxx`，不要发明新名字、不要直接读 DSH 官方名（除非它就是官方服务消费者）。
> 本文档持续维护；与 `dasep-common/src/types/context.types.ts`（`DasepContext` 声明）保持同步。

## 1. 命名规则（铁律）

| # | 规则 | 说明 |
|---|---|---|
| N1 | **我们注入 / 装配的能力，一律 `dasep` 前缀** | `ctx.dasepLogger` / `ctx.dasepHttp` / `ctx.dasepModels` … 全表见 §2。 |
| N2 | **DSH 官方注册名一律不改** | `webServer` / `connection` / `settings` / `credentials` / `systemPrompt` / `timer` / `sessionTelemetry` 是 DSH cordis 运行时注册的服务名，`inject: [...]`、`provide(...)` 必须匹配官方名才能生效。deepseek-harness（vendor）代码一行不动。 |
| N3 | **我们代码引用官方服务，取用后统一 `dasep` 前缀别名** | DSH 插件里 `inject: ['webServer']`（cordis 契约名）→ 代码内 `const c = ctx as { dasepWebServer: … }` 别名引用；契约字段用 `ctx.dasepSettings` / `ctx.dasepCredentials` / `ctx.dasepSystemPrompt` / `ctx.dasepTimer`。 |
| N4 | **面向 DSH 的输出（桥），注册名保持官方名** | `dasep-model-router` 的 `ctx.provide('credentials', provider)`、`dasep-telemetry` 的 `ctx.provide('sessionTelemetry', sink)`——DSH 官方 llm / api-catalog 消费这两个名，**不能**改成 dasep 前缀。 |
| N5 | **service-bridge 桥接约定** | 真实 DSH 生产环境由 `dasep-service-bridge`（待建）把官方服务 `timer→dasepTimer`、`settings→dasepSettings`、`credentials→dasepCredentials`、`systemPrompt→dasepSystemPrompt` 桥接为 dasep 别名；本地单机（无 DSH）这些字段为 `undefined`，业务代码一律判空降级。 |

> **settings 桥要暴露完整读写面**：`dasepSettings` 除 `update/replace/mutate` 外，还须透传
> `describe(options?)`（DSH `settings/describe` 的最小面，见 `DshSettingsNamespaceView`）。
> 「云端模型投影」要做**增量对账**（保留用户自配、整组替换云端、回收已下线的云端条目），
> 这需要先读命名空间当前值；缺读面时对账降级为整批 `update`（不回收下线项）。详见
> [`dasep-model-router` README](../../dasep-plugins/ai-capability/dasep-model-router/README.md) 与 `utils/project.ts`。

## 2. 全量注入清单（DasepContext）

> 来源列：**我们** = 宿主 bootstrap / start-host / 插件装配；**DSH 官方** = vendor 提供，经 service-bridge 桥接（N5），本地单机为 undefined。
> 装配点列给出主要装配位置（宿主 `host/`、`dasep-core/src/`、插件 `dasep-plugins/…`）。

| ctx 字段 | 类型 | 来源 | 用途 | 主要装配点 |
|---|---|---|---|---|
| `dasepLogger` | `ILogger` | 我们 | 统一日志（分级、落 `~/.dasep/logs/<日期>/app.log`，带调用栈） | 宿主 bootstrap（dasep-common `createDasepLogger`） |
| `dasepHttp` | `DasepHttpClient` | 我们 | 云端 HTTP 客户端（自带请求 MAC，除登录/向量外加密） | `dasep-remote-client` 装配 |
| `dasepModels` | `DasepModelRegistry` | 我们 | 三类模型权威登记表（LLM/embedding/rerank，含明文 Key，仅内存） | `refreshModelConfig` 落位 |
| `dasepVectors` | `IDasepVectors` | 我们 | 向量库操作（upsert/query/delete） | `dasep-store-vector` |
| `dasepSettings` | `DshSettingsService` | DSH 官方 | DSH 配置读写（LLM 路由投影落点；官方名 `settings`） | service-bridge 桥（真实 DSH）；单机 undefined |
| `dasepSystemPrompt` | `DshSystemPromptService` | DSH 官方 | 系统提示词注册段注入（官方名 `systemPrompt`） | service-bridge 桥；`dasep-input-gate` 消费 |
| `dasepCredentials` | `DshCredentialService` | DSH 官方 | DSH 凭证服务（官方名 `credentials`；我们**读**用它，写走 `dasepModels` 内存副本） | service-bridge 桥；`dasep-model-router` 委托源 |
| `dasepSecrets` | `IMemorySecretStore` | 我们 | 内存机密存储（明文 Key 只驻内存） | 宿主 bootstrap |
| `dasepPreference` | `IPreferenceStore` | 我们 | 个人偏好存储（`~/.dasep/storage/PREFERENCE.md`） | 宿主 bootstrap（app.json `preference.enabled` 控制） |
| `dasepCommands` | `DasepCommandService` | 我们 | 命令拦截 / 分发（`/ @ #` 识别） | `dasep-input-gate` |
| `dasepModelSdk` | `DasepModelConfigSdk` | 我们 | 云端模型配置 SDK（取 DEK→bundle→解密） | `dasep-remote-client` |
| `dasepTelemetrySdk` | `DasepTelemetrySdk` | 我们 | 遥测上报 SDK | `dasep-remote-client` |
| `dasepLogSdk` | `DasepLogUploadSdk` | 我们 | 日志上传 SDK（压缩包上传 SaaS） | `dasep-remote-client` |
| `dasepErrorReporter` | `DasepErrorReporter` | 我们 | 错误上报（`isUploadEnabled` 受商户配置控制） | 宿主 bootstrap |
| `dasepFacade` | `IDasepFacade` | 我们 | 业务门面（聚合常用能力） | `dasep-core` |
| `dasepConfig` | `IAppConfigStore` | 我们 | app.json 配置读写 | 宿主 bootstrap |
| `dasepPluginAdmin` | `DasepPluginAdmin` | 我们 | 插件管理（列表/启停） | `dasep-manager` |
| `dasepTelemetry` | `DasepTelemetryCollector` | 我们 | 遥测采集器（事件/指标聚合） | `dasep-telemetry` |
| `dasepAuthorizationSdk` | `DasepAuthorizationSdk` | 我们 | 授权 SDK | `dasep-remote-client` |
| `dasepPermissionSdk` | `DasepPermissionSdk` | 我们 | 权限 SDK | `dasep-remote-client` |
| `dasepWs` | `WebSocketLifecycle` | 我们 | WS 生命周期（审批/通知下行） | `dasep-core`（UIWsServer） |
| `dasepUi` | `UiMessageBridge` | 我们 | UI 消息桥（页面↔后端） | `dasep-core` |
| `dasepNetwork` | `DasepNetworkMonitor` | 我们 | 网络状态监控 | `dasep-core` |
| `dasepDocIngestState` | `IDocIngestStateStore` | 我们 | 文档入库状态 | `dasep-core` |
| `dasepKnowledgeIndex` | `DasepKnowledgeIndexStore` | 我们 | 知识索引存储 | `dasep-core` |
| `dasepRag` | `DasepRag` | 我们 | RAG 检索 | `dasep-rag-bridge` |
| `dasepKnowledgeIngest` | `DasepKnowledgeIngest` | 我们 | 知识入库 | `dasep-knowledge-ingest` |
| `dasepAuthorizationSnapshot` | `IAuthorizationSnapshotStore` | 我们 | 授权快照 | `dasep-core` |
| `dasepRbac` | `DasepRbacService` | 我们 | RBAC 服务 | `dasep-rbac` |
| `dasepTimer` | `DasepTimer` | DSH 官方 | 定时器服务（官方名 `timer`；业务用 `everyInterval()` 包装，勿直调） | service-bridge 桥；单机 undefined |
| `dasepMerchantConfig` | 商户全局配置 | 我们 | 启动拉取、内存缓存（`errorUploadEnabled` 等） | start-host（每次桌面启动拉一次） |
| `dasepDocScan` | doc-pipeline 扫描控制器 | 我们 | 文档扫描启停（默认关，UI 打开才扫描） | start-host（app.json `docPipeline` 节点） |
| `reportError` | `DasepTaskErrorInfo` | 我们 | 统一错误上报口（不 throw、带 stack 落日志） | 宿主 bootstrap |
| `on` / `emit` / `provide` / `effect` / `inject` | cordis 基础 | 我们 | 事件 / 服务注册 / 副作用管理 | cordis 运行时（MiniContext 或 DSH） |

## 3. DSH 官方服务消费面（不在 DasepContext，DSH 插件私有）

以下由 DSH cordis 注入到 **DSH 宿主插件**（`dasep-desktop/host/*`），按官方注册名取用、代码内 dasep 别名引用：

| 官方注册名 | 代码内别名 | 类型 | 用途 | 消费插件 |
|---|---|---|---|---|
| `webServer` | `dasepWebServer` | webserver 服务 | HTTP 路由 / fallback 座位 / renderIndex | `dasep-frontend`（registerFallback）、`dasep-tools`（prefix `/api/dasep`）、`dasep-workspaces`（prefix `/api/dasep-workspaces`）、`dasep-config`（prefix `/api/dasep-config`） |
| `connection` | `dasepConnection` | connection 服务 | token→cookie 鉴权、authenticatedUrl、**`requestRejection` 鉴权前置** | `dasep-frontend`（authorizeIndex / authenticatedUrl）、`dasep-tools` / `dasep-workspaces` / `dasep-config`（**各自 handler 顶部 requestRejection —— 我们的前缀最长，官方 `/api` 的鉴权路由永不命中我们**，见 `tools-api.zh.md` §4） |
| `loader` | `dasepLoader` | loader 服务 | Loader 树 await（等插件挂完再 announce URL） | `dasep-frontend` |
| `sessionTelemetry` | —（保持官方名） | SessionTelemetryBackend | 会话遥测 ledger（**DSH api-catalog 消费名，只由我们 sink 实现**） | `dasep-telemetry` `provide('sessionTelemetry', sink)`（N4） |
| `credentials` | `dasepCredentials`（读侧） | CredentialProvider | 凭证解析（**DSH llm/connection/webhook 官方消费**） | `dasep-model-router` `provide('credentials', provider)`（N4 桥） |

## 4. 边界与铁律

- **vendor/deepseek-harness 一行不能动**：官方注册名、官方消费方都是只读契约；我们的统一只在**自己代码的引用层**。
- **本地单机（未挂 DSH）**：§2 中 DSH 官方来源字段（`dasepSettings` / `dasepSystemPrompt` / `dasepCredentials` / `dasepTimer`）为 `undefined`，消费方一律判空降级（如 `dasep-input-gate` 跳过注入、`utils/timer.ts` 回退自带清理）。
- **新增能力**：先在 `context.types.ts` 声明 `dasepXxx?: T`（dasep 前缀），再在宿主/插件装配，最后在本表登记一行。
- **改名历史**：2026-10 全仓把 `ctx.settings/credentials/systemPrompt/timer/webServer/connection` 引用统一为 dasep 前缀（DSH 官方注册名保留），本表即当时产物；`credentials` / `sessionTelemetry` 的 `provide` 名因官方消费保持原名（N4）。
