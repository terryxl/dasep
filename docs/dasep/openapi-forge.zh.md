# 业务系统契约接入与 MCP 暴露（openapi-forge）总体方案

> 定位：一套统一接入网关，兼容「自带规范」与「无文档」两类业务系统，收敛到一份标准化 OpenAPI 契约，并据此产出 MCP Server。
> 术语：全文只写 **OpenAPI**（3.x）；Swagger 是旧版 UI / 2.0 规范，仅作为待转换输入。
> 相关：`dasep-connector-generic`（运行时实例通道）、`dasep-connector-core`（action→tool 唯一地点）、`dasep-mcp`（MCP 出口）、`dasep-skill-guard`（`allow_tools` 过滤）。
> 部署：客户端（采集/生成）· SaaS（契约仓库/审核）· 独立 MCP 服务（运行层）。三者代码独立、契约文件解耦。

---

## 0. 全链路（沿用原图，标注在哪跑）

```
┌─────────────────────────────────────────────────────────────┐
│                  接入层（二选一）            [客户端]         │
├───────────────┬─────────────────────────────────────────────┤
│ 分支1：新系统  │ 分支2：旧系统（无文档）                     │
│ 原生 OpenAPI  │ extrApi / Playwright 录制浏览器              │
│ xxx/openapi.json │ 人工登录、填表、提交、查询                │
└───────┬───────┴───────────────────┬─────────────────────────┘
        │                           │
        ▼                           ▼
┌──────────────────┐      ┌─────────────────────────────────┐
│ 模块1 拉取        │      │ 模块2 HAR 解析 → 逆向初稿        │
│ 直接 GET spec    │      │ OpenAPI（raw，脏数据）           │
└────────┬─────────┘      └──────────────────┬──────────────┘
         │                                   │
         └───────────────┬───────────────────┘
                         ▼
        ┌─────────────────────────────────────────┐
        │ 模块3 标准化清洗（公共）        [客户端] │
        │ 1. 移除临时凭证 cookie/csrf/token        │
        │ 2. 类型修正、去重、过滤静态资源          │
        │ 3. 风险标记：只读 / 普通提交 / 高危删除  │
        └───────────────┬─────────────────────────┘
                        ▼
        ┌─────────────────────────────────────────┐
        │ 模块4 LLM 增强（公共）                   │
        │ 输入：清洗后 spec + 页面上下文（旧系统） │
        │ 输出：tool 名、中文描述、参数注释、依赖  │
        └───────────────┬─────────────────────────┘
                        ▼
        ┌─────────────────────────────────────────┐
        │ 模块5 人工审核 & 契约入库（必须卡点）    │  [SaaS]
        │ 产出 approved/{system-id}.yaml + 版本    │
        └───────────────┬─────────────────────────┘
                        ▼
        ┌─────────────────────────────────────────┐
        │ 模块6 MCP 生成&运行层         [独立服务] │
        │ A 快速调试：mcp-openapi-proxy 动态加载   │
        │ B 生产：FastMCP 自研封装                 │
        │   ├ SessionPool / 自动登录保活           │
        │   ├ RequestAdapter（JS 签名/动态 CSRF/多步骤串联）│
        │   └ Validator / AuditLogger / 限流白名单 │
        └───────────────┬─────────────────────────┘
                        ▼
        ┌─────────────────────────────────────────┐
        │ 模块7 STDIO / SSE 对外                   │
        │ 对接 Cline / Claude Desktop / 企业 Agent │
        └─────────────────────────────────────────┘
```

**关键结构**：模块 1/2 是两条独立入口，模块 3 之后全部共用。本文保留这个形状——两条分支不合并流程，只合并**中间模型**（见 §3）。

---

## 1. 定位与术语

| 术语 | 含义 | 备注 |
|---|---|---|
| `source: native` | 系统自带机器可读规范 | 可信但可能残缺/过期 |
| `source: reverse` | 通过浏览器录制抓包反向生成 | 受覆盖度限制 |
| `approved/{system-id}.yaml` | 人工审核通过的契约 | 运行层唯一输入 |
| `x-risk-level` | `read` / `normal` / `danger` | 三档，对齐原图"只读/普通提交/高危删除" |

> **代码口径 vs 契约口径**（骨架不改，只在此对齐）：`tools/openapi-forge/types.ts` 内部两处枚举目前是 `'native' | 'har'` 与 `'read' | 'write' | 'danger'`。序列化进契约时必须映射成本文词表——`har → reverse`、`write → normal`；内部枚举只留在内存，不出现在 yaml / manifest / 日志里。

---

## 2. 接入层（二选一）

### 2.0 统一入口：用户只给一个地址

用户侧只有一步——**给一个系统地址**。走哪条分支不问他，由探测判定：

```
baseUrl ─► 逐个尝试约定地址（/openapi.json、/swagger.json、/v3/api-docs、/v2/api-docs …）
         ├─ 命中（JSON 且 pathCount>0，含 Swagger 2.0） ─► route = native   ─► 模块1（跳过录制）
         ├─ 确认没有（约定地址全落空 / 返回的不是规范） ─► route = reverse  ─► 模块2（转录制）
         └─ 探测没做成（不可达 / 超时 / 解析失败）      ─► route = unknown  ─► 停下来问用户
```

原图的"二选一"仍然成立——只是**选择权从用户移到探测结果**。两条分支、两套入口逻辑都不变，变的是用户不需要先知道自己属于哪一类（甲方通常也不知道）。

`unknown` 与 `reverse` 的区别是这条链路的诚信边界：探测失败 ≠ 系统没有规范。把故障当结论，每次网络抖动都会凭空触发一场录制。

### 2.1 分支1：原生 OpenAPI（模块1）

```
输入：spec_url、base_url、auth(bearer/apiKey)
1. GET spec_url（带 auth headers）→ 校验响应体含 paths，且是 JSON
2. 若 swagger: "2.0" → 转 OpenAPI 3.x（§12.1 转换口径）
3. 送入模块3
```

