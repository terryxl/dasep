# 行业插件化落地方案（基础平台 × 行业能力动态注入）

> **文档定位**：回答「DASEP 作为基础平台，行业能力（电商 / 门店 / 制造 / 企业办公…）如何以插件形式动态注入」的完整方案。
> 覆盖：落地方案、现有框架重构点、框架欠缺、插件生命周期、运行时安装 / 卸载、打包预设、TS / Python 双通道。
>
> **依据**：架构铁律以 [`plugin.zh.md`](./plugin.zh.md) 为准；本文所有「现状」结论均来自仓库源码实读，标注 `source:` 行号。
> **与其他文档关系**：不改变 plugin.zh.md 的插件划分与铁律；本文是其在「行业商品化」维度上的实施设计。
> **合并说明（2026-10-21）**：本文已并入 `E:\Project\hot-prompt\dasep-插件化落地方案.md` 的差异化章节 —— **§13 前端插件化与前后端一体化（参考 nsf Bundle 机制）**、**§14 动态安装端到端闭环与事务性增强**、**§15 对本文档的设计缺陷评审**。原 §0–§12 与附录保持不变；§13–§15 补充了官方方案在前端插件运行时、前后端状态联动、安装事务性方面的设计缺口。

---

## 0. 结论先行

1. **现有框架的插件化底盘已经够用一半**：36 个内置插件走 cordis + 动态 import（`host/loader.ts`），asset-hub 已有完整的「资产生命周期 + 授权 + 市场」机制，connector-generic 已能运行时配置化接入长尾系统。**行业差异的大部分，应该用「资产包 + 连接器配置」表达，而不是新写代码插件**——这正是 plugin.zh.md 铁律 C-7（可商品化：「配置 + 少量脚本」）的设计意图。
2. **真正的缺口有四个**：
   - ① 代码插件**只在进程启动时加载一次**，无运行时安装 / 卸载 / 启停 API（`host/loader.ts:142` 只在启动循环里 import）；
   - ② **UI 页面静态注册**，插件无法注入页面 / 导航（`dasep-desktop/src/pages` 为静态 import）；
   - ③ **没有 Python 执行通道**（DSH 是 Node/cordis 单进程，唯一进程外协议是 MCP）；
   - ④ **没有「行业包（Industry Pack）」这个商品单元**：一个行业 = 插件 + 资产 + 配置 + UI + 权限片段的捆绑，现在只能散着装。
3. **落地顺序必须是三步**：
   - **P0**：先做「行业包 = 声明式捆绑」（纯配置与资产，零代码改动小），立刻可交付电商 / 门店等行业；
   - **P1**：打通 TS 代码插件**运行时安装 / 卸载 / 启停**（改造 host/loader → 运行时 registry）；
   - **P2**：Python 插件走**进程外 sidecar 协议**（stdio JSON-RPC，对齐 MCP 形态），并做 UI 动态页面注入。
4. **「某行业不需要知识库 / 业务审批 / 全域数映」**：平台能力插件（L3/L4）天然支持按包裁剪——前提是坚持已有的「所有服务判空调用、缺失即降级」纪律（plugin.zh.md §3.2 R4、`dasep.patch.yml:4-5`），并且裁剪落点用**活配置**（`config/permission-matrix.json` 模式，禁止硬编码，见 §7）。

---

## 1. 现状盘点（源码事实）

### 1.1 已有的插件化基础 ✅

| 机制 | 现状 | 位置 |
|---|---|---|
| 插件挂载 | 解析 `dasep.patch.yml` → 逐条动态 `import()` → cordis `ctx.plugin()`；单插件失败不阻断其余 | `host/loader.ts:142-198` |
| 插件清单 | 36 个插件按 L0~L7 分层，id + 相对路径声明 | `dasep.patch.yml:13-134` |
| 插件规范 | `package.json + cordis.yml + src/index.ts（唯一入口 apply）` | `dasep-plugins/README.md:67-74` |
| 资产生命周期 | asset-hub：6 类资产（skill / prompt / connector / agent-pack / knowledge-base / model-key）的注册、装卸、启用、版本、依赖、可见性 + AssetHandler SPI | `dasep-plugins/asset-authorization/dasep-asset-hub/README.md` |
| 资产门禁 | 安装 ≠ 可用：rbac（授权）× entitlement（订阅）× approval（审核）× skill-guard（护栏）四链取交集 | plugin.zh.md §1.5 |
| 运行时配置化接入 | connector-generic：运行时后台 UI 动态创建连接器实例，**无需编译发布** | `dasep-plugins/README.md:53` |
| action→tool 收口 | 所有连接器 action 变成 Agent 工具的唯一地点在 connector-core | `dasep-plugins/README.md:52` |
| 活配置 | 权限矩阵 `config/permission-matrix.json` 按 mtime 缓存、改文件即生效；策略不落代码 | 工作区铁律（permission-model.md §10） |
| 工具可见性 | tool-profile（light/strong）控制进不进 wire；技能工具按会话激活裁剪 | permission-model.md |
| 插件日志 | 每插件独立 `ctx.dasepLogger`（scope=pluginId），挂载失败留痕 | `host/loader.ts:128-135,190-193` |

### 1.2 关键缺口 ❌（重构点的事实地基）

| # | 缺口 | 源码证据 | 影响 |
|---|---|---|---|
| G-1 | 插件加载**只发生在 DSH 启动**：`loadPlugins()` 启动时循环 import，之后没有任何卸载 / 重载 / 运行时挂载入口 | `host/loader.ts:142-198` | 运行时装插件必须重启 DSH，无法「用户动态安装」 |
| G-2 | `dasep.patch.yml` 是**打包期静态清单**，无 per-installation 差异 | `dasep.patch.yml:1-9` | 所有安装实例能力同质，无法按行业预设 |
| G-3 | desktop 前端**页面静态注册**：`src/pages/*` 全部编译期 import，路由与导航写死 | `dasep-desktop/src/pages/` 目录结构 | 插件无法注入行业页面（如电商的「订单工作台」） |
| G-4 | **无 Python 通道**：DSH 为 Node 单进程，唯一进程外扩展是 MCP 连接器 | `dasep-mcp/`（Go 实现）| Python 能力插件没有落地形态 |
| G-5 | **无行业包单元**：asset-hub 的 6 类资产均为单件，没有「一组资产 + 插件 + 配置」的捆绑与原子安装 | asset-hub README（依赖闭包仅覆盖 agent-pack→skill/kb/model） | 行业交付要手动装 N 个东西、配 M 项开关 |
| G-6 | **无插件代码分发与校验链**：资产市场（asset-market）只对接目录与分发**元数据**，代码插件的下包、哈希、签名、静态扫描闭环不存在 | `dasep-plugins/README.md:37`（market 不管理本地安装生命周期） | 运行时装代码插件的安全前提缺失 |
| G-7 | **无插件级资源隔离**：TS 插件与宿主同进程同权限；Python 更无从谈起沙箱 | — | 三方插件 = 完全可信代码，不可接受 |

---

## 2. 总体设计：三层扩展模型

