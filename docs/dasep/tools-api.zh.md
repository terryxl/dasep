# DASEP 工具 API —— 壳 UI ↔ 桌面后台调用标准

> 本文档是**唯一权威入口**：定义「DASE Desktop 页面（`dasep-desktop/src`）↔ 我们的桌面后台能力」的
> 调用面、分层与**新增功能的维护步骤**。随功能持续更新；新增/修改端点时**必须同步本文件**。

## 1. 定位与原则

- **是什么**：一套**我们自己的、独立的** API，让壳 UI（自研 React 页面）调用桌面后台能力
  （如按日期压缩日志并上传云端、后续的各类业务功能）。
- **独立于 DSH 既有机制**（用户明确约束）：不借用官方 `@Remote` 控制器、`ctx.http`、
  `connection` 鉴权等 DSH 运行时设施；不挂在 DSH 官方 channel（session/workspace/…）下。
- **风格与 DSH 统一**：信封格式与端点命名和官方一致——
  - 请求：`POST /api/dasep/<method>`，body `{ type:'client-request', rpcId, method:'dasep/<ns>/<method>', payload:{ args:{...} } }`
  - 响应：`{ type:'server-response', rpcId, result:{ ok:true, value } | { ok:false, error:{ code, message, details } } }`
  - 因此页面侧**复用** `src/dsh/rpc.ts` 的解析逻辑，前端无需差异分支。
- **为什么独立**：DSH 是我们**承载宿主**（vendor 只读），不是我们的业务运行时；
  能力实现放在我们自己的 dasep-core，DSH 插件只做薄装配，未来可平移给 Tauri IPC 等其它宿主。

## 2. 架构分层（新增功能照此落地）

```
┌──────────────────────────────────────────────────────────────────┐
│ 页面  dasep-desktop/src/App.tsx  （自研 React，按钮 + 输入 + 回显）  │
│   │ 只调 src/dsh/client.ts（createRpcClient 统一适配层）            │
│   ▼                                                                │
│ src/dsh/client.ts —— createDshClient(官方) + createDasepClient(工具) │
│   │ POST /api/dasep/<method>   （Vite dev 代理 / 生产同源 19387）    │
│   ▼                                                                │
│ DSH webserver（19387）→ prefix 路由 /api/dasep/*                     │
│   │ 由 dasep-tools 插件注册（dasep-desktop/host/dasep-tools.ts）     │
│   ▼                                                                │
│ 信封适配（解析 client-request → 分发 → 回 server-response）          │
│   │                                                                │
│   ▼                                                                │
│ 能力实现  dasep-core/src/tools/dasep-tools-controller.ts            │
│   │（channel/method 表，与宿主解耦；内部调 core 各能力模块）          │
│   ▼                                                                │
│ 业务能力  dasep-core/src/logs/upload.ts 等（契约在 dasep-common）     │
└──────────────────────────────────────────────────────────────────┘
```

| 层 | 位置 | 职责 |
|---|---|---|
| 契约 | `dasep-common/src/types/dsh-tools.types.ts` | channel/method 常量、请求/响应 DTO、信封类型 |
| 能力实现 | `dasep-core/src/tools/dasep-tools-controller.ts` | 方法表 + handler（调 core 能力模块，失败不抛、落日志带 stack） |
| DSH 装配 | `dasep-desktop/host/dasep-tools.ts` | cordis 插件：`dasepWebServer.register({kind:'prefix', path:'/api/dasep'})`（DSH 官方注册名 `webServer` 经 cordis 注入，插件内 dasep 前缀别名消费）+ 信封解析 |
| 注册 | `dasep-desktop/host/dasep-frontend.patch.yml` | overlay 的 `dasep-tools` 行（insert 插件） |
| 页面适配 | `dasep-desktop/src/dsh/client.ts` + `types.ts` | RpcClient（createRpcClient 组合：DshClient 官方 + DasepClient 工具；页面只碰这一层） |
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
- **响应 value**（`DasepLogWriteResult`）：`{ ok, written, error? }`——**不抛**；单条脏数据（null / 缺 message）安全跳过，不让整批失败。
- **前端侧统一入口**：`dasep-desktop/src/dsh/log.ts` 的 `uiLogger(scope)`（批量节流 + console 镜像 + pagehide 时 `sendBeacon` 兜底 + `window.onerror`/`unhandledrejection` 全局拦截）。**业务代码不要直接拼 RPC**，一律 `uiLogger` / `uiLogError` / `loggedThrowUi`。
- **注意（防递归）**：`src/dsh/rpc.ts` 与 `src/dsh/log.ts` 内部**禁止**再调 uiLogger——logger 自身走 RPC，会成环。

