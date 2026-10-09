# DSH 能力清单与 dasep 复用面

> **本文由 `DHS.zh.md`（能力清单 + dasep 可直接调用面）与 `dsh-capability.zh.md`（能力盘点 + 两库复用判定）合并而成，重复内容已去重，原 `DHS.zh.md` 已删除。**
>
> 盘点对象：`vendor/deepseek-harness`（下称 DSH），包名前缀 `@deepseek-ai/dsh-*`，内核是 **vendor 进来的 cordis fork `@deepseek-ai/cordis`**。
> 本文回答两件事：① DSH 有什么能力；② `dasep-common` / `dasep-storage` 里哪些能换成 DSH 的、哪些必须自研。
> 证据口径：全部来自源码实读（路径 + 行号可回溯）。标注「未确认」的**不要当事实引用**。
> 相关文档：`dasep-plugins/STRUCTURE.md`（插件架构）、`config.zh.md`、`crypto.zh.md`、`log.zh.md`、`plugin.zh.md`、`store-vector.zh.md`。

---

## 0. 先读这些

### 0.1 五条铁律

1. **不要 import DSH 源码。** dasep 插件对 DSH 是 **0 个运行时 import**，这条保持关闭。
   > **已落地（2026-09，第 1 步）**：原先 37 个插件共 39 处 `import type { Context } from 'cordis'` 已全部消除。插件改用 `dasep-common` 自持的结构化 `DasepContext`，不引用任何 cordis 类型。回归防线见 `tests/arch-cordis.test.ts`（5 条断言，注入违规 import 会失败）。
2. **cordis 版本错位已消除（⚠️→✅）。** 此前 dasep 装 npm `cordis@3.18.1`、DSH 运行时用 `@deepseek-ai/cordis@4.0.4`，两套 `Context` 类型不通用。现改为 **`DasepContext` 结构化最小声明**：只声明 dasep 真正用到的成员（`logger` / `on` + 7 个可选服务），与 cordis 主版本解耦，v3 / v4 的真实 Context 都能满足它。37 个插件的 `cordis` devDependency 与 `dasep-common` 的 cordis 依赖已一并移除 —— 桌面打包不再拖入第二份 cordis。
   > **能力一律挂在对象上，不平铺进 `ctx`**：`ctx.timer` / `ctx.dasepLogger` / `ctx.dasepHttp` / `ctx.dasepModels` / `ctx.settings` / `ctx.credentials` / `ctx.reportError`。DSH 的 `vendor-timer` 里 `timer` 是注册的服务（`super(ctx, 'timer')`），`timeout/interval/throttle/debounce` 只是它 `ctx.mixin(...)` 的转发方法，且该 mixin 列表含**已废弃**的 `setTimeout/setInterval`、还是宿主可选行为 —— 平铺进类型面等于把 DSH 某一版本固化进我们的声明。
   > 此前「`ready`/`dispose` 生命周期」等结论是在 3.18.1 上实测的，**在 4.0.4 上仍需重测**（见 §7）。
3. **DSH 的公开 API 是 pre-stable。** DSH 自己的 `AGENTS.md` 首句即声明 "Public APIs are pre-stable; update every consumer"。**它自己都不承诺兼容**，dasep 更不能把它当稳定依赖。
4. **DSH 有一半能力 dasep 不该要。** 沙箱、PTY、SSH、浏览器接管、桌面控制是「单机开发者工具」的需求；dasep 是企业管控面 + 知识库。**只读白名单式复用。**
5. **DSH 自己的依赖政策站在我们这边，但有前提。** `Prefer maintained dependencies over hand-rolling when they genuinely delete owned code and tests`。注意 `genuinely delete` —— 搬不动就别搬。

### 0.2 复用路线（三层，唯一允许的顺序）

| 层 | 做法 | 何时用 |
|---|---|---|
| **L1** | 插件挂进同一个 cordis `Context`，经 `ctx.<service>` / `ctx.on('<event>')` 用能力 | **默认走这条**。零版本耦合 |
| **L2** | 从 npm 装**固定版本**的窄包，只用它的公开 `exports` | L1 够不着、且能真删掉我们的代码和测试时 |
| **L3** | import `vendor/deepseek-harness` 源码 | **禁止**。且 `pnpm-workspace.yaml` 不含 DSH，它不在 workspace 里 |

> L1 的类型怎么办：见 `dasep-common/src/types/dsh-host.types.ts` —— 已经在用「结构化最小声明」（`DshSettingsService` / `DshCredentialService`，全成员可选）绕开类型包依赖。**这个模式是 DSH 接缝的官方姿势，继续复制它。**

### 0.3 结论速览

| 判定 | 数量 | 涉及 |
|---|---|---|
| 🟢 **换成 DSH 的** | 2 | 面向 DSH 的配置读写（`ctx.settings`）、密钥脱敏（抄 `redactSecrets()`） |
| 🔵 **借源码（小工具）** | 4 | `atomic-write`（原子写）、`timeout.deadline()`、`http-proxy`（企业代理）、`home-paths` 的 Windows 路径规范化 |
| 🟡 **换底层、留语义** | 2 | `sqlite-app-db`（补 `PRAGMA user_version` 门控）、`json-config-store` / `file-log-store`（原子写换掉 `writeFileSync`） |
| 🔴 **必须自研（DSH 没有）** | 6 | AES-GCM 信封加密、OS 钥匙串后端、内存密钥槽、LRU+TTL 文件缓存、文件日志轮转、SaaS 管控面客户端 |
| ⚪ **双轨共存，别硬合** | 2 | 配置体系（`ctx.settings` vs 本机 `app.json`）、凭证体系（`ctx.credentials` vs 我们的 vault） |

> 一句话：**能替掉的大概 15%，集中在上层；底下 85%（加密、缓存、日志、业务表、钥匙串）DSH 一行都没有。**
> 这两个库不是重复造轮子，而是**在 DSH 的能力断档处补轮子** —— 方向是对的，别因为 DSH 大而全就想着删。

### 0.4 三个坑（不解决，引用无从谈起）

1. **依赖没连上**：`E:/Project/dasep/node_modules` 下**没有 `@deepseek-ai/`**（DSH 的依赖装在自己的 `vendor/deepseek-harness/node_modules`，且只 link 了 14 个包）。纯函数库现在 import 不了。
2. **cordis 双身份**：见铁律 2。我们的 `cordis-augment.ts` 写的是 `declare module "cordis"`，DSH 源码 1336 处 import 的是 `@deepseek-ai/cordis@4.0.4` —— **类型增强打在另一个类型身份上，运行时无效**。这是 `dasep-plugins/STRUCTURE.md` 第 9 章 P0 #4。
3. **DSH 还没构建**：`packages/**` 下**没有 `lib/`**（`exports` 指向的 `lib/index.js` 不存在），`pnpm build` = `tsx scripts/build.ts` 未跑过。DSH 是纯 TS 源码、无 dist。

---

## 1. DSH 全量能力

### 1.1 规模与工程事实

| 项 | 值 |
|---|---|
| 能力组 / 包数 | **54 组 / 312 包**（`packages/README.md` 表为权威；最大两组是 `client/` 61 包、`session/` 20 包） |
| 源码规模 | 约 2549 个 `src` 文件 / 约 1339 个 `*.spec.ts` |
| 许可 | MIT |
| Node 要求 | `^22.19.0 \|\| >=24.0.0`（DSH `engines`） |
| 工程强度 | `scripts/coverage-exempt.ts` 仅 6 条豁免，**无一条涉及产品包**；闸门是 per-file 100%。**DSH 代码质量高于 dasep 现状，值得学** |
| 装载形态 | `bundle/base`（核心，开箱）→ `web-app`（GUI）/ `acp-app` / `sdk-app` / `headless` |

### 1.2 54 组相关度总表

相关度口径：**极高** = dasep 正缺且能直接对接；**高** = dasep 正缺，DSH 已实现；**中** = 值得抄设计或按需接；**低** = 用不上；**禁** = 有害或危险。
「服务名/落点」列为源码实读所得，空白表示未逐包核到服务名。

