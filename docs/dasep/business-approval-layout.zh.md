# DASEP 业务审核 · 落点分工（插件 / 桥 / 库 各放什么）

> **本篇定位**：回答「业务审核这条链上的每一块逻辑，到底该写进哪个插件、哪个包、哪个进程」。
> 上游：[`business-approval.zh.md`](./business-approval.zh.md)（机制与设计）、[`business-approval-rollout.zh.md`](./business-approval-rollout.zh.md)（施工顺序）。
> 权威依据：[`plugin.zh.md`](./plugin.zh.md)（§1.8 HITL 策略模型 / §3.1.1 源码组织 / §3.2 依赖规则 / §3.3 服务与事件 / §3.4 AssetRef / §3.5 存储分层 / §6 依赖图）。
> **本文不复述架构，只把架构套到"业务审核"这一条链上。凡与 `plugin.zh.md` 冲突，以 `plugin.zh.md` 为准。**

---

## 〇、先记住一件事：两进程，能力不对等

这是**所有落点判断的前提**，搞错就会写出「改了但不生效」的代码。

| | **DSH 进程** | **dasep-host 进程** |
|---|---|---|
| 跑什么 | vendor DSH 内核（agent loop + `ctx.tools`） | `dasep-plugins/**` 36 个插件的完整 cordis 装配 |
| 装载清单 | `dasep-desktop/host/dasep-frontend.patch.yml`（overlay）+ `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` | 根 `dasep.patch.yml`（`./dasep-plugins/...`） |
| dasep 侧装了什么 | **6 个薄壳**：`dasep-models` / `dasep-prompt` / `dasep-skill-guard` / `dasep-approval` / `dasep-connector-bridge` / `dasep-cloud` | 全部业务插件（rbac / approval / connector-* / store-sql …） |
| 能力 | ✅ **有 agent、有 `tools/pre-execute` 瀑布、有返回值**；❌ 无业务表 | ✅ 有业务表、有服务、有事件；❌ **MiniContext：无 agent、无 waterfall、`emit` 直接丢弃返回值** |
| **能拦住模型工具调用吗** | ✅ **只有这里能** | ❌ **拦不到**（`dev-all.js` L130–132 明写） |

**三条已经写死在代码注释里的结论**（`scripts/dev-all.js` L130–147）：
1. 拦截（`tools/pre-execute`）**必须**与 agent 循环同进程 ⇒ **只能在 DSH**；写在 `dasep.patch.yml` 里那份拦不到 agent 的写操作。
2. answerer **必须**与 skill-guard 同进程（`approval/request` 瀑布的 carrier 是 **agent scope**）。
3. 连接器「action → DSH Agent 工具」的注册**只在 DSH 发生**（`dasep-connector-bridge` 是薄桥 re-export connector-core 的 `apply`；在 MiniContext 里 `ctx.tools` 不存在 → 安全 no-op）。

> ⇒ **所以"业务逻辑住 dasep-host、执行拦截住 DSH"是本项目既定的分裂形态**。你问的"哪些放哪"，一半的答案是被这条约束决定的，不是偏好问题。

---

## 一、结论速查表

