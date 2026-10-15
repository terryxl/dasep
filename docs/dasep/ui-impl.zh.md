# DASEP 桌面 UI 重写可行性评估 —— 只做 DSH 原生首页（聊天窗口）

> 范围：仅评估截图中可见的功能（左侧会话栏、消息流、输入框、底部状态栏、对话/轨迹标签）。
> 搜索、设置页、插件管理页等**不在本评估范围**（截图左侧「插件」入口只保留接口映射）。
> **硬约束：DSH 源码（`vendor/deepseek-harness`）一行不动。**

> **端口变更（2026-10-10）**：本机 DSH webserver 端口由 `19387` 改为 **`18818`**（dev-all 首选；
> 被占用时自动顺延探测空闲端口，见 `scripts/dev-all.js` 的 `DSH_PORT_PREFERRED` / `resolveDshPort`）。
> 下文凡把 `19387` 当作「本机 DSH 端口」者，现按 `18818` 理解；标注为**上游 / 官方实现**者
> （官方 Desktop profile 默认端口、Electron 壳转发目标等）仍是上游的 `19387`，与我们无关。
> 顺带一提：改用 `18818` 也正好避开了与官方 Desktop profile 默认端口（19387）撞车的可能。

---

## 1. 结论（TL;DR）

**可行，且有明确的落地路径。** 推荐路线：

> **完全自写 React UI（Tauri webview 内），不改 DSH 源码，前端直连 DSH 官方前端通道——`POST /api`（RPC）+ `/api/remote.mux`（WebSocket 流）**。DSH 后端以 sidecar 子进程照常运行，官方前端（`dsh-web-frontend` dist）不再使用。
>
> **前端托管形态（2026-10-02 复核后修正）**：必须**同源**。DSH 的 `/api` 不发任何 CORS 头，且会话 cookie 是 `HttpOnly + SameSite=Strict`，任何跨源/跨站的页面（含 `tauri://localhost`）都拿不到也带不上它。因此页面应由 **DSH webserver 自己托管我们的 dist**（只改 `frontend-static` 的 `distIndex` 配置，§6.2 方案 A），或用 Rust 侧全反代（§6.2 方案 C，Electron 官方桌面就是这么做的）。

这个通道**就是截图那个官方 UI 自己在用的通道**（`packages/client/connection` → `api/gateway`），截图里的每一个功能点都有对应的 RPC 方法与之匹配（见 §5 映射表），不存在"协议覆盖不了"的硬缺口。

备选路线 B（`--patch` 裁剪官方前端模块）技术上可行但收益低：仍要跑完整 DSH 前端装配体系，"裁剪"省不掉它最大的复杂度（cordis DI + 模块装配），且换来的 UI 仍是 DSH 的皮肤，违背"重写"的初衷。

---

## 2. 背景与现状

| 侧 | 现状 |
|---|---|
| `dasep-desktop/src` | **空壳**（`App.tsx` 0 行），仅 `design/` 下有 4 份静态设计稿（home / home-v2 / admin / market / settings） |
| `dasep-desktop/src-tauri` | Tauri v2 骨架已建；README 定调「Rust 只做窗口/托盘/DSH 子进程生命周期管控，业务留在 DSH」 |
| `vendor/deepseek-harness` | DSH 上游：`apps/web`（官方前端产物）、`apps/desktop-host`（桌面宿主进程）、`packages/client/*`（52 个 ui-* 前端模块）、`packages/api/*`（RPC controller）、`packages/host/webserver`（本地 HTTP 服务） |
| 官方桌面版实现 | Electron 壳 + `apps/desktop-host` 启动 `profile: 'desktop'` 的 DSH 后端 + webserver（端口 **19387**，`apps/desktop-host/src/index.ts:30`），BrowserWindow 加载 webserver 托管的官方前端 |

---

## 3. 三条路线评估

### 路线 A：在我们的 Vite 应用里直接 import DSH 的 React 组件 —— ❌ 不可行

- `packages/client/ui-*` 不是可独立安装的组件库，是 **cordis 插件**：组件必须活在 cordis ctx 内，由 `packages/client/web/src/boot-client.ts:36-57` 的 `bootClient` 按 `window.__DSH_BOOT__` 注入清单逐个装配。
- 模块清单是**运行时扫描**出来的：`packages/client/modules/src/index.ts:823-858` 扫描声明了 `dsh.client` 字段的包（package.json 契约见 `packages/client/modules/src/client/manifest.ts:161`），共 **52 个 ui-* 包**参与。
- 状态层 `packages/client/store`（`contract.ts:56-103`，immer + useSyncExternalStore）与 connection、locale、api-controller 层层互锁。脱离装配链 import 单个组件 = 把整套前端运行时搬进我们工程，且注入点 `__DSH_BOOT__` 仍需 DSH 侧生成——等于没绕开。

### 路线 B：保留 apps/web 装配机制，用 `--patch` 覆盖层只挂聊天模块 —— ⭕ 可行，不推荐

- 插件行清单来自 `packages/bundle/base/cordis.patch.yml` + `packages/bundle/web-app/cordis.patch.yml`，运行时可用 `--patch` 覆盖层裁剪（不改源码，只改启动参数）。
- 聊天首页的最小模块集（`packages/client/ui-chat/package.json` 的 `dsh.client.inject` 声明）：`ui-chat` + `ui-conversation` / `ui-input-trigger` / `ui-layout` / `ui-renderer` / `ui-session` / `ui-settings` / `ui-sidebar-right` / `ui-workspace` + `api-session-controller` / `api-workspace-controller` / `client-locale`。
- **不推荐的原因**：每个保留模块仍拖入整张 cordis DI 图；省下的只是几个用不到的面板，付出的仍是「理解并维护 DSH 前端装配体系」的全部成本。裁剪是伪收益。

### 路线 C：完全自写 UI + SDK stdio 协议 —— ⚠️ 受限，不推荐

- `packages/sdk/protocol`（`types.ts:106-119`）只有 3 个方法：`initialize` / `session/prompt` / `shutdown` + 通知 `session.event` / `session.status` / `subagent.*`，传输是 **stdio 换行 JSON-RPC**，不是 HTTP/WS。
- 逐项核对截图功能：发消息 ✅、流式收 token ✅；**会话列表 ❌、创建会话 ❌（隐式）、停止 ❌、模型列表 ❌、附件上传 ❌**。缺口太大，需自写桥接进程补齐，得不偿失。

### 路线 C'（推荐）：完全自写 UI + 官方前端通道 —— ✅ 推荐 - 我们的实现方案

官方前端自己走的是另一套、也是完整的一套：

- **unary RPC**：HTTP `POST /api`（`packages/client/connection/src/client/rpc.ts:35`）
- **流式**：WebSocket 多路复用 `REMOTE_STREAM_MUX_PATH = '/api/remote.mux'`（`packages/api/gateway/src/stream-protocol.ts:7`、`gateway/src/index.ts:239-262`），由 `typertGateway` 分发到各 controller 的 `@Remote` 方法
- 服务端方法面 = `packages/api/*-controller` 的全部 `@Remote` 方法，**恰好覆盖截图所有功能**（§5）

选它的理由：① 协议完整度 100%（官方 UI 同款）；② DSH 侧零改动（webserver + gateway 本来就在跑）；③ 我们的前端是普通 React 应用，不背 DSH 任何前端运行时。

---

## 4. 架构与数据流（推荐路线）

```
┌─────────────────────────── dasep-desktop ───────────────────────────┐
│                                                                      │
│  src/ （React 19 + Vite，自写聊天首页）  ← 唯一的自写部分              │
│    │  同源直连（页面本身就由 19387 提供，见 §6.2 方案 A）              │
│    │  fetch POST /api                              ← unary RPC      │
│    │  new WebSocket ws://…/api/remote.mux          ← 流式            │
│    ▼                                                                 │
│  src-tauri/ （Rust 壳：窗口 / 托盘 / 子进程生命周期）                  │
│    ├─ sidecar 启动「dasep 宿主进程」（我们照 desktop-host 新写，§6.1） │
│    ├─ 收到 {type:'ready', url} —— url 带一次性 launch token          │
│    └─ webview 首次导航到该 url → 303 + Set-Cookie → 落地我们的首页     │
└──────────────────────────────────────────────────────────────────────┘
                    │ spawn
                    ▼
        vendor/deepseek-harness 运行时（不改动）
          ├─ cordis 内核 + 各 controller（session / workspace / commands …）
          ├─ packages/host/webserver —— 127.0.0.1:19387，HTTP + WS
          └─ frontend-static：distIndex 指向我们的 dist（纯配置）
```

---

## 5. 截图功能 → DSH 接口映射（核心交付）

所有 RPC 均走 `POST /api`，流均走 `/api/remote.mux`。行号为 `vendor/deepseek-harness` 内路径。