| 组 | 服务名 / 落点 | 相关度 | 对 dasep 的用处 |
|---|---|---|---|
| `fs/` | `ctx.fs`（`super(ctx,'fs')`） | **极高** | 知识库本地扫描、`path` 归一、读写意图钩子 |
| `llm/` | `ctx.llm`、`ctx.tokenMeter` | **极高** | LLM 抽象、retry、token 计费；**embedding/rerank 无对应** |
| `sandbox/` | `ctx.sandbox` / `sandboxPolicy` | 高 | connector 沙箱化执行（**无 Windows 后端**） |
| `interaction/` | `ctx.approval`、`permissionPresets`、`userQuestions`、`commands` | 高 | HITL 审批、ask-user 工具 |
| `jobs/` | `ctx.jobs` | 高 | 长任务后台化（文档转换、批量同步） |
| `session/` | `ctx.sessions`、`ctx.sessionPersistence`、投影族 | 高 | 会话持久化范式（JSONL + 投影） |
| `schedule/` | `ctx.schedule` | 高 | dasep 当前**完全没有**调度 |
| `workflow/` | `ctx.workflowEngine` | 高 | `dasep-workflow` 的对标物 |
| `mcp/` | `dsh-mcp-client` | 高 | `dasep-mcp-*` 的对标物 |
| `subprocess/` | `ctx.subprocess` | 高 | 进程树管理、跨平台 |
| `skill/` | `ctx.skills` | 高 | `dasep-skill-*` 的对标物 |
| `core/` | `ctx.agents`、`ctx.sessions`、`ctx.tools`、`agent-loop` | 高 | 主循环、会话、prompt 事件源 |
| `attachment/` | `attachment`（内容寻址） | 中高 | **内容寻址思路** → `contentHash` 去重 |
| `webhook/` | `webhook`（+ GitHub 签名） | 中高 | 知识源 webhook 入库 |
| `session-query/` | `ctx.sessionQuery`（SQLite FTS5） | 中高 | 有界分页读、全文检索参考 |
| `settings/` | `ctx.settings` | 中高 | 表单投影 + 密钥脱敏，值得抄 |
| `host/` | `webServer`、`directoryPicker`、`pluginInventory`、`productTelemetry` | 中高 | **目录选择器**（选知识目录）、插件清单 |
| `guard/` | `repeat-tool-reminder`、`tool-call-timeout-policy` | 中高 | connector 调用的**强制超时** |
| `context/` | agent-instructions、time-context、references | 中 | 上下文装配 |
| `spill/` | `ctx.spillStore` | 中 | 大结果外溢，防撑爆上下文 |
| `compaction/` | `ctx.compaction` | 中 | 上下文压缩 |
| `subagent/` | `ctx.subagents` | 中 | `dasep-subagent` |
| `web/` | `ctx.web`（search/fetch provider） | 中 | 联网检索/抓取 |
| `document/` | `officeToPdf` | 中 | Office→PDF；**仅 6 个源文件，不够** |
| `deliverables/` | tool-present、workspace-changes | 中 | 产物落库，关联知识库写入 |
| `workspace/` | `ctx.workspaceRegistry` | 中 | 工作区实体模型 |
| `preset/` | agent-preset / registry / persona | 中 | 按会话组装 agent |
| `typert/` | `ctx.typert` | 中 | **不是 RPC gateway**，见 §2.9；设计参考价值高 |
| `shell/` | `ctx.shell`、`shellEnv` | 中 | `request`/`Spec` 分离写法值得抄 |
| `hooks/` | hook-protocol + CC/Codex 桥 | 中 | dasep 已有自有 `DshHookName`，**勿混用** |
| `sdk/` | protocol / client / jsonrpc-server | 中 | 进程外插件协议 |
| `goal/` | `goal` | 中 | 会话目标 |
| `identity/` | `getOrCreateAnonymousUserId()`（**非服务**） | 中 | 匿名 id |
| `computer-use` / `browser-use` | `computerUse` / `browserUse` | 中 | 企业桌面管控，谨慎 |
| `boot/` | `pluginManager`、`configEditor`、`hmr` | 中 | 启动胶水，Electron 可借 |
| `util/` | 零依赖工具集 | 中 | `Branded<B>`、路径助手、保留策略 |
| `storage/` | `ctx.storage` / `ctx.storageDomain` | 低 | **是 KV，不是关系型**，替代不了 dasep DB |
| `credentials/` | `ctx.credentials` / `authorization` | 低 | **`credentials-local` 是明文 `.env`**，弱于 dasep 钥匙串 |
| `test-support/` | testkit、llm-mock-server、llm-replay | 中 | 回放测试思路，可直接用 |
| `todo` / `plan` / `feedback` / `lsp` / `ssh` / `terminal` / `ptc-runtime` | 各自工具 | 低 | — |
| `api/` | `typertGateway`（HTTP+WS RPC） | 低 | dasep 有自己的 `DasepHttpClient`；但本地管理后台底座可用 |
| `acp` / `bundle` | 装配层 | 低 | — |
| `extensions/` | cordis 自省 / 模型自改插件 | 低 | **安全风险**，企业管理面不应允许模型自改插件 |
| `client/` | 80+ `ui-*` 浏览器半边 | 低 | dasep 是 Electron，不是浏览器半边 |
| `runtime-diagnostics/` | `invariants` | 低 | — |
| `experimental/` | 预稳定原型 | **禁** | 无稳定性承诺，**禁止引用** |

### 1.3 装载状态（`bundle/base` 开箱 vs 需显式装配）

已确认 **base 默认装载**的服务：`agents`、`sessions`、`tools`、`llm`、`tokenMeter`、`skills`、`settings`、`credentials`、`authorization`、`approval`、`permissionPresets`、`userQuestions`、`commands`、`fs`（local+sandbox）、`shell`、`sandbox`(+policy)、`subprocess`、`subagents`、`ptcRuntime`、`jobs`、`workflowEngine`（workflow-ptc）、`spillStore`、`sessionQuery`、`typertGateway`、`web`、`pluginManager`、`configEditor`、`hmr`、`mcp-resources`、`compaction-*`、`session-persistence-jsonl`。

需显式装配（加 patch 行或换 bundle）：`webServer`、`frontend-static`、`directoryPicker*`、`pluginInventory`、`productTelemetry`、`sdk/*`、`api/remotes` 与各 `*-controller`、`hooks/*`、`webhook`、`schedule`（**是否 base 装载待实测，两来源冲突**）、`storage*` 后端与 `storageDomain`、`terminal`、`session-log-export`、`mcp-client`。

---

## 2. 重点接缝明细（源码级）

### 2.1 文件系统 —— `@deepseek-ai/dsh-fs` ⭐ 最高优先

| 包 | 服务 | 说明 |
|---|---|---|
| `fs/fs` | `ctx.fs`（`super(ctx, 'fs')`） | `abstract class FileSystem extends Service`，**default export** |
| `fs/fs-local` | 提供 `ctx.fs` | `LocalFileSystem extends FileSystem`，chokidar 实现 |

**事件（3 个）**：`fs/write-intent`（**waterfall**，可拦截改写路径）、`fs/edit-intent`（**waterfall**）、`fs/observed`（emit）。
**抽象成员**：`resolve` `processPath` `fileUrl` `contains` `stat` `lstat` `readText` `streamText` `readBytes` `readByteRange` `listDir` `writeText` `editText`。
**可覆写**：`watch`（默认直接 reject `FS_IO_ERROR`）、`sandboxMode` getter、`processPathFromHostPath`。
**错误码**：`FS_IO_ERROR` `FS_ABORTED` `FS_TOO_LARGE` `FS_NOT_FOUND` `FS_NOT_REGULAR_FILE` `FS_STALE_VERSION` `FS_NOT_OBSERVED` `FS_EDIT_NOT_FOUND` `FS_AMBIGUOUS_EDIT`。
**`fs-local` 配置只 2 项**：`cwd`（默认 `process.cwd()`）、`diffBasisMaxBytes`（默认 10 MiB）。
**并发**：chokidar `{ ignoreInitial: true, depth: 0 }`；按 `targetKey` 的 FIFO 锁（`withLock`）串行化 read→guard→write。

> **对 dasep**：`readByteRange` / `streamText` / `readBytes` 是 `dasep-doc-pipeline` 流式入库需要的；`write-intent` waterfall 可做「知识库写入前脱敏 / ACL 注入」；错误码体系比 dasep 现在的裸 `catch` 严谨得多。
> **注意**：DSH **没有**内容哈希与增量扫描器（见 §3.1），`mtime+size→contentHash` 那套仍要 dasep 自己写。

### 2.2 定时与调度 —— `vendor/timer` + `dsh-schedule`

**⚠️ 更正一个常见误解**：`vendor/timer` **没有废弃**，它是活的。废弃的只是两个**别名**：

```ts
export class TimerService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'timer')
    ctx.mixin('timer', ['timeout', 'interval', 'throttle', 'debounce', 'setTimeout', 'setInterval'])
  }
  /** @deprecated use `ctx.timeout()` instead */
  setTimeout(callback: () => void, delay: number) { return this.timeout(callback, delay) }
  /** @deprecated use `ctx.interval()` instead */
  setInterval(callback: () => void, delay: number) { return this.interval(callback, delay) }
  timeout(callback: () => void, delay: number): () => void
  timeout(delay: number): Promise<void>
  interval(callback: () => void, delay: number): () => void
  interval<R = any>(delay: number): AsyncIterableIterator<void, R, void>
}
```

**为什么该用**：全部经 `ctx.effect()` 包装，**context 销毁时自动清理**，不存在裸 `setInterval` 泄漏。`ctx.interval(delay)` 返回 `AsyncIterableIterator` —— 天然适合扫描循环：

```ts
for await (const _tick of ctx.interval(5 * 60_000)) await scanOnce()
```