| # | 逻辑 | 落点 | 层 / 进程 | 现状 |
|---|---|---|---|---|
| 1 | **契约**：审核单类型、策略类型、事件名、服务接口、`AssetRef` | `dasep-common/src/types/` + `src/permission/` | 顶层库（无副作用） | ✅ 已有 `approval-store.ts`（DSH 侧内存 pending）；策略类型**未落** |
| 2 | **核心能力拦截**（`tools/pre-execute` 接缝） | `dasep-desktop/host/dasep-skill-guard.ts`（薄壳）+ `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts`（逻辑） | **DSH** | ✅ 接缝已迁、判定待补（当前临时放行） |
| 3 | **授权判定**（`canUse`） | `dasep-plugins/control-security/dasep-rbac` | L1 / **dasep-host** | ⚠️ 一期已实装，但**与 DSH 不同进程**（现存断点，见 §三）；**DSH 闸门当前读本地 mock 快照**（见 §五·★「权限真源现状」） |
| 4 | **发起审核 / 裁决** | `dasep-plugins/execution-collaboration/dasep-approval` | L4 / dasep-host | ⬜ 占位（`ws-inbound.ts`） |
| 5 | **审核单表** `approval_task` | `dasep-plugins/persistence/dasep-store-sql` | L7 / dasep-host | ⚠️ 表名已在清单里，表未建 |
| 6 | **审核阻塞点**（answerer） | `dasep-desktop/host/dasep-approval.ts` | **DSH** | ✅ 已工作（`approval/request` 瀑布） |
| 7 | **动作审核声明**（`requiredPermissions` + 建议动作） | `dasep-plugins/connectors/dasep-connector-core` | L5 / dasep-host | ⬜ 声明机制未落；**明确不做审核状态机** |
| 8 | **MCP 配置表**（`mcp_server`） | `dasep-plugins/connectors/dasep-connector-mcp` | L5 / dasep-host | ⬜ 空壳；真实实现在 `dasep-mcp/`（Go） |
| 9 | **实例注册中心**（`connector_instance`） | `dasep-plugins/connectors/dasep-connector-core` | L5 / dasep-host | ⬜ 空壳 |
| 10 | **套件 profile**（`adapter_profile`，用友/金蝶） | `dasep-plugins/connectors/dasep-connector-suite` | L5 / dasep-host | ⬜ 空壳 |
| 11 | **配置权威源 + 拉取编排** | `dasep-control-plane`（`instances()` / `assetCatalog()` 域） | L1 / dasep-host | ⚠️ SPI 已定义，**local 实现即 mock 位** |
| 12 | **连云管道** | `dasep-remote-client` | L1 / dasep-host | ⬜ 远程实现未接（本轮不需要） |
| 13 | **通知触达**（待办提醒） | `dasep-plugins/execution-collaboration/dasep-notify` | L4 / dasep-host | ⬜ 空壳 |
| 14 | **RPC 面**（`/api/dasep/*`） | `dasep-core/src/tools/`（控制器）+ `dasep-desktop/host/dasep-tools.ts`（挂载） | 库 + **DSH** | ✅ 通道已通（`dasep` channel） |
| 15 | **前端接缝**（授权条 / 卡片内嵌按钮） | `dasep-desktop/src/components/chat/` | 前端 | ✅ 已存在（`PermissionAskBar` / `ToolCard` / `ExecutionBlock`） |
| 16 | **审核中心页 / 侧栏计数** | `dasep-desktop/src/components/ApprovalCenter.tsx` / `AiSidebarApprovals.tsx` | 前端 | ⚠️ **纯 mock —— 本轮保持 mock 不动**（见 §五） |

---

## 二、三条落点原则（来自 `plugin.zh.md`，照抄即可）

| 原则 | 出处 | 对业务审核的含义 |
|---|---|---|
| **契约归 `dasep-common`**：它是「插件唯一可依赖的公共库」，类型 + 路径，无副作用 | `README.md` 末节、R5 | 审核单/策略/事件/服务接口**只能写在 common**，不许在插件里各定义一份 |
| **业务逻辑归插件，且 `index.ts` 只做装配**：业务拆到 `sections/`，一个职责一个文件 | §3.1.1 S1–S6 | 审核策略引擎 → `dasep-approval/src/sections/…`；新增能力 = 加文件 + 进聚合列表，`index.ts` 不动 |
| **跨插件只走服务 + 事件，禁止 import 兄弟插件** | §3.2 R2 | 拦截插件**不能** import `dasep-approval`；它只能 `ctx.get('dasepApproval')` 或发事件。★ 这正是「注册式回答器」存在的原因 |

另外三条硬约束（做之前先自查）：
- **R4**：所有 dasep 服务**一律可选**，读取判空 + 降级（禁用即崩 = 架构错误）。
- **R6**：存储**只经** `dasep-storage`（引擎）+ `dasep-store-sql`（域表）。**禁止自己开数据库、禁止自己建业务表**。
- **L-8**：`local ⇄ remote` 只换实现，**不改任何业务插件**。

---

## 三、链路 A · 核心能力拦截（谁拦、拦在哪、判定归谁）