| 截图元素 | 前端职责（我们写） | DSH 接口（直接调用） | 证据 |
|---|---|---|---|
| 「新会话」按钮 | 一个按钮 | RPC `session.create`（session-controller） | `packages/api/session-controller/src/index.ts:272` `@Remote('create')` |
| 会话列表（含未分组） | 列表 + 分组渲染 | RPC `session.list`（条目含 `workspaceId`，用它分组） | `session-controller/src/index.ts:251`；`types.ts:286` |
| 会话标题「把桌面文件…已完成」 | 标题展示 | `session.list` 条目自带标题；改名 `session.rename` | 同上 |
| 工作区「dsh / workspace」分组 | 分组头、折叠 | RPC `workspaces.feed`（流）+ `workspaces.create/rename/delete/archiveSession` 等管理方法 | `packages/api/workspace-controller/src/index.ts:85-164`（create:85、rename:114、delete:124、archiveSession:154） |
| 「标准模式」徽标 | 徽标展示 | agent preset：`agentPresets.read/select`（`standard` 为默认预设） | `packages/client/ui-agent-preset/src/client/seat-store.ts:230` |
| 「对话 / 轨迹」标签 | 两个视图切换 | **同一个流** `session.follow` 的两个投影 target：`chat`（ui-chat）与 `trajectory`（ui-trajectory） | `ui-chat/src/client/apply.ts:101`；`ui-trajectory/src/client/index.ts:53` |
| 消息流（用户气泡/助手流式回复） | 渲染 | `session.follow`（stream）里的 `assistant-stream` / `user` / `tool-result` 帧 | `session-controller/src/index.ts:479-482`；`types.ts:563` |
| 状态行「用时 2 分 18 秒 / 已停止 / 已完成分析」 | 状态条 | 同一 follow 流的 turn 生命周期事件 | `ui-chat` turn-tail 渲染 |
| 「已停止」= 中断 | 停止按钮（如有） | RPC `session.cancel` | `session-controller/src/index.ts:456` `@Remote('cancel')` |
| 每条消息的时间戳 + 复制 | 纯前端 | —（消息帧自带时间戳） | — |
| 输入框 `/` 斜杠命令 | 命令菜单 | RPC `commands.list`（返回 `CommandDescriptor[]`）+ `commands.execute` | `packages/interaction/commands/src/index.ts:314,360`；前端用法 `ui-commands/src/client/service.ts:108,406` |
| `+` 附件 | 附件选择 | `session.attachment`（附件经 session 通道上传） | `ui-attachment/src/client/index.ts:16` |
| 「仅可查看」权限选择器 | 下拉选择 | 读：RPC `permissionPresets.catalog`；切换：执行 `/permission` 命令（`read-only` = 仅可查看） | `packages/interaction/permission-presets/src/index.ts:292`；`ui-permission-presets/lib/client.js:120,164` |
| 模型选择器「ollama/qwen3:14b」 | 下拉选择 | RPC `session.modelCatalog` / `selectModel` | `session-controller/src/catalog.ts`、`index.ts:425,436` 附近 |
| 发送 | 输入提交 | RPC `session.prompt` | `session-controller/src/index.ts:425` `@Remote('prompt')` |
| 状态栏「12 轮 20 步 · 8.3 tok/s」 | 文本渲染 | 投影 `sessionStats`（轮/步/tok 速率） | `ui-chat/.../StatsPills.tsx:108,242,326` |
| 状态栏「35.4K tok · 库存命中 0%」 | 文本渲染 | 投影 `tokenUsage`；「库存命中」= `cacheReadTokens / (uncached+cacheRead+cacheWrite)`（缓存命中率） | 同上 |
| 状态栏「1%」 | 文本渲染 | 投影 `contextPressure`（上下文窗口占用） | `ui-conversation/.../ContextMeter.tsx:57,91` |
| 左侧「插件」入口 | 入口位保留 | RPC `pluginManager` / `pluginInventory`（页面本身超范围，只留接口位） | `ui-plugin-manager/src/client/index.ts:64-89` |
| 底部「设置」 | 超范围 | `ui-settings*` 家族（本次不实现） | — |

**关键认知**：「对话」「轨迹」「底部统计」不是三份数据，是 `session.follow` 一个流 + 三个**投影**（`session.projections`：`sessionStats` / `tokenUsage` / `contextPressure`）。UI 只挑自己要的投影渲染。

**关键认知（模型选择器）**：DSH **没有"积累的模型库"**，`session.modelCatalog` 是 LLM 注册表的**实时投影**（`catalog.ts:20-72`：`ctx.llm.listProviders()` × `listModels()`，某 provider 拉模型失败进 `failures` 数组，不拖垮目录）。出厂三条 provider 线（`packages/bundle/base/cordis.patch.yml:121-133,521-528`）：① `llm-pi-ai` **默认休眠零路由**，settings 的 `llm-pi-ai:` 段配了 provider 才出现（web 的 Models 页就是干这个的）——截图的 `ollama/qwen3:14b` 即用户自配的 OpenAI 兼容路由（DSH 源码 0 处 ollama，名字是配置里的 displayName）；模型清单来源：pi-ai 内置 catalog 认识的 provider 直接查表零网络，**不认识的（网关/自建如 ollama）现场 `GET {baseURL}/models` 拉**（`llm-pi-ai/src/discovery.ts` 头注）。⚠️ **但「目录里有这个 provider」≠「它有模型清单」** —— 2026-10-10 实测：`llm/listConfigurableProviders` 的 42 条里有只报元数据、零模型的（如 `zhipu`），这类路由**必须**带 `baseURL` 才测得动，见 §20.2。② `llm-deepseek`（api-key，`llm-deepseek:` 段 + 凭证库）。③ `llm-deepseek-account`（账号登录）。默认模型 = `agentDefaultModel.currentSelection()`；`session.selectModel` 立即改当前会话并**后台把该选择持久化为新全局默认**（`commands.ts:151-176`）——"默认跟手走"，但模型列表本身不积累。对 dasep：云端 LLM key 落 DSH 内部存储 = 等同手工加 provider，选择器自动出分组；embedding/rerank 在 `ctx.dasepModels`，DSH 无此面，选择器看不到，正常。

---

## 6. 实现要点与风险（按优先级）

### 6.0 先看清官方桌面壳是怎么做的（我们的照抄对象）

这一节是 1、2 两个问题的共同答案来源。官方桌面 **不是**「webview 打开 webserver 的 URL」，而是「自定义 scheme + 反代 + cookie 由壳持有」：

| 环节 | 官方实现 | 证据 |
|---|---|---|
| 页面来源 | 自定义 scheme `dsh-app://app`，`protocol.handle` 里**从本地 disk 读 dist 文件** | `apps/desktop/src/main.ts:617-632`（`serveWebDocument`）、`ipc.ts:84` `SCHEME='dsh-app'` |
| 静态 dist | `node_modules/@deepseek-ai/dsh-web-frontend/dist` | `main.ts:624` |
| 业务请求 | 非静态路径 → `forwardWebRequest(request, hostUrl, hostCookie)`：Node 侧 fetch 转发到 `http://127.0.0.1:19387`，**删掉** `host/origin/cookie/sec-fetch-site` 后**塞入壳持有的 cookie** | `apps/desktop/src/web-document.ts:77-93` |
| cookie 怎么来 | `authenticateWebHost(url)`：对带 token 的 URL 发一次 `fetch(url, {redirect:'manual'})`，从 303 响应抠 `set-cookie`，只保留 `name=value` | `web-document.ts:43-50`；调用点 `main.ts:417` |
| WebSocket | `webRequest.onBeforeSendHeaders({urls:['ws://127.0.0.1/*']})` 里**注入** `cookie` + `origin: <host origin>` + `sec-fetch-site: same-origin` | `main.ts:665-676` |
| WS 地址来源 | boot IPC 回给前端 `streamBaseUrl: new URL(hostUrl).origin` | `main.ts:644` |
| cookie 不进页面 jar | 转发响应里显式删掉 `set-cookie`——"the shell owns it instead" | `web-document.ts:58-62` |

**对我们的意义**：这套东西**全在 `apps/desktop`（壳）里，不在 harness 里**。我们要做的是把壳换成 Tauri，把 dist 换成我们自己的——架构原样照搬即可，DSH 源码一行不用动。

---

### 6.1 鉴权 token —— 已查清，不再是"未确认项"

#### (a) token 是什么、从哪来

- **一次性进程内随机串**：`randomBytes(32)` → base64url，存在模块级 `PROCESS_LAUNCH_TOKENS`（`WeakMap`，键是 `ctx.root`）。
  `packages/client/connection/src/browser-auth.ts:52-58`
- **不落盘、不打印**：webserver 包注释明确写 "Electron uses file:// plus IPC instead, and **this package never prints the URL**"（`packages/host/webserver/src/index.ts:4-5`）。所以**别指望从日志/环境/文件里捡 token**。
- **唯一出口是服务方法** `connection.authenticatedUrl(baseUrl)` → `url.searchParams.set('token', …)`（`browser-auth.ts:223-227`，服务入口 `rpc-host.ts:121-123`）。

#### (b) token 怎么变成 cookie（只此一条路）

`BrowserAuth.authorizeIndex`（`browser-auth.ts:238-280`）是**唯一**铸 cookie 的地方，条件是铁硬的：

```
GET + pathname === '/' + 恰好一个 ?token= + Host 可解析 + token 逐字节相等
  → 303 Location: './' + Set-Cookie: dsh-auth-<base64url(sha256(authority))>=v1.<payload>.<hmac>
```

- cookie 属性：**`HttpOnly; SameSite=Strict; Path=/`**，Max-Age = `cookieMaxAgeDays`（默认 30 天）→ `browser-auth.ts:120-123`
- 签名密钥持久化在 credentials 记录 `client-connection/browser-session`（`browser-auth.ts:12`、`161-178`），**跨进程复用**——同一 host:port 下，上次启动发的 cookie 在新进程里依然验得过（`isAuthenticated`，`browser-auth.ts:287-300`）。
- **别去伪造 cookie**：密钥虽然躺在 `$DSH_HOME/.credentials.yaml`（明文，我们能力盘点已确认），但那是内部实现细节，签名格式/版本号一变就炸。走正规 token→cookie 交换。

#### (c) 谁在用这个 cookie