**`schedule/schedule`（Host 级持久提醒）**：6 种选择器（`after_seconds` / `at` / `every_seconds`（**≥60s**）/ `daily` / `weekly` / `cron` 5 字段）；工具 `schedule_create|list|delete|update`；配置 `deliveryHistoryDays`(30) / `deliveryHistoryRecords`(200)；事件 `schedule/changed`。
**限制**：headless / SDK-only 组合挂不上；入队与任务写入**非原子，不保证 exactly-once**；cron 拒绝 `L` `W` `#` 名称 宏 第 6 字段。

> **对 dasep**：`ctx.interval()` 的 async-iterator 形态是知识库定时扫描的正解。`schedule` 的「持久提醒」语义 dasep 不需要，但 `every_seconds ≥ 60s` 下限与 `deliveryHistory` 保留策略值得抄进 `STORE-VECTOR` 的扫描配置。

### 2.3 LLM —— `@deepseek-ai/dsh-llm`

组内 9 包：`llm` / `llm-deepseek` / `llm-pi-ai` / `llm-retry` / `token-meter` / `llm-deepseek-account` / `llm-deepseek-api-key` / `deepseek-llm-api-extensions` / `plugin-package-inventory-deepseek`。
生产级 `LlmAdapter` 子类共 **2 个**（`DeepSeekAdapter` `src/adapter.ts:20`、`PiAiAdapter` `src/adapter.ts:219`）。

**已核实的关键边界**：
- `registerConfigurableProviders(entries)`（`llm/llm/src/index.ts:490`）；`LlmConfigurableProvider` 只含 `provider / displayName / settingsNs / settingsPath[] / declared? / error?`，**不含 endpoint/models/apiKey**（这些是适配器私有的 `deepSeekConfigFields`：`baseURL` + `models[]` + `apiKeyEnv`，`protocol` 不可配）。
- **全仓无 embedding / rerank 模型类型。** → `DasepModelRegistry` 不是重复造轮子，是**必须自持**。**这条直接决定：embedding / rerank 的配置与 Key 都不能合入 DSH，只能自持于内存。**
- `llm-pi-ai` 是 dasep 写 LLM 凭证的落点（解释了 `DasepModelProfile.provider` 注释「LLM 即 `llm-pi-ai` providers 下的键」）。
- `llm-retry` + `token-meter` 是纯能力、无 DSH 内部耦合，L2 装窄包性价比高。

#### 2.3.1 ★ `apiKeyEnv` —— **「配置只带引用、密钥每请求现取」是 DSH 自带的设计**

这是 dasep 把云端统管 Key 零落盘接进 DSH 的**唯一入口**，源码原话如下：

| 事实 | 出处 |
|---|---|
| `apiKeyEnv` 是**凭据引用**（环境变量形状的名字），**每请求**经 `ctx.credentials` 解析 | `llm/llm-pi-ai/src/config.ts:93-94`、`:193` |
| 「**配置只携带引用，永不携带密钥**……密钥本身**每请求到达，绝不在构造期到达**」 | `llm/llm-pi-ai/src/provider.ts:100-106` |
| `namesCredential` **仅**由 `apiKeyEnv` 决定；`routeAuth` 据此为不提供 api-key 方法的基座补上 | `llm/llm-pi-ai/src/provider.ts:99-107`、`:118-120` |
| 解析结果落进 `SimpleStreamOptions.apiKey`，**只作用于这一次调用** | `llm/llm-pi-ai/src/adapter.ts:114-132` |
| 路由档案由 **settings** 驱动装配（无路由时空载，settings 一有 profile 立刻注册） | `llm/llm-pi-ai/src/config.ts:225-226` |
| `CredentialStore` 是**可注入**的（`PiAiAuthInjection.credentials` / `.authContext`） | `llm/llm-pi-ai/src/adapter.ts:106-112` |

> **结论：dasep 要做的不是"往 DSH 里塞密钥"，而是"把 DSH 已经预留好的那个引用位填上一个标记串"。**
> LLM 路由档案（`provider` / `baseURL` / `models[]` / `api` / `displayName` / `apiKeyEnv`）合入 DSH settings —— 这些**都不是密钥**，落盘是对的，不落盘反而会让用户重启后模型列表清空。`apiKeyEnv` 的值填一个**标记串**（如 `DASEP_CLOUD_LLM_<id>`），既充当"这条是云端统管"的判据，又天然是合法的凭据引用名。真 Key 由 dasep 侧在调用前注入。
>
> **反过来说，"调用时把真 Key 写回 DSH 凭据存储"是错的**：写入落 `$DSH_HOME/.credentials.yaml` 明文（见 §2.8），既制造明文副本，又平白多出"写完怎么擦"和"崩在中间怎么办"两个问题。DSH 本就不要求密钥驻留。


**投影写入是「对账」，不是整段覆盖**（`dasep-model-router` 的 `utils/project.ts`）：云端下发的
三类模型是权威副本，每次主动拉取都**整组替换**，本次**未下发**的云端条目**回收**（unset，避免
下线的模型一直挂在配置面），而**用户自配**条目（LLM 无 `DASEP_CLOUD_LLM_` 标记的 route、
Embedding/Rerank 的 `source:'local'`）**一律保留**。对账需读面（`settings.describe()`）；
读面缺失时 LLM 侧退用上一份登记表的 route 作回收依据，Embedding/Rerank 侧降级为整批 `update`。

### 2.4 MCP —— 工具**命名规则**要先对齐

`mcp-client`（外部 MCP server → 原生工具）+ `mcp-resources`。MCP 工具有统一命名规则（避免撞名）。
> **dasep 的 MCP 工具命名必须与它一致**，否则两套 agent 混跑时模型会看到重名工具。

### 2.5 沙箱 —— 不能作为 Windows 上的安全边界

三套后端全是 **Linux/macOS 路线**（bubblewrap / Landlock / Seatbelt），**Windows 无对应实现**（`sandbox-windows-acl` 存在，但 coverage 豁免按平台条件排除，在 Windows 上计入覆盖率）。
dasep 主战场是 Windows 桌面 → 沙箱只能作「尽力隔离」。**connector 调外部 HTTP 不涉及进程，沙箱对它无意义。**

### 2.6 会话持久化 —— 抄「投影 + 有界分页」

`session/` 组 20 包 = 四族 18 + 独立 2：

| 族 | 包 |
|---|---|
| 持久化 | `session-format`（库）、`session-format-v0-to-v1` … `v3-to-v4`（**4 个迁移包，均 frozen**）、`session-format-catalog`、`session-persistence`（`ctx.sessionPersistence`）、`session-persistence-jsonl` |
| 投影 | `session-projection`（`ctx.sessionProjections`）、`session-projection-cache`、`session-stats`、`session-turn-outline` |
| 标题 | `session-title`（-llm / -first-prompt-llm / -all-prompts-llm） |
| 遥测 | `session-telemetry`、`session-telemetry-otel`（`FEEDBACK_ONLY` / `DISABLED`） |

**`session-persistence-jsonl`（12 源文件）值得抄**：append-only JSONL；历史 generation 存为 **checksummed Zstandard 帧**；**torn-tail 崩溃恢复**；排他后继发布；**只需要 `root` 一个配置项**。
`session-persistence` 本身只是契约（纯接口，无编解码）—— 这正是 DSH 反复出现的「Service Definition / Provider / Consumer 三件套」模式。

> ⚠️ **已废弃**：`core/session` 的 `eventAt` / `snapshotEvents` / `ownEvents`（`packages/core/session/src/index.ts:635,649,666`）标 `@deprecated`，注释写明 "new calls are prohibited"。
> **dasep 的 `dasep-session` 若要接会话存储，走「投影 + 有界分页 + 渐进加载」这条路，不要试图同步读全量历史。**

### 2.7 后台任务 —— `read` / `readAt` 分离是关键设计

`JobRegistry` 是**抽象服务，直接加载会抛错**。

| 方面 | 事实 |
|---|---|
| 任务 id | `<kind>-N`（如 `bash-1`） |
| 所有权隔离 | 按 owner `SessionId` 隔离 —— **授权，不是保密** |
| 操作 | `list` `get` `read`（推进模型游标）`readAt`（绝对偏移、**不消费**）`kill` `wait` `remove` `start` |
| 输出 | 有界输出环；`stdout`/`stderr` 给模型，`log` 只给观察者 |
| 限制 | 无 controller 时 `start()` 失败；**registry 是进程内**，harness 挂了任务就没了 |

> **对 dasep**：模型消费进度（游标）与 UI 回看（绝对偏移）要分开。文档转换、批量连接器同步适合放这里，**但别把持久化押在它身上**。

### 2.8 设置与凭据 —— 抄 `redactSecrets` 与 `mutate` 的乐观并发

**`settings/settings` 导出**：`SettingsForms`（extends Service）、`SettingsDescriptor`、`SettingsConflictError`、`SettingsPathOp`、**`redactSecrets(schema, value)`**、`RedactedSecret`/`RedactedValue`、`SettingsNamespace`、`SettingsSecretView`…；schema 投影 4 函数 `plainConfig(value)` / `volatileForm(schema)` / `projectForm(schema, value)` / `isVolatilePath(schema, path)`。
服务 API：`describe()` / `update(ns, patch, rev?)` / `replace` / `mutate(ns, ops, rev?)`。