```
模型决定调用某工具
        │
        ▼
  tools/pre-execute 瀑布          ← 唯一接缝，【DSH 进程】唯一可拦点
        │
        ├─ dasep-skill-guard（DSH 薄壳 → 插件 sections/guards.ts）
        │     ① 循环护栏 checkLoop
        │     ② 系统权限矩阵 decideToolCall（config/permission-matrix.json）
        │        └─ 业务表工具（dasep_table_list / export_xlsx / update / delete）跳过本步：
        │           沙箱档位不参评业务授权（判据 isBusinessTableTool）
        │     ③ 业务审核判定 ←★ 本链新增分支
        │     ④ 合流为【单决策】applyVerdict（历史事故：两源各自 ask → 永久挂起）
        │
        └─ 返回 allow / ask / deny / cancel（词表由 vendor 定死，只有 4 个）

判定数据从哪来：ctx.dasepRbac.canUse(kind, name)
        └─ rbac 在【dasep-host 进程】⇒ ★ 跨进程，见下方「现存断点」
```

| 该做什么 | 放哪 | 不该做什么 |
|---|---|---|
| 接缝订阅 + facts 抽取（`name` / `args` / `sessionId` / `callId`） | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts` | 不在 DSH 侧的薄壳里写业务逻辑（薄壳只装配 + import） |
| 单决策合流（`hide > deny > ask > allow`） | 同上（`applyVerdict` 已是唯一出口） | ❌ 不让系统权限与业务审核**各自**返回 ask |
| **授权判定**（能不能用这个资产） | `dasep-rbac` → `ctx.dasepRbac.canUse` | ❌ 不在 skill-guard 里写判定（其 README「明确不做：不做权限判定」） |
| **策略判定**（这次要不要人批） | `dasep-approval`（策略引擎） | ❌ 不把业务策略写进 `permission-matrix.json`（A 类不落本地文件） |
| 业务表工具的归属（`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` / `dasep_table_delete`） | 清单在 `dasep-common/src/permission-approval/business-tools.ts`；判定在工具内部（`judgeTableWrite` → `decideToolExecution`） | ❌ **不登记进矩阵 `toolGroups`**：沙箱档位不参评业务授权；只读档「不许落盘」写在导出实现里（`[sandbox_readonly]`） |
| 工具白名单（Skill 的 `allow_tools`） | `dasep-skill-guard` | ❌ 连接器不自己做白名单 |

### ★ 现存断点（必须先解决，否则拦截拿不到授权数据）

`dasep-rbac` 的落地说明写着「`refreshAuthorizations` 装配进内存并暴露 `ctx.dasepRbac` 供 `dasep-skill-guard` 消费」—— **这是按"两者同进程"写的**。
而实测：**skill-guard 在 DSH，rbac 在 dasep-host**。

⇒ 两条可选路线（**需要拍板**，见 §七）：
- **(a)** 授权数据**跨进程可取**：rbac 把授权结果写进共享存储/公告板，DSH 侧读（与 `cloud-link.json` 公告板同款思路）；
- **(b)** DSH 侧只做**粗粒度**拦截（工具名级），细粒度判定（资产 / 参数 / 风险）留给 dasep-host 侧在**审核单生成时**做。

> 参考：`host/cloud-link.ts` 已经用「dasep-host 周期写 `~/.dasep/storage/cloud-link.json` → DSH 侧读 + TTL 判新鲜度」解决过一模一样的跨进程读问题。

---

## 四、链路 B · 发起审核（谁裁决、插槽在哪、单据落哪）

### B1 · 裁决者 = `dasep-approval`（L4）

它自己的定位写得最准：**「这一次要不要人批」的唯一裁决者**。

| 归属 | 内容 |
|---|---|
| **职责** | 策略引擎（§1.8 四层规则 × 五动作）、审核单标准化、超时与升级、幂等、审核人鉴权、留痕 |
| **数据所有权** | `approval_task`（类别 C：审核运行态） |
| **硬依赖** | `dasep-notify`、`dasep-rbac`、`dasep-store-sql` |
| **明确不做** | 不做连接器协议适配 / **不依赖任何具体连接器** / 不实现外部审批系统业务流 / 不做权限判定 / 不存被审核数据原文 |

★ **核心设计 = 注册式回答器**：`registerAnswerer(channel)` ——
「桌面端收件箱 / IM / 外部 OA **各自注册**，审批插件不反向依赖任何连接器」（§1.8 末、§6 六条无环保证第 1 条）。

⇒ **「领导在云端审批」= 云端/IM 注册一个 answerer，不需要改 `dasep-approval` 一行代码。** 这就是架构早就留好的位置。

### B2 · 单据表放哪 —— 修正上一版施工单

| | 上一版（❌ 错） | **正确（✅）** |
|---|---|---|
| 表定义 | 新建 `dasep-storage/src/db/approval-ticket-schema.ts` | **`dasep-plugins/persistence/dasep-store-sql`** 的 schema（`approval_task` 已在表清单里） |
| DAO | 新建 `approval-ticket-store.ts` 放 `dasep-storage` | `dasep-store-sql` 的**域仓储 API** |
| 为什么 | — | §3.5 + R6：**`dasep-storage` 只是引擎（`IAppDb`/`IFileCache`/`IAppConfigStore`），不定义任何业务表**；`dasep-store-sql` 才是「全系统唯一允许建业务表的地方」，且每表须在 schema 注释里标 **A/B/C/D 类别与权威源**（铁律 DB-1） |

### B3 · 阻塞点 = DSH 侧的 answerer

`dasep-desktop/host/dasep-approval.ts`（DSH）挂 `approval/request` 瀑布 → `askForApproval()` 挂 `approval-store` pending → 前端授权条 → 回填 outcome。
**已在工作**，`callId` 也已透传。本链要加的是**业务单据载荷**与**跨天持久化**（见施工单）。

> ⚠️ 两个同名 `dasep-approval` 别改错：`dasep-desktop/host/dasep-approval.ts`（**DSH**，answerer，已工作）vs `dasep-plugins/execution-collaboration/dasep-approval/`（**dasep-host**，裁决者，占位）。

---

## 五、链路 C · 拉取 MCP 配置表（云端封装 MCP，一个 action 一个 MCP）

你说的形态，在代码里已经有一半了：

```
【云端 SaaS】把用友 / 金蝶 / 钉钉 / 飞书 / 聚水潭 封装成 MCP
   └─ 实体：dasep-mcp/（Go，独立可编译）
        approval/dingtalk/v1、approval/feishu/v1   ← 已实现「获取审批实例ID列表」
        finance/kingdee/v1、finance/chanjet/v1     ← 待实现
        inventory/jushuitan/v1、guanjiapu/v1       ← 待实现
        ★ 一个 action 一个 MCP tool：
          钉钉暴露 3 个（list_approval_instance_ids / start_approval / terminate_approval）
          多平台同构能力收敛为同一 tool 名，平台差异在连接器内部适配
        │
        ▼  十三域协议（dasep-sdk）