```
┌────────────────────────────────────────────────────────────┐
│  行业层（Industry Packs，可装卸的商品单元）                    │
│  电商包 / 门店包 / 制造包 / 办公包 …                           │
│  = manifest + 代码插件(TS/Python) + 资产 + UI 页面 + 配置片段  │
├────────────────────────────────────────────────────────────┤
│  平台能力层（可选能力插件，按包启用/停用）                       │
│  知识库(L3) · 业务审批(L4 approval/workflow) · 全域数映 ·       │
│  RAG · 连接器族(L5) —— 现有 L2~L5 插件大多属于此层             │
├────────────────────────────────────────────────────────────┤
│  平台内核（不可插拔）                                          │
│  L0 底座(manager/janitor) · L1 管控安全(rbac/entitlement/     │
│  vault/control-plane) · L6 观测 · L7 持久化 · host/loader     │
└────────────────────────────────────────────────────────────┘
```

**判定规则**（哪些东西允许做进行业插件）：

| 判定 | 归宿 |
|---|---|
| 只需要「接数据 + 出工具」（API 查询、写入、报表） | **连接器配置**（connector-generic / connector-suite 的 adapter 商品），零代码 |
| 需要「提示词 + 技能 + 知识库 + 模型」组合 | **资产行业包**（agent-pack + skill + prompt + kb 绑定），零代码 |
| 需要「新页面 / 新工作台 / 新审批表单」 | **UI 声明式插件**（页面描述 + schema-form，见 §6），低代码 |
| 需要真正的**业务逻辑代码**（行业算法、复杂编排） | **代码插件**：TS 走 cordis（同进程），Python 走 sidecar（进程外） |
| 涉及授权 / 凭证 / 存储 / 审批裁决本身 | ❌ 禁止插件化，归属内核（C-1 单一决策归属铁律） |

> 一句话：**能用配置表达的绝不写代码；写代码的必须过签名 + 静态扫描 + 权限声明。**

---

## 3. 行业包（Industry Pack）：商品单元定义

### 3.1 包结构

```
pack-dasep-commerce/                  行业包 = 一个版本化目录/压缩包
├─ pack.yml                           包清单（唯一权威描述）
├─ plugins/
│  ├─ ts/                             TS 代码插件（cordis 规范，同内置插件）
│  │  └─ commerce-order-worker/       package.json + cordis.yml + dist/
│  └─ python/                         Python sidecar 插件
│     └─ commerce-forecast/           plugin.json + main.py + requirements.txt
├─ assets/                            资产定义（走 asset-hub 注册）
│  ├─ skills/*.skill.yml
│  ├─ prompts/*.yml
│  ├─ connectors/*.json               connector-generic 实例模板 / suite adapter 配置
│  └─ agent-packs/*.yml
├─ ui/
│  └─ pages.yml                       页面声明（route、挂载点、权限码、组件来源）
├─ config/
│  ├─ app.json.fragment.json          app.json 增量节（仅新增，不覆盖）
│  ├─ permission-matrix.fragment.json 权限矩阵增量（工具/审批/可见性）
│  └─ presets.json                    插件启停预设（如：本包需要 knowledge-ingest ON）
└─ dist/signature.json                清单哈希 + 签名（发布方私钥）
```

### 3.2 pack.yml 示例（电商行业包）

```yaml
id: pack-dasep-commerce
name: 电商行业包
version: 1.2.0
dasepEngine: ">=0.4.0"                # 平台版本门槛
publisher: official                   # official | partner | customer
kind: industry                        # industry | capability | solution

requires:                             # 平台能力依赖（声明式，安装时校验）
  plugins:
    - id: dasep-connector-core        # 硬依赖
    - id: dasep-approval              # 审批链路（可选依赖见 optional）
      required: true
    - id: dasep-knowledge-ingest
      required: false                 # 门店Lite版可不装知识库
conflicts: []                         # 互斥包
assets:                               # 声明携带的资产（安装时逐个过 asset-hub）
  - { type: connector, ref: assets/connectors/shopify.json }
  - { type: skill, ref: assets/skills/order-aftercare.yml }
  - { type: agent-pack, ref: assets/agent-packs/ecom-cs-agent.yml }
plugins:
  ts: [commerce-order-worker]
  python: [commerce-forecast]
ui:
  pages: ui/pages.yml
config:
  merge: [config/app.json.fragment.json, config/permission-matrix.fragment.json]
grant:                                # 安装时申请的权限（用户确认界面据此渲染）
  tools: [connector.call, fs.read]
  network:
    - "https://api.shopify.com/*"
  storage:
    tables: ["ecom_order", "ecom_session"]   # 走 store-sql，前缀按包隔离
```

### 3.3 「某行业不需要知识库 / 审批 / 全域数映」的裁剪机制

| 裁剪对象 | 机制 | 依据 |
|---|---|---|
| 平台能力**插件**（如 knowledge-ingest、approval、workflow、全域数映插件） | 包预设 `config/presets.json` 声明 disabled → 写入实例级插件启停表 → loader 跳过挂载（§5）；插件缺失时所有依赖方**判空降级** | `dasep.patch.yml:4-5`（缺失即降级）、plugin.zh.md C-6（可独立启停） |
| 平台能力**工具** | 权限矩阵 `policy.tools` 摘掉该组工具（活配置，改文件即生效） | permission-matrix.json 机制 |
| 平台能力**wire 可见性** | tool-profile 按档位裁剪（light 档摘 shell 同理） | permission-model.md |
| UI 页面（知识库页、审批中心、数映页） | 导航与路由按「插件启停状态 + 权限码」过滤渲染（§6） | 本文档 §6 |

> ⚠️ 两条既有铁律在此场景下的推论：
> - **裁剪必须是活配置驱动，禁止 if(行业==电商) 硬编码**（对应「策略不许硬编码」铁律）；
> - **降级必须显式**：依赖知识库的技能在 knowledge-ingest 关闭时，回答中必须声明「知识库不可用」（plugin.zh.md §1.9 降级纪律）。

---

## 4. 插件形态与运行时通道（TS / Python 双轨）

### 4.1 三种插件形态

| 形态 | 载体 | 适用 | 隔离级别 |
|---|---|---|---|
| **A · 资产/配置** | asset-hub 资产 + 连接器配置 | 接系统、组能力 | 进程内、受四链门禁 |
| **B · TS 代码插件** | cordis 插件（同内置 36 插件规范：`apply(ctx, config)`） | 需要 host 服务/事件/存储深度集成 | 进程内（信任级最高） |
| **C · Python sidecar 插件** | 独立进程 + stdio JSON-RPC（PluginHost 协议） | 算法、数据处理、ML、爬虫 | 进程外（可加资源限制） |

### 4.2 TS 插件：复用现有加载器，增加运行时入口

TS 插件**不发明新规范**，完全沿用内置插件形态（`package.json + cordis.yml + src/index.ts` 唯一 apply 入口），差异仅在安装位置与加载时机：

- 安装位置：`<dataDir>/plugins/installed/<pluginId>/<version>/`（数据目录，不进安装包）；
- 加载：运行时 `import()` 该目录的 dist 入口（与 `host/loader.ts:166` 同一 `import(entry.specifier)` 机制，只是触发源从「启动流程」变为「安装 RPC」）；
- 约束：只能 `import` **dasep-common 暴露的契约**与自身依赖，禁止 require 仓库内部模块（打包期静态扫描断言）。

### 4.3 Python 插件：进程外 sidecar 协议

DSH 是 Node 单进程，Python 不能也不应该进进程内（GIL、依赖地狱、崩溃隔离）。设计：