> **`redactSecrets` 值得立刻抄。** dasep 的 `app.json` 现在没有 schema 驱动的密钥脱敏，`STORE-VECTOR` 里的 `cloud.*` 配置一旦带 token，设置页/日志回显会漏。dasep 已有等价位：`IConfigFieldSchema` **缺一个 `secret: boolean` 标记**。
> `DshSettingsService.mutate(ns, ops, expectedRevision?)` 的**路径寻址 + 期望版本**语义，正是 dasep `writePluginOverride` 缺的（现在**没有乐观并发控制**）。

**`credentials/credentials`**：`CredentialProvider` 是 **abstract class extends Service**（`credentials/src/index.ts:170`），设计上**就是给第三方实现的**。API：`resolve/describe/set/unset` + 记录侧 `readRecord/describeRecord/listRecords/modifyRecord/deleteRecord`。两个关键空间要分清：
- **`CredentialRef`（引用名 → 值，可分层）**：空值一律当不存在（`resolve` 跳过、`describe` 报未配置），**每调用解析、禁止跨操作缓存**（`credentials/src/index.ts:176-183`）——这正是"改了凭据下一次操作就生效"的原因。
- **`CredentialRecord`（插件 × id 的记录，不可分层）**：授权授予没有环境可读，所以**记录存在与否就是全部事实**；`modifyRecord` 是**唯一**写路径（读-判断-替换在同一把锁内，跨进程排他，token 刷新才安全）。

**`credentials/credentials-local`**：⚠️ **此前本文把它写成"明文 `.env`"是错的，以源码为准**。托管可写源是 **`$DSH_HOME/.credentials.yaml`**（YAML，非 dotenv；写时 0600、目录 0700，`credentials-local/src/index.ts:3-34`、`:691`），完整分层自上而下为：

```
继承的进程环境（只读，优先级最高）
  > $DSH_HOME/.credentials.yaml   （provider 托管，可写）
    > <调用目录>/.env             （只读兜底）
      > $DSH_HOME/.env            （只读兜底）
```

进程环境排第一，是因为 `DEEPSEEK_API_KEY=… dsh`、CI secret、容器 `-e` 都是"本次运行的显式意图"，它无法从内部编辑，因此必须**可见地**只读，而不是静默地遮蔽写入。`set()` 在有只读层遮蔽时**拒绝写入**——写了会看起来成功而解析仍返回遮蔽值。

无 at-rest 加密、无 keychain。**弱于 dasep 现有实现，不可作为替换。**
> 但 DSH 的**接缝形态**（Credential-reference 引用名 + Credential-record 记录分离）值得抄：dasep 的 `deriveKeyRef()` 产出 `PROVIDER_API_KEY` 这种引用名，方向已经对了。

#### 2.8.1 ★ 两条**负面**结论（都实测过，别再走一遍）

**① 运行时改 `process.env` 注入密钥——不可行。**
凭据层把继承的进程环境当最高优先级层，看起来最省事的做法是启动后 `process.env.DASEP_CLOUD_LLM_KEY = realKey`。但 `launch-environment/src/index.ts:78-87` 写明「**Copy every layer so later mutations cannot change the snapshot**」——各层在**启动时冻结拷贝**，运行时改 `process.env`，`resolve()` **永远看不到**。
> 即便可行也不该做：`process.env` 会被**所有子进程继承**，agent 起的每条 shell 命令 `env` 一下就能 dump 出企业 Key。

**② 唯一可用的非落盘通道 = 自建内存型 `CredentialProvider`。**
`CredentialProvider` 本就是"给第三方实现的"抽象类，其托管源可由 dasep 的 `IMemorySecretStore` 承载。DSH 侧完全无感——它只看到 `resolve(ref)` 返回了值。
> **已定（方案①）**：dasep-model-router 落地 `MemoryFirstCredentialProvider`——写一个 provider **包住 `credentials-local`**，内存层置于托管源之上（不改 vendored 源码，跟上游同步零摩擦，代价是多一层转发）。实现见 `dasep-plugins/ai-capability/dasep-model-router/src/credentials.ts`，装配与主动拉取入口见 `install.ts`。**DSH 源码一律不动**。


### 2.9 Typert —— **不是 gateway，别搞错**

4 包：`registry` / `protocol` / `loader` / `generator`。定位是**构建期类型图生成器 + 运行时 registry + Loader 集成 + 共享 Remote 协议**；**传输与 gateway 本身在 `api/` 组**（`typertGateway`）。

| 包 | 导出要点 |
|---|---|
| `registry` | `ctx.typert`（`TypertRegistry extends Service`）、`typertKey` / `typertPackageKey` / `typertEndpoint` |
| `protocol` | `Remote()`（3 重载）/ `RemoteScope()` / `bindTypertRemote()` / `RemoteStream` / `TypertLookup` |
| `generator` | `WorkspaceAnalyzer` / `FaceModelEmitter` / **`projectCordisCatalog()`** / `collectEvents()` / `collectServices()` |

> 这是全 DSH **设计价值最高、能力几乎为零**的一组。`projectCordisCatalog()` / `collectServices()` / `collectEvents()` 做的事 —— **从 cordis 源码自动抽出服务与事件清单生成类型** —— 正是 dasep 手工维护 `cordis-augment.ts` 和 `dsh-host.types.ts` 的痛点解法。**先当参考实现读，不要现在引入。**

### 2.10 tools / skills / subagent —— 三个直接影响设计的边界

- `ctx.tools`：`register(definition)`（`core/tools/src/index.ts:1063`）+ `restrict({allow,deny})`（:1097，**必须 scoped ctx，否则抛错**）+ `guard(guardFn)`（:1136，**只能否决、不能强制放行**）。→ **连接器 action 注册成 Agent 工具就走 `register`**，这是 `STRUCTURE.md` P0 #8 的正解。
- `ctx.skills`：**没有 `allow_tools` 机制**（全包 grep 无匹配，Skill 只有 `modelInvocable/userInvocable`）。→ Skill 工具白名单必须在 `dasep-skill-guard` 里用 `tools.restrict()` 补。
- **子 agent 会继承并收紧父作用域的工具限制**：`subagent/src/child-agent.ts:200-219` 先 `composeFrom(childCtx, parent.ctx)` 再 `childCtx.tools.restrict(...)` 取交集，且 `approvalPolicy` 固定 `never`（子 agent 不可提权）。→ **白名单向下传播内核已经做了，我们不用重复实现。**

### 2.11 其它值得一提

- **输入触发器（`/` 斜杠命令与 `@` 引用；**不支持 `#`**）** —— `packages/client/ui-input-trigger`：触发器字符硬编码为 `TriggerChar = '/' | '@'`（`ui-input-trigger/src/types.ts:34`），输入框按 **leading（行首）/ inline（行中）** 检测 `<trigger><name>` token 并弹菜单（`say /co`、`note: /go` 均命中）。已注册的 slash 源：`ui-commands/src/client/service.ts:116`（`trigger: '/'`，命令）、`ui-skill/src/client/index.ts:160`（`trigger: '/'`，技能）、`ui-conversation/src/client/apply.ts:511`（提交时的命令/技能解析）；`@` 走 `ui-reference/src/client/index.ts:55`（`trigger: '@'`，引用选择器：文件 / 目录 / 会话，支持 `@"..."` 带引号路径）。**`#` hashtag 无任何触发注册** —— `TriggerChar` 只有 `'/' | '@'`，全仓无 `trigger:'#'`。
  > **对 dasep**：这是 **DSH 客户端 UI 层**能力（非引擎内核），dasep-desktop（Tauri 壳 + DSH）天然继承 `/` 与 `@`。`/` 经 `inputTriggers` 服务（`InputTriggerServiceContract`）**可扩展注册** dasep 自己的 slash 源（如 `/记住` 触发偏好记忆；每个 trigger 的 `name` 唯一，重复注册抛错）。`@` 引用格式化走 `dsh-file-reference/grammar` 的 `formatFileMention`（`@path` / `@"path"`）。`#` 想做只能自建：DSH 未预留触发位。

- **`vendor/schemastery`** —— schema 校验 + **投影成 UI form**。**不支持 YAML**。dasep 的 `IConfigFieldSchema` 是更小的自研 schema；表单投影能力 dasep 还没有。
- **`vendor/loader`** —— 组合根。cordis.yml 支持 `!!js`（**不是 `!js`**）在 plugin `config` 与 entry `disabled` 下求值；其余 metadata 必须字面量。YAML 只用于 **Loader 的 entry-list 文件**。
- **`vendor/logger-console`** —— 只有 console exporter，**无文件输出、无轮转**。**弱于** dasep 的 `FileLogStore`（分段 + `current.txt` 指针 + 崩溃日志）。
- **`util/crypto`** —— 只导出 `Uuid` / `bytesToBase64()` / `randomUUID()`。**没有加密。**
- **`document/office-to-pdf`** —— 仅 6 个源文件，是共享的 Host 侧转换，**不是完整文档管线**。