【连云管道】dasep-remote-client（L1）        ← 「连管控面的管道」，不是管控面本体
        │
        ▼
【权威源】dasep-control-plane（L1）          ← 策略与元数据的唯一来源，定义 13 域 SPI
   instances()   ← 连接器实例（哪些系统配了）
   assetCatalog()← 资产目录（有哪些连接器/技能可用）
   approvalPolicy() ← ★ 四层审核规则（§1.8）
   缓存 → control_plane_cache（A 类，离线用最后快照并标 stale）
   ★★ local 实现（默认）= 完全离线、数据落本机 —— **这就是 mock 位**
        │
        ▼
【落地成表】（全部在 dasep-store-sql 拥有）
   mcp_server            ← dasep-connector-mcp（B 类：本地连接配置）
   connector_instance    ← dasep-connector-core（B 类：实例配置含私有 endpoint）
   adapter_profile       ← dasep-connector-suite（B 类：用友 U8/U9/BIP、金蝶云星空/星辰 profile）
        │
        ▼
【注册中心 + 桥接】dasep-connector-core
   实例注册/查询/启停（service）＋ ★ action → Agent 工具（**唯一地点**）
   审核声明：每个 action 声明 requiredPermissions + 建议审核动作 → 交 dasep-approval
        │
        ▼
【只在 DSH 发生】dasep-desktop/host/dasep-connector-bridge.ts（薄桥 re-export apply）
   → ctx.tools.register(...)
        │
        ▼