```
DSH (Node)                          Python Sidecar 子进程
┌──────────────────┐   stdio JSON-RPC / NDJSON
│ PluginHostManager │◄────────────►│ main.py (PluginHost SDK)
│  - spawn/kill     │              │  - 注册 tools / services / events
│  - health check   │              │  - 声明权限 grant
│  - 超时与重启策略   │              │  - 业务逻辑
└──────────────────┘              └──────────────────────
        │
        └─ 把 sidecar 注册的 tools 经 connector-core 统一变成 Agent 工具
           （复用「action 变 tool 唯一地点」，不新开一条工具注册通道）
```

- **协议消息**（对齐 MCP 形态，方便复用心智）：`initialize` / `tools/list` / `tools/call` / `events/subscribe` / `shutdown`；
- **落点**：v1 直接**要求 Python 能力打包成 MCP server、经 dasep-connector-mcp 接入**（零新协议即可用）；v2 再做专用 PluginHost 协议（增益：进程生命周期托管、结构化权限、事件回推）；
- **凭据**：Python 插件永不直读 Key，统一走 `dasep-vault` 注入（铁律 L-6）；
- **审核**：sidecar 工具调用与其他工具同链过 approval / guardrail（铁律 L-7，不因进程外而绕过）。

### 4.4 Python 插件 plugin.json（sidecar 规范）

```json
{
  "id": "commerce-forecast",
  "runtime": "python",
  "entry": "main.py",
  "python": ">=3.11",
  "requirements": "requirements.txt",
  "grant": { "network": ["https://api.example.com/*"], "tools": ["connector.call"] },
  "tools": [
    { "name": "forecast.sales", "description": "销量预测", "inputSchema": { "...": "..." } }
  ]
}
```

---

## 5. 插件生命周期（状态机与流程）

### 5.1 状态机

```
                  ┌────────────┐
  市场/本地导入 ──►│ downloaded │  （仅元数据+包体落盘，未验证）
                  └─────┬──────┘
              哈希/签名/静态扫描/RBAC/entitlement 四道闸
                  ┌─────▼──────┐
                  │ installed  │  （已验证未挂载；config 片段已合并预览）
                  └─────┬──────┘
              用户启用（或包内预设自动启用）
                  ┌─────▼──────┐
        ┌────────►│  enabled   │  （已挂载进 cordis，服务可用）
        │  disable└─────┬──────┘
        │               │ enable / error
        │          ┌────▼─────┐
        └──────────┤ started  │◄── 重载(hot-reload v2)
        │          └────┬─────┘
        │               │ disable
        └────────────────┘
   enabled ──disable──► disabled（挂载保留或卸出，二档策略见 5.4）
   disabled/installed ──uninstall──► uninstalled（数据按保留策略处理，见 §9）
```

每一步的状态与错误全部落 `dasep-audit`（操作日志域 #8：插件启停、资产安装卸载是明确要求的留痕项，plugin.zh.md §1.7）。

### 5.2 安装链路（运行时，用户在 desktop 点「安装」）

```
用户/管控面发起
  → asset-market（发现）或本地 pack 导入
  → 下载/校验：sha256 + 签名验证（G-6 补齐）
  → 静态扫描：TS 插件禁止的 import 清单、Python 网络白名单核对
  → 权限确认：渲染 pack.grant 给用户逐项确认（skill-guard 的 allow_tools 同款体验）
  → 依赖求解：requires.plugins 是否可用（缺 knowledge-ingest 且 required=true → 阻断或提示降级安装）
  → entitlement 检查：订阅是否覆盖该包（plugin.zh.md §1.10 三个强制点之一）
  → 资产注册：assets/* 逐个走 asset-hub AssetHandler（skill→skill-registry 等）
  → 配置合并：app.json / permission-matrix 的 fragment 按「仅新增节」纪律合并
  → 挂载：PluginRegistry.install() → cordis ctx.plugin() → 服务可用
  → UI 通知：desktop 收到 plugin.installed 事件 → 导航刷新
```

### 5.3 卸载链路

```
uninstall(packId)
  → 前置检查：是否有进行中的会话/工作流引用包内工具（引用计数）
  → 停用：ctx.dispose() 该插件子树（cordis 支持作用域销毁）；sidecar kill
  → 工具下线：connector-core 注销对应 action 工具；下次会话装配不再进 wire
  → 资产处理：包注册的 skill/agent-pack 标记 uninstall 或按用户选择保留
  → 数据处理：业务表按 §9 策略（默认保留数据、只摘能力）
  → 配置回滚：fragment 移除（permission-matrix 恢复）
  → 审计留痕
```

### 5.4 disable 的二档策略

| 档位 | 行为 | 适用 |
|---|---|---|
| soft（默认） | 停止接收新调用、从会话装配中摘除，已注册服务保留在 ctx | 快速开关 |
| hard | cordis 子树 dispose，完全卸出 | 排障、升级前 |

> 现状澄清：**平台内核层（L0/L1/L6/L7）不允许运行时卸载**——rbac/vault/store 等被全系统依赖，卸载即崩溃，违反 C-6。可插拔的只有平台能力层（L2~L5）与行业层。

### 5.5 升级与回滚

- 版本目录并存：`<pluginId>/1.2.0/` 与 `1.3.0/` 同时在盘，启停指向切换（原子切换、秒级回滚）；
- 升级 = 安装新版本 + 停旧 + 数据迁移钩子（pack 声明 `migrations/`，由 store-sql 执行）；
- 回滚 = 指回旧版本目录 + 反向迁移（v1 可只做「回滚到上一版」一档）。

---

## 6. UI 动态注入（desktop 前端）

### 6.1 页面声明协议（pack 携带 `ui/pages.yml`）

```yaml
pages:
  - route: /commerce/orders
    title: 订单工作台
    mount: sidebar            # sidebar | settings | workspace
    icon: shopping-cart
    permissionCode: commerce.order.view   # 复用现有权限码体系
    pluginReady: commerce-order-worker    # 后端插件就绪才显示
    component:
      kind: remote            # remote | schema-form | iframe
      entry: plugins/commerce-order-worker/ui/orders.js   # 打包进插件包的前端 bundle
  - route: /commerce/inspection
    title: 入库质检单
    mount: workspace
    component:
      kind: schema-form       # 纯表单页走 schema-form 引擎，零前端代码
      schema: assets/schemas/inspection-form.json
```

### 6.2 desktop 改造

1. **导航与路由改注册表驱动**：`Layout` 侧边栏与路由表从静态数组改为「内置页 + `plugin.pages` 合并」，监听 `plugin.installed / plugin.disabled` 事件实时增删（现有 `src/pages/Layout.tsx`、`App.tsx` 是改造点）；
2. **remote 组件加载**：插件包内的前端 bundle 用动态 `import()`（Vite 支持运行时 import 数据目录产物）加载，组件**只能使用宿主注入的 UI Kit**（共享 `src/components` 里沉淀的共享组件，符合「跨页面复用共享样式/组件」的既有约定）；
3. **schema-form 优先**：纯展示/表单类行业页面强制走 schema-form（仓库已有 schema-form 体系，`docs/dasep/schema-form.zh.md`），把 remote bundle 限定为少数真正需要交互逻辑的页面；
4. **iframe/webview 作为兜底**：三方页面（客户已有系统）直接 iframe 嵌入，不给宿主上下文。

> 取舍说明：不引入微前端框架（qiankun 等）。桌面端页面数量可控，registry + 动态 import + schema-form 三件套已覆盖诉求，微前端的运行时样式/路由隔离复杂度不值得。