- `/api` RPC：`requestRejection = isTrustedApiRequest(...)? … : 403`，再 `isAuthenticated(request) ? undefined : 401`（`rpc-host.ts:104-113`）；路由注册与 `admit` 见 `connection/src/index.ts:144-158`。
- **WebSocket 同样要过 `admit`**：`api/gateway/src/index.ts:250-261`，握手被拒直接 `rejectRemoteStreamUpgrade`。
- 另有一道 Host/Origin 围栏（`api-request-trust.ts:91-118`）：Host 必须 loopback 或 `trustedHosts`；`sec-fetch-site: cross-site` 直接拒；带 Origin 时必须与 Host 完全相等。

#### (d) 我们对等做法（分方案）

| 方案 | token 怎么给到 UI | 谁做 cookie 交换 |
|---|---|---|
| **A/B（同源托管，§6.2）** | 宿主进程 `process.send({type:'ready', url})` → Rust → **webview 首次导航到这个带 token 的 URL**，服务端 303 自动 Set-Cookie，落地我们的首页 | **服务端自己做，我们零代码** |
| **C（Rust 全反代）** | 宿主进程给出 url | Rust 侧照抄 `authenticateWebHost`：`reqwest` GET 该 url（`redirect` 手动），抠 `set-cookie` 存住，之后每个转发请求带上 |

宿主进程怎么来：**照 `apps/desktop-host/src/index.ts`（约 120 行）新写一个我们自己的**，放进 `host/`。它调的是 DSH 的公开启动 API（`loadProfileDirectory` / `runProfile`，来自 `@deepseek-ai/dsh/profile-boot`、`@deepseek-ai/dsh-app-boot`），拿到 `ctx` 后
`ctx.connection.authenticatedUrl(\`http://127.0.0.1:${ctx.webServer.port}\`)`（`desktop-host/src/index.ts:103-104`），再通过 IPC/stdout 递给 Rust。
——**新增文件，不改 DSH。**

#### (e) token 与云端无关：先分清"本地通道"和"出网通道"

这是最容易被误解的一点。系统里有**两类完全不同的通信**，token 只属于前者：

| | 本地 UI 通道 | 出网通道 |
|---|---|---|
| 是什么 | `POST /api`（unary RPC）+ `ws://…/api/remote.mux`（多路复用流） | LLM 供应商调用、DeepSeek 账号登录、联网搜索/抓取、我们自己的 SaaS 接口 |
| 谁↔谁 | **同一台机器上**：webview 页面 ↔ DSH Node 后端子进程 | **DSH Node 后端** ↔ 外部服务（DeepSeek / OpenAI / ollama / exa / perplexity / dasep-saas） |
| 监听面 | `127.0.0.1:19387`，默认**只绑回环**（webserver Config 的 host 仅允许 `127.0.0.1` / `0.0.0.0`；web 补丁默认 `'127.0.0.1'`，`packages/bundle/web-app/cordis.patch.yml:163-167`） | 主动出站，不监听 |
| 鉴权 | **本文的 token/cookie** | 各自的 API key / 账号 token，存在 `ctx.credentials` |
| 代码位置 | `client/connection` 注册 `/api`；`api/gateway` 注册 WS | `packages/llm/*`（`llm-deepseek`、`llm-deepseek-account`、`llm-pi-ai`…）、`credentials/deepseek-account*`、`packages/web/*`（`web-search-*`、`web-fetch-http`）、我们的 `dasep-saas-manager` |

**结论：浏览器 token 不是 DeepSeek 账号凭据，也不参与任何云端交互。** 云端侧的凭据走 `ctx.credentials`（`dsh-deepseek-account-platform`、`llm-deepseek-account`），与 `client-connection/browser-session` 那把 cookie 签名密钥是两条独立的记录。即便整机断网、账号未登录，`/api` 与本地 WS 照样要过 token/cookie。

`/api` 与 WS 具体干什么：

- **`/api`（HTTP POST，unary RPC）**：会话与工作区的增删查改、发消息、中断、命令、模型、权限、附件、设置等——即 §5 映射表里除"持续推送"以外的**所有一次性动作**（`session.create/list/prompt/cancel`、`commands.list/execute`、`workspaces.*`、`permissionPresets.catalog`、`session.modelCatalog/selectModel`…）。注册点 `client/connection/src/index.ts:144-158`。
- **`/api/remote.mux`（WebSocket，多路复用流）**：**订阅类通道**，把多个 `@Remote` 流复用到一条 WS 上（`api/gateway/src/index.ts:239-262`）。聊天窗口真正吃的是它：**`session.follow`**（token 增量、工具结果、轮次状态、投影数值）、`workspaces.feed` 等。断线重连、cursor 续传也在这里。

#### (f) 为什么全本地打包成一个 exe 还需要 token（威胁模型）

因为**威胁不在远端，在用户自己的浏览器里**。

DSH 后端是一个有实权的 agent：能读写文件、跑 shell 命令、驱动浏览器、读取凭证库里的 API key。它又在本地开了一个 HTTP 端口。于是出现经典的 **confused deputy（混淆代理）** 攻击面——用户随手打开的一个恶意网页，只要能往 `127.0.0.1:19387` 发请求，就能借"本机 agent"的身份干任何事：读 `~/.ssh`、执行命令、把结果回传。同源策略挡不住它（DNS rebinding 可以让攻击者的域名解析到 127.0.0.1，从而绕过同源判断）。

所以这几道围栏是按"谁能证明自己是本应用自己的窗口"来设计的：

1. **Host 围栏**：Host 必须是回环地址或显式 `trustedHosts`——挡 DNS rebinding（`api-request-trust.ts:91-118`）。
2. **Origin / `sec-fetch-site` 围栏**：带 Origin 时必须与 Host 完全相等；`cross-site` 直接拒——挡恶意页面的跨站 fetch（同上）。
3. **cookie 围栏**：必须持有 `dsh-auth-*` cookie，`/api` 与 **WS 都要过 `admit`**。而 cookie **只能靠 token 换**，token 是**每次进程启动新生成的随机串、只在进程内存、不打印**，只通过 IPC 交给壳自己启动的那个窗口。

**打包形态不改变这个威胁**：exe 装到用户电脑上，后端照样监听回环端口，用户照样会开 Chrome。所以围栏该有还得有。

**但对我们的成本几乎为零**：走 §6.2 方案 A 时，我们只是"把宿主进程给的那个 URL 交给 webview 做一次首次导航"，303 + Set-Cookie 由服务端完成，之后同源直连全自动——**不存在"我们要实现一套鉴权"这回事**。

另外两点顺带的 hardening：

- cookie 是 `HttpOnly`（页面 JS 读不到，第三方脚本偷不走）+ `SameSite=Strict`（跨站请求不带）。**前提是我们别让 webview 导航到任意外部站点**——外链一律交给系统浏览器打开。
- cookie 默认 30 天且签名密钥跨进程复用，所以**旧 cookie 在新进程里仍有效**。这只影响"同一个 webview 配置文件"，不是新的攻击面；但如果我们做了"打开外部网页"的功能，那条路径要单独评估。

---

### 6.2 前端托管 —— 结论：必须同源，方案二（原退路）升级为首选

先说决定性的两条硬事实：

1. **DSH 不发任何 CORS 头**。全仓 grep `access-control-allow-origin`，`packages/` + `apps/` 非测试代码**零命中**。→ 页面与 `:19387` 不同源时，浏览器直接拦掉响应（`/api` 的 POST 是 `application/json`，还要先过 preflight，必然失败）。
2. **cookie 是 `SameSite=Strict`**（`browser-auth.ts:122`）。→ 跨站页面不但收不到 Set-Cookie，连已存在的 cookie 也不会被自动带上；`/api` 和 WS 都过不了 `isAuthenticated`。

于是可行性矩阵很清楚：

| 方案 | 页面来源 | API/WS 怎么连 | 判定 |
|---|---|---|---|
| **A：DSH 托管我们的 dist（首选）** | `frontend-static` 的 `distIndex` 指向我们 dist | 同源，浏览器自动带 cookie，**零额外代码** | ✅ **推荐** |
| **B：自写 `dasep-frontend` 占 fallback 位** | 同上，但不加载 `frontend-static` | 同源 | ✅ 更彻底 |
| **C：Tauri/Rust 全反代（Electron 同款）** | Tauri 自定义 scheme 读本地 dist | Rust 转发 HTTP + 桥接 WS 并注入 cookie/Origin | ✅ 可行，但要多写 ~300-400 行 Rust 网络层 |
| **D：Tauri 起本地 http 服务（127.0.0.1:PORT）+ 页面直连 19387** | 跨源（端口不同即不同源） | ❌ 无 CORS 头 | ❌ 不可行 |
| **E：`tauri://localhost` 资产页直连 19387** | 跨站 + 跨源 | ❌ SameSite=Strict + 无 CORS | ❌ 不可行 |

> 注意一个容易踩的错觉：SameSite 判定**忽略端口**，所以 `http://127.0.0.1:8080` 与 `http://127.0.0.1:19387` 是 same-site（cookie 会带）；但 **CORS 按 origin 判定，端口算在内**，所以仍然是跨源，照样被拦。方案 D 因此不成立。

#### 方案 A（首选）：只改一行配置

`frontend-static` 的 `Config` 只有 `distIndex` 一个字段（`packages/host/frontend-static/src/index.ts:29-37`），官方 web-app 也是运行时注入它的：

```ts
ctx.plugin(FrontendStatic, { distIndex: internals.resolveDistIndex() })   // packages/bundle/web-app/src/index.ts:232
```