【权限映射】MCP 工具 → AssetRef（§3.4，kind='connector'）→ dasep-rbac
【审核判定】按四层策略 → pass / approve / redact / limit / block
```

### ★ 关键结论：**mock 不需要你写**

`dasep-control-plane` 的定位就是「定义 13 域 SPI，并提供**本地实现**这一默认实现」，且 **local ⇄ remote 只换实现**（铁律 L-8）。
⇒ **链路 C（连接器 / MCP 配置）本身就跑在 dasep-host，和 control-plane 同进程** ⇒ 这条链**只对着 `dasepControlPlane` SPI 写**即可，云端接不接都跑得通 —— **`local` 实现本身就是那个 mock**。
⇒ 所以「云端的都要 mock」的正解不是"写 mock 代码"，而是**该走 SPI 的地方走 SPI，别去直接调云**。

⚠️ **但 SPI 不是万能的 —— 它的可用性取决于"读取方在哪个进程"**：

| 要读什么 | 读取方 | 同在 dasep-host？ | 走 SPI 吗 |
|---|---|---|---|
| 连接器实例 / 资产目录 / MCP 配置 | `dasep-connector-*`（dasep-host） | ✅ 是 | ✅ 走 `dasepControlPlane`（`local` 实现 = mock） |
| **审核策略 / 待审单据** | **闸门（DSH）** | ❌ 否 | ❌ **本期不走** —— 改读本地文件/本地表，形状按 SPI 契约设计（v3 §四、§七） |

⇒ 两条链的差别不是设计偏好，是**进程边界**：`control-plane` 在 dasep-host，而**闸门只能在 DSH**（§〇）。

同理：
- 云端 `approvalPolicy` 未下发 → **一期读本地文件**（形状同 §1.8「本地模式存本机」）；control-plane 下发后只换"读哪里"；
- 领导审批通道未接 → `registerAnswerer` 只注册**桌面端**这一个 answerer，IM/OA 的回答器**等云端/连接器就绪再注册**，现在**不写**。

### ★ 权限真源现状（2026-10-17）：全在 mock，但有 3 处旁路会绕过节流

> 这一节回答「闸门现在到底从哪拿权限」以及「接云时哪些地方必须一起改」。
> 与 §三 的「判定数据从哪来：`ctx.dasepRbac.canUse`」**不一样** —— 那是设计意图，不是当前实现（跨进程断点未解决，见 §三）。

**当前实现（DSH 侧）**：闸门读 `dasep-desktop/data/permission-snapshot.ts#fetchUserPermissionSnapshot()`，纯本地 mock，**不经过 `dasep-rbac`**。

| mock 文件 | 内容（条数按 2026-10-17） | 类型锚点 |
|---|---|---|
| `data/permission-catalog.ts` | 授权清单 98 条（operation 94）、连接器 6、表单 27、操作目录 101、`CURRENT_SCOPE` | 显式标注 / `as const satisfies PermissionScope` |
| `data/approval-policy.ts` | 审批策略 8 条规则 + `POLICY_REVISION` | `as const satisfies ApprovalPolicyDto` |
| `data/permission-snapshot.ts` | 上面两份按整包汇合（`UserPermissionSnapshot`） | 字段全部来自 common，无自造字段 |

字段集已逐条对齐 `dasep-common/src/permission-approval` 的对象模型（`AuthorizationEntry` / `ConnectorDescriptor` / `ViewDescriptor` / `OperationDescriptor` / `ApprovalPolicyDto` / `ApprovalRule` / `ApproverSpec` / `PermissionScope` / `RevisionStamp`）：**无自造字段、必填齐全**。目录自洽：98 条授权里的 operation 全部能在操作目录找到，视图绑定双向闭环，写类操作一律 `risk=high`（r5 兜底的前提）。

**但「唯一取数点」只是名义上的** —— 有三处直接 import mock 常量，接云时只换 `permission-snapshot.ts` 会漏：

