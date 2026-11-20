# DASEP 工具 API —— 壳 UI ↔ 桌面后台调用标准

> 本文档是**唯一权威入口**：定义「DASE Desktop 页面（`dasep-desktop/src`）↔ 我们的桌面后台能力」的
> 调用面、分层与**新增功能的维护步骤**。随功能持续更新；新增/修改端点时**必须同步本文件**。

## 1. 定位与原则

- **是什么**：一套**我们自己的、独立的** API，让壳 UI（自研 React 页面）调用桌面后台能力
  （如按日期压缩日志并上传云端、后续的各类业务功能）。
- **独立于 DSH 既有机制**（用户明确约束）：不借用官方 `@Remote` 控制器、`ctx.http` 等 DSH 运行时设施；
  不挂在 DSH 官方 channel（session/workspace/…）下。
  **唯一例外**：鉴权裁决借 `connection.requestRejection()`（我们的路由前缀更长，官方那条带鉴权的
  路由永不命中我们 —— 不借就没有任何鉴权），见 **§4**。
- **风格与 DSH 统一**：信封格式与端点命名和官方一致——
  - 请求：`POST /api/dasep/<method>`，body `{ type:'client-request', rpcId, method:'dasep/<ns>/<method>', payload:{ args:{...} } }`
  - 响应：`{ type:'server-response', rpcId, result:{ ok:true, value } | { ok:false, error:{ code, message, details } } }`
  - 因此页面侧**复用** `src/services/rpc.ts` 的解析逻辑，前端无需差异分支。
- **为什么独立**：DSH 是我们**承载宿主**（vendor 只读），不是我们的业务运行时；
  能力实现放在我们自己的 dasep-core，DSH 插件只做薄装配，未来可平移给 Tauri IPC 等其它宿主。

## 2. 架构分层（新增功能照此落地）

```
┌───────────────────────────────────────────────────────────────────────────┐
│ 页面  dasep-desktop/src/App.tsx  （自研 React，按钮 + 输入 + 回显）       │
│   │ 只调 src/services/client.ts（createRpcClient 统一适配层）             │
│   ▼                                                                       │
│ src/services/client.ts —— createDshClient(官方) + createDasepClient(工具) │
│   │ POST /api/dasep/<method>   （Vite dev 代理 / 生产同源 18818）         │
│   ▼                                                                       │
│ DSH webserver（18818）→ prefix 路由 /api/dasep/*                          │
│   │ ① 鉴权：connection.requestRejection(req)  → 403 栅栏 / 401 无 cookie  │
│   │ ② 由 dasep-tools 插件注册（dasep-desktop/host/dasep-tools.ts）        │
│   ▼                                                                       │
│ 信封适配（解析 client-request → 分发 → 回 server-response）               │
│   │                                                                       │
│   ▼                                                                       │
│ 能力实现  dasep-core/src/tools/dasep-tools-controller.ts                  │
│   │（channel/method 表，与宿主解耦；内部调 core 各能力模块）              │
│   ▼                                                                       │
│ 业务能力  dasep-core/src/logs/upload.ts 等（契约在 dasep-common）         │
└───────────────────────────────────────────────────────────────────────────┘
```

| 层 | 位置 | 职责 |
|---|---|---|
| 契约 | `dasep-common/src/types/dsh-tools.types.ts` | channel/method 常量、请求/响应 DTO、信封类型 |
| 能力实现 | `dasep-core/src/tools/dasep-tools-controller.ts` | 方法表 + handler（调 core 能力模块，失败不抛、落日志带 stack） |
| DSH 装配 | `dasep-desktop/host/dasep-tools.ts` | cordis 插件：`dasepWebServer.register({kind:'prefix', path:'/api/dasep'})`（DSH 官方注册名 `webServer` 经 cordis 注入，插件内 dasep 前缀别名消费）+ **`connection` 鉴权前置**（§4）+ 信封解析 |
| 注册 | `dasep-desktop/host/dasep-frontend.patch.yml` | overlay 的 `dasep-tools` 行（insert 插件） |
| 页面适配 | `dasep-desktop/src/services/client.ts` + `types.ts` | RpcClient（createRpcClient 组合：DshClient 官方 + DasepClient 工具；页面只碰这一层） |
| 配置传递 | `scripts/dev-all.js` | DSH 子进程注入 `DASEP_CONFIG_DIR`（dev=仓库 config） |

## 3. 已定义方法

### `dasep/logs/uploadDay` —— 按日期压缩日志目录并上传 SaaS