我们在自己的 patch 层把这一行的 `distIndex` 指向 `dasep-desktop/dist/index.html` 即可。**纯配置，零源码改动。**

- 该插件 `inject = ['webServer','connection']`（`frontend-static/src/index.ts:27`），占 webserver 的 **fallback 座位**（`registerFallback`，`src/index.ts:121`），index 响应前先过 `ctx.connection.authorizeIndex`（`src/index.ts:136`）——正是 §6.1(b) 那条铸 cookie 路径。**链路完全复用，我们不用写鉴权代码。**
- `renderIndex` 会往我们的 index.html 注入 `__DSH_BOOT__` 等 global 并加 `<base href="./">`（`frontend-static/src/index.ts:117-120`）。我们不消费这些全局，无影响；`<base href="./">` 对我们用 Vite 打的绝对 `/assets/...` 反而更稳。

#### 方案 B（更彻底）：自己占 fallback 座位

patch 里**不启用** `frontend-static`，改挂我们自己的 `dasep-frontend` 插件，做三件事：

1. `ctx.webServer.registerFallback(...)` 拿座位（注意：座位**只有一个**，`webserver/src/index.ts:197-203` 第二个注册会抛错）；
2. pathname 为 `/` 时先调 `ctx.connection.authorizeIndex(req, res)`——**必须让 token 交换发生在 `/`**（`authorizeIndex` 硬编码 `url.pathname === '/'`，`browser-auth.ts:244`）；
3. 校验通过后从磁盘读我们自己的 index.html 返回。

好处：完全没有注入、没有 `__DSH_BOOT__`；代价：多写一个约 80 行的 cordis 插件，且要自己处理静态资源 MIME/遍历防护（`frontend-static` 的 `serveStatic` 是现成参考）。

#### 方案 C（备选）：Rust 全反代，DSH 完全不碰静态文件

只在「连静态文件都不想让 DSH 发」时选它。要写：

- HTTP：`tauri` 自定义协议（`register_asynchronous_uri_scheme_protocol`）读 dist + `reqwest` 转发 `/api/*`，转发时删 `host/origin/cookie/sec-fetch-site` 并塞 cookie（照 `web-document.ts:77-93`）；
- **WS：Tauri 没有 `webRequest.onBeforeSendHeaders` 这种 header 改写钩子**，所以要在 Rust 侧起一个 WS 端点给 webview，再用 `tokio-tungstenite` 连 `ws://127.0.0.1:19387/api/remote.mux` 并手动带上 `Cookie` / `Origin` 头做帧桥接。这是方案 C 真正的工作量所在。

---

### 6.3 流式协议要自己实现的部分

`session.follow` 是带 cursor 的可恢复流：自写 UI 要处理 **cursor/resume、历史分页、compaction 重写**（compaction 发生后早期消息节点会被替换）。这是自写 UI 工作量最大的单点；官方 `ui-chat/src/client/apply.ts` 是现成的行为参考（读源码照抄语义，不是 import 代码）。

### 6.4 三个"不是普通 REST"的坑

1. **权限切换走命令通道**：`/permission` 是斜杠命令而非独立 REST 方法（写侧复用命令执行链）。
2. **统计是投影不是累加**：tok/s、库存命中、1% 来自全量会话日志投影（session-query 体系），自己从消息节点累加一定对不上官方数值——必须消费投影。
3. **附件与 SDK 协议无关**：不要被 `packages/sdk` 的 base64 内联误导，浏览器通道走 `session.attachment`。

### 6.5 协议稳定性

`/api` RPC 与 `@Remote` 方法名是 DSH 内部接口，无对外兼容性承诺，上游升级可能改名。缓解：fetch/WS 封装收敛到一个 `dsh-client.ts` 适配层（预计 200-300 行），方法名集中管理，上游变动只改一层。

---

## 7. 分期建议

| 期 | 内容 | 验收 |
|---|---|---|
| P0 打通 | ① 照 `apps/desktop-host` 写 dasep 宿主进程并让它吐 `ready.url`；② Rust sidecar 起它、收 url、webview 导航过去；③ `frontend-static.distIndex` 指向我们的 dist（方案 A）；④ 最小页面跑通 `session.create` + `session.prompt` 流式回复 | 能发一句话并流式收到回答 |
| P1 对话主页 | 消息流（含状态行/时间戳/复制）、发送、停止、新会话、会话列表 + 工作区分组 | 截图中间 2/3 可用 |
| P2 输入框全家 | `/` 命令菜单、权限选择器、模型选择器、附件、轨迹标签 | 输入区全部可用 |
| P3 状态栏 | 三个投影接入（sessionStats / tokenUsage / contextPressure） | 底部数值与官方 UI 对得上 |
| 不做 | 搜索、设置页、插件管理页、登录/云能力（走 dasep 自己的管控面） | — |

---

## 附：证据可靠性说明

本文所有 `文件:行号` 于 2026-10-02 在 `vendor/deepseek-harness` 实读源码得出；关键断言（`@Remote('create'/'prompt'/'cancel')`、`REMOTE_STREAM_MUX_PATH`、`permissionPresets.catalog`、desktop-host 端口 19387、`@Remote('list')`、commands 双方法、workspace 管理方法组）均经独立 grep 复核，非单一路径结论。

同日复核推翻了本文初稿的两处判断，已按源码改正：

1. **初稿假设「Tauri 自带 dist + 跨源访问 19387」可行** —— 错。DSH 全仓无 CORS 头，且 cookie 为 `SameSite=Strict`，跨源/跨站一律被拦。托管形态改为「DSH 同源托管我们的 dist」（§6.2 方案 A）或「Rust 全反代」（方案 C）。
2. **初稿把 webserver 鉴权说成「Browser token cookie + Host/Origin 校验」含糊带过** —— 现已定位到精确链路：`authorizeIndex` 只在 `GET /` 上铸 cookie，`/api` 与 WS 各自 `admit`，token 只在进程内存、唯一出口是 `connection.authenticatedUrl()`（§6.1）。

---

# 落地记录（2026-10-07）—— 设置模型功能打通：经验与路线

> 本节为**实际落地**记录：按 §6.2 **方案 B**（自写 `dasep-frontend` 占 fallback 座位）实现，
> 已在真实 DSH 实例上全链路验证通过。硬约束全程遵守：`vendor/deepseek-harness` **一行未改**；
> UI 代码全部在 `dasep-desktop/src`；`~/.dsh` 忽略，数据统一 `C:\Users\<user>\.dasep\dsh`（`DSH_HOME`）。

## 8. 落地产物（文件即标准范式）

| 文件 | 职责 |
|---|---|
| `dasep-desktop/src/services/types.ts` | 镜像 DSH `session-controller/types.ts` 数据契约（ModelSelection / ModelCatalog / SessionCreate / SessionSelectModel…），不 import 任何 DSH 前端 |
| `dasep-desktop/src/services/rpc.ts` | 标准 unary RPC 传输：`POST /api/<endpoint>`，信封复刻 `client/connection/src/client/rpc.ts` |
| `dasep-desktop/src/services/client.ts` | 语义化方法：`createDshClient`（官方 modelCatalog / createSession / selectModel / listSessions）+ `createDasepClient`（工具 API，channel=dasep），对外统一 `createRpcClient`；端点名 + args 包装集中管理 = **后续所有功能调后端的唯一入口** |
| `dasep-desktop/src/App.tsx` + `styles.css` | 首页「设置模型」UI：状态横幅、默认模型卡片、分组目录、失败 provider、RPC 链路日志面板（风格沿用 `design/settings.html`） |
| `dasep-desktop/host/dasep-frontend.ts` | cordis 插件：占 webserver fallback 座位 + `/` 走 `authorizeIndex`（token→cookie 交换）+ 静态直出（MIME 表 + 路径越界 403；**静态缺失静默 404、不落日志**）+ 启动打印 URL（自定义 profile 无 web-runtime，token 唯一出口） |
| `dasep-desktop/host/dasep-frontend.patch.yml` | overlay：webserver(**18818**，被占用时由 dev-all 顺延探测) + workspace + session-controller + file-upload + connection + dasep-frontend |
| `dasep-desktop/host/verify-e2e.ps1` | 可传 `-Token` 的 E2E 验证脚本（本机会话 PowerShell stdout 有怪异，验证时也可用内联/Python） |
| `C:\Users\<user>\.dasep\dsh\profiles\dasep\` | 自定义 profile（bundles=`['@deepseek-ai/dsh-base']` + overlay patch） |

## 9. 关键路线（从零到打通）

```
profile 初始化（version-exemptions，不跑 pnpm）
   → pnpm dsh --profile dasep --patch host/dasep-frontend.patch.yml
   → 日志打印 dasep-frontend: http://127.0.0.1:18818/?token=<随机>
   → 浏览器/验证脚本：GET /?token= → 303 + Set-Cookie(dsh-auth-*) → 落地我们的 index.html
   → 同源 POST /api/session/modelCatalog（带 cookie）→ ModelCatalog JSON
   → session/create → sessionId → session/selectModel（平铺 ModelSelection + sessionId）→ 持久化为新全局默认