特点（与原图一致）：几乎不产生错误结构；不需要页面上下文；LLM 只做少量中文描述优化。
补充：**原生 spec 也要走清洗**——它同样可能暴露内部接口、带示例真值。原图那句"不会直接裸暴露给 Agent"要落到代码，不是口头约定。
输入格式：当前只吃 **JSON**（`openapi.json` / `swagger.json` / `v3/api-docs`）。YAML 规范需先转 JSON——与 §18.3 同一条原则：客户端不引第三方解析库。

### 2.2 分支2：录制逆向（模块2）

```
输入：系统入口地址 + 用户在浏览器里完成的真实操作
1. 起 headful 浏览器（选型结论：**自研 Playwright sidecar**，理由见 §18），用户自行登录、填表、提交、查询
2. 只旁观抓 XHR/Fetch：method、status、headers、body、response
3. 导出 raw spec（脏数据）→ 送入模块3
```

**不变的一条**：不代输账号密码、不自动填表。录制期间是以用户身份访问其业务系统，模型不得自主决定开启这件事（见 §14 I7、§13）。

### 2.3 两条分支的差异只到中间模型为止

| | native | reverse |
|---|---|---|
| 字段语义 | 有声明，可直接信 | 只能从请求体反推 |
| 覆盖 | 声明全量，可能过期 | 只覆盖走过的流程 |
| 失效模式 | 规范与实现不一致 | 覆盖不足 + 噪声混入 |
| 独有上下文 | — | 页面上下文（表单 label、字段提示） |

`source` 只影响 §3 的编译输入形态与 §5 的增强输入，**不渗进**模块6/7。

---

## 3. 统一中间模型（本文新增，两分支共用）

> 原图从"拉取/解析"直接跳到"清洗"，中间少了「具体路径 → 契约路径」这一步。这一步不做，下游工具名、参数、依赖关系会全部歪掉，而且静默。

### 3.1 EndpointRecord

每条观测（或规范里的每条 path）归一成：

```
method, pathTemplate, params[], requestSchema, responseSamples[],
authEvidence, source, x-coverage[页面], x-sample
```

### 3.2 路径模板化（原图缺失的关键算法）

HAR 里是具体值 `/order/12345/detail`，契约里必须是 `/order/{id}/detail`。

1. 逐段判定疑似主键：纯数字 / UUID / 长 hex / 业务单号前缀（ORD、INV、PO）；
2. 同一位置的多次观测**必须收敛到同一参数名**（取出现最多者，平票取首见）；
3. 参数名冲突（`/a/{id}/b/{id}`）按父段加前缀（`orderId` / `itemId`）；
4. path 里带 query 的拆到 `parameters`；
5. 判不出的段**保留字面量**并记 warning——宁可多一个死路径，也不要把常量误归一化成参数；
6. 与既有模板撞车时（`/order/{id}` vs `/order/12345`）保留模板，另一个记冲突。

### 3.3 schema 归并

同类请求（同 method + 同模板 path）的 body 取并集：全样本都有的字段 → `required`；部分出现的 → optional + `x-partial: true`；类型冲突 → `x-type-conflict: [string, number]`，**不擅自选一个**。

---

## 4. 模块3：标准化清洗（公共）

原图三条规则全部保留，只是每条都加了"可归因"的补充：

### 4.1 移除临时凭证：cookie / csrf / 临时 token

去掉值，但**留下"这里曾经有什么"的痕迹**——否则重录时无法判断某个 header 是否必需：

| 字段 | 契约里 |
|---|---|
| `Authorization` / `Cookie` | 不写值；`x-auth-source: session` |
| `X-CSRF-Token` / `X-Nonce` / `X-Sign` | `x-dynamic: true`（必须由适配器调用时生成） |
| 路径/参数里的业务 token | 转参数 + `x-credential: true` |

这张表就是模块6B `RequestAdapter` 该实现什么的清单。

### 4.2 类型修正 / 去重 / 过滤静态资源

| 动作 | 口径 |
|---|---|
| 类型修正 | 能确定就修正；确定不了记 `x-type-conflict`，**不猜** |
| 去重 | 同 (method, 模板化 path, body shape) 合并，保留 `x-sample` |
| 过滤静态资源 | 不进契约，但**计数必须留**（`dropped.static`），否则"接口少了"无法归因 |

### 4.3 风险标记：只读 / 普通提交 / 高危删除

输出仍是三档 `read / normal / danger`（兼容原图），但判定不用关键词匹配——`/message/delete-draft` 会被误判、`POST /order/{id}/void` 会被漏判。改为三维打分后映射到三档：

| 维度 | 取值 |
|---|---|
| `effect` | read / write |
| `reversible` | yes / no / unknown（有无二次确认、可否撤销） |
| `blast` | single / batch / global |

映射：`effect=read` → `read`；`effect=write && reversible!=no && blast=single` → `normal`；其余 → `danger`。
必须同时写 `x-risk-reasons`——人工审核看理由，不看结论。

---

## 5. 模块4：LLM 增强（公共）

输入：清洗后的 spec + 页面上下文（仅 reverse 有）。输出回填四项：

1. **tool 名称**（`x-mcp-tool-name`，动词+对象，英文 snake_case）
2. **中文描述**（`summary` / `description`）
3. **参数业务注释**（不要翻译字段名，要说业务含义）
4. **调用依赖标注**（`x-mcp-depends: [tool]`）

原图 prompt 里写"严禁编造不存在字段"，但 prompt 不是保证。补两道硬校验：

- `x-desc-source: native | reverse | llm`：每个描述标来源，审核时一眼看出哪句是模型猜的；
- **字段集合 diff**：增强前后字段集合必须完全一致，模型新增任何字段 → 整段拒收。

---

## 6. 模块5：人工审核 & 契约入库（必须卡点）

### 6.1 产物与目录

```
openapi-forge/{system-id}/
├─ build.json                编译 + 清洗后的 spec（工具间传递，不对外交付）
├─ coverage.json             覆盖数据（机器可读）
├─ coverage-report.md        覆盖报告（人可读，必须随契约一起交付）
├─ corpus/                   录制语料（exchanges.ndjson / pages.ndjson / flows.json）
└─ contract/
   ├─ draft.yaml             待审
   ├─ approved.yaml          ← 运行层唯一输入（人工签发，程序不写）
   ├─ disabled.yaml          下架归档
   ├─ contract-manifest.json 指纹 + 风险分布 + 覆盖摘要
   └─ history/<ts>.yaml      每一版留档（重录后 diff 的基准）
```