### 2.12 插件装载机制（我们踩坑的那块）

- patch 文件顶层是 **YAML 序列**，元素为 mapping，且**必须有字面量 `name`**（`boot/app-boot/src/config-schema/collect.ts:46`：`each entry must be a mapping with a literal plugin name`）。
- **`name` 是 npm 包名，不是文件路径**。证据 `bundle/base/cordis.patch.yml`：
  ```yaml
  - insert:
      - id: plugin-manager
        name: '@deepseek-ai/dsh-plugin-manager'
  ```
- 我们 `dasep.patch.yml` 里写 `name: "./dasep-plugins/dasep-manager"` 是**错的**，得改成 `@dasep-plugins/<id>`（各插件 package.json 的 name 已经是了，只差改 patch）。
- Windows 加载失败的精确根因在 `@deepseek-ai/cordis-plugin-loader` 的 `ModuleLoader`，**该包源码不在本树，未确认**；可确定的是失败发生在「包名解析 / pnpm 符号链接」层，不在 YAML 写法。

---

## 3. 明确**不可**复用（含负向证明）

### 3.1 DSH 完全没有的能力

| 能力 | 结论 | 证据 |
|---|---|---|
| **at-rest 加密 / keychain / KMS** | **完全没有** | 全 `packages/**/*.ts` 搜 `createCipheriv\|createDecipheriv\|aes-\|keytar\|safeStorage\|keychain\|encrypt\|decrypt\|scrypt\|pbkdf2` 仅 1 处命中：`experimental/webworker-runtime/src/node/builtins.ts`（worker 内 `node:crypto` builtin 映射，其 `createHash` 直接抛错）。无包依赖 `electron-store`/`keytar`/`libsodium`。`util/crypto` 只有 UUID/base64 |
| **通用内容哈希 / 增量文件扫描** | **没有现成扫描器** | 唯一元数据身份机制在 `client/modules/src/index.ts:220`，JSDoc：*"Identify an entry's build from filesystem metadata without hashing its contents."* —— `artifactRevision()` = `framedHash('plugin-artifact', [mtimeMs, ctimeMs, size])`。`client/hmr` 直接比 `mtimeMs` |
| **YAML 配置支持** | schemastery 不支持 | 只有 Loader entry-list 用 js-yaml |
| **LRU+TTL 文件缓存 / 文件日志轮转** | 没有 | `output-retention` 是工具输出截断；`spill` 是会话私有落盘 |
| **embedding / rerank 模型面** | 没有 | 见 §2.3 |

> **dasep 自己的 crypto / keychain / 增量扫描三块，DSH 一个都给不了。这三块是 dasep 自有资产，方向正确，不要动。**

### 3.2 会被误当成可替换的（实则更弱）

| DSH 包 | 事实 | 结论 |
|---|---|---|
| `storage/storage-sqlite` | KV 模型（key→value），`node:sqlite` + WAL，`PRAGMA user_version` 门控，**源码注释明写 no migrations** | **替代不了** `IAppDb`（`transaction` / 参数化 SQL / `exec` / `query`） |
| `credentials/credentials-local` | 明文 `.env` | **弱于** `KeychainRefreshTokenStore`，不替换 |
| `vendor/logger-console` | 仅 console | **弱于** `FileLogStore`，不替换 |
| `document/office-to-pdf` | 6 个源文件 | **不够** dasep 文档管线用 |
| `sandbox` 三后端 | 无 Windows | 不能作 dasep 的安全边界 |

### 3.3 规则层面明确禁止

- **`experimental/`** —— "publishes without stability or support promises"，**禁止引用**。
- **`vendor/*`** —— DSH 的 `vendor/AGENTS.md` 要求本地改动必须记入 `vendor/README.md` 的 "Local modifications"。引用 vendor 包等于背上这条维护债。
- **源码 import（L3）** —— DSH 不在 `pnpm-workspace.yaml` 里，且已被铁律 1 禁止。
- **`extensions/`** —— 允许模型运行时自改插件挂载。**企业管理面不应开放这个能力。**

---

## 4. dasep 两个模块：现有能力与调用权限

### 4.0 依赖现状（先看清再调）

```
dasep-common  dependencies: {}                      ← 零运行时依赖
              devDeps: cordis ^3.12.0 / @types/node ^20
dasep-storage dependencies: dasep-common workspace:* ← 仅此一项（@types/node ^22）
```

`dasep-storage` **没有 `better-sqlite3`、没有任何 native 依赖** —— `SqliteAppDb` 用的是 **Node 内置 `node:sqlite` 的 `DatabaseSync`**。
> ⚠️ `node:sqlite` 要求 **Node ≥ 22.5**（Node 22 仍 experimental）。根 `package.json` **没有 `engines`**，README 写 Node ≥ 20，DSH 要求 `^22.19.0 || >=24.0.0` —— **四处不一致**（见 §7）。

### 4.1 权限矩阵（最重要的一张表）

| 身份 | 可 import `dasep-common` | 可 import `dasep-storage` | 可 `new` 存储实现 |
|---|---|---|---|
| **业务插件**（37 个） | ✅ | ❌ **禁止** | ❌ |
| **宿主**（desktop / cli） | ✅ | ✅ | ✅ |
| **测试** | ✅ | ✅ | ✅ |

依据 `plugin.zh.md` §3.2 R3 与 `storage.types.ts` 头注释。**插件拿实现的方式是宿主注入 `ctx`，不是自己 import。**

### 4.2 `dasep-common` —— 插件可直接调（零第三方依赖）

> 「common / 契约层」不只是类型，也有运行时值（`FileLogger`、crypto 纯函数、`DasepHttpClient`、config 合并）。「零依赖」指**零第三方依赖**，不是零代码。

| 模块 | 导出 |
|---|---|
| **类型契约** | `storage.types.ts`：`IAppDb` `IFileCache` `IAppConfigStore`；`secret.types.ts`：`MEMORY_SECRET_KEYS` `IMemorySecretStore` `KeychainError` `IKeychainBackend` `IKeychainRefreshTokenStore`；`facade.types.ts`：`IDasepFacade` `ITelemetryEvent` `IGlobalOverrideConfig` `IPluginControlState`；`connectors-types.ts`：`IExternalAdapter` `ConnectorError` `FieldMapRule` `GenericAuthType/Config` `GenericConnectorItem` `IGenericConnectorManager`；`model.types.ts`：`DasepModelKind` `DasepModelProfile` `DasepModelRegistry` `createModelRegistry()` **`deriveKeyRef()`**；`dsh-host.types.ts`：`DshSettingsService` `DshCredentialService`（全成员可选）；`cordis-augment.ts`：`DSH_HOOKS` + `declare module 'cordis'` |
| **路径** | `configureRoots({dataRoot?})`（**必须最先调**）`getDataRoot()` `dirOf(kind)` `ensureAppDirectories()` `getConfigRoot()` `getDbRoot()` `getCacheRoot()` `getTempRoot()` `getLogRoot(profileId?)` |
| **常量** | `DIR_NAMES` `DirName` `APP_DATA_NAME`（`.dasep`） |
| **配置纯函数** | `IConfigService` `IPluginConfigHandle` `IConfigStore` `IPluginConfigSchema` `IConfigFieldSchema` `mergePluginConfig()` `validatePatch()` |
| **日志** | `LogLevel` `ILogEntry` `ILogConfig` `ILogSink` `ILogger` … 常量（`MAIN_LOG_FILE` `SEGMENT_LOG_FILE` `CURRENT_POINTER_FILE` `CRASH_LOG_FILE`）；纯函数 `parseLogLevel()` `normalizeLogConfig()` `resolveThreshold()` `shouldWrite()` `isBypass()` `formatLine()`；**runtime**：`FileLogger` `createLogger()` `writeCrash()` |
| **加密** | `generateDek()` `tenantModelAad()` `encryptSecret()` `decryptSecret()` `encryptSecretToBase64()` `decryptSecretFromBase64()` `inspectEnvelope()`；`ENVELOPE_VERSION` `ALG_AES_256_GCM` `NONCE_LEN`(12) `TAG_LEN`(16) `HEADER_LEN`(4) `KEY_LEN`(32) `ENVELOPE_OVERHEAD`(32) `CryptoError` |
| **HTTP** | `DasepHttpClient`（`request/get/post/health` + 静态 `setGlobal/getGlobal`）、`DasepRequestOptions` / `DasepRequestResult` |
| **工具** | `onStart(ctx, fn)` `onStop(ctx, fn)` |

