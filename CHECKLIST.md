# CHECKLIST

开发过程中的待办、已定口径与已知缺口。**新话题先记这里，做完划掉并注明落点。**

状态：`[x]` 已完成 · `[ ]` 待做 · `[?]` 待定（等决策）· `[!]` 已知缺口（暂时不做）

---

## A. 配置目录：dev 用仓库，prod 用家目录

- [x] `config/app.json` 入库，作为 dev 唯一配置源 + 安装拷贝源（全量默认值）
- [x] 删除 `config/app.example.json`（与 `app.json` 内容重复，双份必然漂移）
- [x] `createConfigService({ configDir })` 支持单独覆盖 config 目录
- [x] `getRepoConfigDir()` 从模块位置反推仓库根，不写死绝对路径
- [x] `resolveDasEnv()` / `resolveConfigDir()`：dev → `<repo>/config`，prod → `~/.dasep/config`
- [x] 只认环境变量切 dev（`DASEP_ENV=dev` 或 `NODE_ENV=development`），**不做「目录存在即 dev」的自动推断**
- [ ] **`pnpm dev` 脚本里设 `DASEP_ENV=dev`** —— 库侧已就绪，脚本还没接
- [ ] dev 模式下 `storage/cache/logs/temp` 仍走 `~/.dasep`，确认这样符合预期（仓库保持干净 vs 想全本地隔离）

## B. 安装 / 打包时拷贝（安装器未落地；**合并语义已就绪**）

> 桌面版（`dasep-desktop/`，Tauri）安装器落地时再做。库侧只需保证 `getRepoConfigDir()` 稳定可用。