---

## 7. 配置与权限的合并纪律

行业包携带的配置片段必须遵守以下铁律（均沿用既有机制，不新造）：

| # | 纪律 | 依据 |
|---|---|---|
| CF-1 | `app.json` **只新增节**，禁止覆盖已有节；冲突即安装失败并报告 | 工作区定式「app.json 只新增节」 |
| CF-2 | 权限矩阵 fragment 合并进 `config/permission-matrix.json`（活配置，改文件即生效，无需重启） | permission-matrix 机制（§1.1） |
| CF-3 | 插件启停状态落**实例级插件注册表**（store-sql 新域表 `plugin_registry`，数据类别 A/B 按管控面模式定），loader 启动时读它决定跳过谁——**dasep.patch.yml 降级为「出厂内置清单」** | G-1/G-2 的解法 |
| CF-4 | 包声明的 `grant` 必须逐项用户确认（或管控面预授权），确认记录进 audit | 铁律 L-7 / skill-guard 模式 |
| CF-5 | 插件业务表必须走 `dasep-store-sql` 且带包前缀（`ecom_` / `mfg_`），禁止自建表/自选引擎/硬编码路径 | 铁律 DB-6 |

---

## 8. 分发与安全（G-6/G-7 补齐）

### 8.1 分发三通道

| 通道 | 说明 |
|---|---|
| 打包预设 | 安装器按行业 flavor 出包：`dasep-setup-retail.exe` = 内核 + 全量平台能力 + 预置 N 个行业包（installed 未启用状态或按预设启用） |
| 市场（asset-market） | 包作为新型资产上架：目录元数据在管控面，包体分发走对象存储，客户端经 market 领用 |
| 客户私有分发 | `visibility: private` 包经客户自建管控面/文件分发，不上公开市场（对应企业私有资产机制） |

### 8.2 安全闸门（安装时强制，顺序执行）

1. **sha256 校验** → 2. **签名验证**（official / partner 证书链；customer 自签需管理员导入根证书）→ 3. **静态扫描**（TS：import 白名单外即拒；Python：requirements 锁版本 + 网络声明与代码比对）→ 4. **grant 确认** → 5. **RBAC/entitlement**。
   运行期继续受既有四链约束（rbac / entitlement / approval / guardrail），**代码插件不因本地安装而豁免任何一条**。

### 8.3 Python sidecar 隔离

- 子进程以受限环境变量启动（禁继承宿主全部 env）；
- 文件系统访问限制在包目录 + 用户工作区白名单；
- CPU/内存/超时限制由 PluginHostManager 管理，超限 kill + 熔断（复用 §1.9.2 熔断语义）；
- v1（走 MCP server 接入）自动获得 connector-mcp 现有的进程管理边界。

---

## 9. 数据所有权（卸载不丢数据）

| 数据 | 位置 | 卸载时 |
|---|---|---|
| 插件业务表（`ecom_*` 等） | store-sql，DB-6 | **默认保留**（可再装回来继续用）；提供「彻底清除」显式选项，二次确认 |
| 插件配置 / 启停状态 | `plugin_registry` + 合并后的 config | 配置片段回滚；registry 记录保留（含历史版本） |
| 包注册资产 | asset-hub（asset / asset_install 表） | 随包卸载，用户可选保留 skill/prompt |
| 会话中产生的引用 | 内核会话文件 | 不动（会话原文属内核持久化，插件无权触碰） |

---

## 10. 现有框架重构点清单（按改造对象）

### 10.1 host / DSH 侧

| 重构点 | 现状 → 目标 | 涉及 | 量级 |
|---|---|---|---|
| R-1 | 启动-only 加载 → **PluginRegistry 服务**：`install/disable/enable/uninstall/reload` 五个 RPC，内部仍走 cordis `ctx.plugin()` 与子树 dispose；启动时先读 `plugin_registry` 决定跳过清单中哪些 | `host/loader.ts`、新 `host/plugin-registry.ts` | 大（核心） |
| R-2 | `dasep.patch.yml` 语义收窄为「出厂内置清单」；实例差异全走 registry | `dasep.patch.yml` | 小 |
| R-3 | RPC 端点新增插件管理域（列表/状态/安装进度事件推送） | `docs/dasep/dasep-rpc-endpoints.md` 对应实现 | 中 |
| R-4 | sidecar 运行时：PluginHostManager（v1 可先不做，用 connector-mcp 顶着） | 新模块 | 中（v2） |
| R-5 | 插件卸载验证：补 cordis 子树 dispose 的副作用测试（现有插件从未被 dispose 过，可能有隐式全局状态——**这是运行时卸载的最大技术风险**，见 §12） | tests/ | 中 |

### 10.2 dasep-plugins 侧

| 重构点 | 内容 | 量级 |
|---|---|---|
| R-6 | asset-hub 新增第 7 类资产 `industry-pack`（或独立 pack-handler），AssetHandler 实现 §5.2 安装链路 | 中 |
| R-7 | asset-market 支持包体分发（当前只对接目录与元数据） | 中 |
| R-8 | connector-core：注销 action 工具的路径（现在只有注册，卸载需要对称的 unregister + 会话装配失效） | 中 |
| R-9 | 各 L2~L5 插件自查「判空降级」完整性：被行业裁剪后必须可启动、可回答（可启动已有保证——单插件失败不阻断；可回答需抽查 systemPrompt 段、input-gate 命令注册等引用点） | 中 |

### 10.3 dasep-desktop 侧

| 重构点 | 内容 | 量级 |
|---|---|---|
| R-10 | 路由/导航改注册表驱动 + 监听插件事件（§6.2） | 中 |
| R-11 | 插件管理页：包列表、安装向导（含 grant 确认 UI）、启停、卸载、升级 | 中 |
| R-12 | remote bundle 加载器（动态 import 数据目录产物 + UI Kit 注入） | 中 |

### 10.4 打包 / 发布侧

| 重构点 | 内容 | 量级 |
|---|---|---|
| R-13 | 行业 flavor 构建：同一内核 + 不同预设包 → 差异化安装包（或统一安装包 + 首启行业选择向导，**推荐后者**，避免多包维护） | 中 |
| R-14 | 包签名工具链（发布方密钥、CI 签名、客户端证书分发） | 中 |
| R-15 | 包静态扫描器（TS import 白名单、Python 依赖与网络声明核对） | 中 |

---

## 11. 分期路线

### P0 · 行业包 + 打包预设（~2~3 周量级，零运行时改造）
- 定义 pack.yml 规范 + 包目录结构（§3）；
- asset-hub 注册 `industry-pack` 处理器：安装 = 资产批量注册 + 配置 fragment 合并 + registry 启停（先只做「重启后生效」档）；
- desktop 插件管理页 v1（列表 / 启停 / 安装本地包）；
- 首个样板：**电商包**（connector-commerce 已存在，包 = connector 配置 + 客服 agent-pack + 售后 skill + 订单工作台 schema-form 页）；
- 验证裁剪：门店 Lite flavor 关闭 knowledge-ingest / approval / 全域数映，跑通「缺失即降级」。

### P1 · TS 插件运行时装卸（核心攻坚）
- R-1 PluginRegistry + RPC 全链路；
- R-5 dispose 副作用治理（内置 36 插件逐个过 dispose 测试）；
- 包签名 + 静态扫描器（安全闸门先行于开放三方）；
- 升级/回滚（版本目录并存）。