`build.json` 是**内部中间件**：`build_spec` 写、`coverage_report` 与 `write_contract` 读。它让模型不必把整份 spec 在工具调用之间搬运——大 spec 走模型参数必然被截断。它不做交付物。

### 6.2 指纹（没有它 diff 无基准）

```json
{ "systemId": "old-oa", "version": "...", "source": "reverse",
  "specHash": "<yaml 文本规范化后 sha256>", "corpusHash": "<语料 sha256>",
  "risk": {"read":41,"normal":12,"danger":3},
  "coverage": {"ratio":0.62,"gaps":7} }
```

`specHash` 对**序列化后的文本**求（对象 key 顺序不稳定），先规范化（统一 LF、去行尾空格）。

### 6.3 卡点规则

- 程序**只写 draft**，`approved` 只能人工签发（I1）。
- 只有 `approved.yaml` 允许流入模块6。
- 状态流转 `draft → approved → disabled`，无第四态。

### 6.4 无 UI 时的审核三件套

`draft.yaml`（看契约）+ `contract-manifest.json`（看指纹与风险分布）+ `coverage-report.md`（看缺口）。审核人打开这三个文件即可判断；UI 是增强，不是前置。

---

## 7. 模块6：MCP 生成 & 运行层

两条运行分支，**同一份 approved 契约**，不需要两套 MCP 代码。

### 7.1 分支A：快速调试（mcp-openapi-proxy，零代码）

```json
{ "mcpServers": { "legacy-oa": {
  "command": "uvx", "args": ["mcp-openapi-proxy"],
  "env": { "OPENAPI_SPEC_PATH": "./contracts/old-oa/approved.yaml",
           "API_BASE_URL": "https://oa.example.com", "DEFAULT_HEADERS": "{}" } } } }
```

定位：验证参数形状对不对。局限（原图已列）：无会话管理、不处理签名、不处理多步骤依赖。

### 7.2 分支B：生产封装（自研服务）

```
读 approved.yaml → 遍历 paths → 注册 MCP tool
每次调用：
 1. 高危校验（x-risk-level=danger → 白名单 + 人工审批位）
 2. 依赖串联（x-mcp-depends → 先取 id）
 3. SessionPool 取有效会话（自动登录 / 保活 / 隔离）
 4. RequestAdapter 生成请求（签名 / CSRF / header 转换）
 5. 转发并解析（HTML 错误 → 结构化错误）
 6. AuditLogger 落调用记录
```

| 子模块 | 职责 | 一句话不变量 |
|---|---|---|
| `SessionPool` | 账号池、登录、cookie 缓存、过期重登、会话隔离 | 凭证值不进契约、不进日志 |
| `RequestAdapter` | 按 systemId 加载适配器工厂（JS sign / CSRF / 多步骤） | 每系统的特殊逻辑只住在这里 |
| `Validator` | 由 OpenAPI schema 生成入参模型强校验 | 契约 schema 只做描述，校验另做兜底 |
| `AuditLogger` | 每次调用：入参键、返回摘要、账号、耗时 | 只记元信息，不落正文 |
| 限流白名单 | 实例级 QPS / 并发 / 危险接口名单 | 危险接口默认不开 |

> **本地版落地差异（2026-11-19）**：上表是 SaaS 生产形态的完整清单。本地版目前由
> `openapi-forge/call-tool.ts#execForgeOp` 承担 `SessionPool` 的最小面（`login` 类凭据按账号密码换
> token 并按 JWT `exp` 缓存、basic/bearer/apikey 三种头），`RequestAdapter` 只覆盖 header 形态，
> 签名 / CSRF / 多步骤依赖仍待补；其余子模块尚未落地。不要按上表推断本地已有这些能力。

### 7.3 为什么 A/B 必须共用契约

一旦 A 读 `spec_url`、B 读 `approved.yaml`，两边的工具名与参数就会随时间漂移，最终"调试通过的接口在生产上参数不对"。**唯一输入**是这个架构能成立的前提。

---

## 8. 模块7：传输与对外

- 传输：**STDIO / SSE / Streamable HTTP**（复用既有 MCP 内核，不自研协议）。
- 工具命名空间：`{systemId}.{tool}`，避免撞名。
- 默认只监听回环；对外/内网暴露需显式开启并鉴权。
- 对接目标：Cline / Claude Desktop / 企业 Agent 平台。

### 8.1 已落地（2026-11-19）：单出口 `/mcp`

设计上的"两条分支运行层"在本地版落成了**一条出口**：契约 → 部署清单（ops）→ 同一个执行内核，
对话窗口、全域数映页面按钮、外部 MCP 客户端三扇门走同一份判定与执行。

| 项 | 实现 | 位置 |
|---|---|---|
| 传输 | **Streamable HTTP**，挂宿主既有 webserver 的 `/mcp` 前缀（**不新开端口、不起子进程**） | `backend/src/mcp/http.ts` |
| 协议面 | `initialize` / `tools/list` / `tools/call`；通知回 202；坏 JSON 400；`GET` 405（不提供推送流）；`DELETE` 204；`Accept: text/event-stream` 回单帧 SSE | 同上 |
| 工具清单 | 直接读 `~/.dasep/openapi-forge/deployments/*.json`，名字用 op 物理名（不另造 `mcp__` 前缀） | `backend/src/mcp/outbound.ts` |
| 鉴权 | ① `connection.requestRejection(req)`（与 `/api/dasep/*` 同一裁决：403 栅栏 / 401 无 cookie）→ ② 仅 401 时认 `Authorization: Bearer <token>` | `http.ts`，token 在 `~/.dasep/mcp/token.json`（0600） |
| 写操作闸门 | **`businessDispatchHandler`**（与页面「新增/修改/删除」同一个函数）：`allow` 执行；`approve` 只回 `pending + 单号`；`block` 直接拒 | `backend/src/index.ts#mcpGate` |
| fail-closed | 闸门没注入 ⇒ 写操作**拒绝执行**；裁决没注入 ⇒ 按未认证处理（不是放行） | `outbound.ts` / `http.ts` |
| 设置页 | 「设置 · 契约生成 → MCP 出口」卡片：端点（同源 `origin + /mcp`）+ 打码 token + 复制；token **只读**（轮换会让所有客户端同时失效） | `frontend/.../OpenapiForgeSettings.tsx` |