要点：
- 信封 = `4B header + 12B nonce + 密文 + 16B tag`，总开销 32 字节。⚠️ `tenantModelAad(tenantId, modelId)` 是**字符串拼接**，`modelId` 含 `/` 有 AAD 碰撞风险（见 §7）。
- `IConfigService` 只有 `readGlobal()`，**刻意没有 `writeGlobal`** —— 全局配置不该由单个插件改。用户可直接编辑 `~/.dasep/config/app.json`，下次启动生效。`forPlugin(pluginId, schema)` 把 id + schema 绑死，**不存在改错别家配置的可能**。
- HTTP **网络层失败不抛异常**，统一 `{ ok, status, data?, error? }`；超时 `AbortController`，接外部 `signal`；本地单机模式 `getGlobal()` 返回 `undefined`。⚠️ **只有 `get/post`，没有 `put/patch/delete` 便捷方法**。
- 插件日志走 `ctx.dasepLogger`（宿主注入，scope 固定为 `pluginId`），**禁止自己 new 文件句柄**。

### 4.3 `dasep-storage` —— **仅宿主/CLI/测试可直接调用**

| 子模块 | 工厂（推荐入口） | 实现类 | 底层 |
|---|---|---|---|
| `db` | `createAppDb(dbFileName='dasep.db')` | `SqliteAppDb` | `node:sqlite` `DatabaseSync`（Node ≥ 22.5，WAL） |
| `cache` | `createFileCache()` | `LruFileCache` | 文件 LRU + TTL + `prune()` |
| `config` | `createConfigStore()` / `createConfigService()` | `FileConfigService` `JsonConfigStore` `JsonConfigStoreAdapter` | JSON 文件 |
| `log` | `createFileLogStore()` / `createPluginLogger()` | `FileLogStore` | 分段文件 + `current.txt` 指针 |
| `secret` | `createMemorySecretStore()` / `createKeychainRefreshTokenStore()` | `MemorySecretStore` `KeychainRefreshTokenStore` `CliKeychainBackend` | 内存 / OS 钥匙串 |

配置模块另有环境判定：`DasEnv`（`dev|prod`）`resolveDasEnv()`（读 `DASEP_ENV`；dev → `<repo>/config`，prod → `~/.dasep/config`）`resolveConfigDir()` `getRepoConfigDir()` `assertSafePluginId()`（**防路径穿越**）。

> ⚠️ `readDpapiBlobRaw()` / `__writeRawForTest()` 是**测试辅助函数却从生产模块导出**，别在业务代码里用。

### 4.4 机密三件套的处置（crypto.zh.md §6，最易写错）

| 对象 | 落点 | API |
|---|---|---|
| 租户 DEK | **仅内存，零落盘** | `getTenantDek()` `setTenantDek(dek)` `clearTenantDek()` |
| access_token | **仅内存，从不持久化** | `getAccessToken()` `setAccessToken(t)` `clearAccessToken()` |
| refresh_token | **OS 钥匙串** | `getRefreshToken()` `setRefreshToken(t)` `clearRefreshToken()`（Promise） |

**必须记住的 4 条**：
1. `IMemorySecretStore` 方法**刻意同步** —— 纯内存无 IO，`async` 只会多一层 Promise 并掩盖「写入已在返回前完成」。
2. `getTenantDek()` 返回**内部副本**；`setTenantDek()` 内部**拷贝一份**，调用方可安全 `fill(0)` 清零自己那份。
3. `setTenantDek()` **必须 32 字节**否则抛错；`setAccessToken('')` **空串视为清除**。
4. 登出**必须调 `clearAll()`**，否则换账号登录时上一位用户的 DEK 和 token 留在内存里。

**钥匙串后端**（`CliKeychainBackend`）：macOS `/usr/bin/security`、Linux `secret-tool`、Windows PowerShell + DPAPI。密钥**不进 argv**、不继承终端 stdio；Windows DPAPI 密文内绑定 service/account 并读回核对；不可用 → 抛 `KeychainError('KEYCHAIN_UNAVAILABLE')`，**绝不静默降级为文件**。错误码：`KEYCHAIN_UNAVAILABLE` `KEYCHAIN_READ_FAILED` `KEYCHAIN_WRITE_FAILED` `KEYCHAIN_DELETE_FAILED`。
⚠️ Windows 用 DPAPI `CurrentUser`，**绑定本机本账号**，换机/换账号需重新登录，它**不是** Credential Manager 本体。

### 4.5 cordis `ctx` 注入面与事件表

| `ctx.*` | 类型 | 何时存在 |
|---|---|---|
| `ctx.dasepLogger` | `ILogger` | 宿主注入；单测/库模式为 `undefined` |
| `ctx.dasepHttp` | `DasepHttpClient` | 仅 `dasep-remote-client` 挂载且连通后 |
| `ctx.dasepModels` | `DasepModelRegistry` | 模型登记表 |
| `ctx.settings` | `DshSettingsService` | 挂进 DSH Context 后 |
| `ctx.credentials` | `DshCredentialService` | 同上 |

**全部可选**（除 `dasepLogger` 外）—— 本地单机模式下这些服务根本不存在，**调用方必须先判空**。
`get(name)` 返回的是**包装代理**，与原对象**不严格相等**（测试要按值比）；未声明 `inject` 就访问 `ctx.xxx` 会告警 `property X is not registered`。

**事件**：
- dasep 自有钩子（枚举 `DSH_HOOKS`）：`before_prompt` `after_prompt` `before_invoke_skill` `after_invoke_skill` `before_invoke_connector` `after_invoke_connector` `on_error`
- 透传：`"dsh"`（原始报文，由 hook-router 扇出为上面 7 个）
- DSH 原生（hook-router 翻译）：`agent/pre-step` `turn/end` `tools/pre-execute` `tools/result` `agent/error` `agent/request-error` `approval/asked` `start` `stop`
- SaaS：`"dasep/saas-online"` —— `dasep-remote-client` 连通后发射，**用于消除插件加载顺序要求**（`dasep-manager` 可补跑云端逻辑）

> `waterfall` 类事件（`agent/pre-step`、`tools/pre-execute`、`agent/request-error`）的 `next()` **必须调用**才能委托；不调会短路整条链 —— DSH 硬规则，dasep 的 hook-router 同样要守。

### 4.5b 两个瀑布接缝的职责边界（dasep 插件分工）

DSH 原生瀑布（`next()` 语义：不调 `next()` 即短路整条链）是 dasep 的两类拦截点。**按瀑布收口、各由一个插件装配**，避免多插件各自挂瀑布造成顺序竞争：

| 瀑布接缝 | 时机 | 装配插件（唯一） | 职责 | 短路语义（不调 `next()`） |
|---|---|---|---|---|
| `agent/pre-step` | 每个模型 step **进入模型之前** | `dasep-input-gate` | 命令拦截 + prompt 注入改写 `messages` | 命中 `action` 命令 → 执行后短路，把配置的返回文本走**统一通道**（用户看到同模型回复）；命中 `intercept` → 改写 `{ ...decision, messages }` 插入命令参数后放行；未命中 → 注入改写后 `next()` |
| `tools/pre-execute` | 每次**工具调用之前** | `dasep-skill-guard` | skill / 连接器权限 fail-closed | 未授权 / 清单未就绪 → 短路拒绝该次工具调用（模型收到拒绝结果）；有权 → `next()` |

分工边界：

- **`agent/pre-step` 归 input-gate**：只管"输入 → 模型"这一段的命令分发与注入改写，**不做权限判定**（权限不在此评估）。
- **`tools/pre-execute` 归 skill-guard**：只管"工具调用"的权限 fail-closed，**不做命令解析、不做注入**。
- 两瀑布互不干扰：命令拦截短路后不再进模型，但工具仍可能被后续调用、仍走权限；权限拒绝不阻止命令 / 注入面的执行。

> 注：skill-guard 接缝**已迁移**到 DSH 原生 `tools/pre-execute` 瀑布（2026-10，见 skill-guard README「落地状态」），监听器签名与 `next()`/`deny` 骨架就位；授权判定逻辑尚未实现（当前临时放行），补齐后即为 fail-closed。

---

## 5. 复用判定（逐项）

### 5.1 `dasep-common`