### P2 · Python 通道 + UI 动态注入
- v2a：Python 能力统一走 MCP server 打包规范（文档 + 脚手架，零协议开发）；
- v2b：PluginHost sidecar 协议（若 MCP 通道验证不够用）；
- R-10/12：remote 页面注入（schema-form 优先，remote bundle 收口 UI Kit）。

### 明确不做（防跑偏）
- ❌ 内核层（L0/L1/L6/L7）可插拔；
- ❌ 微前端框架；
- ❌ 插件绕过 store-sql / vault / approval 的「快捷通道」；
- ❌ 运行时热替换内置平台能力插件（平台能力启停走 registry + soft-disable，不追求不停机卸载）。

---

## 12. 风险与开放问题

| # | 风险 | 应对 |
|---|---|---|
| K-1 | **cordis 子树 dispose 的未知副作用**：现有 36 插件从未在运行期被卸载，可能存在模块级状态 / 定时器 / 事件监听残留 → 内存泄漏或幽灵行为（参考已知坑：模块级 `export const inject` 是反模式） | P1 前置专项：逐插件 dispose 测试；规范补充「插件禁止模块级可变状态」 |
| K-2 | TS 插件进程内 = 完全信任：静态扫描挡不住运行时恶意行为 | v1 仅官方/伙伴签名包可装；三方 TS 插件长期方案考虑 worker 隔离或直接引导其走 Python/MCP 进程外形态 |
| K-3 | 会话进行中卸载插件：已装配进 wire 的工具失效时序 | 卸载前置引用计数检查（§5.3）；进行中会话保持旧工具至会话结束 |
| K-4 | 配置 fragment 合并冲突（两包改同一节） | CF-1「只新增节」+ 冲突即拒绝安装并报告；不做自动合并 |
| K-5 | 行业包越做越重，退化为「分行业大版本」 | 商品纪律：包内代码占比纳入上架审核指标；优先资产/配置表达（C-7） |
| K-6 | dasep-desktop 与 DSH 的 RPC 能力边界（已知有 session RPC 限制） | 插件管理 RPC 设计前先对照 `dsh-session-rpc-limits` 专题确认走 dasep 域还是 DSH 域 |

---

## 13. 前端插件化与前后端一体化（参考 nsf Bundle 机制）

> 补强：官方 §6（UI 动态注入）只到「`pages.yml` 声明 + 动态 import + schema-form」，缺少**前端插件运行时**与**前后端状态联动**。本节参考 `E:\BeijingProjects\mes\nsf`（原 ns-ui）的 Bundle 装配机制补齐这两块。

### 13.1 参考样板：nsf（原 ns-ui）前端 Bundle 机制

> 一句话模型：**一个可部署前端 = 「壳（app）」调「starter（装配者）」，把一串「bundle（贡献单元）」按顺序装起来。** 层不是代码概念，只体现为 bundle 来自哪个模块、在装配数组里的位置。

```ts
// Bundle = 插件单元（公开入口只导出 defineBundle / bootstrap / 类型）
export interface Bundle {
  id: string;                 // `@scope/name` → `scope.name`，如 "ns.foundation" / "mom.wms"
  version: string;            // 必填，须与 package.json.version 一致（CI 校验）
  requires?: string[];        // 依赖的 bundle id：只校验，不自动解析
  activate?(ctx: BundleContext): void;
}
export interface BundleContext {          // 所有注册都经它，引擎记录「谁注册了什么」
  bundleId: string;
  registerWorkspace(d): void;             // 页面（懒加载 load: () => import(...)）
  registerCommand(id, run): void;
  registerView(d): void;                  // 侧栏 View / 辅助面板
  registerActivityBarItem(i): void;
}
export function defineBundle(b): Bundle;  // 声明即校验（id 格式、version 必填）
export function bootstrap({ bundles, brand?, footer? }): ComponentType;  // 装配
```

**关键设计**（dasep 前端直接借鉴）：
- **菜单不是特殊贡献类型**：就是 `activate` 里经 `ctx` 的一次普通注册（registerWorkspace/View/ActivityBar），没有独立的「菜单插件」。
- **注册收口**：全局 `register*` 只在 `@ns/engine/internal`（仅引擎/单测可用）；业务包只能经 `BundleContext`。引擎因此记得住归属 → 冲突能指名道姓、装配清单页能显示来源。
- **两条严格校验**：①同 id 重复声明 → 抛错；②`requires` 不在清单里或排在后面 → 抛错。**装配顺序 = 优先级**（被依赖者在前，行业定制永远最后）。
- **严格到底（ADR 8）**：装配/配置错误 → 整壳不可用 + **可读装配失败页**（出错 bundle + 完整清单），不裸白屏；数据加载错误走页面 error boundary。
- **只读装配清单页**：展示各 bundle 的 id/version/git sha/装配顺序/requires —— 现场排障「这环境装了什么、谁改了谁」一眼可见。

### 13.2 dasep 前端三层（对齐官方 §6，补注册表驱动）

| 层 | 角色 | 内容 |
|---|---|---|
| **dasep-engine**（前端） | 引擎 | `defineBundle` / `bootstrap` / `BundleContext` / 注册表（workspace/view/command/activityBar）+ 两条校验 + `internal` 注册收口 |
| **dasep-starter**（前端） | 装配者 | `createApp({ bundles, brand?, footer? })` + 根路由状态机 + 装配失败页 + 骨架页 |
| **壳 apps/\<行业\>** | 装配清单 | 每个行业壳只写 `createApp({ bundles: [...] })`（预设行业 bundle 数组） |

改造对照（官方 §6.2 的落点）：
- `App.tsx` 硬编码 `page` + switch → `createApp({ bundles })` 装配根组件，页面由注册表驱动（`Workspace.load()` 懒加载）；
- `Sidebar/Topbar/Drawer` 菜单数据源从写死回调改为读注册表，按 slot 渲染；
- 功能模块组件抽成独立前端 bundle（`defineBundle` + `ctx.registerWorkspace` 懒加载页面）。

> **与官方 §6 的关系**：官方 `pages.yml` 的 `component.kind`（remote / schema-form / iframe）保留；本节的 Bundle 机制是在其上加一层「前端注册表 + 归属 + 生命周期」，让 remote bundle 的挂载有契约、有归属、可排障。schema-form 优先、iframe 兜底不变。

### 13.3 前后端插件一体化（核心）

> nsf 已论证前端「bundle 聚合清单 + createApp」与后端「依赖聚合清单 + 启动类」同构；dasep 更进一步——让**同一个插件**同时贡献前端页面与后端能力，前后端生命周期联动。

- **同源装配**：一条 `plugin.manifest.json` 的 `frontend` 段由前端 dasep-engine 消费（→ BundleContext 注册 workspaces/views），`backend` 段由后端 PluginRegistry（cordis）消费（→ `ctx.plugin(entry)`）。装配清单前后端各一份，但都源于 manifest 的 `id/version/requires`，避免两端配置漂移。
- **生命周期联动**：后端 `dasep-plugin-registry` 为状态权威（存 `plugin_registry`），前端是**只读投影 + 操作入口**：
  - `enable(id)`：后端 `ctx.plugin()` 注册能力 + 广播 `on-enabled` → 前端 `import()` 该 bundle + `activate(ctx)` 注册页面；
  - `disable(id)`：后端 disposer() 卸载 + 广播 → 前端从注册表移除导航、卸载已加载 chunk；
  - **加载时序**：前端首屏先渲染 L1 骨架，后端 registry 就绪后推送已启用插件清单 → 前端按序装配（被依赖者在前，行业定制最后）。