**为什么鉴权不能只共用 DSH token**：DSH 的 `authenticateApi` **只读 cookie、不读 `Authorization`**
（vendor `client/connection/src/browser-auth.ts`），而外部 MCP 客户端不走"先开页面换 cookie"的流程，
所以必须补一段 Bearer —— 这也是"单出口"在传输层唯一需要额外写的一点。

**未落地**：stdio / SSE 长连接（当前只有 Streamable HTTP 单帧）；`dasep-connector-mcp` 插件的
`enable_outbound` 壳仍为空（出口已在模块 backend 挂好，插件层不重复包一层）。

#### 8.1.1 写闸门的三条实证规则（2026-11-20 真机修复）

删除「公司A」从 `read_not_wired` / `-32603 内部错误` 变成「已提交审核 + 单号」的过程中，
暴露出三处**必须按真实契约走**的细节，已全部落地并复验：

| 规则 | 为什么（事故现象） | 实现 |
|---|---|---|
| 绑定名**取部署清单**，不自己拼 | 部署按**路径族**命名（`company/getlist` → `…_getlist_list`、`company/delete/{id}` → `…_delete_delete`）；目录里若按"列表族 id + 动词"拼会得到 `…_getlist_delete` —— 这个工具根本不存在，反查落空 → `unknown_table` | `reflect-catalog.ts#deployedNameOf`（按 `op.kind + op.path` 匹配部署里的 `op.name`） |
| 工具名 → 表**按目录 bindings 精确反查** | 靠"去掉末尾 `_delete` 就是表名"的字符串规则，对 `…_delete_delete` 会得到不存在的表 | `table-query.ts#resolveWriteSubjectOfToolId`，`dispatch.ts#resolveWriteTarget` 优先走它 |
| 主键名**按契约参数名兜底** | 路径参数是 `{deleteId}`，工具参数就叫 `deleteId`；只认 `id` 时闸门拿不到主键 → `describeRow` 抛错 → 500 | `dispatch.ts#idOf`（`id` 优先，其次任意 `*id` 键） |
| 预读失败**不拦建单** | 真实系统的行不在本地（本地只有合成行 `MOCK-0001`），预读必然失败；若因此拒批，"公司A 删除"永远批不了 | 预读包 try/catch，单据里如实写「未能预读该行：真实系统的行不在本地」，执行时由真实系统判定（**不把"可能已被删除"当原因报**） |

复验记录（本机 18818，探针用不存在的 id，不会真删）：

```
tools/list = 28（11 POST / 17 GET，含 company/plant 两个 delete）
tools/call  openapi_oas-sys-mwin3zks-27t_api_archive_company_delete_delete
         → 200 「已提交人工审核（单号 AP-20261120-0001），审批通过后执行；本工具本次不直接执行。」
```

---

## 9. 配置中心 systems.yaml

```yaml
systems:
  new-erp:
    source: native
    spec_url: https://erp.example.com/openapi.json
    base_url: https://erp.example.com
    auth: { type: bearer, credential_ref: vault://erp-token }   # ★ 不写明文 token
  old-oa:
    source: reverse
    contract_path: ./contracts/old-oa/approved.yaml
    base_url: https://oa.example.com
    adapter: oa-js-sign-adapter
    account_pool: mcp-oa-bot
```

与原图的唯一差异：`auth.token` 改成 `credential_ref`。明文 token 写进配置文件，等于把凭证散落在一个会被 diff、会被备份、会被误提交的地方。

---

## 10. 部署边界（"独立"指的是位置，不是断链）

| 层 | 跑在哪 | 负责 | 不负责 |
|---|---|---|---|
| 采集与生成（模块1–4） | 客户端 | 探测、录制、清洗、增强 | 上传、审批 |
| 契约仓库与审核（模块5） | SaaS | 版本、diff、签发 | 采集 |
| MCP 运行（模块6–7） | 独立服务 | 会话、适配、限流、审计 | 生成契约 |

三层的唯一接口是 `approved/{system-id}.yaml` + `contract-manifest.json`。接口一变，下游全换；接口不变，下游随便换。

---

## 11. 上线迭代流程

| 场景 | 步骤 |
|---|---|
| 新增新系统 | `systems.yaml` 加一条 `source: native` → 拉取清洗 → 增强 → 审核入库 → MCP 可用 |
| 新增旧系统 | 录制业务流程 → 导出 raw → 清洗增强 → 审核入库 → MCP 可用 |
| 新系统改版 | 重新拉取 → 与上一版 `specHash` diff → 变更审核 |
| 旧系统改版 | 重录对应流程 → 新版本 yaml → 人工对比（新增/删除/参数变更）→ 确认后替换 approved |

---

## 12. 边界与坑（代码层兜底）

### 12.1 Swagger 2.0
`swagger: "2.0"` 必须转换，否则解析即报错。只做结构映射：`definitions→components.schemas`、`basePath→servers`、`consumes/produces→content`。客户端不引第三方库（低频动作不值得一个依赖）。

### 12.2 逆向 schema 不准
契约里的 schema **只做工具参数描述**；生产层额外用 Pydantic/等效方案强校验兜底。不要把"契约正确"当成"调用安全"。

### 12.3 原生 spec 也可能有缺陷
同样过清洗与风险标记，不因为"是官方声明"就跳过。

### 12.4 适配器解耦
每系统独有的签名/登录逻辑写成独立 Adapter，不污染主流程。判定标准：主流程里出现 `if systemId == 'xxx'` 就是越界。

### 12.5 噪声与覆盖（本文新增）
- 去噪只降级不丢弃，分类计数进覆盖报告；
- 没有页面触发的接口抓不到，必须交付 `coverage-report.md`（可达 ⊇ 已访问 ⊇ 有命中）。