- **能力**：`dasep-core/src/logs/upload.ts` 的 `uploadDayLogsToSaaS`（探测 7-Zip/bsdtar/zip/unzip/node-zip → 压缩 `~/.dasep/logs/<dateKey>` → POST 到 `{saas.baseUrl}/api/v1/logs/bundles/upload`）。
- **请求 args**：`{ date: string }`——支持 `2026-10-07` / `2026-10-7` / `2026/10/7`（真实日期校验，归一为 `YYYY-MM-DD`）。
- **响应 value**（`UploadDayLogsResult`，契约在 `dasep-common/src/archive/archive.types.ts`）：
  `ok / dateKey / logDir / dirExists / archivePath / tool / compressed / uploaded / entries? / bytes? / error?`
  - 目录不存在 / 压缩失败 / 上传失败**都不抛**（ok/compressed/uploaded 分开返回，错误带原因）。
- **上传基址**：`saas.baseUrl` 配置驱动（dev=`http://127.0.0.1:8787`，见 `dasep-core/src/config/saas-base.ts`）。

### `dasep/log/write` —— 前端（WebView）日志落盘

- **能力**：工具控制器 `log/write` handler → 按 entry.scope 派生 `ILogger`（进程级默认 logger，DSH 进程由 `dasep-logging` 插件绑定 FileLogStore）→ 落 `~/.dasep/logs/<日期>/app.log`。
- **为什么存在**：前端跑在 WebView（浏览器 realm），**没有文件系统、也没有 `ctx: DasepContext`**——`ctx` 只存在于 Node 进程内的插件作用域。前端唯一落盘通道就是这条 RPC（见 `log.zh.md` §7.2）。
- **请求 args**：`{ entries: DasepLogEntry[] }`，每条含：
  - `level`：`debug | info | warn | error`（trace 不收）；
  - `scope`：建议 `dasep-ui.<模块>`（如 `dasep-ui.settings`）；
  - `message`：人读消息；
  - `op?`：操作名（add/remove/update/config/read/write/load/apply/open/upload…）；
  - `where?`：所在文件/类/方法（如 `settings/ModelSettings.tsx#addModel`）；
  - `fields?`：结构化字段（`Error` 先在前端经 `errorFields()` 展开为 `{name,message,stack}`）；
  - `ts?`：前端产生时刻（落盘行里带 `clientTs`）。
  - `op` / `where` / `clientTs` 会并入落盘行的结构化字段（检索「操作 + 所在文件方法」直接 grep）。
- **响应 value**（`DasepLogWriteResult`）：`{ ok, written, error? }`——**不抛**；单条脏数据（null / 缺 message）静默跳过，不让整批失败。
- **前端侧统一入口**：`dasep-desktop/src/services/log.ts` 的 `uiLogger(scope)`（批量节流 + console 镜像 + pagehide 时 `sendBeacon` 兜底 + `window.onerror`/`unhandledrejection` 全局拦截）。**业务代码不要直接拼 RPC**，一律 `uiLogger` / `uiLogError` / `loggedThrowUi`。
- **注意（防递归）**：`src/services/rpc.ts` 与 `src/services/log.ts` 内部**禁止**再调 uiLogger——logger 自身走 RPC，会成环。

## 4. 鉴权：自有路由如何接入 DSH 的 token / cookie 体系

### 4.1 为什么必须自己调（不是「忘了加」）

DSH `webServer.match()` 的匹配顺序是 **exact 表 → 前缀表取最长匹配**（`host/webserver/src/index.ts`）。
官方那条带鉴权的路由是 `connection` 注册的 **prefix `/api`**（长度 4）；我们的是 `/api/dasep`、
`/api/dasep-workspaces`、`/api/dasep-config`（都更长）——**官方路由永远不会命中我们**，
它内部的 `connection.admit()`（Host/Origin 栅栏 + 浏览器 cookie）自然也就跑不到。
「不冲突」是真的，但**鉴权必须自己补**，否则任意本机进程 / 任意网页都能直连读写。

```ts
export const inject = ['webServer', 'connection']       // ① 加 connection
// handler 最开始（先于 method / body 解析）：
const rejected = dasepConnection.requestRejection(r)    // ② 与官方同款裁决
if (rejected !== undefined) {
  s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
  s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
  return
}
```

`ConnectionTrustRequest` 只要求 `{ headers }`，Node 的 `IncomingMessage` 天生满足 → 直接把 `req` 传进去，无需适配层。
三个桥（`dasep-tools` / `dasep-workspaces` / `dasep-config`）各约 8 行；响应体沿用官方的纯文本
`unauthorized` / `forbidden`（前端 `createDshRpc` 对非 2xx 抛 transport failure，且已有一次性 401 重试）。