| 模块 | DSH 对应 | 判定 | 动作 |
|---|---|---|---|
| `types/cordis-augment.ts` | cordis 类型增强 | **修** | 保留（唯一声明 `dasepHttp`/`dasepModels`/`settings`/`credentials` 的地方）。⚠️ 当前 `declare module "cordis"`(3.18)，DSH 是 `@deepseek-ai/cordis`(4.0.4) —— **两套类型身份，增强不生效**。P0 |
| `types/model.types.ts` | `LlmConfigurableProvider`（仅 LLM） | **自研** | 内核无 embedding/rerank 类型，`DasepModelRegistry` 是必补的一层 |
| `types/dsh-host.types.ts` | settings / credentials 真实类型 | **保留** | 最小结构声明，避免插件依赖 DSH 类型包。**这是官方姿势，继续复制** |
| `connectors-types` / `facade.types` / `secret.types` / `storage.types` | 无 | **自研** | DSH 无对应契约 |
| `constants/*` `paths/*` | `util/home-paths`（只有 root + `cache`） | **自研 + 借** | 保留 `~/.dasep` 五目录（DSH 只有 cache，且 `.dsh` ≠ `.dasep`，**别合并**）；借 `canonicalizeWatchPath()` 的 Windows realpath/短名修正 |
| `crypto/aead` + `envelope` | `util/crypto`（只有 UUID/base64） | **自研** | **DSH 完全没有**，云端下发模型 key 的本地加密全靠它 |
| `log/*` | cordis `ctx.logger`；`vendor/logger-console` 仅 console | **双轨** | 插件内统一用 `ctx.dasepLogger`；`FileLogStore` 保留（**比 DSH 强**） |
| `config/config-merge` + `config.types` | `ctx.settings`（`mutate` + revision）、`storageDomain`（zod + `domain/changed`） | **双轨 + 抄** | 面向 DSH 的配置走 `ctx.settings`；本机私有配置（app.json + 插件稀疏覆盖）走自己的 store。**抄 `redactSecrets()` 与 `expectedRevision`** |
| `http/dasep-client.ts` | `util/timeout.deadline()`、`util/http-proxy`；`ctx.web`（不适合，面向模型抓取有截断） | **自研 + 借零件** | 保留整体；超时可换 `deadline()`（多「超时原因归类」）；**加 `installProxyFromEnvironment()`**（企业内网刚需，现在是缺口） |
| `utils/lifecycle.ts` | cordis `ready` / `dispose` | **保留（防呆）** | 实测（**3.18 上**）：`on()` 返回 disposer，晚挂载插件也能收到 `ready`。⚠️ **4.0.4 上需重测** |

### 5.2 `dasep-storage`

| 模块 | DSH 对应 | 判定 | 动作 |
|---|---|---|---|
| `db/sqlite-app-db.ts` | `storage-sqlite`（同为 `node:sqlite` + WAL） | **自研 + 借门控** | DSH 只有 KV，无 `exec/query/transaction`，明写 no migrations。**借 `PRAGMA user_version` 版本门控**（我们 `migrate()` 现在只建 `_meta` 占位） |
| `cache/lru-file-cache.ts` | **无** | **自研** | DSH 无 LRU/TTL 文件缓存 |
| `config/json-config-store` + `file-config-service` | `storage-json` + `util/atomic-write` | **换底层** | 语义层保留（app.json 只读 + 插件稀疏覆盖是 DSH 没有的产品规则）；**把 `writeFileSync`（`file-config-service.ts:146`、`json-config-store.ts:67`）换成 `writeFileAtomic`**（tmp + rename + `withFileLock`）—— **这是目前唯一实质缺陷**：写一半崩了配置就废 |
| `log/file-log-store.ts` | `output-retention`（是工具输出截断，不是轮转） | **自研 + 换底层** | 保留轮转；同样改原子写 |
| `secret/memory-secret-store.ts` | 无（进程内密钥槽） | **自研** | "DEK 零落盘"是硬需求 |
| `secret/keychain-cli-backend.ts` | `credentials-local`（明文 `.env`） | **自研（优势项）** | 严格强于 DSH。**不许降级为明文**（crypto.zh.md §6） |
| `secret/keychain-refresh-token-store.ts` | 无 | **自研** | — |

### 5.3 速查决策表

| 我要做什么 | 用 dasep 自己的 | 还是 DSH |
|---|---|---|
| 知识库本地扫描、定时 diff | `ctx.interval()` 形态 + 自写 `mtime+size→contentHash` | 抄 `fs/fs` 的抽象与错误码；**它没有扫描器** |
| 文档解析 | `dasep-doc-pipeline`（待建） | `office-to-pdf` 不够用 |
| 会话持久化 | `dasep-session`（待建） | 抄「投影 + 有界分页 + JSONL torn-tail」范式 |
| 后台长任务 | `dasep-workflow` | `jobs` 的 `read`/`readAt` 分离值得抄；**但它是进程内** |
| 定时触发 | — | `ctx.interval()` 够用；`schedule` 的 `every_seconds ≥ 60s` 下限值得抄 |
| LLM 凭证 | `DasepModelProfile` + `deriveKeyRef()` → `ctx.credentials` | `llm-pi-ai` 是落点，别自己装 adapter |
| embedding / rerank | `DasepModelRegistry`（**DSH 没有，必须自持**） | 无 |
| 加密 / 钥匙串 | crypto + `CliKeychainBackend`（**DSH 完全没有**） | 禁 |
| 关系型数据 | `IAppDb` / `SqliteAppDb` | 禁（`storage-sqlite` 是 KV） |
| 文件日志 | `FileLogStore` | 禁（只有 console） |
| 配置 schema | `IPluginConfigSchema` | 抄 `redactSecrets()` 与 `projectForm()` |
| MCP 工具 | `dasep-mcp-*` | 先读 `mcp-client` **命名规则**并保持一致 |
| 沙箱 | — | 无 Windows 实现，**不能作安全边界** |
| cordis 类型生成 | 手写 `cordis-augment.ts` | 读 `typert/generator` 的 `projectCordisCatalog()` 作参考实现 |

### 5.4 那些「STRUCTURE.md 规划要做、其实 DSH 已有」的插件（能砍的工作量）

| 规划插件 | DSH 已有 | 我们真正要做的 |
|---|---|---|
| `dasep-approval`（审核中心） | `ctx.approval` waterfall + fail-closed + `permissionPresets` + `authorization` | 只做**桌面端 answerer**（弹窗收批）+ 外部 OA 桥接 |
| `dasep-token-meter` / `dasep-telemetry` | `ctx.tokenMeter`（计量已内置）+ `session-telemetry` + OTel 导出 | 只做**聚合查询接口 + 上报开关**，别重写计量 |

> **5.4 落地修正（2026-10-08，telemetry 5 点优化后）**：`ctx.tokenMeter` 的跨会话计量仍直接复用；
> 但**turn 级聚合与成本估算不再复用 DSH 运行时**——`llm/token-meter` 的 `route-pricing.ts` 是 **token 估值
> （图片/文件折算 token）不是金钱计价**，且其运行时要 import `@deepseek-ai/dsh-llm`（违反铁律 L3 禁 import DSH 源码）。
> 因此：turn 级 token 由 `dasep-telemetry` 从 ledger 事件自行解析 **camelCase `TokenUsage`**（修复了原按
> snake_case 解析取不到 token 的 bug）；成本用**自持 `price_table`**（model → 每 1M token USD）估算 costCents，
> 不算钱、不做计费。会话头尾的 `createSession`/`selectModel` 环节 DSH 无事件，只能由壳层打点（架构边界，记录在案）。
| `dasep-workflow`（DAG 编排） | `ctx.workflowEngine`（跑 JS 编排脚本） | 只做 **YAML/表单 → JS 脚本**的编译层与断点续跑 |
| 定时向量化 / 定时同步 | `ctx.interval()` + `ctx.jobs` | 接这两个，**别自己写定时器** |
| `dasep-skill-guard`（工具白名单） | `ctx.tools.restrict()` + `guard()` | 只做「声明 → filter」编译层 |
| 人工提问 / 中断 | `ctx.userQuestions` + `ctx.approval` | 直接接 |
| Skill 注册与加载 | `ctx.skills.registerProvider()` / `register()` | 只做**审核态与授权过滤** |
| MCP 双向桥 | `dsh-mcp-client`（入站已内置） | 只做出站（把 action 导出为 MCP Server） |
| 会话检索 / 审计查询 | `ctx.sessionQuery`（SQLite FTS5） | 直接用，**别自建索引表** |
| Webhook 入站 | `dsh-webhook`（+ GitHub 签名） | 直接用 |
| 本地文件读写 | `ctx.fs`（含沙箱围栏） | 直接用 |
| 插件配置热更新 | `dsh-config-editor` + `dsh-hmr` | 直接用 |

---

## 6. 接入路线与落地优先级

### 6.1 路线成本

- **L1（推荐，零成本）**：插件被 DSH 加载后直接 `ctx.get('settings')` 等。前提是 `dasep.patch.yml` 修好 + cordis 身份问题解决。
- **需显式装配**：`webServer`、`productTelemetry`、`sdk/*`、`hooks/*`、`schedule`、`webhook`、`storage*` —— 在 `dasep.patch.yml` 加 `- insert:` 行。
- **import DSH 纯函数库（当前不可行）**：`dsh-timeout` / `dsh-atomic-write` / `dsh-home-paths` / `dsh-http-proxy` / `dsh-deque`。
  1. `E:/Project/dasep/node_modules/` 下没有 `@deepseek-ai/`；
  2. DSH 是纯 TS、无 `lib/`（未构建）；
  3. DSH 开发态靠 `tsx` 跑 TS —— **若以 tsx 启动，理论上能解析 TS 包；打包成单文件后就 import 不到。未实测，别押宝。**
- **借源码（零依赖小工具的最优解）**：`atomic-write` / `timeout` / `deque` / `output-retention` / `home-paths` 都是零依赖纯函数，**复制进 `dasep-common/src/utils/`** 比引入整包划算。许可 MIT，**需保留版权头**。

### 6.1b 已完成（2026-09，前三步）