### 12.6 并发与重放
同一 (method, path, body) 反复出现按重复合并；录制期间的长轮询要标 `x-noise: poll`，否则契约里会出现一堆无意义接口。

### 12.7 大整数 id 必须保真（2026-11-20 实报）

真实行 id 常见 19 位（永逊MES 公司A：`2123379708786774016`），**超过 `Number.MAX_SAFE_INTEGER`**（16 位）。
`JSON.parse` 会把它舍成 `…774000`，之后 `String()` 也救不回来 —— 实测后果是引用该行删除时返回 `row_not_found`，
因为发给上游的 id 已不是那一行。

落地（`backend/src/openapi-forge/lossless-json.ts`，接在**唯一执行内核** `execForgeOp` / `callForgeOp` 上）：

| 方向 | 规则 |
|---|---|
| 入（响应 / 契约） | 整数位超过安全范围（同长度按字典序比 `9007199254740991`）且无小数点 / 指数 → **保留为字符串**；安全范围内仍是 number |
| 出（请求 body） | 只有当（a）键名像 id（`id` / `*Id` / `*_id` / `pk` / `key`）**且**（b）纯数字 16–20 位、无前导零时，才还原成裸数字字面量；否则一律带引号 |
| 不做 | 不 monkey-patch `JSON.parse`、不引 `json-bigint`：影响面必须可枚举，只有显式调用该模块的边界才无损 |

已知剩余缺口：**页面级引用链路**（RPC JSON 里如果某处仍用裸 `JSON.parse`）需逐个收口；本次只改执行内核这条主链路，
13 项单测（含真实事故 id 的往返回放）守住这一条。

---

## 13. 落地：客户端技能与工具（已建）

| 位置 | 作用 |
|---|---|
| `dasep-desktop/assets/openapi-forge/SKILL.md` | `/openapi`，**`disable-model-invocation: true`（只允许用户手动触发）** |
| `dasep-desktop/tools/openapi-forge/*.ts` | 6 个工具：probe / record_start / record_stop / build_spec / coverage_report / write_contract；**目录内零外部依赖**（I10） |
| `dasep-desktop/host/dasep-openapi-forge-tools.ts` | 注册桥 + 审计（`~/.dasep/logs/openapi-forge-audit.log`） |
| `scripts/dev-all.js` → `DASEP_HOST_PLUGINS` | 缺此条，桥不加载 |
| `dasep-desktop/tools/openapi-forge/recorder/main.py` | Playwright sidecar（NDJSON 信封） |
| `dasep-desktop/tools/openapi-forge/config.ts` | 配置白名单 + 范围钳制（core 只认结构，不认识 config.yml 路径） |
| `dasep-desktop/tools/openapi-forge/yaml.ts` | 自研受限 YAML 解析器（原生 YAML 规范 / 手写规范） |
| `dasep-desktop/src/pages/setting/OpenapiForgeSettings.tsx` | 设置 · 契约生成 tab（5 个配置项，受 `dasep.command.yml` 联动显示） |
| `dasep-storage/src/config/desktop-config.ts` | `openapiForge` 键占位（写路径 schema，默认值仍归 `config.ts`） |

技能的边界正好是模块 1–4 的客户端部分；模块 5 之后不在技能内（这也回答了"上传与使用独立"）。

### 13.1 实现状态（2026-11-10）

| 阶段 | 内容 | 状态 |
|---|---|---|
| P0 | 探测路由 `source.ts`（7 条约定地址、方法级 `paths` 判定、JSON→YAML 双解析） | 通过 14 项 + 本轮 YAML 探测 2 项 |
| P1 | 录制 sidecar `recorder/main.py` + `session.ts`（临时 profile / 停止即删） | 通过 13+8+12 项；本轮临时 profile 6 项 |
| P2 | 编译 `compile.ts`（模板化、schema 归并、Swagger 2.0 转换、YAML native、多语料合并） | 通过 30 项 + 本轮合并 4 项 |
| P3 | 清洗 / 风险 / 覆盖 / 落盘（`normalize.ts` `coverage.ts` `contract.ts`） | 通过 35 项 + 工具层 35 项 |
| P4 | LLM 增强（`llm.ts`，规则先行 + 白名单硬校验） | 通过 22+15 项（**假端口**；真实模型未验） |
| — | 配置面（`config.ts` + 设置 tab + 热读） | 通过 20+6+6+5+21 项 |
| — | 语料统计 `corpus.ts`（噪声分类 / 去重 / 轮询） | 通过 12 项 + `record_stop` 端到端 6 项 |

**已知未验**："停止后浏览器进程已回收"未在本机验证（`tasklist` 不可用）；真实模型下的 P4 改写未跑。
**改 schema 后必须重建 storage**：`dasep-config` 桥从 `@dasep-ai/storage` 的 **dist** 读 `DESKTOP_CONFIG_SCHEMA`，只改 `src` 不 `npm run build` 的话，设置页会一直"写入失败"（`validatePatch` 拒掉 `openapiForge`）。改完重启客户端 / `dev-all` 才生效（进程内 require 缓存不会自更新）。

---

## 14. 不变量

- **I1** 只写 draft；`approved` 只能人工签发。
- **I2** 任何删除都要留计数或标记，禁止静默丢证据。
- **I3** LLM 不得增加字段；字段集合 diff 不过即整段拒收。
- **I4** 凭证值不出现在契约、配置、日志正文中（`credential_ref`）。
- **I5** 产不出覆盖报告，不得交付契约。
- **I6** 工具名三处一致：`SKILL.md.allow_tools` / `skill-pack.json.tools` / `tools/*.ts` 的 name。
- **I7** 技能只能用户手动触发（`disable-model-invocation: true`）。
- **I8** 模块6 只读 `approved.yaml`，不读 `draft`、不读 `spec_url`。
- **I9** 探测失败不得静默降级为录制：`route=unknown` 必须停下来向用户确认，`reverse` 只在"确认没有规范"时给出。
- **I10** `tools/openapi-forge/` **零外部依赖**：不 import 主程序任何模块（`../office`、`@dasep-ai/*`、cordis 一律禁止），工具契约在目录内就地定义；与主程序的接触只允许发生在 `host/dasep-openapi-forge-tools.ts` 一层。这样 core 可脱离客户端单独运行、单测与替换宿主。
- **I11 技能可插拔**：技能未安装、或 `dasep.command.yml` 的 `excludes` 列入 `openapi-forge` 时，**6 个工具都不注册**（不是"菜单隐藏了但模型还能调"）。判定发生在注册桥 `skillGate()`，依据是 `assets/openapi-forge/SKILL.md`（或 `~/.dasep/skills/`）是否存在 + command.yml 是否排除；命令文件读不到时按"启用"处理（不能因文件缺失让技能凭空消失）。这条同时兜住了「只能用户手动触发」——工具不在 wire 上，模型无从点名调用。