### 4.2 借用范围（与「独立」原则的关系）

- **只借「鉴权裁决」这一层**：`connection.requestRejection()` 的返回值（401 / 403 / undefined）。
  传输、信封、端点命名、能力实现仍然完全是我们自己的 —— §1 的独立性约束为此把「connection 鉴权」从禁用清单里划掉。
- 不引入 DSH 的 `@Remote`、不挂官方 channel、vendor 一行不改。

### 4.3 两段裁决各管什么

| 顺序 | 判据 | 拒绝码 | 挡的是什么 |
|---|---|---|---|
| 1 | Host 必须是 loopback（或声明的 `trustedHosts`）；`sec-fetch-site: cross-site` 直接拒；带 Origin 时必须与 Host 同源 | **403** | DNS rebinding、跨站 CSRF |
| 2 | authority 绑定的签名 cookie（`dsh-auth-<sha256(authority)>`，HttpOnly + SameSite=Strict） | **401** | 未持有会话的任意本地进程 |

cookie 由 `dasep-frontend` 的 fallback 座位在 `GET /?token=…` 时经 `connection.authorizeIndex` 铸造
（⚠️ token 只在 DSH 进程内存，唯一出口是启动时打印的 `dasep-frontend: http://127.0.0.1:<port>/?token=…`）。

### 4.4 三条链路 cookie 从哪来

| 链路 | 何时 | cookie 来源 |
|---|---|---|
| dev（Vite :1420） | `pnpm dev:all` | `vite.config.ts` 的 `dshApiProxy` 在 **Node 侧**读 `~/.dasep/dsh/last-url.txt` 做 token→cookie 交换，再附到转发请求（浏览器侧无感、无 CORS） |
| 生产（壳内同源 18818） | 打包后 | 页面经 `?token=…` 导航 → cookie 落到 18818 这个 authority → 同源 fetch 自动携带 |
| 脚本 / curl | 调试 | 先 `GET http://127.0.0.1:18818/?token=<last-url.txt 里的>` 拿 `set-cookie`，再带上 |

⚠️ **生产必须先解决「页面同源」**：若壳直接加载 `tauri://localhost`（bundled dist），相对 `api/...`
到不了 DSH；而且 `tauri://` → `127.0.0.1` 属 cross-site，栅栏会直接 403（传 token 也救不了，还会撞 CORS）。
正解：让窗口**导航到 DSH 打印的 `http://127.0.0.1:<port>/?token=…`**（同源，cookie 自动生效），
或在壳内起本地代理（复刻 `dshApiProxy`）。

### 4.5 验证

- `node .workbuddy/verify-bridge-auth.mjs`（真机 18 项）：三个 channel + 官方通道对照，逐条覆盖
  ① 无 cookie→401 ② 带 cookie→200 ③ 他域 Host→403 ④ `sec-fetch-site: cross-site`→403 ⑤ 带 cookie 但他域 Origin→403。
- mock ctx 形态的装配探针（`scripts/verify-tools-api.mjs`、`.workbuddy/verify-dasep-config-bridge.mjs`）
  的 fake ctx 里必须提供 `connection.requestRejection`（否则插件取服务即抛）。

### 4.6 `/mcp`（MCP 出站）—— 同一裁决 + Bearer 补位

`dasep-business` backend 在**同一个 webserver** 上另挂一条前缀路由 `/mcp`（Streamable HTTP，
实现见 `dasep-modules/dasep-business/backend/src/mcp/{http,outbound}.ts`）。它不属于本文件的
`/api/dasep/*` 信封体系，但**鉴权完全照抄 §4.3**，因此单列在这里：

| 顺序 | 判据 | 拒绝码 | 说明 |
|---|---|---|---|
| 1 | 同 §4.3：Host/Origin 栅栏 + authority 绑定 cookie | **403 / 401** | 直接调 `connection.requestRejection(req)`，与三个桥逐字相同 |
| 2 | **仅当第 1 段给 401** 才认 `Authorization: Bearer <mcp token>` | **401** | 外部 MCP 客户端（Inspector / Claude Code）不走浏览器换 cookie 的流程 |

- **为什么不能只共用 DSH 的 token**：`browser-auth.ts#authenticateApi` **只读 cookie、不读
  `Authorization`**（源码事实），外部客户端拿不到 cookie，所以必须补一段 Bearer。