- [ ] 安装器把仓库 `config/` 全量拷到 `~/.dasep/config/`
- [ ] **只拷真实文件，不拷 `*.example.json`**（`config/plugins/dasep-janitor.example.json` 永远不进用户机）
- [x] **播种 / 拷贝用「合并覆盖」**——既不是整体覆盖，也不是「存在即跳过」：目标已存在则深合并（**用户已有值优先、模板新增默认键补入**），内容无变化不重写。共用 `mergeConfigDefaults()`（`dasep-storage/src/config/merge-config.ts`）——安装器落地时直接复用同一个函数
- [x] 区分「首次安装」与「升级」：升级新增的配置项能补进既有 `app.json`（不再"新版本加的字段用户永远看不到"）
- [x] `ensureConfigFiles()` 走合并语义，且**已接入 host 启动**（`host/start.ts` 步骤 1.6；跳过仓库 `config/` 直读场景以免弄脏 git）
- [x] dev 侧同口径：`scripts/dev-all.js` 的 `ensureRuntimeConfig()` 对 `~/.dasep/config` 做合并覆盖
- [ ] Windows 需确认 `~/.dasep` 落在 `C:\Users\<u>\` 下不会踩权限/杀软锁定

> 回归探针：`.workbuddy/verify-runtime-config-merge.mjs`（用户值优先 / 新增键补入 / 无变化不重写 / 损坏文件不碰）；库侧断言见 `tests/config.test.ts` §7c。

## C. 插件配置读取与写入

- [x] 插件**首次 `set()` 自动创建** `config/plugins/{pluginId}.json`（含 `plugins/` 目录）
- [x] 注册 schema、只读 `get()` **不建文件**（避免凭空产生空配置）
- [x] 删到空对象时**删文件**而不是留 `{}`
- [x] `undefined` 删键 → 回落默认值（无「置空」语义）
- [x] `pluginId` 文件名白名单校验：挡路径穿越（`../`）、Windows 保留设备名（`CON`/`NUL`/`COM1`…）、大写、非法字符、空格
- [x] 校验覆盖 `forPlugin` / `readPlugin` / `writePluginOverride` / `clearPluginOverride` 四条路径
- [x] `readOverride` 的 `catch` 不再吞掉 id 校验错误（校验前置到 try 之外）

## D. cordis.yml 接成 schema 来源（**待定**）

> 文档 §4 已规定默认值以 `cordis.yml` 的 `config.*.default` 为准，**当前代码未实现**：
> 运行时吃的是插件在 `forPlugin()` 里手写的 TS schema，`cordis.yml` 没有任何代码读取。
> 现状 = 默认值手抄两份（yml 一份、TS 一份），改一处忘另一处不会被任何测试发现。

- [?] 选方案：① 不接，只记待办 ② build 期生成 TS schema，运行时零依赖 ③ 运行时读 yml（需引入 YAML 解析库）
- [?] 现状盘点：125 个 `cordis.yml` 中 **37 个有 `config:` 段**；插件 TS 里 **0 个**已写 schema
- [ ] `app.json` 是否也补 schema 文件（与插件侧不对称，§7 待定问题 2）
- [ ] 合并链路的单测：`cordis.yml` 默认 → 用户稀疏 json 覆盖，未知 key / 类型不符进 `rejected`

## E. 已知缺口（暂时不做，但别忘）

- [!] **配置写入不是原子的**：`§5 稀疏存储约定` 要求「临时文件 + rename」串行化，实际是直接 `writeFileSync`。并发写（插件 + 设置页 + CLI）可能写坏文件
- [!] `IAppDb` / `createAppDb` / `SqliteAppDb` / `getDbRoot()` 名字里仍是 `db`，磁盘目录已改叫 `storage`。语义是 sqlite 实现不是目录位置，但并存易看岔
- [!] `createConfigStore()` 暴露通用 `JsonConfigStore`（含 `set`/`write`），技术上能写 `app.json`，与「系统不提供 app.json 写入口」冲突。需收紧导出面或明确仅可信宿主持有
- [!] `logging.captureConsole` 只解析了配置，`console.*` 拦截未实现
- [x] `ensureConfigFiles()` 已接入真实启动流程：`dasep-desktop/host/start.ts` 在运行时配置目录
  （非仓库 `config/`）启动时调用，播种 `app.json` 与 `business-approval.json`
- [!] `business-approval.json` 之外，`permission-matrix.json` 仍未纳入首次播种（仅 `dev-all` 播种）
- [!] `removeSection` 用 `rmSync({ force })` 未加 `maxRetries`，Windows 上文件被占用（杀软 / 另一进程）会 EPERM

## F. 跨平台（三平台用户目录不同）

- [x] 用户目录一律 `os.homedir()`，不手拼盘符
  - Windows `C:\Users\<u>\.dasep\config`
  - macOS `/Users/<u>/.dasep/config`
  - Linux `/home/<u>/.dasep/config`
- [x] 全部路径拼接走 `node:path` 的 `join()`
- [x] 清除 `process.platform` 分支（原先的 `%LOCALAPPDATA%` / `XDG_DATA_HOME` 已删）
- [x] 测试断言「prod 路径从 `homedir()` 推导」而非「不含盘符」（Windows 上 `homedir()` 本身就是 `C:\`）
- [ ] **macOS 实机验证**：注意 macOS 文件系统默认**大小写不敏感**、且对文件名有 Unicode 归一化（NFD）差异
- [ ] **Linux 实机验证**：注意大小写**敏感**，与 macOS/Windows 行为相反
- [ ] 三平台实机跑一遍 `pnpm test`

## H. 业务敏感数据加解密（口径见 `docs/dasep/crypto.zh.md`）

**密钥体系已定：单层租户密钥，没有全局主密钥。**

- [x] `dasep-common/src/crypto/` 落地：`encryptSecret` / `decryptSecret` / base64 变体 / `generateDek` / `inspectEnvelope` / `tenantModelAad`
- [x] **砍掉全局 KEK**：客户端必然要能本地解密，若它持全局 KEK 则一台失陷＝全平台所有租户一起泄。改成每租户一把后爆炸半径缩到单租户
- [x] DEK 定位为**租户级产物**：租户入驻时生成一次，与员工无关，新员工入职不发 DEK
- [x] **客户端 DEK 零落盘**：每次启动桌面版向云端取一次，仅在内存，进程退出即消失。不写钥匙串 / 文件 / 配置。权威副本只在 KMS，不向 N 台机器复制
- [x] 信封格式版本化：`version(1) | alg(1) | nonceLen(1) | tagLen(1) | nonce(12) | tag(16) | ct`，开销 32 字节
- [x] nonce 固定 12 字节且每次重新生成（测试跑 2000 次验证无重复）
- [x] 错 key 与被篡改报**同一个** `AUTH_FAILED`，不给攻击者 oracle
- [x] AAD 只保留 `tenantModelAad(tenantId, modelId)`，**连 modelId 一起绑**（只绑 tenantId 挡不住同租户跨模型搬运，已有测试证明）
- [x] 密钥只收 `Buffer`/`Uint8Array` 且必须 32 字节，**拒收字符串**（防把口令当密钥）
- [x] 测试：往返 / 篡改任一字节 / 跨租户 / 同租户跨模型互换 / 密文多机同步 / 租户 DEK 轮换 / 弱 AAD 反例
- [x] 测试内置信封解剖诊断输出（`pnpm test:crypto`）
- [x] 文档 `docs/dasep/crypto.zh.md`（密钥体系、信封格式、AAD 必要性、四阶段实现过程、表结构、信任边界、同类产品对照）
- [x] **内存机密存储** `dasep-storage/src/secret/memory-secret-store.ts`：租户 DEK + access_token，纯内存零落盘。通用 `get/set/has/delete/keys/clear` + 具名 `getAccessToken` / `setAccessToken` / `clearAccessToken` / `getTenantDek` / `setTenantDek` / `clearTenantDek` / `clearAll`。DEK 入写出双拷贝、只收 32 字节、空串按删除
- [x] **refresh_token 钥匙串存储** `keychain-refresh-token-store.ts`：**只有** `getRefreshToken` / `setRefreshToken` / `clearRefreshToken`，刻意不暴露通用读写
- [x] **不降级**：`KeychainRefreshTokenStore` 每次操作前自查 `isAvailable()`，不可用抛 `KEYCHAIN_UNAVAILABLE`。防线在本类而非后端，"自称不可用却仍返回数据"的后端调不到；实测有测试守住
- [x] `CliKeychainBackend`：macOS `/usr/bin/security`、Linux `secret-tool`、Windows PowerShell + DPAPI（`CurrentUser` 作用域）。不引原生模块，避开 `keytar` 归档后每平台编译工具链
- [x] 密钥**不进 `argv`**（走 stdin / 环境变量，`argv` 会出现在 `ps` 里）、`spawnSync` 显式 pipe 不继承终端（不进宿主日志）
- [x] 契约在 `dasep-common/src/types/secret.types.ts`（`IMemorySecretStore` / `IKeychainRefreshTokenStore` / `IKeychainBackend` / `KeychainError`），插件只依赖契约，宿主注入实现
- [x] 存储测试 `pnpm test:secret`（35 项，含零落盘断言、不可用不落盘、只有 refresh_token 方法的断言）

- [!] **SM4-GCM 在 Node 里不存在**（`getCiphers()` 无此 cipher，实测 `Unknown cipher`），本轮只做 AES-256-GCM。国密合规路径待定（`@noble/ciphers` 或 mbedtls）
- [ ] **租户密钥在 SaaS 侧的存储介质未定**：倾向 KMS / HSM 按 `tenant_id` 取（业务库一条密钥都不落），备选是业务库存密文 + 服务端主密钥包着。**两种主密钥都绝不到客户端。** 待确认
- [ ] 客户端取 DEK 的具体协议（TLS + 按租户鉴权），以及**取 DEK 失败时的 UX 决策**（阻断启动报"密钥已轮换"还是自动重取）
- [ ] 客户端本地**是否缓存密文**、缓存在哪、怎么失效 —— 你说下一轮单独讨论
- [ ] **Windows 当前是 DPAPI 而非 Credential Manager 本身**（系统无通用凭据读写 CLI，`cmdkey` 读不回来）。DPAPI `CurrentUser` 绑本机本账号，换机/换 Windows 账号需重新登录；跨机保留需求出现时得换原生库
- [ ] **Linux 无 libsecret 环境**（headless / 无 GNOME Keyring / KWallet）：`secret-tool` 缺失即 `KEYCHAIN_UNAVAILABLE`，需提示装 secret-tool 或"本次不记住我"，**不允许静默降级**
- [ ] **信任边界已知代价**：运行中的客户端持有本租户 DEK ⇒ 被攻破即可解开该租户全部模型 Key（其它租户不受影响）。这是"不绑设备/会话"的直接取舍。零落盘能挡离线窃取，**挡不住本机失陷**（明文 Key 必然进内存并发给模型厂商），补偿措施见 crypto.zh.md §6
- [ ] **`tenantModelAad()` 字符串拼接**：`modelId` 若可控且含 `/` 可构造碰撞串，从另一方向绕过 §3 的绑定，应改长度前缀或分隔符转义
- [ ] **日志脱敏**：`dasep-log` 没有按 key 名脱敏的钩子，明文 Key 进日志目前靠约定挡
- [ ] 密钥清零：JS 不保证 `Buffer` 归零（GC 会复制），只能尽力而为
- [ ] 建表 DDL 入 SaaS 迁移脚本（**只有 `tenant_model_key` 一张表**，无 `tenant_dek`，见 crypto.zh.md §5）
- [ ] 授权校验在 SaaS API 层（谁能改哪个租户的 key），加解密模块不碰权限
- [x] 禁止把模型 API Key 写进 `config/app.json`（明文且用户可手改）—— 写进 `docs/dasep/config.zh.md`

## I. 桌面版初始化调用（模型配置拉取 / 内存凭据桥 / 授权清单拉取）

> 以下入口由**桌面版在打开 / 登录后主动调用**（不做服务端推送）。模型配置实现在 `dasep-model-router`（`dasep-plugins/ai-capability/dasep-model-router/src/`），授权清单实现在 `dasep-rbac`（`dasep-plugins/control-security/dasep-rbac/src/`）。**宿主装配层已建在 `host/`**（`bootstrapDasepContext` 注入 ctx 服务 + `initSession` 收口编排，见下）。

- [x] **宿主装配层（`host/`）已建**：**`startDasep(ctx, opts)` 一次收口**（`host/start.ts`，`host/index.ts` 纯 re-export）——① `setupHostLogging`（`host/log.ts`）bootstrapLogger 建 sink + 宿主根 logger（scope `dasep-host`）→ ② `bootstrapDasepContext(ctx, opts)` 注入 `ctx.dasepLogger`（宿主 logger）+ `ctx.dasepSecrets`（`createMemorySecretStore`）/ `ctx.dasepConfig`（`createConfigStore`，configDir）/ `ctx.dasepAuthorizationSnapshot`（`createAuthorizationSnapshotStore`）/ `ctx.dasepPluginAdmin` → ③ `loadPlugins`（`host/loader.ts`）逐插件注入 `ctx.dasepLogger`（scope=pluginId，见下条）并挂载 36 个插件。之后由 `loginAndInit` / `initSession(ctx)` 收口打开/登录后的初始化编排（`refreshModelConfig` → `ctx.dasepRbac.refresh()` → 遥测标记；单机自动 `skip`，单步失败记 `errors` 不阻断）。**`ctx.dasepVectors` 装配已加**：`opts.vectors` 调 `createDasepVectors`，**本地库 active 由 embedding 源决定**（`detectEmbeddingSource`：`embedding.external` 配了非空 baseUrl→external、否则 `saas.baseUrl` 非空→cloud、否则→none 本地不启用；**本机优先**——SaaS 用户也可在本机 app.json 配外置接口，优先于云端企业 embedding）；`config/app.json` 加 `embedding.external` 段（单机配外置接口才启用本地 RAG，未配=本地 `InactiveVectorStore` 安静降级显式声明）；云端连 SaaS 接口或空句柄、合并召回在 `query`。测试 `tests/host.test.ts` 18/18（含 detectEmbeddingSource 本机优先 4 例）、`tests/start-dasep.test.ts` 2/2。`createDasepVectors` 契约/工厂（`dasep-storage/src/vector/factory.ts`）已吻合用户向量形态（Qdrant 优先/sqlite 可配、云端不直连向量库、本地+云端合并召回、单机空句柄）；**摄取链已闭环**：doc-pipeline（扫描白名单 / 指纹 mtime+size / 解析切片 / 两套目录独立调度 `everyInterval` 首扫+周期 / tenant 建定时器判权限、personal 无判定 / 手动 `ingestFile` 兜底）+ **knowledge-ingest（装配 `ctx.dasepKnowledgeIngest`：embedding → 向量 local/cloud 按 scope + 本地 BM25/溯源映射）+ rag-bridge（装配 `ctx.dasepRag`：语义⊕关键词→RRF→可选 rerank→溯源回显）**，见 `docs/dasep/rag-ingest.zh.md §11/§13`；单机本地 embedding 依赖 `embedding.external` 外置接口或云端企业 embedding（本机优先）
- [x] **`dasep.patch.yml` 插件加载器已建**（`host/loader.ts`）：`parsePluginManifest`（mini 解析，零依赖）→ `resolvePluginEntry`（dist 优先 / src 回退）→ `loadPlugins`（动态 import + `ctx.plugin` 挂载，单插件失败不中断，36 个插件）。**激活边界**：只挂载不激活——`apply` 挂载即执行，`onStart`（ready）触发依赖宿主按 cordis Registry / DSH Loader 流程激活插件 scope（DSH 环境由 DSH Loader 激活；最小 `new Context()` 无激活流程，插件 scope ready 不触发，已实测 cordis 3.18 确认）。测试 `tests/loader.test.ts` 7/7。修了 dasep-storage secret 两处 interface 裸 import（`IKeychainBackend` → `import type`）
- [x] **宿主日志装配已接通**（`host/log.ts` `setupHostLogging(configDir?)` → `bootstrapLogger(configService, 'dasep-host')`）：造全局 sink + 宿主根 logger（scope `dasep-host`，供 `bootstrap` / `init` / `login` / `refresh` 用，message 一律不带 `[xxx]` 前缀，归属由 scope 承载）；`bootstrapDasepContext` 支持 `opts.logger` 注入 `ctx.dasepLogger`（宿主层）；`loader.ts` `injectPluginLogger(childCtx, store, pluginId)` **逐插件注入** `ctx.dasepLogger`（scope=pluginId，日志行上直接显示插件名便于检索）——因 cordis `ctx.plugin()` 不返回插件子 ctx，采用**包装插件 `apply`**：在插件子 ctx 作用域注入后转调原始 apply；未装配 logStore 时插件 `ctx.dasepLogger` 保持 undefined（静默跳过，不伪造）。测试 `tests/log-assembly.test.ts` 2/2 + loader `injectPluginLogger` 1
- [x] **全局错误处理已挂载**（`host/errors.ts`）：`startDasep` 日志就绪即挂 `installGlobalErrorHandler` → `handleFatalError`（`writeCrash(sink,err,'sys')` 同步 crash.log → 宿主 `.error('[sys] 未捕获致命错误')` → `onFatal` 回调桌面壳弹窗 → 默认 `exit(1)`）；**错误分级**：防御校验 throw 不 catch（crash.log 兜底）、业务可恢复 catch 就地记 error、故意 fail-closed 保持抛出、核心致命抛到最上层统一写 + 通知壳（log.zh.md §7）。**fail-closed 留痕**：skill-guard 6 处拦截 throw 前已补 `ctx.dasepLogger?.warn`（拦截必留痕；hook-router 派发不 catch——throw 语义就是阻止工具调用，须传播给 DSH 内核）。测试 `tests/error-handler.test.ts` 4/4（含 onFatal 自抛不阻断、plain rejection 转串、install/dispose 监听增删）

- [x] 打开 / 登录后：**装配内存凭据桥** `installModelCredentials(ctx, {})` —— 把 `MemoryFirstCredentialProvider` 挂成 **DSH 官方 `credentials` 服务**（包住 `credentials-local`；DSH 的 llm/connection/webhook 官方代码消费官方名，我们自己的消费走 `ctx.dasepCredentials`）。接缝（`ctx.dasepCredentials` / `ctx.dasepSecrets` / `ctx.provide`）不全时降级（本地单机）。`dasep-model-router` 的 `apply()` 已在启动 / `dasep/saas-online` 时自动装配，桌面版无需手动调；若先于 DSH 挂载则需补调 `installModelCredentials`
- [x] 打开 / 登录后：**主动拉取模型配置** `refreshModelConfig(ctx)` —— 取数装配已落地为 `fetchRegistryFromSdk(sdk)`（`dasep-model-router/src/install.ts`），`sdk`（`DasepModelConfigSdk` 实现 `ModelKeysSdk`）由 `dasep-remote-client` 装配后注入 `ctx.dasepModelSdk`（经 `DasepHttpClient`，**自带请求 MAC**，除登录与向量外一律加密）：取租户 DEK（内存零落盘）→ 取 bundle（三类模型 + 密文 Key + revision）→ 逐条解密（`decryptSecretFromBase64(b64, DEK, { aad: tenantModelAad(tenantId, modelId) })`）→ `createModelRegistry()`。桌面侧只需在打开/登录处调 `refreshModelConfig(ctx)`（缺省用 `ctx.dasepModelSdk`）
- [x] `refreshModelConfig` 幂等：revision 未变整包丢弃，不重复解密、不重写投影（见 `docs/dasep/dasep-api.zh.md §5`）—— `refreshModelConfig` 现与 `ctx.dasepModels` 比较 `revision+tenantId`，未变返回 `applied:false`（跳过 apply）；变则应用并落位 `ctx.dasepModels`（embedding/rerank 云端源、后续幂等对比都读它）。测试 `tests/model-config-refresh.test.ts` 3/3
- [x] 同步状态对用户可见：上次同步时间 / bundle 版本 / 分类错误（`AUTH_FAILED` / `NETWORK` / `MALFORMED`）。内存态的代价 = 模型可用性依赖网络，静默失败会让整个会话"所有模型都不可用" —— `refreshModelConfig` 返回 `ModelConfigRefreshResult`（ok/applied/revision/tenantId/syncedAt/errorKind）；`initSession` 第 1 步把结果存 `InitSessionResult.modelSync`，失败经 `classifyModelSyncError` 分类登记（DEK 拉取失败仍上抛、由 init 捕捉分类）。测试 `tests/init-model-sync.test.ts` 4/4
- [x] 用户选择云端统管 LLM 时，真 Key 注入由 `MemoryFirstCredentialProvider.resolve('DASEP_CLOUD_LLM_<id>')` 每请求完成（llm-pi-ai 每请求解析），**桌面版无需参与**
- [x] **打开 / 登录后：主动拉取授权清单** `refreshAuthorizations(ctx)`（`dasep-rbac/src/authorization.ts`）—— `sdk`（`DasepAuthorizationSdk` 实现 `AuthorizationSdk`，remote-client 装配注入 `ctx.dasepAuthorizationSdk`，经 `DasepHttpClient` **自动 MAC 加密** + scope 头 merchant/department + DTO body 的 userId）拉当前用户授权 skill / connector / prompt / agent-pack → 写内存（`ctx.dasepSecrets` 的 `dasep.authorizedAssets`）+ 快照（`dasep-storage` `AuthorizationSnapshotStore`，宿主注入 `ctx.dasepAuthorizationSnapshot`）；云端失败走快照兜底、无快照则 fail-closed。判定经 `ctx.dasepRbac.canUse` 由 `dasep-skill-guard` 消费（`before_invoke_skill` / `before_invoke_connector`）。已编排进 `initSession` 第 2 步（`ctx.dasepRbac.refresh()`）；测试 `tests/authorization.test.ts`
- [ ] **打开 / 登录后：主动拉取权限清单** `fetchPermissions(ctx)` —— `sdk`（`DasepPermissionSdk` 实现 `PermissionSdk`，remote-client 装配注入 `ctx.dasepPermissionSdk`，经 `DasepHttpClient` **自动 MAC 加密** + scope 头 merchantId/departmentId/userId）拉当前用户全部系统级权限（当前含维护私人/企业知识库；**后续权限并入此 API，枚举加码结构不变**）→ 写内存（`ctx.dasepSecrets` 的 `dasep.userPermissions`）。判定经 `createPermissionAccess` 纯函数 `has('maintain-personal-knowledge')` / `has('maintain-enterprise-knowledge')`，由知识库维护插件消费。DTO/契约在 `dasep-common/src/dtos/permission.dto.ts` + `types/permission.types.ts`，权限意义见 `docs/dasep/rag-ingest.zh.md §8.1`。**消费点已随 doc-pipeline 落地**：`fetchPermissions` 已编排进 `initSession`（`host/init.ts` 第 3 步）；`scheduler.ts` 中 **tenant 只在创建定时器时判** `maintain-enterprise-knowledge`（无权限 fail-closed 不建定时器）、**personal 无判定**（私人库配定时即扫），`maintain-personal-knowledge` 仅作信息性权限记录、不拦截

- [ ] **doc-pipeline 初始化（桌面侧）**：`docPipeline` 两套目录的**扫描定时器由插件 `apply` 启动时自动创建**（无需外部调用）；桌面侧只需在 `config/app.json` 配 `docPipeline.personal.dir`（默认当前工作目录）与可选 `tenant.dir`；手动指定兜底入口 `ingestFile(ctx, filePath)`（`dasep-doc-pipeline` 导出）供用户主动选择文件/目录时调用
- [x] **宿主装配已接通两处注入**：`ctx.dasepDocIngestState`（`IDocIngestStateStore` 实现 `dasep-storage/src/ingest/`，落 `~/.dasep/storage/doc-ingest-state.<scope>.json` **每 scope 一文件**，原子写、损坏回全扫不抛错；`startDasep` 传 `docIngestStateDir` 即注入）+ `ctx.dasepKnowledgeIndex`（BM25 倒排 + source→chunkIds，`dasep-storage/src/knowledge-index/`，落 `knowledge-index.json`；`startDasep` 传 `knowledgeIndexDir` 即注入并 `load()` 重建内存倒排）。**`ctx.dasepKnowledgeIngest` / `ctx.dasepRag` 由 `dasep-knowledge-ingest` / `dasep-rag-bridge` 插件 `apply` 装配**（task8 已完成）——doc-pipeline 切片即真正入库，上层可经 `ctx.dasepRag.query` 召回
- [x] 登出 / 进程退出：`logoutSession(ctx)`（`host/logout.ts`）清空内存明文——`clearRefreshToken`（钥匙串+内存降级位）+ `ctx.dasepSecrets.clearAll()`（access_token / DEK / 三类模型明文 Key / 授权 / 权限）+ `disposeModelCredentials`（内存凭据桥）+ `clearSession()` + `DasepHttpClient.setGlobal(undefined)`；DEK 与三类模型明文 Key 随进程内存消失，无任何 at-rest 副本。测试 `tests/logout.test.ts` 2/2
- [x] **刷新换 token（access_token 过期）** `refreshSession(ctx)`（`host/refresh.ts`）—— 读 refresh_token（**内存降级位优先、钥匙串兜底**，两个都查）→ 调 `/auth/refresh`（**免 MAC**，见 `request-mac.ts` EXEMPT 四段）换新 token → 写内存机密存储 + 重建全局客户端；云端轮换 refresh_token / requestMacKey 同步更新；refresh_token 写**钥匙串优先、不可用降级内存**（非 at-rest，进程退出即消失，仅本次会话可续期）。测试 `tests/refresh.test.ts` 4/4。桌面版在 401 或主动续期处调用 `refreshSession(ctx)`
- [x] **RAG 增强（2026-09，三个缺口一次补上）**：① **rerank 接通**——`dasep-common/src/doc/rerank.ts`（`RerankClient` / `HttpRerankClient` / `resolveRerankClient`，OpenAI 兼容 `POST {baseUrl}/rerank`，**不走 MAC**，results/data 双形态宽容解析）；源解析**本机优先**：app.json `rerank.external` → registry 企业 rerank → 无则**合法跳过精排**（不静默）；`dasep-rag-bridge` `maybeRerank` 按 relevance score 重排，调用失败回落融合结果记 warn；app.json + seed 骨架（`GLOBAL_TEMPLATE`）均加 `rerank.external`（dev 示例 / prod null）。② **pptx/odt 解析**——`dasep-doc-engine/src/parsers/pptx.ts`（jszip 解 `ppt/slides/*.xml` 抽 `<a:t>` → `## 幻灯片 N` 分节）/ `odt.ts`（`content.xml`：`<text:h>` 转标题、`<text:p>` 转正文），核心为纯函数可单测；新增 `jszip` 依赖；`node-parser.ts` 分发补齐。③ **cron/watch 调度**——`dasep-common/src/utils/cron.ts`（五字段极简 cron：星号/步进/范围/列表/单值，`nextCronRun` 分钟级，5 年内无匹配抛错）；doc-pipeline scheduler 接 `schedule.mode='cron'`+`cron`（setTimeout 链，非法/无匹配记 error 改 interval 兜底）、`watch.enabled=true`（`fs.watch` recursive 变更防抖 2s 增量扫描，不可用记 warn 降级），`startScanning` 返回清理函数、插件 `onStop` 统一关 watch/清定时链。测试：rerank 10 + pptx/odt 11 + cron 11，全量 **858/858**。遗留：**tenant remove 云端删除需 SaaS 删除接口**（本地 warn 降级，待用户确认云端侧后接）；Python 增强（`ParserKind='python'`）未接
- [x] **个人偏好注入（2026-09）**：新插件 `dasep-input-gate`（`dasep-plugins/ai-capability/`）——把 `~/.dasep/storage/PREFERENCE.md` 的个人偏好**自动加进每次大模型调用的系统提示词**。**注入点定论**：DSH `ctx.systemPrompt.section()`（官方注册名 `systemPrompt`，我们代码统一 `ctx.dasepSystemPrompt.section()`；官方 `system-prompt/assemble` 注册段，每次 step 前组装都会并入，`text` 同步函数每次现取、偏好更新即时生效、空段自动消失）——**不升级 hook-router、不改 DSH 源码**（`agent/pre-step` 载荷是 agent/turn 且已被 dsh-compaction 抢占，弃）。配套：`IPreferenceStore.renderSync()`（同步读+截断，供 section.text）；`ctx.dasepPreference` 由宿主 bootstrap 装配（`~/.dasep/storage/PREFERENCE.md`）；`ctx.dasepSystemPrompt` 进 DasepContext + `DshSystemPromptService` 最小声明（dsh-host.types.ts）。**配置**（app.json `preference` 节点）：`enabled`（**启动级总开关**，false 时宿主不装配 ctx.dasepPreference、整个偏好系统禁用）、`injectPrompt`（只关注入、存储仍可写）、`promptOrder`（默认 100）、`maxChars`（默认 1375）。测试 renderSync 4 + input-gate 8（含 enabled 禁用），全量 **875/875**

- [x] **dasep 命令体系（2026-10）**：`dasep-common/src/command/` 命令契约层，**与 UI 完全解耦**——`command.types.ts`（`CommandDescriptor` / `CommandResult` / `CommandMode`（`intercept`=拦截模型调用 / `action`=纯快捷设置）/ `CommandContext` / `DasepCommandService`：register/unregister/get/list/groups/onChange/execute）+ `command-registry.ts`（内存注册表：必填校验、重名抛错、变更通知、执行器异常包成 `ok:false`、intercept 成功统一置 `intercepted:true`）+ `config.ts`（`DASEP_GROUP` + `BUILTIN_COMMANDS`，内置 `/preference` 完整执行：经 `ctx.dasepPreference.add` 追加偏好，空参数/未装配 → `ok:false` + 原因）。宿主 `bootstrap.ts` 装配 `ctx.dasepCommands`（注册内置命令）。**命令不进 app.json**（程序能力不是用户配置）；UI 适配层（DSH `inputTriggers` / 自研 UI）后置消费 `list()+onChange` 做菜单与拦截判定。测试 `tests/command.test.ts` 14/14，全量 **899/899**。后续新增命令模板见 `docs/dasep/command.zh.md §3.3`

- [ ] **定时扫描独立子进程化（doc-pipeline）**：定时扫描改由**独立子进程（`child_process`）**承载，与主进程完全隔离——启用定时 → 主进程 `spawn('node',[worker,scope 配置])`；禁用 / 配置变更 / 主进程退出 → 优雅 `SIGTERM`、超时 `SIGKILL` 杀净防孤儿。子进程内部自跑 `everyInterval`/cron/`fs.watch`，到点完成 解析→切片→embedding→入库（**直连本地向量库、自读 `app.json`，不依赖主进程 ctx 注入**；插件禁直连原则不适用于独立进程），状态直接落盘 `~/.dasep/storage`；tenant 权限判定在主进程 spawn 前（fail-closed）；崩溃 exit 事件 → 自动重启（指数退避）。方案见 `docs/dasep/rag-ingest.zh.md §9.1`。待确认：① 单进程管 personal+tenant 两 scope ② 重启退避参数 ③ 父进程心跳防孤儿双保险

- [ ] **手动上传文档加入本地知识库（用户即时触发摄取）**：用户直接上传一个或多个文档并说"加入知识库" → 触发**本地手动摄取**（doc-pipeline 现有 `ingestFile(ctx, filePath)` 兜底入口）：解析→切片→embedding→入**本地向量库（personal scope，非定时、用户即时触发）**；支持单文件 / 多文件 / 目录；会话内经 `ctx.dasepKnowledgeIngest.ingest` 走现有摄取链；不涉及权限判定（本地私人库）。见 `docs/dasep/rag-ingest.zh.md §7`

## G. 其它

- [x] **DSH 数据目录统一（`$DSH_HOME` → `~/.dasep/dsh`，2026-10）**：DSH 数据根由 `$DSH_HOME` 决定（DSH `resolveDshHome`：环境变量 > `~/.dsh`，全部用户数据单根）。dasep-desktop（Tauri 壳 `src-tauri/src/main.rs`）`start_backend` 在拉起 DSH 前对 dev（`cli.js web`）与 release（sidecar）两分支都注入 `DSH_HOME=<homedir>/.dasep/dsh`——DSH 数据统一收进 `~/.dasep/dsh`，与 dasep 自身 storage/config/log 同根、子目录隔离；不改 DSH 源码、不迁移旧数据。文档见 `docs/dasep/config.zh.md §1.1`。注：`dasep-desktop/src-tauri/Cargo.toml` 当前为空（骨架未配依赖，未编译验证）
- [ ] 根 `pnpm build` 被 DSH 环境阻塞（`git rev-parse HEAD` 失败，`client-build-environment.ts:54`）；`build:common` / `build:storage` / `test` / `build:dasep`（37 插件）均正常
- [ ] 仓库根 `test-log.mjs` 之类的临时脚本已随 `dist/paths.js` 迁移失效，清理
- [x] **`dasep-local-manager` 已删除**（2026-09）：单机"本地兜底"职责不成立，功能全由 DSH 自带 + `dasep-storage` 覆盖；单机静默靠「三个 SDK 不装配 + skill-guard 单机放行」保证。已同步：删插件目录、`dasep.patch.yml`、`dasep-plugins/README.md`（编号顺延）、`plugin.zh.md`（§4 第 7 项改"已移除"占位避免编号漂移）、common/control-plane/remote-client 相关注释与描述
- [x] **`dasep-skill-guard` 单机放行**：`ctx.dasepRbac` 未装配（单机本地档）→ 放行；SaaS 已装配 → fail-closed 拦截（清单未就绪/未授权仍拦）。见 `dasep-plugins/asset-authorization/dasep-skill-guard/src/index.ts`
- [x] **`dasep-manager` hook-router 发射端已实现**（`dasep-plugins/foundation/dasep-manager/src/hook-router.ts`）：订阅 DSH 原生事件 → `translateNative` 翻译 → `ctx.emit` 扇出 7 钩子；`tools/*` 按 `kind` 分流 skill/connector。给 `DasepContext` 补了 `emit` 类型（与 `on` 同一 emitter）。skill-guard 的拦截至此可从"注册即就绪"变为**真触发**（需真实 DSH 事件源）。测试 `tests/hook-router.test.ts` 12/12
- [x] **`dasep-manager` dasepFacade 门面已实现**（`dasep-plugins/foundation/dasep-manager/src/facade.ts`，实现 `IDasepFacade` 挂 `ctx.dasepFacade`）：全局覆写配置读写（`ctx.dasepConfig`，app section 平铺，静态 feature_flags 打底）/ 插件状态（`ctx.dasepPluginAdmin`）/ 遥测入口（转发 `ctx.dasepTelemetry`）。给 ctx 补 `dasepFacade/dasepConfig/dasepPluginAdmin/dasepTelemetry` 字段 + common `facade.types.ts` 补 `DasepPluginInfo/DasepPluginAdmin/DasepTelemetryCollector`。测试 `tests/facade.test.ts` 10/10。**宿主装配（P0）需注入 `ctx.dasepConfig`（createConfigStore）与 `ctx.dasepPluginAdmin`，否则门面降级**

## WS. WebSocket 生命周期（契约 + 实现已落地，接线待办）

> 流程定稿：客户端先经**加密** HTTP API 换取 WebSocket 连接信息（`GetWsEndpointResponseDto`），再用 `wsUrl` 建 `wss://`（握手带 `token` 鉴权），由生命周期层管理心跳 / 断线重连 / 状态机。见 `docs/dasep/websocket.zh.md`。

- [x] `dasep-common/src/websocket/` 契约层：`WsEndpointDto` / `GetWsEndpointDto`（加密 API 取连接信息）+ `WebSocketLifecycleState` 状态机 + `WebSocketLifecycle` 接口 + **`WsInboundEnvelope` 下行报文 / `WS_MESSAGE_EVENT` / `WS_INBOUND_TYPES` 通用 type**（零第三方依赖，**不 import `ws`**）
- [x] `dasep-core` 新建（`package.json` 挂 `ws` + `@types/ws`，已入 pnpm workspace）：`src/ws/WebSocketLifecycle.ts` 的 `WsClient`（实现契约：`endpoint` 取值函数注入 → `wss`+token 建连 → ping/pong 心跳超时判死 → 断线指数退避重连 → 状态机派发）+ `createWsLifecycle` 工厂；`dasep-core tsc OK`
- [x] 修 `dasep-connector-hub` / `dasep-console-api` 坏依赖 `rxjs@^8.2.2` → `^7.8.1`（rxjs 无 8.x，此前致根 `pnpm install` 全量失败；修复后 dasep-core 依赖可装；根 devDeps 加 `ws`/`@types/ws` 供测试用）
- [x] **ws 端点加密 API SDK + 装配已落地**（`dasep-remote-client/src/websocket/`）：`ws-endpoint-sdk.ts`（`WsEndpointSdk`，经 `DasepHttpClient` **自动 MAC 加密**取 `PATH_WS_ENDPOINT`）+ `install-ws-client.ts`（`installWsClient`：有云端配置 + HTTP 客户端才装配——`createWsLifecycle` 建实例、`endpoint` 加密取值函数每次现取、挂 `ctx.dasepWs`；`parseInbound` 非法消息丢弃记 warn；单机/无客户端跳过判空降级；`uninstallWsClient` close+摘除，已接线 `installSdks`/`uninstallSdks`）。`ctx.dasepWs` 字段已加（common `context.types.ts`）；**登出清理已含 ws close**（`host/logout.ts`）。测试 `tests/ws-client.test.ts` 8/8（envelope 解析 / 单机跳过 / 本地 ws server 集成广播 / WsClient 生命周期 / 未知 type 兜底），全量 **906/906**
- [x] **三个业务下行 type + 广播定稿**（`dasep-common/src/websocket/inbound.ts`）：**事件名 = envelope.type（全局统一）**——`approval.pending`（当前员工待审数据，消费 dasep-approval）/ `approval.result`（待审被审批通知，消费 dasep-approval）/ `notify.platform`（平台级通知，消费 dasep-notify）；`WS_KNOWN_INBOUND_TYPES` 清单（后续业务 type 追加）+ **未知 type 走 `dasep/notify/message` 兜底**（`WS_FALLBACK_EVENT`，不静默丢弃，dasep-notify 统一收口）
- [x] **approval / notify 进程内接收占位已落地**：`dasep-approval/src/sections/ws-inbound.ts`（订阅 `approval.pending`+`approval.result`）、`dasep-notify/src/sections/ws-inbound.ts`（订阅 `notify.platform`+`WS_FALLBACK_EVENT`），`apply` 装配，收到即记 info 日志
- [ ] **业务填充**：approval 把待审数据入本地待办收件箱 / 审批结果触达用户；notify 把平台通知渲染模板 / 多通道触达管理员（当前为占位日志）

## UI. UI 上抛统一通道（发侧）
- [x] **契约**（`dasep-common/src/ui/message.ts`）：`UiMessageDto`（kind 点分业务域 / level / title / message / data / channel / ts）+ `UiMessageBridge` + `UI_KIND` / `UI_CHANNELS` + `UI_MESSAGE_EVENT`；**kind 去单独 type**（与 ws 下行 type 统一）
- [x] **桥**（`dasep-core/src/ui/UiMessageBus.ts`）：`push` 发进程内 `dasep/ui/message` + `transport`（真实 UI 传输）
- [x] **真实 UI 传输（本地 ws server）**：`dasep-core/src/ws/UIWsServer.ts`（与云端 `WsClient` **完全独立**：server 端 / localhost 环回 / host 级生命周期随进程启停不随登出）；`host/bootstrap.ts` 建 server 并接 `UiMessageBus` transport，`BootstrapResult.dasepUiServer` 宿主登记 close；`uiWs` 选项（默认 true，测试/无 UI 传 false）；端口读 `ui.localWsPort`（缺省 43310）
- [x] **消费接线（发侧）**：action 命令短路上抛（`dasep-input-gate/sections/commands.ts`，kind=`command.<name>`、channel=chat）；approval 下行（pending→inbox / result→notification）；notify 下行（platform→notification / 未知兜底→system）
- [x] 测试：`tests/ui-message.test.ts` 3/3 + `tests/ui-ws-server.test.ts` 4/4（广播给前端 client + **端口被占自动顺延**）；全量 **913/913**；36 插件 + host build 全绿
- [ ] **UI 接收端**：自研 React（`dasep-desktop`）经本地 WS 连 `127.0.0.1:<ui.localWsPort>` 订阅 `dasep/ui/message`，按 kind 渲染 / 按 channel 定位；部分子组件可复用 DSH（设计见 `docs/dasep/ui.zh.md`）
- [ ] **进程级 supervisor（dasep-desktop 壳）**：host 进程被杀 / 崩溃 → 壳守护重启（spawn + 监听退出 + 退避拉起）；开机自启（系统服务 / 启动项）。端口被占换端口已做（UIWsServer 顺延）；进程存活自启属壳职责，本轮只记录

## NET. 网络统一检测（断网 / 联网恢复）- [x] **网络状态检测**：dasep-core `NetworkMonitor`（OS 网卡 + 云端探测聚合判定 `online/offline`，`probing` 防重入；无云端目标只做 OS 判定）。`ctx.dasepNetwork` 由 host 装配（`opts.network`，默认 true；探测目标读 `saas.baseUrl`）。测试 `tests/network.test.ts` 4/4
- [x] **断网闸门**：`DasepHttpClient` 构造加 `networkGuard`；登录 / 刷新建全局 client 时挂 `ctx.dasepNetwork.isOnline`——离线时所有云端 API 请求**短路不发起**，返回"网络离线"。模型调用由 DSH 自身处理（不干预，用户确认）
- [x] **断网 / 联网上抛 UI**：host 订阅 NetworkMonitor change → `ctx.dasepUi.push`（kind=`network.offline` / `network.online`，channel=`system`）+ emit `dasep/network/online|offline` 事件
- [ ] **联网恢复编排（部分）**：`dasep/network/online` 事件已 emit（各模块订阅自己恢复）；**云端 ws 重连已在**（无限退避）。余下恢复动作登记待办：
  - [ ] **模型配置 / 授权快照定时刷新**：加定时器定时拉取云端配置（LLM/embedding/rerank、skill/连接器授权）或由别的逻辑覆盖（联网恢复不主动拉，用户确认）
  - [ ] **遥测积压上报 / 待办 / 通知补拉**：不做（断网工作不了；待办/通知由云端解决），仅记录

## ERR. 运行时错误收口（分级上抛 UI + 全量上云上报，见 docs/dasep/error-report.zh.md）
- [x] **收口点**：`ILogger.error()` 触发 `onError` 钩子（`dasep-common/log/logger.ts`）；host 装配 `ErrorReporter`（core）作为 hostLogger + 各插件 logger 的 onError 代理，`ctx.dasepErrorReporter` 收口
- [x] **脱敏**：`log/sanitize.ts`（token / JWT / 64hex / mac 签名 / 路径 / 邮箱 / 手机号）——明文密钥绝不上 UI / 不出本机
- [x] **分级上抛 UI**：默认 error 上抛（`system.error`，channel system）+ 限频去重（同错 10s 一次）；`fields.ui=false` 显式抑制后台可恢复错误
- [x] **批量缓冲 + 上传**：落盘 `~/.dasep/log/error.json`（`dasep-storage/error/FileErrorStore`，上限 500 丢最旧）；满 `maxBatch`(10) 条或距上次 ≥ `intervalMs`(5min) 批量 `POST /logs/errors`（`ErrorReportDto[]`，**免 MAC**）；上传成功清空缓冲；断网保留 + 联网补发
- [x] **配置**：`errorReport.{enabled,maxBatch,intervalMs,clientVersion}`（config/app.json）
- [x] **SDK**：`dasep-remote-client/src/sdk/log-sdk.ts`（`installLogSdk` 装配 `ctx.dasepLogSdk`，与遥测完全独立）
- [x] 测试 `tests/error-report.test.ts` 7/7；全量 **924/924** + 36 插件 build 全绿