---

## 15. 与原图的兼容性对照

| 原图元素 | 本文落点 | 是否保留 | 增强点 |
|---|---|---|---|
| 接入层二选一 | §2 / §2.0 | ✅ 分支原样保留 | 选择权从用户移到探测结果 |
| 模块1 直接 GET 拉取 | §2.1 | ✅ | 明确校验"含 paths 且是 JSON" |
| 模块2 录制逆向 | §2.2 / §18 | ✅ | 录制层自研，extrApi 仅作对照 |
| 模块3 移除临时凭证 | §4.1 | ✅ | 加 `x-auth-source`，可重建 |
| 模块3 类型修正/去重/过滤静态 | §4.2 | ✅ | 冲突留痕 + 丢弃计数 |
| 模块3 风险三档 | §4.3 | ✅ 同词表 | 关键词 → 三维打分后映射 |
| 模块4 LLM 增强四产出 | §5 | ✅ 同四项 | 来源标记 + 字段集合硬校验 |
| 模块5 审核 & approved 入库 | §6 | ✅ 同产物 | 加指纹与 history |
| 模块6A mcp-openapi-proxy | §7.1 | ✅ | — |
| 模块6B FastMCP + 五子模块 | §7.2 | ✅ 全保留 | 与 A 共用同一份契约 |
| 模块7 STDIO/SSE 对外 | §8 | ✅ | 命名空间 + 默认回环 |
| systems.yaml | §9 | ✅ | `token` → `credential_ref` |
| 上线迭代流程 | §11 | ✅ 四种场景 | — |
| 边界与坑 | §12 | ✅ 四条 | 新增噪声/覆盖/并发三条 |

---

## 16. 最简启动顺序（开发）

1. 模块3 清洗 + swagger2 转换（拿现成 Swagger 系统调试，不依赖浏览器）
2. 契约仓库加载 + diff 脚本（§6）
3. 模块6B 自动注册框架（读 yaml 批量注册 tool）
4. SessionPool + 基础 RequestAdapter
5. 录制 sidecar（自研 Playwright，见 §18），打通模块2 → 语料
6. 模块4 LLM 增强
7. 模块6A 作为调试旁路

---

## 17. 已定与待定

### 17.1 已定（2026-11-10 用户确认）

| # | 问题 | 结论 | 对实现的影响 |
|---|---|---|---|
| 1 | 并发录制 | **不做**，维持单会话（第二个 `record_start` 直接拒绝并给出当前会话信息） | 不用改：`session.ts` 已是进程单例 |
| 2 | 内网系统 | **不支持**。目标系统必须本机能直连（外网可达） | 探测 `NETWORK` 时不引导用户去自己机器跑采集脚本，直接判定为「本环境无法完成」；`SKILL.md` 的「不要用」已写明 |
| 3 | `x-mcp-depends` 可信度 | **可以**，模型推断的依赖标 `x-depends-source: llm`，规则兜底的为空数组 + 无该标记 | 已实现；下游 MCP 层应把依赖当提示而非硬约束（猜错会让整条链调不通） |
| 4 | 浏览器打包 | 不打进安装包，复用系统 Chrome / Edge | 已实现（§18.7） |
| 5 | 技能可插拔 | `dasep.command.yml` 为开关，排除即 6 个工具不注册 | 已实现（I11） |

### 17.2 已定（2026-11-10 第二轮，用户逐条拍板）

| # | 问题 | 结论 | 落点 |
|---|---|---|---|
| 6 | 语料保留期 | **默认不删，保留就行** —— 不做自动清理，也不做 `purgeCorpus` 开关（录制成本高，误删要重录） | 无需代码：现有链路只追加写、从不删语料 |
| 7 | 登录态 | 登录是**录制跑起来之后，用户自己在打开的浏览器里完成**；本技能**不存也不处理登录信息**。默认临时 profile，停止即删 | `session.ts` 的 `tempProfileDir` + `cleanupTempProfile()`；`keepLogin` 默认 `false` |
| 8 | 同系统重录 | **要支持合并编译补覆盖**：默认写同一 `corpus/`，`build_spec` 可传 `corpusDirs` 数组合并多目录 | `index.ts`/`compile.ts`/`config.ts`（`mergeCorpus: true`） |
| 9 | 覆盖归属窗口 | **要可配**。默认 60s（原 15s 太紧，慢系统点击后 30s 才发请求会误判成缺口） | `config.ts` `attributionWindowMs`（1s–600s）+ `coverage.ts` 读配置 |
| 10 | 原生规范支持 YAML | **要支持**。自研受限解析器，不引第三方库 | `yaml.ts`（22 项）/ `source.ts` 探测 / `compile.ts` native 分支 |
| 11 | 配置入口 | **全部配置进「设置」新增一个 tab**，且该 tab 的显示与 `dasep.command.yml` 联动 —— 技能被排除则该 tab 不显示 | `settingsMenu.ts`（`command: "openapi-forge"`）+ `SettingsModal.tsx` 过滤 + `pages/setting/OpenapiForgeSettings.tsx` |

### 17.3 配置面（生效路径，2026-11-10）

```
设置 · 契约生成（tab）
  └ getDesktopConfig() / setDesktopConfig()      ← host 桥，channel dasep-config
      └ ~/.dasep/dasep-desktop/config.yml  顶层键 openapiForge
          └ host/dasep-openapi-forge-tools.ts  withConfig()：每次工具调用前热读
              └ applyForgeConfig()（白名单 + 钳制）→ core 的 getForgeConfig()
```