```

## 10. 踩坑经验（全部实锤，避免重走）

### 10.1 路径分隔符：Windows 上 distIndex 必须 normalize（403 根因）
插件 config 用正斜杠写 `distIndex: 'E:/…/dist/index.html'`，而 Windows 的
`join/normalize/resolve` 输出反斜杠 → `target !== distRoot` 字符串比较恒真 →
所有请求被判「路径越界」→ **403**。修复：插件入口 `const distIndex = normalize(config.distIndex)`。
（官方 `frontend-static` 的 distIndex 由 `join()` 生成，天然反斜杠，所以官方没这问题。）

### 10.2 base bundle 缺 session 控制器 → `/api` 404（本任务最大坑）
**`session` 行（`@deepseek-ai/dsh-session`）≠ 会话控制器**。`SessionController`（@Remote 所在）
是独立包 `@deepseek-ai/dsh-api-session-controller`，且 `static inject` 依赖 11 个服务
（含 `workspaceRegistry`、`fileUploads`）。官方 web profile（base+web-app）才有：
- `- id: workspace`（`@deepseek-ai/dsh-workspace` → 提供 `workspaceRegistry`）
- `- id: session-controller`（`@deepseek-ai/dsh-api-session-controller` → 注册 `session/*` 端点）
- `- id: file-upload`（`@deepseek-ai/dsh-client-file-upload` → 提供 `fileUploads`）

缺任一行 → SessionController 不激活（cordis 静默 inactive，无 fail-loud）→
typert registry 无 `session/*` → gateway 的 `claimsEndpoint` 全 false → **404 'not found'**。
排查法：`pnpm dsh --profile web --dump-config` 对比行集合（官方 287 行 vs 我们初始 97 行）。
**基线二分法**：`pnpm dsh --profile web`（官方）通了 → 一定是我们的行组合缺东西。

### 10.3 端点格式是斜杠，不是点分
`claimsEndpoint` 用 `endpoint.split('/')` 且要求恰好两段（`api/gateway/src/index.ts`）→
端点必须 `session/modelCatalog`。官方 client：`route = ${channel}/${endpoint}`（斜杠）。
点分 `session.modelCatalog` → `endpointFromPath` 直接返回 undefined → 404。

### 10.4 payload 信封：必须 `{ args: {...} }`，key = @Remote 参数名
`remoteRequest` 校验：payload 必须**恰好一个 plain-object 字段 `args`**。
- 无参端点：`{ "args": {} }`
- `create(request)` / `selectModel(request)`：`{ "args": { "request": <请求对象> } }`（key 即参数名）

### 10.5 selectModel 请求是平铺的
`SessionSelectModelRequest extends ModelSelection { sessionId }` →
`{ sessionId, provider, model, reasoningEffort? }`（**不是** `{ sessionId, model: {...} }`）。
嵌套写会报 `wire field "request" failed boundary validation`。

### 10.6 验证环境注意
- token 每次启动随机：验证脚本需从启动日志取新 token（`verify-e2e.ps1 -Token …`）。
- 本机 PowerShell 会话的 stdout/落盘偶发怪异：验证兜底用独立进程（`host/verify-final.py`，urllib）。
- 官方基线：`pnpm dsh --profile web` → `http://127.0.0.1:3080/?token=…`（测 RPC 用斜杠端点 + `{args:{}}`）。

### 10.7 环境坑：vendor 依赖闭包缺 session 三包 → 连官方 web 都 404（2026-10-07 复发排查）
**症状**：页面托管正常，但 `session/modelCatalog` 返回 **HTTP 404**；`--dump-config` 显示
workspace / session-controller / file-upload 三行都在（patch 已应用），服务却在跑。
**根因**（实测链路）：
1. 三行 import 的包 `@deepseek-ai/dsh-workspace` / `dsh-api-session-controller` /
   `dsh-client-file-upload` 是 **workspace 源码包**（`packages/{workspace,api,client}/*`），
   但**从未被安装**（apps/cli 的 `node_modules`、`.pnpm`、lockfile 里全无）→
   `createRuntimeResolution` 的依赖闭包不含它们 → include loader import 失败 →
   `SessionController` 静默 inactive → 端点 404。
2. **判定方法**：官方 `--profile web` 同样 404 —— 证明是 vendor 环境问题而非我们的
   profile 配置；`pnpm install` 报 "Already up to date"（lockfile 与 packages 声明不同步）。
**修复（不动 vendor 源码）**：三包 lib/ 已编译，直接在 `apps/cli/node_modules/@deepseek-ai/`
下建 **junction** 指向 packages 源码（与 pnpm workspace link 同机制）：
```
New-Item -ItemType Junction -Path ...\apps\cli\node_modules\@deepseek-ai\dsh-workspace -Target ...\packages\workspace\workspace
（dsh-api-session-controller → packages\api\session-controller；dsh-client-file-upload → packages\client\file-upload）
```
**收敛为项目配置（2026-10-07 晚）**：`dev:all` 改为读 `config/dsh-web-pkgs.json` 清单装配
（71 个精选 @deepseek-ai 包：session/workspace/api 控制器/tools/host 服务/agent 等，官方 UI 组件
`dsh-client-ui-*` 不装、按需增删），缺失自动 junction，profile `dasep` 缺失自动重建；
独立恢复/验证入口 `node scripts/dev-all.js --ensure-dsh-env`。删 `~/.dasep` 后直接 `pnpm dev:all` 即可自愈。
**验证**：`createRequire('apps/cli/package.json').resolve` 三包 ✓ → 重启 DSH →
`session/modelCatalog` 从 **404 → 401**（端点激活；401=无 cookie 的预期鉴权，浏览器 token→cookie 后 200）。
**profile 侧附带**：`~/.dasep/dsh/profiles/dasep/cordis.patch.yml` 曾被重建丢掉三行，
已补回 `- insert:` 块（与 `dasep-frontend.patch.yml` overlay 重复 insert 同 id 行，实测无冲突，
保留作 profile 自包含兜底）。
**⚠️ 2026-10-09 修复**：这个文件同时是 DSH settings（原生「设置 → 模型」页）的落盘处，而
`dev-all` 原先**整文件重写**它 → 用户添加的模型（settings 写成额外顶层行 `- id: llm-pi-ai`
`- id: dasep-models` 等）重启即丢。现 `dev-all` 只重写 `agent-default-model` + `insert` 两块，
**其余顶层行一律原样保留**（`readUnmanagedRows()`），存储位置与 DSH 原生保持一致。详见
`config.zh.md` §8.8。

### 10.8 fallback 静态缺失被当异常刷日志 + index 先写头后读文件会崩（2026-10-10）
**症状**：日志被 `[dasep-frontend] fallback handler error: ENOENT … dist/favicon.ico` /
`… dist/dashboard` 刷屏（dev-all 守卫捕获子进程输出 → 全部落盘，`app.log` 里 `[WARN][dev-all]`）。
**根因 1**：fallback 覆盖所有未命中路由，浏览器自动请求 `/favicon.ico`、SPA 深链（`/dashboard`）
本就不存在 → `readFile` 抛 ENOENT；旧 catch **先** `console.error` 再判 404，于是「正常的 404」
被当异常写日志。**修复**：静态缺失（`ENOENT/EISDIR/ENOTDIR` 且非 index 目标）静默 404、不落日志；
只有 index.html 自身读不到（dist 未 build）等真问题才记 error。
**根因 2**（同函数，探针顺带抓到）：index 分支旧顺序是先 `writeHead(200)` 再 `await renderIndex()`，
dist 缺 index.html 时 readFile 抛错 → catch 里再 `writeHead(404)` → **ERR_HTTP_HEADERS_SENT** 崩溃。
**修复**：先 `await renderIndex()` 再写头。
**顺带**：`src/index.html` 加 `<link rel="icon" href="data:,">`，从源头消掉浏览器自动发的 favicon
请求（否则每开一次页面就产生一条 404）。⚠️ 改了 src 记得 `vite build`，否则 dist（网页版）不带。
**探针**：`.workbuddy/verify-frontend-static-miss.mjs`（14/14）—— fake ctx + 真实 http server，
断言静态缺失 404 且 `console.error` 零输出、index 正常（含 `<base href="./">`）、405/穿越边界、
dist 未 build 时仍落 error 告警。

## 11. 标准 DSH 调用范式（后续功能照抄）

```
页面（App.tsx）                src/services/client.ts       src/services/rpc.ts       DSH
  仅依赖语义方法  ──────►  端点名 + args 包装集中管理  ──►  信封（type/rpcId/method/payload）  ──►  POST /api/<endpoint>
  （不碰线格式）              上游变更只改这一层              校验 rpcId 回显              同源 + cookie
```

新增功能步骤：① 在 `types.ts` 镜像类型 → ② 在 `client.ts` 加语义方法（端点名 + args 包装）
→ ③ 页面只调 client 方法。**上游 DSH 接口变更 = 只改 types.ts + client.ts 两处。**

## 12. 当前状态与遗留

**已验证（2026-10-07，真实实例）**：页面托管 200（含 `<base href="./">` + `__DSH_CONNECTION_RECOVERY__` 注入、新 bundle）；
`session/modelCatalog`、`session/create`、`session/selectModel` 全 200 ok；token→cookie 交换通过。

**遗留**：
- Tauri 壳 `src-tauri/src/main.rs` 的 `start_backend` 注入 `DSH_HOME=~/.dasep/dsh` **尚未落地**（本次用环境变量临时注入；CHECKLIST.md L144 计划项）。
- 我方 fallback 对「未授权 index」返回 **403**，官方 `authorizeIndex` 语义是 **401**（行为差异已知，不阻塞，后续可对齐）。
- `verify-e2e.ps1` 文件落盘在部分会话有怪异，脚本保留但验证可用 `host/verify-final.py` 兜底。
- 本功能只覆盖 unary RPC；流式（`/api/remote.mux` + `session.follow`）为 P1+，未开始。

## 13. 路线修订（相对 §7）

| 期 | 原计划 | 实际（2026-10-07） |
|---|---|---|
| P0 | ① 宿主进程 ② Rust sidecar ③ frontend-static 方案 A ④ create+prompt 流式 | ① 改用**方案 B**（自写 fallback 插件，比方案 A 更彻底、零注入）；② Tauri 壳未动（本轮纯 web 验证）；③ 已完成托管 + 鉴权 + RPC 全通；④ 流式未开始（模型设置 = 无流式的最小 P0 子集，已通） |
| P0+ | — | 「设置模型」首页功能（modelCatalog / create / selectModel）全通 = **首个完全独立页面范例**，范式沉淀于 §11 |
| P0+ | — | **dev:all 一键启动**（DSH 守卫 + 桌面壳）落地，进程维护进 dasep-core/process/ProcessGuard，全量日志落盘（§14） |
| P0+ | — | **宿主（根 host）接入 dev:all**：`host/bin/start-host.ts` 一键拉起，装配 ctx 服务 + 挂载 dasep.patch.yml 全部 36 插件 + 初始化编排（§15） |

## 14. 全量日志与错误信息规范（后续功能照抄）

> 背景：用户要求「所有日志打印写到项目定义目录（dasep-storage / dasep-common 日志体系）」+
> 「所有 catch 都要捕捉并插入日志；错误日志包含调用栈/代码行等足够信息」。
> 已全部落地并验证，本节省略过程，只留规范。

### 14.1 日志怎么落盘（架构）

```
dasep-common  （契约 + 纯函数）ILogger / createLogger / getLogRoot / formatLine（fields 含 Error → {name,message,stack}）
dasep-storage （落盘实现）   createFileLogStore({logRoot}) → 按天目录 <root>/<YYYY-MM-DD>/app.log + crash.log + current.txt
调用方         createLogger(store, '<scope>') → logger.child('<子scope>')
```

- 任何「进程内常驻」的日志必须走这个体系，**不散打 console**（console 只作为同步镜像）。
- 行格式：`[时间][LEVEL][scope][pid=N] message {"fields":...}`；message 内换行（堆栈）原样透传。

### 14.2 进程守卫的日志（dasep-core/process/ProcessGuard）

- 构造选项 `logger?: ILogger`（dasep-common 契约）。提供后：
  - 关键事件落日志：`start`（info）、`exit→restart`（warn）、`giveup`（error）、`spawn error`（error）；
  - 子进程输出行落日志：stdout→info（DSH 的 URL/token 行在这里）、stderr→warn（多数 CLI 把进度打 stderr，标 error 会刷屏）；
- **所有 catch 都有日志**：emit 监听器异常、taskkill/kill 失败（warn，附 error）。
- 未注入 logger 回落 console（单测/临时脚本可用）。

### 14.3 catch 与错误信息规范（硬性要求）

1. **每个 catch 都要落日志**：至少 `logger.error/warn(message, { error })`，禁止空 catch / 注释代替。
2. **错误信息必须够定位**：`error` 为 Error 实例时**传实例**（safeStringify 自动序列化
   `{name, message, stack}`，stack 含文件与行号，如 `at ProcessGuard.start (...ProcessGuard.js:142:14)`）；
   非 Error 传 `String(error)`。
3. 已知业务分支（如静态文件 ENOENT→404）允许先落日志再短路返回，但**不得静默吞**。
4. 前端（浏览器内）没有落盘通道：catch 里 `console.error(error)`（控制台有 stack）+ UI 状态提示；
   后续若接 DSH RPC / ws 上报再改为远端落盘。

### 14.4 验证记录

- 守卫单测：自动重启 N 次后 giveup、手动 stop 不再拉起 ✓；stop 对 idle 不抛 ✓。
- catch 落日志实测（临时脚本，跑完已删）：listener 抛错 → 日志文件出现
  `[ERROR][verify-catch.guard] start listener error {"error":{"name":"Error","message":"boom from listener","stack":"Error: boom from listener\n at ...verify-catch.mjs:19:29\n at ProcessGuard.emit (...ProcessGuard.js:122:17) ..."}}` ✓。
- dev:all 实测：`~/.dasep/logs/2026-10-07/app.log` 含 dev-all / dev-all.dsh / dev-all.desktop
  全部事件行 + DSH URL/token 行 ✓；`current.txt` 指针更新 ✓。

## 15. 宿主（根 host）接入 dev:all（两个 host 的区别 + 挂载与初始化）

> 背景：用户问「根目录 host 与 dasep-desktop/host 是不是一个东西、要不要合并」，并要求
> dev:all 启动时把根 host 挂上并执行相关初始化。结论：**两个 host 职责不同、不需要合并**；
> 宿主已接入 dev:all（第三个进程）。

### 15.1 两个 host 的分工（命名相似，容易混淆）

| | 仓库根 `host/` | `dasep-desktop/host/` |
|---|---|---|
| 角色 | **DASEP 宿主装配层**（桌面启动路径胶水层）：bootstrap 服务注入 + 挂载 dasep 插件 + 初始化编排 | **DSH 托管插件**：cordis 插件挂 DSH webserver fallback 座位，托管我们自研前端 |
| 关键文件 | `bootstrap.ts` / `init.ts` / `loader.ts` / `start.ts` / `bin/start-host.ts`（本轮新增） | `dasep-frontend.ts` + `dasep-frontend.patch.yml` |
| 运行环境 | 独立 node 进程（dev:all 拉起；未来 Tauri 壳拉起） | DSH 进程内（`pnpm dsh --patch` 挂载） |
| 依赖 | 可 import `dasep-storage` / 各插件（胶水层豁免插件约束） | 插件约束：只依赖 `dasep-common` |

### 15.2 宿主入口与「挂在 + 初始化」

- **入口** `host/bin/start-host.ts`（新增，`node host/bin/start-host.ts` 直接跑源码，
  node 22 支持 strip-types，host 相对 import 全带 `.ts` 后缀，无需编译）：
  1. `startDasep(ctx, { root, configDir: ~/.dasep/config, authorizationSnapshotDir: ~/.dasep/storage })`
     → 日志 sink + **ctx 服务装配**（secrets / config / 授权快照 / 偏好 / 命令注册 / UI 桥 /
     网络 / 错误收口，UI ws 默认 127.0.0.1:3188）；
  2. **挂载**：`loadPlugins` 读根 `dasep.patch.yml`，36 个 dasep 插件动态 import + `ctx.plugin()`；
  3. `ctx.start()` → 触发 `ready` → 插件 `onStart`（dasep-manager 装配 `dasepFacade` 等）；
  4. `initSession(ctx)` → 初始化编排（模型配置 / 授权 / 权限 / 遥测，单机自动 skip）；
  5. 保持运行；SIGINT/SIGTERM → 优雅退出（ctx.stop → vectors.close → 日志 flush/dispose）。
- **挂载与初始化的失败处理**：插件挂载失败逐条落日志（带 stack）不阻断；初始化单步失败记
  `errors` 不阻断（initSession 既定语义）；全部满足 §14 catch 规范。

### 15.3 MiniContext（本轮新增 `host/context.ts`）

- 根仓库没有 cordis（DSH 的 `@deepseek-ai/cordis` 不可直接复用），而 `DasepContext` 本就是
  「结构化最小声明、与 cordis 主版本解耦」，故实现最小兼容 ctx：
  `on/emit/provide/plugin/start/stop`，父子 ctx 原型链共享 listeners（单 emitter）；
  `provide` 挂根 ctx（跨插件共享）；`emit` 同步顺序调用、监听器异常不阻断。
- **边界**：非完整 cordis（无 service registry / effect / middleware）；未来桌面壳接 DSH 时
  换真实 cordis Context 传入 `startDasep`，宿主代码不变。
- 实测：36 插件全部挂载成功（日志逐条 `已加载`），插件 onStart 生效
  （dasep-doc-pipeline 已按 `config/app.json` 开关装配：默认 personal/tenant 均为
  enabled=false，不扫描；开启方式见 §16）。

### 15.4 已落地验证（2026-10-07）

- 单独跑 `node host/bin/start-host.ts`：服务装配 → 36 插件加载 → 初始化编排，全通；
  `~/.dasep/logs/2026-10-07/app.log` 出现 `[dasep-host]` 装配行 + 各插件 `已加载` 行。
- dev:all 三进程拉起：host（UI ws 3188 OPEN）+ DSH（19387 OPEN）+ 桌面壳；端口验证通过后清理。
- 已知噪音：~~单机未挂 dasep-doc-engine 时，doc-pipeline 全量扫描会刷大量
  「解析器实现未注册：ParserKind=node」ERROR（降级行为，非错误），日志量会很大，属预期。~~
  **已被 §16 修复**（doc-pipeline 默认关闭，不再全量扫）。

---

## 16. doc-pipeline 扫描默认关闭 + UI 动态启停（2026-10-07）

### 16.1 问题

宿主启动后 doc-pipeline **立即全量扫描 + 每小时定时**，且配置层无 off：

- `personal.dir` 缺省 `process.cwd()`（宿主 cwd=仓库根）→ 扫整个仓库（15301 文件）；
- `startScanning` 无条件首扫 + `interval` 缺省 3600s 挂 `everyInterval` 定时器；
- 单机未挂 `dasep-doc-engine` 时，每个文件 `ParserKind=node` 无实现 → 逐文件 ERROR 刷屏
  （降级行为，但噪音巨大）。

### 16.2 方案（personal / tenant 各自独立，默认关，UI 打开才扫）

| 层 | 改动 |
|---|---|
| 契约 | `dasep-common/src/doc/pipeline.types.ts`：`DocSourceConfig.enabled?: boolean`（缺省/false=**关闭**：不首扫、不建定时器、不 watch） |
| 插件 | `dasep-doc-pipeline/src/service/scheduler.ts`：`startScanning` 只启动 `enabled===true` 的 scope；模块级 `activeScans Map<scope, cleanup>`；新增 `startScopeScanning` / `stopScopeScanning` / `isScopeScanning`（幂等） |
| 入口 | `sections/service.ts` + `index.ts` 导出 `setDocScanEnabled(ctx, scope, enabled)`——**启动扫描的唯一入口**，返回 `{scope, enabled: 是否在扫}` |
| 配置 | 仓库 `config/app.json` `docPipeline.personal/tenant` 各加 `"enabled": false` |
| 宿主 | `host/bin/start-host.ts`：`configDir = resolveConfigDir()`（dev 读仓库 config）；装配后 `ctx.provide('dasepDocScan', { setEnabled, status, config })` 暴露给 UI |
| 启动 | `scripts/dev-all.js`：host guard `env: { DASEP_ENV: 'dev' }`（否则 resolveConfigDir 回落 `~/.dasep/config`，读不到仓库开关） |

UI 消费点（后续接）：`ctx.dasepDocScan.setEnabled('personal', true)` → 该 scope 首扫+周期+watch；
`status(scope)` 回显；`config()` 拿当前生效配置（含 enabled）。

### 16.3 落地与验证

- 宿主启动（DASEP_ENV=dev）：日志
  `[doc-pipeline] personal 扫描未启用（enabled=false，默认关闭），跳过调度` + 同款 tenant 行 +
  `doc-pipeline 扫描控制已暴露（…personal=false tenant=false）`，**无全量扫描**。
- 动态启停（`scripts/verify-docscan.ts`，与宿主同一批方法）：
  `enable personal → true → disable → false`；`enable tenant → true → disable → false`；双 scope 独立。

### 16.4 本轮教训（重复踩点）

1. **loader 是 dist 优先**（`resolvePluginEntry`：`<plugin>/dist/index.js` 存在就用 dist）——
   改插件 src 后必须重建 dist 才在宿主生效。构建：`node node_modules/typescript/bin/tsc -p <plugin>/tsconfig.json`
   （或根 `pnpm build:plugins` 全量）。
2. **cleanup 表里 push 的是函数不是返回值**：`cleanup.push(startScopeScanning(...))` 会 push 一个 boolean，
   插件 stop 时对 boolean 调用抛 TypeError（编译期 TS2345 直接报）——插件级清理应
   `cleanup.push(() => stopScopeScanning(ctx, 'personal'))`。
3. **宿主注入的 `ctx.dasepConfig` 是 `createConfigStore`（IAppConfigStore，`read(section)`），
   不是 `createConfigService`（IConfigService，`readGlobal()` 无参）**——验证脚本照抄宿主注入
   方式，否则 `ctx.dasepConfig.read is not a function`。

---

## 17. 侧栏「…」菜单：`打开所在文件夹` + 浮层被滚动容器裁切（2026-10-09）

### 17.1 症状与定位

需求是「左侧栏 › 工作空间 › 行内『…』里加『打开所在文件夹』，打开工作空间目录」。查下来两件事：

- **该菜单项早已实现**：`AiSidebarWorkspaces.tsx` 的 `revealWorkspace` →
  `session/openWorkspacePath`（`action:'reveal'`，客户端形参名对齐 `@Remote` 签名）。真机直接打这个
  RPC 返回 `{"opened":true}` 并真的弹出资源管理器 → **后端链路没问题**（DSH 的 `session-controller`
  已在 active-packages 里，`verifyDesktopPath` 对 workspace 路径也放行）。
- **真正的问题是浮层定位**：`.ws-wrap` 是 `overflow-y: auto` 的滚动容器，而 `.sess-menu` 是
  `.ws-head` 内的 `position: absolute`。**靠近底部的行点开「…」，菜单整块被容器 overflow 裁掉**
  （实测 `menu.bottom 795 > wrap.bottom 746`）→ 用户视角就是「点了没反应 / 这个按钮没实现」。
  同理：菜单项虽在源码里（今天 17:36 的 `desktop logic` 提交），但 `dist/` 是 gitignore 的构建产物，
  没重新 build 时页面加载的仍是旧产物 —— 两个原因叠加，才会被当成「功能没做」。

### 17.2 修法（沿用 ChatHistory 已确立的 `position: fixed` 模式）

- `MoreMenu` 新增可选 `anchor?: HTMLElement`：给了就改用 **`position: fixed`** 贴锚点定位 ——
  `useLayoutEffect` 量尺寸后自动**上翻**（下方放不下且上方更宽裕时）+ **夹进视口**，
  并监听 `scroll`(capture=true，内层容器滚动也能收到) / `resize` 跟随；量完前 `visibility: hidden`
  防首帧闪（`useLayoutEffect` 在 paint 前跑完，不会抖）。
  fixed 定位**天然不受祖先 overflow 裁切**，因此不需要 Portal —— 也就**不改变调用方的
  「点击外部关闭」判定**（菜单仍是原 DOM 后代，`rowRef.contains()` 照旧成立）。
- 传 `anchor` 的两处：`AiSidebarWorkspaces`（工作空间行「…」）、`SessionRow`（会话行「…」，
  同一个滚动容器、同样的 bug）。`ChatHistory` 原本就自己算 fixed 坐标，未动。

### 17.3 验证

- 新探针 `.workbuddy/verify-workspace-reveal-menu.mjs`（headless Chrome + CDP 打真实页面）：
  点「…」→ 断言菜单含「打开所在文件夹」「移除空间」、**未被滚动容器裁切**、**完整落在视口内**、
  点击后菜单收起且无控制台报错。`--legacy` 会把浮层强行还原成相对定位，用来证明探针**有咬合**
  （旧实现下「未被裁切」这条必然失败）。
- ⚠️ 写侧栏 UI 探针的坑：侧栏在 DOM 里**有两份**（桌面侧栏 + 离屏的移动抽屉
  `transform: translateX(-105%)`），`querySelectorAll` 会同时命中 → 必须按
  `getBoundingClientRect().left >= 0` 过滤出可见元素，否则会点到离屏副本、量出负坐标，
  误判成「定位算错了」。

---

## 18. 「打开所在文件夹」语义纠正 + Explorer 窗口前置（2026-10-09 续）

### 18.1 症状

功能已能开窗，但用户反馈两点：

1. **停在上一层**：窗口开在父目录里、目标文件夹被**选中**，并没有「进入」目标目录；
2. **窗口在后面**：资源管理器确实开出来了，但被桌面程序窗口盖住，不抢前台。

### 18.2 根因

- 症状 1 = `explorer.exe /select,<路径>` 的**固有语义**：`/select` 就是「打开**父目录**并在其中选中该项」。
  「打开所在文件夹」在目录场景下要的是**进入该目录**，用 `/select` 属于选错了开关。
- 症状 2 = Windows 的**前台锁定**（Foreground Lock）：由**后台进程**（无窗口的 DSH node 宿主）
  发起的 GUI 子进程不能抢前台（`SetForegroundWindow` 被拒，只在任务栏闪烁）。
  桌面壳有前台窗口，它调用才会生效。

### 18.3 修法（按运行环境分两条路）

- **语义（两路共用）**：`dasep-core/src/tools/reveal-path.ts` 的 `revealCommand` 加 `isDirectory` 分流 ——
  目录 `explorer.exe <路径>`（进入该目录）、文件 `explorer.exe /select,<文件>`（在所在目录中选中）；
  macOS `open <目录>` / `open -R <文件>`；Linux `xdg-open <目录>`。
- **桌面壳（Tauri）**：新增命令 `reveal_path`（`dasep-desktop/src-tauri/src/desktop/reveal.rs`，注册于
  `lib.rs` 的 `generate_handler!`）：起 `explorer.exe` 后轮询 `EnumWindows`，找标题以「目录名」开头的
  可见窗口 → `ShowWindow(SW_RESTORE)` + `SetForegroundWindow` 提到最前。依赖
  `windows-sys = "0.61"`（仅 `cfg(windows)` 目标；feature = `Win32_Foundation` +
  `Win32_UI_WindowsAndMessaging`）。
- **前端路由**（`AiSidebarWorkspaces.tsx` 的 `revealWorkspace`）：`__TAURI_INTERNALS__` 存在（桌面壳内）
  → `invoke("reveal_path", { path })`；否则（浏览器打开 DSH 页面）→ 回退 `dasep/fs/revealPath` 工具桥。
  Tauri 命令报错（旧壳 / 命令未注册）也会自动回退到桥 —— 保证两条路都能开窗，只有前置能力有差异。

### 18.4 验证

- 能力层（`dasep-core`）：探针 `.workbuddy/verify-reveal-path.mjs` 断言
  `command` **不含** `/select,` + **可见窗口标题 = 目标目录名**（真机实测 `rvp_xxx [ master ↓0 ↑0 ]`）；
  `--legacy` 用旧写法复现「未进入目标目录」（咬合证明）。
- 信封层：同一探针起最小 http server 复刻 `dasep-tools` 装配，POST 信封 → `{ok:true,value:{ok:true}}`。
- 边界：空路径 / 不存在路径 → `ok:false` + `error`（不静默）。
- Rust 源码：`rustc --emit=metadata`（**不需要链接**）单独校验 Win32 调用与类型（`exit 0`）。

### 18.5 本机环境踩坑

- **`link.exe` 选错**：Git Bash 的 `/usr/bin/link.exe` 是 **coreutils 的 `link`**，不是 MSVC 链接器 ——
  cargo 会报 "link.exe returned an unexpected error / 请安装 VS build tools"。真 MSVC 在
  `C:\Program Files (x86)\Microsoft Visual Studio\2022\BuildTools\VC\Tools\MSVC\14.44.35207\bin\Hostx64\x64`；
  要么走 `vcvars64.bat`，要么显式设 `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER` + `LIB` / `INCLUDE`。
- **沙箱拒绝执行新编译出的 build script**（`os error 5 拒绝访问`）→ `cargo check` 在本会话内走不完；
  Rust 侧改用 `rustc --emit=metadata` 校验（见 18.4）。
- **`windows-sys` 0.6x 挪了 core 类型**：`BOOL` 在 `windows_sys::core`，
  `HWND` / `LPARAM` / `TRUE` 仍在 `Win32::Foundation`；`GetWindowTextW` 的缓冲参数是 `core::PWSTR`（= `*mut u16`）。

---

## 19. 「运行不起来了，还没有错误信息」= 子进程输出没回显（2026-10-09 续）

### 19.1 症状

加完 18 节的 Tauri 命令后用户反馈：**桌面版起不来了，而且没有任何错误信息**。

### 19.2 根因（两个叠加）

1. **真的编译失败**：`error[E0432]: unresolved import windows_sys::Win32::Foundation::BOOL`
   —— `windows-sys` 0.6x 把 `BOOL` 挪到了 `windows_sys::core`（见 18.5），`reveal.rs` 的 import 路径没跟上。
   日志时间线可证：23:28 / 23:31 两次该错误；23:41 那次用户等不及（编译没完）按了 Ctrl+C。
2. **错误压根不到终端**：`ProcessGuard` **不传 `onLine` 时只把子进程输出写进 logger（= 日志文件），
   不打印到终端**（`ProcessGuard.ts` 的 default onLine → `fallbackLine` → `logger.info/warn`）。
   `dsh` 守卫自己写了 `console.log` 才有输出；`host` / `desktop` 两个守卫没写 →
   **cargo 的编译错误永远只落在 `~/.dasep/logs/<date>/app.log`**，终端一片安静。
   于是「编译失败」被感知成「运行不起来 + 零错误信息」。
3. （同类触发器）**残留 Vite 占着 1420** 也会让壳启动失败（`Error: Port 1420 is already in use` →
   `beforeDevCommand terminated with a non-zero status code`），这是修复前**同样静默**的另一种表现。

### 19.3 修法

- `reveal.rs`：`use windows_sys::core::BOOL;`（`HWND`/`LPARAM`/`TRUE` 仍在 `Win32::Foundation`）。
- `scripts/dev-all.js` 新增 `consoleMirror(name, logger, { stripProgress })` 并挂到 **`host` 与 `desktop`** 两个守卫：
  - 输出**同时**回显终端（stdout→`console.log`、stderr→`console.error`）与写日志文件（与 `dsh` 守卫一致）；
  - 先剥 ANSI（cargo 用 `--color always`，行里夹 `\x1b[1m\x1b[96m Building\x1b[0m …`，
    不去色连 `Building [` 都匹配不上）；
  - `stripProgress=true`（仅 desktop）丢弃 `Building [===>] n/m: xxx` 纯进度片段 ——
    \r 原地刷新会把多次刷新攒进同一「行」，不过滤会刷屏并淹没真正的错误。

### 19.4 验证

- **咬合（决定性）**：在 `reveal_path` 里注入 `compile_error!("__probe_reveal_visible_error__")` →
  终端立刻出现 `[dasep-desktop] error: … --> src\desktop\reveal.rs:26:5` +
  `error: could not compile \`dasep-desktop\` (lib) due to 1 previous error`；还原后恢复
  `Finished dev profile … in 18.96s` → `Running target\debug\dasep-desktop.exe`。
- 进度条过滤用日志里的**真实字符串**（含 ANSI）单测：纯进度 DROP、`Compiling`/`error`/`-->` KEEP。
- 干净启动一轮：进度条泄漏 `grep -c "Building \["` = **0**，`Finished … in 2.11s` → `Running …`。
- 界面体检探针 `.workbuddy/probe-app-boot.mjs`（headless Chrome + CDP 打开壳实际加载的 `:1420`）：
  标题 `DASEP`、`body.innerHTML` 32k、可见文本 851 字，除一条 favicon 404 外**无控制台错误/异常**。

### 19.5 教训

- **给 ProcessGuard 加子进程就顺手加 `onLine`**，否则「失败」和「没跑」在终端上长得一模一样。
- 排查这类「无输出」问题时，`~/.dasep/logs/<date>/app.log` 才是第一现场（终端可能是空的）。

## 20. 「添加自定义模型」：本地可配 Key + 「测试连接」永远失败（2026-10-10）

### 20.1 诉求

1. 「添加自定义模型」选**本地**时也要有 API Key 输入框（与云端一样），**可留空**；
   填了就要跟云端一样存进凭证库。
2. 「测试连接」不工作 —— 用户原话：「你是拿着 token 去测试的吗？」

### 20.2 症状与定位（真机 RPC 实测）

对运行中的 DSH 直接打 `llm/discoverModels`（探针 `.workbuddy/probe-discover-models.mjs`）：

| 请求 | 实测结果 |
|---|---|
| `{provider:'ollama'}` | ✗ `pi-ai ships no catalog for provider "ollama" … set a baseURL` |
| `{provider:'zhipu'}` | ✗ 同上（**zhipu 在 `llm/listConfigurableProviders` 的 42 条里，却没有自带模型清单**）|
| `{provider:'zhipu', baseURL:…}` | ✗ `… answered 401; check the API key`（**没带 Key**）|
| `{provider:'deepseek'}` | ✓ 直接返回 catalog 清单（pi-ai 内部短路，零网络）|

两条根因：

1. **前端把「目录路由」的请求削成了只报 `provider`**（`useConfiguredModels.testModel` 里那条
   `catalogRoute ? { provider } : {…}` 捷径，来源是原生 `ModelListEditor` 对 catalogProvider 的调法）。
   它默认「目录里的路由一定有自带清单」—— 实测不成立：42 条目录路由里相当一部分
   （`zhipu`、以及几乎全部本地意向的路由）只有 provider 元数据、没有模型清单。
   于是那条捷径**同时丢掉了 baseURL 与用户刚输入的 Key** → 用户看到的就是
   「测试连接永远失败，而且看起来根本没拿 Key 去测」。
   ⚠️ 由此修正 §119 的旧结论：「pi-ai 认识这个 provider」≠「pi-ai 有它的模型清单」。
2. **弹窗对目录路由不填端点**（`isCatalogRoute ? ""`），而提交语义又要求「未动过的目录端点不写」，
   所以「测试」连一个可问的地址都拿不到。

### 20.3 修法

- `components/setting/AddModelDialog.tsx`
  - API Key 输入框**云端 / 本地一律显示**：`ProviderOption.needsKey` 降级为「只决定文案与占位符」
    （`false` = 可选，提示「本地服务通常不校验 Key；填了会和云端一样存进凭证库」），
    `draft.apiKey` 的收集逻辑本来就不分 kind，所以**存 Key 那条链一行没改**（照走 `credentials/set`）。
  - 新增 `buildTestDraft()`：**测试专用草稿**，端点取「用户填的」否则退回内置清单里的默认端点；
    提交仍走 `buildDraft()`（未动过的目录端点留空，不覆盖目录）。按钮禁用与 tooltip 同步改用
    `probeEndpoint`。
- `hooks/useConfiguredModels.ts`
  - `testModel` 删掉「目录路由只报 provider」的捷径，一律带上 `provider` + `baseURL` + `api` + `apiKey`
    （自带清单的路由仍会在 pi-ai 内部短路，行为不变）。
  - 失败文案剥掉 RPC 前缀：`probeMessage()` 把 `dsh rpc <endpoint>: …` 还原成宿主的原话。

### 20.4 验证（`.workbuddy/verify-add-model-local-key.mjs`，9/9）

headless Chrome 驱动真实页面（点设置 → 模型与智能 → 个人自定义模型 → 添加自定义模型），
同时起一个**假 OpenAI 兼容端点**（`:18099/v1/models`，要求 `Bearer testkey-123`，否则 401）：

- **UI**：切「本地」后 `input[type=password]` 仍存在，文案已是「可选」。
- **正例**：本地 + 自定义路由 + 假端点 + Key → 「连接成功 · 端点报出 2 个模型」，
  假端点侧日志确认收到 `authorization=Bearer testkey-1…`。
- **反例**：清空 Key 再测 → 假端点收到 `authorization=(无)` → UI 显示
  `http://127.0.0.1:18099/v1/models answered 401; check the API key`（证明 Key 真随请求发出）。
- **云端目录路由**：选智谱 + 模型名 → 结果从 `ships no catalog` 变成
  `https://open.bigmodel.cn/api/paas/v4/models answered 401; check the API key`（端点被真问过）。
- 回归：`verify-model-storage-native.mjs` 62/62（写路径未受影响，跑完两个命名空间 user 段与跑前逐字一致）。

### 20.5 教训

- 「测试连接」失败时先分辨**两类错**：`ships no catalog` / `no discovery registered` 是**压根没请求**
  （配置/接线问题），`answered 4xx` / `could not reach` 才是**请求发出去了**（凭据/网络问题）。
- 前端对宿主能力做「聪明削减」时要留退路：目录路由的『自带清单』是**可选的**而非保证，
  削减掉的字段恰恰是它没有清单时唯一的活路。