- **注册经 ctx、装配经清单**：前端只能经 `BundleContext` 注册、经 `createApp` 清单装配；后端只能经 cordis `ctx` 注册、经 registry/patch 清单装配。菜单不是特殊贡献类型。
- **跨语言**：`kind=python` 插件前端仍是普通 bundle（照常注册页面），后端能力走 Python（§4.3 sidecar / §4.1 MCP）。

### 13.4 一体化插件示例（资料库 / 自动化）—— 决策边界

> **明确边界**：把「**资料库**」「**自动化**」做成**前后端一体化插件**（前端页面 bundle + 后端插件能力 + 同一 manifest + 生命周期联动）。**其余模块不做成插件**：
> - 提示词 / 技能 / 连接器 / 资料库**资产** → 走 asset-hub（已是资产，动态加载已有），不套代码插件；
> - 对话（chat）→ 留在平台内核，不可插拔（只做「对话内注入行业工具」扩展点）；
> - 工作空间 → 平台能力，保留内置，不做成可卸载插件。
>
> 一体化插件的核心：**一个插件 = 前端页面代码（builtin bundle，同仓）+ 后端插件能力（cordis）+ 同一 manifest + 前后端生命周期联动**。

**示例 ① · 资料库插件（`dasep-knowledge`）**

```yaml
# 同一 manifest，前后端同源
id: dasep-knowledge
kind: ts
requires: [dasep-store-vector, dasep-rag-bridge]     # 后端依赖
backend:                                               # 后端插件能力（cordis）
  ts:
    - knowledge-ingest    # L3：文档/DB 摄取
    - rag-bridge          # L3：检索增强
frontend:                                              # 前端页面 bundle（builtin，同仓）
  workspaces:
    - { id: knowledge.search, caption: 资料库, module: knowledge,
        load: <同仓> dasep-desktop/src/knowledge/frontend  # 前端代码不进 pack
      }
  views:
    - { id: knowledge.menu, title: 资料库, position: left }
presets: { default: true }                             # 制造/办公默认开，电商/门店可关
```

- **前端代码位置**：同仓 `dasep-desktop/src/knowledge/frontend`（`builtin`，随主应用构建期编译），pack 用 `plugins.ref: [dasep-knowledge]` 引用，**不把前端代码拷进 pack**（对标 nsf：前端 bundle 同仓、壳只写装配清单）。
- **一体化联动**：`enable(dasep-knowledge)` → 后端 `ctx.plugin(knowledge-ingest)` 注册摄取/检索能力 + 广播 → 前端 `activate` 注册「资料库」页与菜单（§13.3 生命周期联动）。

**示例 ② · 自动化插件（`dasep-automation`）**

```yaml
id: dasep-automation
kind: ts
requires: [dasep-session, dasep-notify]                 # 后端依赖
backend:
  ts: [workflow]                # L4：流程编排
frontend:
  workspaces:
    - { id: automation.editor, caption: 自动化, module: automation,
        load: <同仓> dasep-desktop/src/automation/frontend   # 前端代码不进 pack
      }
  views:
    - { id: automation.menu, title: 自动化, position: left }
presets: { default: true }      # 通用能力，各行业默认开
```

- 前端「自动化」页（流程画布 / 触发器 / 运行日志）为 builtin bundle，后端 `workflow` 插件提供编排能力；两者经同一 manifest + 生命周期联动装配。
- 打包预设：行业 pack 的 `plugins.ref` 引用 + `presets` 决定「资料库 / 自动化」该行业开不开；不需要的行业**构建期裁剪**（页面与后端都不进安装包）。

> **验收**：在一个行业包中启用 `dasep-knowledge` / `dasep-automation`，前端出现「资料库」「自动化」页且后端能力可用；关闭则该行业页 + 能力都不存在（不渲染而非渲染后报错）。

**示例 ③ · 五个独立插件（最终划分）**

> 顶部这一排功能**不捆成一个套件**，而是拆成 **5 个独立插件**，各含前端页面 + 后端能力（前后端一体化）：

| 插件 | 包含能力 | 后端 cordis | 前端 builtin 页面（同仓） |
|---|---|---|---|
| `dasep-knowledge`（示例①） | 资料库 | knowledge-ingest / rag-bridge | desktop/src/knowledge/frontend |
| `dasep-automation`（示例②） | 自动化 | workflow（自动化执行） | desktop/src/automation/frontend |
| `dasep-workflow`（示例④） | **工作流编排** | workflow-engine（编排/流程定义） | desktop/src/workflow/frontend |
| `dasep-authority`（示例⑤） | **我的授权** | authority-page（展示页） | desktop/src/authority/frontend |
| `dasep-business`（示例③） | **企业业务**：全域数映 / 业务审批 / 业务辅助填报 / 交叉风控 / 单据预审 / 流程治理 | dasep-overview / approval / form-assist / risk-control / pre-audit / process-govern | desktop/src/business/{overview,approval,form-assist,risk-control,pre-audit,process} |

**示例 ③ · 企业业务插件（`dasep-business`）—— 6 个能力一个插件**

```yaml
id: dasep-business
kind: ts
requires: [dasep-connector-core, dasep-session]
backend:
  ts:                              # 6 个业务能力各一个后端插件
    - dasep-overview               #   全域数映（数据看板）
    - dasep-approval               #   业务审批（L4）
    - dasep-form-assist            #   业务辅助填报
    - dasep-risk-control           #   交叉风控（制造业强项）
    - dasep-pre-audit              #   单据预审
    - dasep-process-govern         #   流程治理
frontend:                          # 6 个页面 bundle（builtin，同仓，不进 pack）
  workspaces:
    - { id: biz.overview,     caption: 全域数映,     module: business, load: <同仓> desktop/src/business/overview }
    - { id: biz.approval,     caption: 业务审批,     module: business, load: <同仓> desktop/src/business/approval }
    - { id: biz.form-assist,  caption: 业务辅助填报, module: business, load: <同仓> desktop/src/business/form-assist }
    - { id: biz.risk-control, caption: 交叉风控,     module: business, load: <同仓> desktop/src/business/risk-control }
    - { id: biz.pre-audit,    caption: 单据预审,     module: business, load: <同仓> desktop/src/business/pre-audit }
    - { id: biz.process,      caption: 流程治理,     module: business, load: <同仓> desktop/src/business/process }
presets: { default: true }         # 套件内 6 子能力可单独启停（电商可关交叉风控/单据预审）
```

**示例 ④ · 工作流编排插件（`dasep-workflow`，独立）**

```yaml
id: dasep-workflow
kind: ts
requires: [dasep-session, dasep-connector-core]
backend: { ts: [workflow-engine] }          # 流程定义/编排（≠ 自动化的执行层）
frontend:
  workspaces:
    - { id: wf.editor, caption: 工作流编排, module: workflow, load: <同仓> desktop/src/workflow/frontend }
presets: { default: true }
```

**示例 ⑤ · 我的授权插件（`dasep-authority`，独立）**

```yaml
id: dasep-authority
kind: ts
requires: [dasep-rbac]                       # 依赖权限模型
backend: { ts: [authority-page] }            # 仅授权展示页
frontend:
  workspaces:
    - { id: auth.page, caption: 我的授权, module: authority, load: <同仓> desktop/src/authority/frontend }
presets: { default: true }
```