- 五个配置项：`probeTimeoutMs`（探测单地址超时）、`attributionWindowMs`（页面归属窗口）、`keepLogin`（保留登录态，默认关）、`mergeCorpus`（重录合并语料，默认开）、`llmEnhance`（LLM 增强，默认开）。
- **为什么 core 不认识 config.yml**：文件路径与键名是宿主知识，core 只认 `ForgeConfig` 结构；`config.ts` 负责白名单与范围钳制，宿主负责"从哪读、什么时候读"。这是 I10 的直接落点。
- **写路径要先加 schema 占位**：`dasep-storage/src/config/desktop-config.ts` 的 `DESKTOP_CONFIG_SCHEMA` 加 `openapiForge: { type: 'object', default: {} }`。缺它 `setDesktopConfig` 会整体拒绝（写路径校验比读更严），默认值仍归 `tools/openapi-forge/config.ts`（可选能力自包含）。
- **tab 显示为什么不能靠 `settingsMenu` 的 `name`**：内置菜单的排除走 `dasep.modules.yml` 的 `builtin.excludes`（匹配 `setting-*`），与 `dasep.command.yml` 无关。因此本页额外声明 `command: "openapi-forge"`，由 `SettingsModal` 用 `getFrontendConfig().commandsExcludes.includes(command)` 过滤，与 `/openapi` 菜单、6 个工具的注册闸门共用同一个开关。

---

## 18. 采集层选型：extrApi 还是自研

### 18.1 结论

**自研**（Playwright sidecar，骨架已在 `tools/openapi-forge/recorder/main.py`）。extrApi 只作为对照与交互参考，**不进依赖链**。

### 18.2 extrApi 的实际形态（核实结果）

| 项 | 事实 |
|---|---|
| 形态 | 第三方 **MCP Server**（TypeScript，LobeHub 收录） |
| 版本 | 1.0.0，单人维护，目录标注 `Unvalidated` |
| 安装 | 需本地 `npm install` + `npx playwright install chromium` + `npm run build`，再 `node dist/index.js` 起服务 |
| 工具面 | `open_session` / `start_capture` / `stop_capture` / `export_spec` / `get_session_token` / `replay_request` / `close_session` |
| 产物 | OpenAPI 3.0 JSON + curl 片段 |
| 附加能力 | 提取 Bearer / cookie，"无浏览器复放" |

### 18.3 不采用的四条理由

1. **形态错配**：它是 MCP Server，设计给"模型驱动人在 Claude Desktop 里一步步操作"。我们的链路是程序化 sidecar，被 6 个工具确定性编排；再嵌一层 MCP，等于在"必须可复现"的链路上引入一个模型环节。
2. **产物粒度错配**（决定性）：它只交付成品 spec + curl，不交付**证据语料**。而 §3 路径模板化需要多观测样本、§4.2 噪声归因需要分类计数、§12.5 覆盖报告需要页面访问记录、§6.2 重录 diff 需要 `corpusHash`——这些在"只有成品 spec"时全部失去依据，覆盖报告会退化成一句无法证实的免责声明。
3. **安全错配**：它提供 `get_session_token` 提取 Bearer/cookie 供复用，与 I4（凭证只留形状）直接冲突；而且第三方进程会看到客户系统的全部请求与响应。
4. **分发与维护**：未校验 + 单人维护 + 需要本地编译和 chromium 下载。客户端是随版本发布的分发包，等于把 Node 构建链的风险转嫁给每个用户。

### 18.4 值得借鉴的一点

它把"开始 / 暂停 / 清空 / 导出"的节奏交给用户（快捷键控制）。我们的 sidecar 同样如此：**工具只在边界上动作**（start / stop），中间的用户操作完全由用户自己掌控。这条已写进 §2.2 与 I7 的设计意图里。

### 18.5 落地计划

| 阶段 | 内容 | 产出 | 验收（可自动判定） | 估时 |
|---|---|---|---|---|
| **P0** | 规范探测与读取（`probeSource` 真实现） | 候选地址探测 + `paths` 校验 + swagger2 标记 + `attempts` | 2 个公开 Swagger 站点 `route=native`；1 个无规范站点 `reverse`；1 个超时站点 `unknown` | 1 天 |
| **P1** | 录制 sidecar（`record_start` / `record_stop`） | `exchanges.ndjson` / `pages.ndjson` / `flows.json` + 噪声分类计数 | 录一段「登录 → 查询」，语料条数与页面数对得上；关窗后 flush 完整；第二个会话被正确拒绝 | 2–3 天 |
| **P2** | 编译（模板化 + schema 归并） | `templateize` / `convertSwagger2` / `compile`，native 与 reverse 双入口 | 合成语料里 `/order/12345/detail` 与 `/order/67890/detail` 收敛为 `/order/{id}/detail`；同名位置参数名一致 | 2–3 天 |
| **P3** | 清洗 / 风险 / 覆盖 | 脱敏、临时凭证降级、`x-risk-level` + `x-risk-reasons`、`coverage-report.md` | 产物中无明文 token / cookie；风险分布与人工抽检一致 | 2 天 |
| **P4** | 产物与增强 | `draft.yaml` + `contract-manifest.json`（指纹）；LLM 增强（复用 `tools/office/llm.ts` 的 `configureLlm`） | 增强前后字段集合 diff 为 0；同输入两次 `specHash` 相同 | 2 天 |

合计 **约 9–11 人日**（单人含自测，不含真实客户系统联调）。