| 旁路 | 读了什么 | 接云时必须改成 |
|---|---|---|
| `data/table-query.ts` | 模块级 `EVALUATED = evalAssets(ASSETS)`、`AUTH = createAuthorizationAccess(...)`；写判定传 `policy: APPROVAL_POLICY` | 从快照取（改为惰性 / 按 revision 重算，别在模块加载时定格） |
| `data/reflect.ts` | 模块级 `REFLECT_INPUT`（connectors / views / assets / revision）、`EVALUATED` | 同上 |
| `host/dasep-mock-connector.ts` | 建审批单时取 `APPROVAL_POLICY.merchantId / userId / departmentId` | 取快照的 `scope`（`PermissionScope`） |

**云端现状（截至 2026-10-17）**：

| 面 | 端点 | 状态 |
|---|---|---|
| 资产授权清单 | `GET /api/v1/authorization/assets` | ✅ 已有：`dasep-remote-client#AuthorizationSdk`（MAC 签名 + 租户 scope 头）→ `dasep-rbac#refreshAuthorizations`（内存 + `AuthorizationSnapshotStore` 落盘兜底） |
| 审批策略 | `GET /api/v1/approval/policy` | ❌ 无端点（只有 DTO 里的建议） |
| 全域数映树 | `GET /api/v1/authorization/business-tree` | ❌ 无端点 |
| 操作目录 | 随树 / 表单契约下发 | ❌ 无端点 |
| 整包快照 | `GET /api/v1/permission-snapshot` | ❌ 文档仍标「待拍板」（`unified-permission-rbac.zh.md` §6.0） |

⇒ **接云不是「改一个函数」，而是「补齐 3 个端点（或收成 1 个整包）+ 收敛 3 处旁路 + 解决 DSH 跨进程取数」**。用户 2026-10-17 口径：本期不接云端，先把 mock 做对（见 §八）。

接云时的执行顺序（等拍板后照此走）：

1. 云端把 3 个面补齐，或收成一个整包端点（二选一，见 `unified-permission-rbac.zh.md` §6.0 的「待拍板」）；
2. dasep-host 侧拉取并落**整包**快照（在现有 `AuthorizationSnapshotStore` 上扩展，或新增整包 store）；
3. DSH 侧读快照（同 `host/cloud-link.ts` 的公告板式 + TTL），替换 `fetchUserPermissionSnapshot` 的实现；
4. 收敛上表 3 处旁路，改为从快照取；
5. `data/` 里的 mock 常量降级为 `local` provider 的种子（或直接删），业务判定与引擎一行不动。

---

## 六、链路 D · 前端与 RPC

| 该做什么 | 放哪 | 说明 |
|---|---|---|
| RPC 方法（`/api/dasep/*`） | `dasep-core/src/tools/`（控制器）+ `dasep-common` 里的类型 | 通道已通（channel=`dasep`，信封与 DSH 风格一致） |
| 挂载 | `dasep-desktop/host/dasep-tools.ts`（**DSH**） | 新增能力照 `dasep-tools.ts` 的注册范式 |
| **会话内审批条**（业务审核单的载体） | `src/components/chat/PermissionAskBar.tsx`（已存在） | ★ **复用现有接缝**，承载业务单据字段 |
| **卡片内嵌通过/驳回** | `src/components/chat/turn/ToolCard.tsx` + `ExecutionBlock.tsx`（已存在） | 已支持 `callId` 精确匹配 |
| **审核中心页** | `src/components/ApprovalCenter.tsx` | ⚠️ **纯 mock —— 本轮保持 mock，不动** |
| 侧栏待审计数 | `src/components/AiSidebarApprovals.tsx` | 同上，保持 mock |

### ★ 关于「本地收件箱（裁决入口）」—— 我上一版说错了

你的质疑是对的。按架构：

1. §1.8 明写「**审核通道是注册式的**：`dasep-approval` 只定义"谁能给决定"的插槽，**桌面端收件箱 / IM / 外部 OA 各自注册回答器**」。
2. ⇒ 「桌面端收件箱」不是要新建的功能，它是**一个 answerer 注册位**。
3. ⇒ 而「领导审批走云」时，云端/IM 就是**另一个 answerer**，架构无需改动。
4. ⇒ 所以本期**不新写任何收件箱页面**：只复用**已有的**会话内授权条；`ApprovalCenter` 维持 mock；待审单据**直接读单据表**、结论走**唯一收口函数**（见 v3 §五）。
   > ⚠️ **这里与上面 §五 的「走 SPI」有一处不同**：审核**策略与单据**本期**不经 `dasep-control-plane` SPI** —— 因为 control-plane 在 dasep-host，而读取方（闸门）在 DSH，是一次不必要的跨进程。接云时再把它换成 SPI 取数，形状保持一致。