**一体化要点**：
- **5 个插件各自 = 前端 builtin 页面（同仓）+ 后端 cordis 插件 + 同一 manifest + 生命周期联动**；`enable/disable` 同时驱动前后端。
- **「工作流编排」与「自动化」分开**：`dasep-workflow` = 流程定义/编排（画布、审批流），`dasep-automation` = 自动化执行（触发/定时/规则，跑在 workflow 引擎上）；两者可独立裁剪。
- **边界**：「我的授权」**展示页**可插件化，但 **rbac 授权裁决在平台内核（不可插拔）**——卸载 `dasep-authority` 只摘授权页，不摘权限模型。
- **打包**：行业 pack 用 `plugins.ref` 引用这 5 个插件的子集 + presets 决定开不开；不需要的**构建期裁剪**（页面与后端都不进安装包）。

---

## 14. 动态安装：端到端闭环与事务性增强（对齐 §5）

> 官方 §5.2 已给出安装链路十步，但**缺少事务性保证**：中途失败会留半安装状态（资产已注册、config 已落盘但能力不可用）。本节补「准备 → 提交 → 回滚」三段，并收敛成端到端闭环。

### 14.1 端到端闭环

```
用户点击「安装」───┬── 来源：asset-market / 本地 pack 导入 / 打包预设
                  ▼
① 后端 RPC install(pack)             dasep-plugin-registry（§10.1 R-1）
② 安全闸门 sha256→签名→静态扫描→grant 确认→RBAC/entitlement（§8）
③ 依赖求解 requires.plugins 版本/顺序校验（fail-loud）
④ 资产注册 assets/* 逐个走 asset-hub
⑤ 配置合并 app.json / permission-matrix fragment「仅新增节」（§7 CF-1/2）
⑥ 挂载     cordis ctx.plugin(import(entry)) → 服务可用；返回 disposer
⑦ 前端联动 广播 on-installed/on-enabled → 前端 import bundle + activate → 导航刷新（§13.3）
⑧ 就绪     RUNNING：后端能力 + 前端页面均可访问
   ── 之后 ── enable/disable（soft/hard 二档）· upgrade（版本目录并存原子切换）
            · uninstall（引用计数 → dispose → 工具下线 → 数据保留 → 配置回滚）
```

### 14.2 三段事务（保证状态一致，消除半安装）

| 阶段 | 动作 | 失败处置 |
|---|---|---|
| **准备**（①~④） | 校验 / 扫描 / 授权 / 依赖 / 资产注册（先写**暂存**，标记 pending） | 任一步失败 → 中止，清理暂存资产，不留半安装状态 |
| **提交**（⑤~⑥） | 配置合并 + cordis 挂载（先尝试挂载，成功才提交） | 挂载失败 → 回滚已合并 fragment + 撤销暂存资产注册 |
| **收尾**（⑦~⑧） | 前端 activate + 状态落 `plugin_registry`（RUNNING） | 前端失败 → 后端已可用，前端标记异常并告警（不出现「前端已启用但 404」） |

### 14.3 对应分期

| 阶段 | 能力 | 说明 |
|---|---|---|
| P0 | 动态安装（重启后生效档） | registry 写 `plugin_registry`，loader 启动读它挂载；行业包可装可卸 |
| P1 | 运行时装卸（免重启） | 完整 PluginRegistry + RPC；dispose 副作用治理（K-1）；三段事务落地 |
| P2/P3 | Python 增量 + 市场分发 | sidecar/MCP 通道；市场包体分发 + 签名链（§8.1） |

---

## 15. 对本文档的设计缺陷评审

> 本节为**自我评审**，用于后续迭代；不否定 §0–§14 的主体设计，仅指出「未覆盖 / 偏弱」的点，供 dasep 团队补强。标注：✅ 本文 §13/§14 已补；⚠️ 开放问题待解决。

### 15.1 前端插件机制（官方 §6 最薄弱处）

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-1 | UI 注入只有 `pages.yml` + 动态 import + schema-form，**无前端注册表 / 归属记录** | 页面 id 撞车只能白屏、无法定位来源；无只读装配清单排障 | ✅ §13.2 BundleContext 收口 + 归属 + fail-fast |
| D-2 | 无**前端生命周期状态机**：前端只被动刷新导航，remote bundle `import()` 失败时前端「已启用」与后端不对齐 | 前端显示已启用但页面 404 | ✅ §13.3 前后端共享状态机（前端只读投影） |
| D-3 | 无**装配失败页 / 严格到底** | 前端 bundle 装配错误 → 整壳/该页白屏，排障无抓手 | ✅ §13.1 可读装配失败页 + 只读装配清单页 |
| D-4 | remote bundle 只限「宿主注入 UI Kit」，**无 CSS 样式隔离 / 作用域**、无 UI Kit 版本锁定 | 三方页面样式串染宿主、UI Kit 升级破坏插件页面 | ⚠️ shadow DOM 或 scoped CSS；UI Kit 锁版本随包 |

### 15.2 安装非事务性（官方 §5）

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-5 | 安装链路十步**中途失败无回滚/补偿**：资产已注册、config fragment 已落盘，挂载失败 → 半安装状态 | 资产可见但能力不可用；重试可能重复注册 | ✅ §14.2 三段事务（准备/提交/回滚） |

### 15.3 grant 对 TS 插件是纸面声明

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-6 | `pack.yml.grant`（tools/network/storage）安装时确认，但 **TS 插件与宿主同进程同权限**，grant 只是「声明」无运行期强制；K-2 承认静态扫描挡不住运行时恶意 | 三方 TS 插件的 grant 形同虚设 | ⚠️ v1 仅 official/partner 签名；三方引导走 Python/MCP 进程外；grant 对 TS 至少做静态核验 |

### 15.4 配置合并 diff 粒度 + presets 优先级

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-7 | CF-1 禁 app.json 覆盖，但 permission-matrix **合并式**；卸载「fragment 移除」无法精确移除「本包贡献的部分」 | 卸载一个包残留/误删他包配置 | ⚠️ 配置合并做带来源标记的增量 + 安装快照，卸载按来源精确回滚 |
| D-8 | `presets.json` 与**用户手动启停**优先级未定义：包升级重新应用 presets 是否覆盖用户手动改过 | 用户手动关掉的插件被升级强行打开 | ⚠️ presets 只作用于首次安装，升级不重写 `plugin_registry` 的用户手动状态 |

### 15.5 Python 通道协议-需求错配

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-9 | v1 强制 Python 打包成 MCP server，但 **MCP 是工具粒度（一次性调用）**，长驻型能力（会话、爬虫、持续采集）无落点 | 长驻型 Python 能力 v1 无法表达 | ✅ §4.3/§14.3 v1 MCP / v2 sidecar 分层；长驻型走 sidecar |
| D-10 | Python 插件**依赖安装**未提：`requirements.txt` 谁来装、装到哪、多插件版本冲突 | 环境管理混乱、进程泄漏 | ⚠️ 定义 per-pack 虚拟环境 + 版本锁 + 生命周期停启归属 |