> **P0 已落地**：`probeSource` 真实现——7 个候选地址、JSON + 方法级 `paths` 校验、`swagger: '2.0'` 标记、401/403 归 `INVALID_SPEC`、超时与不可达归 `NETWORK`、每次尝试留 `attempts`；`decideRoute` 纯函数路由。14 项本地用例（登录页误判、401、端口不可达、无 paths、显式 specUrl 等）全部通过。
>
> **P2 已落地**：`templateizeSet`（按形状分组 → 参数名取前置静态段单数 + `Id`，重名加序号）、`mergeJsonSamples`（并集 + `required` 只留全样本字段 + `x-partial` + `x-type-conflict`）、`convertSwagger2`（servers / components / requestBody / `$ref` 重写，零第三方库）、`compile` 双入口。30 项本地用例（两笔订单号收敛同一模板、字面量不被误参数化、body 并集、类型冲突、swagger2 全链路映射、YAML 明确报错、空语料报错）全部通过。
>
> **P3 已落地**：`normalize`（凭证 header 只降级不删值、示例脱敏留痕、静态资源移除计数、同模板合并、逐 op 写 `x-risk-level` / `x-risk-reasons` / `x-evidence`）、`assessRisk`（effect × blast × reversible 三维，GET 才可硬编码 read，DELETE 与批量一律 danger）、`buildCoverageReport`（可达 ⊇ 已访问 ⊇ 有请求，gaps 只认「访问过但窗口内零请求」，同时落 `coverage.json` 与 `coverage-report.md`）、`writeDraft`（自研确定性 YAML 序列化 + specHash/corpusHash + 历史归档 + 版本递增，**不写 approved**）。35 项单测 + 13 项工具层端到端（build → coverage → draft 全链路、缺 build.json 时拒写、draft 不出现 CRLF）全部通过。
>
> **P1 已落地**：`recorder/main.py` 改为**长驻进程**（录制要等用户登录，不能一任务一进程）：stdin 循环 + asyncio loop 线程 + `forge-event` 进度通知；只采 XHR/Fetch，凭证 header **采集即脱敏**（值不落盘），`pages.ndjson` 记页面 + 页面内链接；`session.ts` 管进程单例、RPC 超时、崩溃收敛、`record_stop` 先 flush 再回收（3s 后 SIGKILL）。13 项端到端（本地 HTTP + 录制 → 语料直接编译出契约、query 参数入表、Authorization 落盘为 `<redacted>`）+ 8 项会话互斥/重启用例全部通过。
>
> **浏览器策略（2026-11 改）**：默认**复用系统 Chrome / Edge**，不下载也不打包 playwright 自带 chromium。做法与 `video-hub/backend/helper/browser.py` 同源——用 `--remote-debugging-port=<随机空闲端口>` + 独立 `--user-data-dir`（`~/.dasep/openapi-forge/browser-profile`，登录态跨会话复用）启动原生浏览器，playwright 用 `connect_over_cdp` 附加。只有系统里找不到任何 Chrome/Edge 才回退到 `chromium.launch()`，并在错误信息里给出 `python -m playwright install chromium`。12 项 native 模式端到端用例通过（含 Authorization 脱敏、语料可直接编译）。**安装包因此不需要携带 118MB 浏览器**——详见 §18.7。
>
> **可插拔已落地**：`host/dasep-openapi-forge-tools.ts` 的 `skillGate()` 在注册前判定「技能是否存在 + 是否被 `dasep.command.yml` 排除」，不满足则**一个工具都不注册**。6 项 gate 用例通过（默认 6 个、被排除 0 个、注释掉的条目不生效、带引号能识别、命令文件缺失按启用）。
>
> **P4 已落地**：`llm.ts` 的 `enhance` —— **规则先行**（确定性工具名、方法+路径的规则描述、`x-mcp-depends: []` 占位），LLM 可选改写。模型输出**逐条过白名单**：path / method / 参数名（含 `in`）/ 依赖目标必须已存在于原 spec，`toolName` 须合法且唯一；任何编造项直接丢弃并记 `rejected`（带原因），落 `x-desc-source: rule | llm`、`x-depends-source: llm`。模型抛错或返回非 JSON 一律回退规则模式，契约仍然可用。22 项单测（合法采纳 / 编造拒绝 / 抛错回退 / 非 JSON 回退 / 幂等 / 字段集合守恒）+ 15 项端到端通过。宿主侧由注册桥把 office 的 `generateText` 包成 `LlmPort` 注入，**core 不认 provider/model、不读密钥**（守住 I10）。
>
> **P0–P4 至此全部落地**：探测 → 录制 → 编译 → 清洗/覆盖 → 增强 → 落盘，六步流程每一步都有真实现，`draft.yaml` / `contract-manifest.json` / `coverage-report.md` 三件套可产出。

### 18.6 顺序与回退

- **P0 与 P2 不依赖浏览器**，可以先做，能立刻验证整条链路是否通（feed 合成语料即可）。
- **P1 是唯一有环境依赖的阶段**（headful 浏览器）。若客户端环境不允许开图形窗口（远程会话 / 无桌面），退化为"用户在自己机器上跑采集、把语料带回"——与 §17-2 是同一个问题，需一并定。
- 任一步卡住都不阻塞交付：P0/P2/P3 可产出"半程产物"（探测结论 + 契约 + 报告），只有 `reverse` 来源在 P1 完成前拿不到真实语料。

### 18.7 环境前提（已核实）

- 本机 Python 3.13.16，**playwright 已安装**（sidecar `health` 实测 `playwright: true`）。
- 仓库已有 NDJSON sidecar 范式（`dasep-modules/video-hub/backend/main.py` + `sidecar.ts`），可直接沿用信封与进程管理。
- 因此录制层不需要再引 Node 构建链，与客户端发布包保持一致的技术栈。
- **浏览器不进安装包**：本机已装 Chrome（`Program Files\Google\Chrome`）与 Edge（`Program Files (x86)\Microsoft\Edge`）。默认路径是"启动原生浏览器 + CDP 附加"，`playwright install chromium` 只是兜底（仅在系统无任何浏览器时提示用户下载 118MB）。理由三条：① Windows 预装 Edge，等于零前置；② 企业 SSO / 客户端证书 / 密码管理器都在原生浏览器里，干净 chromium 会让用户重登且易被风控识别为未知浏览器；③ 抓的是用户日常浏览器的真实请求，更接近"这系统实际怎么被调用"。
- **登录态持久化**：profile 落在 `~/.dasep/openapi-forge/browser-profile`，同一系统第二次录制无需重登；该目录即敏感数据，不进契约、不进语料、不随交付物带走。
- 解释器解析：`DASEP_OPENAPI_FORGE_PYTHON` → `recorder/.venv` → `python3` / `python` / `py`，逐个 `--version` 真跑确认。