| 步 | 动作 | 落地 | 防线 |
|---|---|---|---|
| 1 | 消除 cordis 3/4 类型错位 | 37 插件改用 `DasepContext`；删 `cordis-augment.ts`；38 个 `package.json` 移除 cordis；`@types/node` 统一 `^22` | `tests/arch-cordis.test.ts`（5 条，已实测能拦住违规） |
| 2 | 定时器经 ctx 复用 | `everyInterval` / `onceAfter` / `throttled`：**有 `ctx.timer` 服务就用它**（`ctx.effect` 自动清理），本地单机退回自带清理，两条路径都不泄漏 | `tests/timer.test.ts`（28 条） |
| 3 | `cordis.yml` 防漂移 | 遍历 37 个 yml 与各插件 `XConfig` interface 比对 key 集合与 type 同族 | `tests/cordis-yml-sync.test.ts`（186 条，四类漂移均实测可拦） |

**第 2 步带出的两个非显然结论**：

- **后台任务异常必须上抛宿主，但绝不能拖垮进程。** 定时器回调脱离宿主调用栈，宿主包住 `apply()` 的 `try/catch` 抓不到；放任异常逃逸则成为 uncaughtException → Node 终止整个进程。约定：捕获 → 经 `ctx.reportError({kind, delayMs, cause})` 交宿主处置（计数/熔断/落审计/决定退出），同时 `logger.error` 留取证痕迹。**判定严重性是宿主的职责，不是定时器的。**
  > 实现时测试抓到真实缺陷：任务同步抛错会从 `setInterval` 回调逃逸。已修。
- **能力挂对象、不平铺。** 见 §0.1 第 2 条。

**第 3 步带出的结论**：

- **不需要项目级 `cordis.yml`。** 37 个插件各自持有 `dasep-plugins/{layer}/{pluginId}/cordis.yml`，已是 DSH 原生机制；再加一份项目级的只会制造第二个真源。`dasep.patch.yml` 是**装配清单**（挂哪 37 个、什么顺序），`config/app.json` 是**本机横切**，四者职责不同、不可合并。
- **不引入 schemastery。** dasep 已有零依赖且有测试的配置层（`IConfigFieldSchema` / `mergePluginConfig` / `validatePatch`）。schemastery 的用途是「用 schema 校验值」，而此处要校验的是 **schema 本身与代码是否一致**，用不上它；引入只会给 `dasep-common` 加运行时依赖并重复已测逻辑。YAML 解析用 `js-yaml`（仅 devDependency，正是 DSH loader 自身所用）。
  > 防漂移测试第一次运行就抓到**真实损坏文件**：`dasep-approval/cordis.yml` 第 6 行值内半角双引号提前闭合，整个文件 YAML 不可解析 —— 因长期无代码读取 `cordis.yml` 而一直未暴露。已修（改用「」）。
- **运行时接线刻意延后**：`cordis.yml` 仍无代码读取，默认值尚未真正生效。这是**预期状态** —— 插件代码尚未开始写、宿主 bootstrap 尚不存在，此刻造一个没人调用的加载器是负债。等插件代码与宿主成型后再接，届时 `IConfigService.readPlugin(id, schema)` 的 schema 应来自 yml 解析结果。

### 6.2 优先级

| 优先级 | 动作 | 收益 |
|---|---|---|
| ✅ **已完成** | 解决 cordis 双身份（3.18 vs 4.0.4） | 已用 `DasepContext` 结构化声明消除，见 §6.1b |
| **P0** | 修 `dasep.patch.yml`：`name` 全改 `@dasep-plugins/<id>`，修 `- insert:` 缩进与 `dasep-local-backend` 错误路径 | 插件才可能被装载，后面一切的前提 |
| **P1** | config / log 落盘改原子写 | 消除「写一半崩了配置报废」的风险 |
| **P1** | `IConfigFieldSchema` 加 `secret: boolean`，抄 `redactSecrets()`；`writePluginOverride` 加乐观并发 | 密钥回显安全 + 多窗口写冲突 |
| **P1** | `DasepHttpClient` 接企业代理 | 内网部署刚需 |
| **P1** | **在 cordis 4.0.4 上重测** `ready`/`dispose`、`ctx.get()` 代理行为 | 现有结论都在 3.18 上测的，可能不成立 |
| **P2** | `SqliteAppDb.migrate()` 加 `PRAGMA user_version` 门控 | 防表结构漂移 |
| **P2** | 连接器 action 走 `ctx.tools.register()` | 模型才调得到（`STRUCTURE.md` P0 #8 正解） |
| **P3** | 集成测试接 `llm-mock-server` / `llm-replay` / `agent-loop-testkit` | 免密钥跑真实链路 |
| — | **不要做**：把 `ctx.credentials` 整体换成我们的 vault | 写 `CredentialProvider` 子类成本高，且会引入「同一份 key 两处存」的分裂 |

---

## 7. 待确认项（别当事实引用）

**来自能力盘点**：
1. `schedule` 是否在 `bundle/base` 默认装载 —— 两来源结论冲突，需实测。
2. `@deepseek-ai/cordis-plugin-loader` 的 `ModuleLoader` 源码不在本树，Windows 插件加载失败**精确根因未确认**。
3. `entryListSchema` / `PatchOptions`（来自 `@deepseek-ai/cordis-plugin-include`）未 vendor 进本树，schema 结论由实际用法反推。
4. tsx 启动态下插件 import DSH TS 源码包是否可行 —— **未实测**。
5. `terminal` / `webhook` / `goal` / `attachment` / `ssh` 的服务名未逐一 grep 确认。
6. **cordis 4.0.4 上的行为未验证**：`ready`/`dispose` 是否仍如此、晚挂载能否收到 `ready`、`ctx.get()` 是否仍返回包装代理。

**来自两模块自审**：
7. **Node 版本四处不一致（高）** —— `node:sqlite` 需 Node ≥ 22.5（22 上仍 experimental）；README 写 ≥ 20；根 `package.json` **无 `engines`**；DSH 要 `^22.19.0 || >=24.0.0`。建议：根 `package.json` 加 `engines`，README 改 `>=22.5`。
8. **`@types/node` 版本不一致（中）** —— common 是 `^20`，storage 是 `^22`。目前没爆是因为 common 不碰 `node:sqlite`，迟早出事。建议统一 `^22`。
9. **配置 schema 缺密钥标记与并发控制（中）** —— 见 P1。
10. **`tenantModelAad()` 字符串拼接（中）** —— `modelId` 含 `/` 有 AAD 碰撞风险。**修它会改变已有密文的 AAD，需先确认是否已有生产数据。**
11. **测试辅助函数从生产模块导出（低）** —— `__writeRawForTest()` / `readDpapiBlobRaw()`。建议移到 `tests/` 或加 internal 标记。
12. **`DasepHttpClient` 缺 `put/patch/delete`（低）** —— `method` 已支持，只是没封装便捷方法。

---

## 8. 怎么自己验证这份清单

```powershell
# DSH 分组表（权威）
Get-Content vendor/deepseek-harness/packages/README.md
# 某组有哪些包 + 各自 ctx key
Get-Content vendor/deepseek-harness/packages/<组>/README.md
# 某包的服务名 / 事件 / 配置
rg -n "super\(ctx|ctx\.provide|ctx\.on\(|ctx\.emit\(|export const (inject|name|Config|apply)" vendor/deepseek-harness/packages/<组>/<包>/src
# dasep 现有导出面
rg -n "^export " dasep-common/src dasep-storage/src
# DSH 里到底有没有某能力（负向证明）
rg -n "createCipheriv|keytar|safeStorage|pbkdf2" vendor/deepseek-harness/packages
# cordis 版本（注意 vendor fork）
cat vendor/deepseek-harness/vendor/cordis/package.json | rg version
```

重新统计包数（`Get-ChildItem -Recurse` 走 `vendor/` 会因 junction 循环报错，用 `rg` 更稳）：
```powershell
rg --files -g "package.json" vendor/deepseek-harness/packages | Measure-Object
```

### 确定性边界

- **已核验（有源码行号或原样代码）**：`vendor/timer` 的废弃关系；`fs/fs` 抽象成员与 3 个事件、错误码、`fs-local` 配置与 chokidar 参数；`jobs` 的 id 格式与操作集；`schedule` 的 6 选择器与限制；`settings` 导出清单；`typert` 四包导出；`tools` 的 `register/restrict/guard` 行号；`llm` 无 embedding/rerank；`skills` 无 `allow_tools`；子 agent 限制继承（`child-agent.ts:200-219`）；**at-rest 加密缺席**；**无增量扫描器**；dasep 两个包的**全部导出符号**；`node:sqlite` 依赖事实；DSH `engines`；`vendor/cordis` 版本 4.0.4。
- **实测统计**：54 组 / 312 包（`client/` 61、`session/` 20、`typert/` 4）。
- **来自组 README 的定位**：§1.2 表格的 Role/相关度判断基于组定位与接缝模式。
- **未逐包核验**：`core/` `context/` `host/` `util/` `boot/` `client/` `session-query/` 等大组每个包的服务名与事件名。**落地前按 §8 命令逐个确认。**