- token 由本机签发在 `~/.dasep/mcp/token.json`（**0600**，首次使用自动生成，二次读取不换）；
  与网页登录**互不绑定** —— 轮换它不影响登录态，但会让所有已配置客户端同时失效，故设置页只读、无「重置」。
- **fail-closed 两条**：`requestRejection` 未注入（`connection` 未装配）时按**未认证**处理，
  不能当作放行；写操作的审批闸门在出站层，没注入闸门就**拒绝执行**，不会被外部入口绕过。
- 语义裁剪：`POST` 收 JSON-RPC（`initialize` / `tools/list` / `tools/call`，通知回 202，
  `Accept: text/event-stream` 时回单帧 SSE）；`GET` 回 **405**（不提供 server→client 推送流）；`DELETE` 回 204。

## 5. 新增功能的标准步骤（本文档核心，持续维护）

1. **契约**：`dasep-common/src/types/dsh-tools.types.ts` 加方法常量（`DASEP_TOOLS_METHODS`）+ 请求/响应 DTO；
2. **能力实现**：`dasep-core/src/tools/dasep-tools-controller.ts` 方法表加一个 handler
   （调 core 已有能力模块；参数校验、失败不抛、落日志带 stack）；
3. **页面适配**：`dasep-desktop/src/services/types.ts` 镜像 DTO → `client.ts` 加一个方法（标准信封一行）；
4. **UI**：`dasep-desktop/src/App.tsx` 加交互区块（参考「日志压缩上传」卡片）；
5. **验证**：`pnpm dev:all` 后页面实测；或 Node 探针直连（见 §6）；
6. **文档**：本文件 §3 补方法说明。

> 不需要改：`dasep-tools.ts`（信封适配已通用）、patch 注册行（插件已挂载）、dev-all（env 已注入）。
> 新能力若依赖新包：按 `config/dsh-web-pkgs.json` 的 all→active 拷贝（DSH 官方端点才需要；
> 我们自己的工具 API 不依赖 DSH 包，通常无需动）。

## 6. 验证方式

- **页面实测**：`pnpm dev:all` → 首页「日志压缩上传」卡片输入日期 → 观察压缩/上传结果与 RPC 链路日志。
- **Node 探针**（等 DSH 就绪后，另开终端）。**注意：现在需要 cookie**（§4），裸 curl 会得到 401：
  ```bash
  # 1) 用 last-url.txt 里的 token 换 cookie（-c 存 cookie jar，-L 跟随 303）
  curl -s -c /tmp/dsh.cookie "http://127.0.0.1:18818/?token=<last-url.txt 里的 token>" > /dev/null
  # 2) 带 cookie 调用
  curl -b /tmp/dsh.cookie -X POST http://127.0.0.1:18818/api/dasep/logs/uploadDay ^
    -H "content-type: application/json" ^
    -d "{\"type\":\"client-request\",\"rpcId\":\"v-1\",\"method\":\"dasep/logs/uploadDay\",\"payload\":{\"args\":{\"date\":\"2026-10-07\"}}}"
  ```
  期望：`{"type":"server-response","rpcId":"v-1","result":{"ok":true,"value":{...,"compressed":true,...}}}`。
  无 cookie → `401 unauthorized`（纯文本）。未激活 / 未知方法：HTTP 200 + `result.ok=false` + `error.code`（`UNKNOWN_METHOD` 等）。
- **能力单测**：`node scripts/verify-log-upload.mjs [日期]`（core 压缩上传全链路，不经 DSH）。
- **鉴权回归**：`node .workbuddy/verify-bridge-auth.mjs`（§4.5）。

## 7. 关键约束（历史沉淀，勿破）

- vendor `deepseek-harness` 源码**一行不改**；UI 代码全在 `dasep-desktop/src`。
- 本 API **不借用**官方 `@Remote` / `ctx.http`；channel 固定 `dasep`，避免与官方冲突。
  ⚠️ 但**鉴权必须借** `connection.requestRejection`：`/api/dasep/*` 在 webserver 里**最长前缀优先**，
  官方带鉴权的 `/api` 路由不会命中我们 —— 「不冲突」的另一面就是「也不会被官方保护」。见 §4。
- `~/.dasep` 由代码自动维护（删掉后 `pnpm dev:all` 自愈），**不手改**；配置改在仓库侧。
- 页面 ↔ 后台的所有**通知/审批**类下行消息走 `UIWsServer`（3188，`UiMessageBus` 上抛）；
  工具 API 是**请求-响应**上行，两者互不混用。
- 所有 catch 落日志（带 stack / 代码行），日志统一 `~/.dasep/logs/<日期>/app.log`。