> 结论：上一版施工单的 **P0-5「本地收件箱去 mock」应删除**，降级为「复用现有授权条承载单据字段」。

---

## 七、待拍板（落点相关的）

> **本篇写于「落点」视角，第 1~4 条已由 [`business-approval-rollout.zh.md`](./business-approval-rollout.zh.md) v3 裁决**（口径：只做云的"两侧"，不为未接的云写代码）。以下标注裁决结果，**以 v3 为准**。

1. ★ **rbac 的跨进程取数走哪条路**（§三）：公告板式共享（a）还是 DSH 只做粗拦 + dasep-host 细判（b）？
   → **v3 建议 (a)**（照 `host/cloud-link.ts` 的公告板式），且与"策略怎么读"用同一套取数方式。仍待拍板。
2. **业务单据表是否复用 `approval_task`**
   → **v3 裁决：复用**（表名已在 store-sql 清单里，别起第二张）。
3. **审核单载荷是"扩展 `approval-store` 内存 pending"还是"直接读 `approval_task` 表"**
   → **v3 裁决：都不选新形状** —— **单据表本身就是载荷**（A 段落的就是上行 payload）；下行由**唯一收口函数** `applyDecision(...)` 进（不是扩展内存 pending，也不新增抽象接口）。本条的"跨进程"顾虑见 v3 §七 P0-前置 1。
4. **策略真源放置**：§1.8 说「存管控面元数据域 #10；本地模式存本机」⇒ 即 `approvalPolicy()` 域 + control-plane local 实现。
   → **v3 修正**：★ **一期读本地文件，形状按 `approvalPolicy()` 契约设计。** 理由：**control-plane 在 dasep-host，闸门在 DSH** ⇒ 与第 1 条是**同源的跨进程断点**（见 §三）；一期不能为了"读策略"再开一条跨进程链。所谓"本地模式存本机"正好支持这个读法；接云时改的是"读哪里"，闸门与引擎不动。
5. **MCP 进场方式**：MCP 连接器是 Go 独立进程（stdio），是否统一经 `dasep-connector-mcp` 聚合再交 connector-core 注册？（我建议是 —— 否则工具命名空间与权限映射要各写一遍。）**未裁决**（属 P3，不影响本期）。
6. **权限真源接云的收敛范围**（§五·★「权限真源现状」）：只换 `permission-snapshot.ts` **不够** —— `data/table-query.ts` / `data/reflect.ts` / `host/dasep-mock-connector.ts` 三处旁路要一起收敛；云端还缺 approval policy / business-tree / 操作目录三个端点。
   → **待拍板**：整包端点 vs 多端点合并（同 `unified-permission-rbac.zh.md` §6.0）。拍板前**不动代码**（用户 2026-10-17 口径：现在不考虑云端）。

---

## 八、不做清单（本轮明确不碰）

| 不做什么 | 为什么 |
|---|---|
| 在 `dasep-storage/src/db/` 建业务表 | 违反 §3.5 / R6（dasep-storage 只是引擎） |
| 在 `dasep-skill-guard` 里写授权判定 | 其 README 明确不做；判定归 rbac |
| 在 `dasep-approval` 里 import 具体连接器 | 违反 R2 与「注册式」设计 |
| 另起 `config/business-approval-policy.json` | 与 §1.8「策略存管控面元数据域」冲突 |
| 新写桌面端收件箱页面 | §1.8 是注册式通道；云端是另一个 answerer |
| 接 `dasep-remote-client` / 云端上行 | 用户口径：先做桌面端核心能力；**权限真源本期保持本地 mock**（三条链路都从 `data/` 取，见 §五·★） |
| 在 dasep-host 侧挂拦截 | MiniContext 无 agent / 无 waterfall / 丢弃返回值 ⇒ 拦不到 |