## 4. 新增功能的标准步骤（本文档核心，持续维护）

1. **契约**：`dasep-common/src/types/dsh-tools.types.ts` 加方法常量（`DASEP_TOOLS_METHODS`）+ 请求/响应 DTO；
2. **能力实现**：`dasep-core/src/tools/dasep-tools-controller.ts` 方法表加一个 handler
   （调 core 已有能力模块；参数校验、失败不抛、落日志带 stack）；
3. **页面适配**：`dasep-desktop/src/dsh/types.ts` 镜像 DTO → `client.ts` 加一个方法（标准信封一行）；
4. **UI**：`dasep-desktop/src/App.tsx` 加交互区块（参考「日志压缩上传」卡片）；
5. **验证**：`pnpm dev:all` 后页面实测；或 Node 探针直连（见 §5）；
6. **文档**：本文件 §3 补方法说明。

> 不需要改：`dasep-tools.ts`（信封适配已通用）、patch 注册行（插件已挂载）、dev-all（env 已注入）。
> 新能力若依赖新包：按 `config/dsh-web-pkgs.json` 的 all→active 拷贝（DSH 官方端点才需要；
> 我们自己的工具 API 不依赖 DSH 包，通常无需动）。

## 5. 验证方式

- **页面实测**：`pnpm dev:all` → 首页「日志压缩上传」卡片输入日期 → 观察压缩/上传结果与 RPC 链路日志。
- **Node 探针**（等 DSH 就绪后，另开终端）：
  ```bash
  curl -X POST http://127.0.0.1:19387/api/dasep/logs/uploadDay ^
    -H "content-type: application/json" ^
    -d "{\"type\":\"client-request\",\"rpcId\":\"v-1\",\"method\":\"dasep/logs/uploadDay\",\"payload\":{\"args\":{\"date\":\"2026-10-07\"}}}"
  ```
  期望：`{"type":"server-response","rpcId":"v-1","result":{"ok":true,"value":{...,"compressed":true,...}}}`。
  未激活 / 未知方法：`result.ok=false` + `error.code`（`UNKNOWN_METHOD` 等）。
- **能力单测**：`node scripts/verify-log-upload.mjs [日期]`（core 压缩上传全链路，不经 DSH）。

## 6. 关键约束（历史沉淀，勿破）

- vendor `deepseek-harness` 源码**一行不改**；UI 代码全在 `dasep-desktop/src`。
- 本 API **不借用**官方 `@Remote` / `ctx.http` / `connection`；channel 固定 `dasep`，避免与官方冲突
  （官方 `/api` 为 prefix 路由，`/api/dasep/*` 最长前缀优先，天然不冲突）。
- `~/.dasep` 由代码自动维护（删掉后 `pnpm dev:all` 自愈），**不手改**；配置改在仓库侧。
- 页面 ↔ 后台的所有**通知/审批**类下行消息走 `UIWsServer`（3188，`UiMessageBus` 上抛）；
  工具 API 是**请求-响应**上行，两者互不混用。
- 所有 catch 落日志（带 stack / 代码行），日志统一 `~/.dasep/logs/<日期>/app.log`。