### 15.6 包间依赖治理 + 多行业叠加

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-11 | 依赖求解只到 `required=true 缺失阻断`，**无版本区间、无依赖环检测、无装配顺序** | 版本漂移、环依赖、加载顺序不确定 | ✅ §13.1 两条校验（重复 id / requires 顺序）+ 只校验不解析 |
| D-12 | 假设「一实例一行业」，**未定义行业包可叠加性**（门店+电商混合、行业切换、两包同开冲突） | 真实客户常混合行业，无法表达 | ⚠️ 明确行业包可叠加 + 叠加冲突规则（按能力/工具粒度合并，非法组合报错） |

### 15.7 四层裁剪无单一事实源 + 可观测性弱

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-13 | 四层裁剪（插件 presets / 工具 permission-matrix / wire tool-profile / UI 权限码）分属**不同机制，无单一事实源**，可能不一致 | 裁剪不一致 → 该隐藏的露出/该露出的隐藏 | ✅ 四层同源于插件启停状态 + 权限码过滤渲染 |
| D-14 | 无可观测性：无**只读装配清单视图**（id/version/git sha/顺序）、无插件健康/版本漂移检测 | 现场排障无抓手 | ✅ §13.1 只读装配清单页 |

### 15.8 多来源包版本漂移

| # | 缺陷 | 影响 | 处置 |
|---|---|---|---|
| D-15 | 打包预设 / 市场领用 / 本地导入三来源的包，哈希/签名校验链是否一致、同插件多来源版本漂移未定义 | 同插件不同来源版本不一致，装载哪个无约束 | ⚠️ 以「市场/官方源」为版本权威，本地导入与预设须满足同一签名链 |

---

## 16. 落地实施：代码封装与重构步骤（先基础 → 再插件化 → 再动态安装 → 再预设 → 最后 Python）

> **落地顺序的硬约束**：① **先重构基础框架**；② **确保当前现有模块能插件化**；③ **打通动态安装插件**；④ **预配置基础包含哪些插件**（出厂预设 + 行业预设）；⑤ **最后才接入 Python 通道**。Python 依赖前四步的基础设施（registry / 生命周期 / 安全闸门 / 前端联动），前置未就绪则 Python 插件无法被管理、无法注入 UI，所以**不要与前四步并行抢占核心重构资源**。
>
> 每步都以「现有 36 插件 + desktop 不回归」为硬验收（回归基线）。

### Step 0 · 冻结现状基线（不破坏运行）

- **动作**：先跑通现有 36 后端插件 + desktop 的 `build / dev / 启动`，记录一份「出厂态回归基线」（§11 P0 的 baseline）。
- **目的**：后续每一步重构都要保证现有模块不回归；任何一步把现有功能改坏，先回退再继续。

### Step 1 · 重构基础框架（先于一切，地基先行）

| 端 | 动作 | 产出 |
|---|---|---|
| 后端 | 抽 `dasep-plugin-registry`（cordis 插件，L0），替代 `host/loader.ts` 的静态逻辑；定义 manifest 契约 + `plugin_registry` 表（§10.1 R-1/R-2、§7 CF-3） | 「插件单元 + 装配器 + 注册表」地基；现有 36 插件先用**全量出厂清单**照常激活，零回归 |
| 前端 | 建 `dasep-engine`（defineBundle / bootstrap / BundleContext / 注册表 + 两条校验）+ `dasep-starter`（createApp + 装配失败页 + 骨架页，§13.2）；先把现有 `App.tsx` 包进 createApp（哪怕只有一个「平台核心」bundle） | 前端具备装配器与注册表；页面仍由现有组件渲染，行为不变 |

> 这一步**不改业务逻辑**，只建框架层地基。验收：现有 36 插件无回归、desktop 正常启动。

### Step 2 · 现有模块插件化（把存量改造成插件形态）

| 端 | 动作 | 产出 |
|---|---|---|
| 后端 | 36 个插件已符合标准形态（package.json + cordis.yml + apply 入口，§4.2）；重点接入 registry 的 `install/disable` 语义 + **判空降级自查**（被行业裁剪后必须可启动、可回答，R-9/R-18） | 每个后端插件都可被 registry 管理、可被行业预设裁剪 |
| 前端 | 把硬编码 page 枚举拆成独立前端 bundle：`overview / approval / reflect / market / library` 各一个 `defineBundle`，`activate` 里 `ctx.registerWorkspace` 注册懒加载页面；Sidebar/Topbar 菜单改读注册表（§13.2） | 每个前端功能模块都是一个可装配的插件单元 |

> 验收：现有全部功能仍可用，但**已从硬编码变为注册表驱动**（页面来源可查、可增删）。

### Step 3 · 打通动态安装插件（运行时装卸，核心攻坚）

- 后端：`PluginRegistry` 完整 `install / enable / disable / unload / uninstall` + RPC 全链路 + **三段事务**（§14.2，消除半安装）。
- 前端：插件管理页（列表 / 安装向导 / 启停 / 卸载）+ 事件联动（§13.3：enable 同时激活前后端，disable 同时移除导航）。
- dispose 副作用治理：内置 36 插件逐个过 dispose 测试（K-1，**运行时卸载最大技术风险**）。
- 验收：在桌面端运行时装 / 卸一个插件，前端导航实时增减、不重启 DSH。

### Step 4 · 预配置基础包含哪些插件（出厂预设 + 行业预设）

- `dasep.patch.yml` 降级为**「出厂内置清单」**（R-2/CF-3）。
- 新增行业 `presets.json`（§3.3）：首次启动选行业 → 按预设安装子集；`plugin_registry` 为实例权威，presets 只作用于首次安装、不覆盖用户手动启停（§15.4 D-8）。
- 打包预设：统一安装包 + 首启行业选择向导（§8.1）。
- 验收：打包时可预设行业（电商/门店/制造/办公），运行时可裁剪「知识库 / 业务审批 / 全域数映」——**不渲染而非渲染后报错**。

### Step 5 · 最后接入 Python 通道

- 在前四步地基上，接入 Python（v1 MCP server 打包规范 / v2 sidecar PluginHost，§4.3）。
- 首个示范：hot-prompt 视频采集链（`auto/src/helper`，六平台适配器 + `extract_media/extract_meta`）作为 `kind=python` 行业插件，前端照常注册「素材库」页，后端能力走 Python（§15.3 D-9 已指出长驻型走 sidecar）。
- **为什么最后**：Python 插件的安装/启停/卸载/权限/UI 注入全部依赖 Step 1–4 的 registry、生命周期、安全闸门、前端联动；地基未就绪则 Python 通道「装上无人管理、页面无法注入」。

### 依赖关系图

```
Step 0 冻结基线
   │
Step 1 重构基础框架（registry + engine/starter）◄───────────────┐
   │                                                             │
Step 2 现有模块插件化（36 后端 + 前端 bundle）                     │
   │                                                             │
Step 3 动态安装（RPC + 三段事务 + 事件联动）                       │
   │                                                             │
Step 4 预配置清单（出厂内置 + 行业预设 + 首启选行业）               │
   │                                                             │
Step 5 Python 通道 ────（依赖 1–4，最后做）───────────────────────┘
```

---

## 附：与截图界面的对应

截图首页顶部导航（全域映像 / 业务审批 / 业务辅助提醒 / 文叉归档 / 工作端操作 / 单据预填 / 深度治理 / 权限校验）与侧边栏功能，均应视为「平台能力插件 + 行业包页面」的注册表驱动渲染结果：门店 Lite 行业下，「业务审批」「全域数映」入口因对应插件 disabled 而整体不渲染（而非渲染后报错）——这正是 §3.3 裁剪机制的验收标准。
