# 数字员工与团队（Digital Employee & Team）架构与功能实现

> 文档性质：**确定性架构设计 + 功能实现状态**，不是开发流水。
> 数字员工 = 客户在 dasep 内自助创建、由 host 统一调度的「人-同事」型持久 Agent；可建团队、派任务、开会、真人全程参与（下达 / 审批 / 发言投票 / 叫停）。
> 所有业务代码只允许在 `dasep-modules/dasep-employee`（公共原语才进 common / core / storage）。
> 关联权威约束：`permission-model.zh.md`、`dsh-capability.zh.md`、`concurrency-and-tasks.zh.md`、`unified-permission-rbac.zh.md`。

---

## 0. 一句话结论

- **调度中心 = DSH + 自建四层**：`dasep-team`（团队运行时，照抄 DSH `agent-team` 语义自建稳定版）+ `TaskRouter`（复用 `dasep-workflow` 的 DAG）+ DSH 执行/控制面（凭据 / LLM / session / permission / sandbox）。**不接 Hermes**（双运行时破坏「客户端不可信、服务端二次校验」铁律）。
- **长期记忆已接通三块**：① 读取（默认开，按 `long_term_memory` 开关注入 SELF.md / TEAM.md）；② 零成本投影（任务/会议真源重写 TEAM.md，零 token）；③ **自动蒸馏写入（已实现，覆盖员工 / 群 / 群员工三作用域）**。
- **协作闭环主体已通**：群聊轮询、任务板轮询、投递原子占位、定时器防重入、@ 派发去重、审批归属聚合、叫停四闸门、死信隔离、会话重建、按批次任务卡片均已落地。
- **剩余缺口**集中在：RPC 写操作服务端身份定案（A1，P0 遗留）、provider 级重试/熔断（F1）、会话空闲回收（T6/T7）、用户画像抽取（P1）、员工间全自动接力（P1，已补转派/协办最小动作）。完整清单见 §9。

---

## 1. 核心概念模型

### 1.1 数字员工（DigitalEmployee）

一个**被配置化的可继续子代理（continuable subagent）**，是对 DSH agent scope 的声明式包装，不是新引擎。

| 字段 | 含义 | 落点 |
|---|---|---|
| `id` / `name` | UUID 主键（系统生成不可改）/ 展示名（永久不可复用，业务唯一键） | 配置主键 |
| `role` / `persona` / `systemPrompt` | 角色描述 / 人设提示词（可模板） | `system-prompt/assemble` 瀑布注入 |
| `model` | 使用的模型 | `llm-pi-ai` provider |
| `credentialScope` | 用哪套密钥/身份（最小权限） | DSH `credentials` ref |
| `capabilityAllowlist` | **能力 = 工具白名单** | `toolGroups`/`commandClasses`/`connector` 子集 |
| `memoryScope` / `long_term_memory` | 记忆边界 / 长期记忆开关（默认开） | 独立 DSH session + 状态 md |
| `sandboxMode` | 权限档（只读 / 写入 / 完全） | 继承团队或单设 |
| `contextMode` | `fresh` / `memory`（是否带历史） | **已下线（P2-1）**：假开关确认（无行为消费者），装配链/向导已停止消费，列保留兼容 |
| `status` | `active` / `disabled` | 停用 = 禁言口径（不关会话） |
| `disabled_at` | 首次停用时间戳（启用清 NULL） | 停用宽限窗口判定 |

> **「能力」不是新词，就是现有的工具面**：员工可见工具 = `capabilityAllowlist` ∩ 当前权限档 × 任务复杂度档(light/strong) × 技能轴 ∩ `permission-matrix.json` 在册。能力治理全落在既有权限体系，不另起炉灶。

### 1.2 团队（Team）

一组员工 + 真人成员 + 协作策略。注意与「权限体系里的团队（角色组/授权主体标签）」区分：本文的团队是**运行时协作单元**，权限仍按既有主体模型求解，不新增层级、不拥有资源。

| 字段 | 含义 | 状态 |
|---|---|---|
| `id` / `name` | 团队标识 | 已实现 |
| `lead_employee_id` | 协调者员工（主持会议、做最终汇总；只有 Lead 能 spawn/打断成员） | 已实现 |
| `members[]` | 成员员工 id + 团队内子角色 | 已实现（多态 `dasep_team_member`：employee / human） |
| `humans[]` | 真人成员（dasep 账号），可发言/投票/审批/叫停 | 已实现 |
| `routing_policy` | 任务拆分/派发策略 | ⚠️ **死字段**：DAO 仅 `{}` 存取，真正生效归 S32 派单逻辑 |
| `meeting_policy` | 会议轮次上限 / 共识规则 / 是否允许表决 | 已实现（JSON） |
| `quota` | 团队级预算/并发上限 | 已实现（JSON，前置 `dasep-entitlement`） |
| `workspace_path` | 团队工作空间根目录 | 已实现 |
| `sandbox_mode` / `credential_scope` | 团队级默认档（只收窄） | 已实现 |

### 1.3 任务（Task）与会议（Meeting）

- **Task**：一次协作运行时实例，状态机 `pending → in_progress（带 owner）→ completed`；`blockedBy` 构成 DAG；每次变更 **CAS（revision）**，陈旧副本更新被拒；长任务落 `dasep-workflow` 的 `workflow_run`（断点续跑/重试/幂等）。
- **Meeting**：Task 内多轮讨论子过程。协调者主持，成员轮流发言，每轮把 **meeting transcript** 注入对应员工 session 再取回发言；达到 `meetingPolicy` 共识条件即结束并产出纪要 + 行动项。真人成员可作为发言者/投票者参与。

### 1.4 真人参与（HITL，产品重点）

真人不进 DSH 的 agent 体系，通过四个入口参与：

| 入口 | 机制 | 复用资产 |
|---|---|---|
| ① 下达任务 / 发言 | 团队聊天室发消息 → host RPC → 转 supervisor/成员 steer 消息（注入其 session） | 现有会话 UI + `Agent.steer()` |
| ② 审批拦截 | 员工写操作/高危动作 → `dasep-approval` 审批单 → 真人批/拒 → 回员工执行 | `business-approval.zh.md` 全链路 |
| ③ 会议发言 / 投票 | 真人作为会议成员发言（进 transcript）、按 `meetingPolicy` 投票 | 会议室 UI + 事件流投影 |
| ④ 叫停 / 接管 | 团队 owner `interrupt` 员工当前轮次（只停当前 turn、不清 inbox）或经审批单据冻结任务 | 仿 agent-team `interrupt` + 任务中心「停止」 |

> 责任可追溯：员工动作双记 `employeeId` + 发起人 `userId`（对齐现有双通道审计）。

---

## 2. 架构总览

### 2.1 推荐架构：模块化四层（Hermes 仅作可选算法适配器）

```
┌──────────── dasep-modules/dasep-employee · 功能模块插件（上层编排单元） ────────────┐
│  frontend：团队构建器 · 聊天室/会议室 UI（复用 dasep-component）· 任务板视图        │
│  backend：TeamRegistry 装配 · TaskRouter · MeetingRoom（apply(ctx)，只编排不实现原子决策）│
└───────────────────────────────┬──────────────────────────────────────────────────┘
                                 │ dasepRPC（真人消息/审批/投票/叫停）+ 能力插件引用
┌────────────────────────────────▼──────────────────────────────────────────────────┐
│  dasep-plugins/execution-collaboration/dasep-team · 能力插件（原子决策唯一 owner）   │
│   · roster（Lead/teammate/human）· Mailbox（queued→delivered，崩溃恢复）            │
│   · TaskBoard（DAG + CAS + owner）                                                 │
│   （照抄 DSH experimental agent-team 语义自建；等官方 promotion 后评估替换）         │
└───────────────────────────────┬──────────────────────────────────────────────────┘
                                 │ 每员工 = 一个 DSH 可继续子代理
┌────────────────────────────────▼──────────────────────────────────────────────────┐
│  DSH 控制面/执行面（权威）：credentials · LLM · permission-matrix · session · sandbox │
└───────────────────────────────┬──────────────────────────────────────────────────┘
                                 │
┌────────────────────────────────▼──────────────────┐  ┌─────────────────────────────┐
│  dasep-common/src/digital-employee（共享层，纯函数） │  │ 真人入口（非 agent）：① 下达/发言│
│   types · intersectCapabilities（读库/事务归 DAO）   │  │ ② 审批 ③ 投票 ④ 叫停(interrupt) │
└────────────────────────────────────────────────────┘  └─────────────────────────────┘
```

**为什么这样分**：安全模型零破坏（每员工仍是 DSH agent scope）；有参考实现不从零造；会议室 UI 直接复用现有投影管线；编排复用 `dasep-workflow`、调度复用 `ctx.jobs`/`schedule`/任务中心；未来做开放 agent 市场时挂 `OrchestrationAdapter`，Hermes 只提供算法。

### 2.2 「调度」的四种语义

| 调度语义 | 负责方 | 落点 |
|---|---|---|
| 执行调度（谁有权/哪套密钥/哪个模型/哪个沙箱） | DSH（已是） | 不新增 |
| 团队运行时调度（成员身份/消息投递/任务板） | `dasep-team`（照抄 agent-team） | 新增插件 |
| 编排调度（任务怎么拆、派给谁、怎么共识） | `TaskRouter` → `dasep-workflow` | 复用 + 薄层 |
| 资源调度（定时/长任务/并发闸门/预算） | `ctx.schedule`/`ctx.jobs` + 任务中心 | 复用 |

### 2.3 复用清单（不重造）

| 新概念 | 复用现有原语 | 真源 / 文件 |
|---|---|---|
| 员工 = 可继续子代理 | DSH continuable subagent | `vendor/deepseek-harness/.../subagent.zh.md` |
| 团队运行时 | 能力插件 `dasep-team`（照抄 DSH `agent-team` 语义，不 import experimental） | `dasep-plugins/execution-collaboration/dasep-team/` |
| 角色/人设注入 | `system-prompt/assemble` 瀑布 + 插件自身 ctx 挂 `agent/created` | `employee-assembly.ts` + host 挂载桩 |
| 能力白名单 | `ctx.tools.restrict({deny})` + assemble 补刀 + pre-execute 兜底 | `employee-assembly.ts` + `capabilities.ts` |
| 密钥/身份隔离 | DSH `credentials`（key 只在 DSH 内注入） | `dasep-model-router` |
| 沙箱/权限档 | 三档 `sandboxMode` | `config/permission-matrix.json` |
| 员工委派/互发 | `tool-subagent`（父子）+ mailbox 转发（兄弟须经 mailbox，不能直接 send_message） | `dsh-tool-subagent-control` |
| 任务编排/断点续跑 | `dasep-workflow`（DAG + 人工节点 + 检查点 + 重试/幂等） | `dasep-plugins/.../dasep-workflow/` |
| 长任务/定时/并发/预算 | `ctx.jobs` + `ctx.schedule` + 任务中心三桶 + 全局闸门 | `concurrency-and-tasks.zh.md` |
| 真人审批 | `dasep-approval`（收件箱、idempotencyKey、重放安全） | `business-approval.zh.md` |
| 会议室渲染 | 事件 → 投影 → 节点树 → 视图 | `model-output-presentation-gap.zh.md` |
| 共享 UI 组件 | `dasep-component/src/` | `dasep-component/` |
| 共享类型/纯函数 | `dasep-common/src/digital-employee/`（判定方向不得反转） | `dasep-common/` |
| 配置真源 | 员工/团队实例落 SQLite `~/.dasep/storage/dasep.db`（`IAppDb`，`dasep_` 前缀，无预置数据） | `dasep-storage` |

### 2.4 两条铁律（来自 `permission-model.md` / `llm-request-assembly.md`）

1. **权限档/工具可见性是独立轴**：员工能力白名单必须和「权限档 × 任务复杂度档(light/strong) × 技能轴」求交集，否则「配了能力但员工看不见 = 没能力」（light 档会把非 `LIGHT_TOOL_IDS` 全摘）。
2. **LLM 装配不可请求期改写**：角色/能力只能在 `system-prompt/assemble` 与 `agent/created` 注入，不能运行时改 `options.messages`（已被 deepFreeze + 不变量钉死）。

> **模块化不变量**：功能模块插件**不得实现任何原子业务决策**（授权/审核/护栏/额度/记忆各有唯一 owner），只编排能力插件与页面。

---

## 3. 数据库模型（SQLite，员工/团队有状态实体）

**存储定位**：落应用业务库 `~/.dasep/storage/dasep.db`（与 `dasep_skill`/`dasep_automation` 同文件，**不是** DSH 会话库），复用 `IAppDb` 持久连接，表名 `dasep_` 前缀。幂等建表（仿 `ensureMetaSchema`），**无预置数据**，客户从 0 创建。

**演进扩展（已通过幂等 ALTER 补列 / 建表，非初始 schema）**：

| 表 | 新增列 / 说明 | 用途 |
|---|---|---|
| `dasep_employee` | `long_term_memory`（默认 1）、`disabled_at` | 长期记忆开关 / 停用宽限窗口 |
| `dasep_employee_session` | `cwd`、`turn_count`、`task_count`、`rebuild_info` | 工作空间漂移判定 / 会话重建阈值 / 重建标记 |
| `dasep_mailbox` | `delivery_attempts`、`dead_letter`、`dead_letter_at`、`delivery_claimed_at`、`next_retry_at` | 投递原子占位 / 毒丸死信隔离 / 租约心跳 / 退避 |
| `dasep_task` | `reclaim_count`、`last_reclaimed_at`、`last_reclaim_owner_id` | SLA 回收冷却 / 认领防抖 |
| `dasep_lead_intent` | `claimed_at` | 意图取单原子化 |
| `dasep_chat_message` | `task_ids`（JSON） | 群聊按批次挂任务卡片 |
| `dasep_team` | `workspace_path` | 团队工作空间 |
| `dasep_employee_routine` / `dasep_employee_routine_event` | 已建（G1 常驻职责：`schedule` 到点唤醒 / `event` 事件队列匹配两路） | 调度器挂 60s 巡检 tick；DAO `db/routine-store.ts`，执行器 `employee-routine-runner.ts` |

**核心初始 DDL**：

```sql
CREATE TABLE IF NOT EXISTS dasep_employee (
    id                TEXT    NOT NULL,
    name              TEXT    NOT NULL,            -- 业务唯一键（永久不复用）
    role              TEXT,
    persona           TEXT,
    model             TEXT    NOT NULL DEFAULT 'deepseek-official',
    credential_scope  TEXT,
    sandbox_mode      TEXT    NOT NULL DEFAULT 'workspace-write',
    memory_scope      TEXT,
    context_mode      TEXT    NOT NULL DEFAULT 'fresh',
    status            TEXT    NOT NULL DEFAULT 'active',
    created_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_employee_skill (
    employee_id  TEXT NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,
    skill_id     TEXT NOT NULL,
    PRIMARY KEY (employee_id, skill_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_employee_capability (
    employee_id  TEXT NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,
    tool_name    TEXT NOT NULL,
    PRIMARY KEY (employee_id, tool_name)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_team (
    id               TEXT NOT NULL,
    name             TEXT NOT NULL,
    lead_employee_id TEXT REFERENCES dasep_employee(id) ON DELETE SET NULL,
    routing_policy   TEXT NOT NULL DEFAULT '{}',
    meeting_policy   TEXT NOT NULL DEFAULT '{}',
    quota            TEXT NOT NULL DEFAULT '{}',
    sandbox_mode     TEXT,
    credential_scope TEXT,
    created_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_team_member (
    team_id     TEXT NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,
    member_type TEXT NOT NULL CHECK (member_type IN ('employee','human')),
    employee_id TEXT REFERENCES dasep_employee(id) ON DELETE CASCADE,
    user_id     TEXT,
    team_role   TEXT,
    CHECK ((member_type = 'employee' AND employee_id IS NOT NULL AND user_id IS NULL)
        OR (member_type = 'human'    AND user_id     IS NOT NULL AND employee_id IS NULL)),
    UNIQUE (team_id, member_type, employee_id, user_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_emp_skill   ON dasep_employee_skill (skill_id);
CREATE INDEX IF NOT EXISTS idx_dasep_team_member ON dasep_team_member (team_id, member_type);
-- 已补建（审计修复）：idx_dasep_task_status / idx_dasep_mailbox_state / idx_dasep_emp_session_key
```

**写入路径**：UI/RPC → DAO（`EmployeeStore` / `TeamStore`，仿 `MetaStore`，只经 `IAppDb`）→ SQLite；向导提交一个**事务**写员工 + skill + capability（或建团队 + 成员）。加载侧 Store 查询 + 进程内缓存（写后失效），能力硬拒/交集仍由纯函数判定，与存储无关。

---

## 4. 关键流程

### 4.1 创建员工 / 团队
1. 「团队构建器」UI 收集角色/能力/真人成员（前端只收集，不判定权限）。
2. 提交 → host RPC `employee/upsert` / `team/upsert` → **事务写入 SQLite**。
3. `TeamRegistry` 从 Store 读库（缓存，写后失效）。
4. **服务端二次校验**：能力白名单 ∩ `permission-matrix` 在册（越权回落硬拒）；真人成员须解析为通讯录 `userId`。

### 4.2 派发任务（host 统一调度）
```
用户（真人）下达任务 → TaskRouter 解析目标
  → 是否开会?（按任务复杂度）→ 是 → MeetingRoom 开会对齐 → 否 → 按 capability-match 派发最匹配员工
  → 任务实例落 dasep-workflow（人工节点 / 断点续跑 / 重试 / 幂等）
  → 员工经各自 DSH agent scope 执行（assemble 注入角色, restrict 注入能力）
  → 员工可用 tool-subagent / mailbox 委派子任务给其他员工（兄弟须经 mailbox 转发）
  → Lead 汇总各员工产出 → 交付（可经审批再落地）
```

### 4.3 团队聊天室 / 开会（MeetingRoom，含真人）
多轮循环，每轮：协调者（Lead）基于 `meeting transcript` 产出主持发言/议题/待决议项 → 按 `meetingPolicy` 顺序每位成员员工被调用一次（把 **会议记录 + 角色提示** 注入其 DSH session 取回发言）→ 真人入口（聊天室输入转 steer / 投票 / 审批）→ 发言追加进 transcript → 判定共识（`majority` / `supervisor-final` / 达 `maxRounds`）→ 结束产出纪要 + 行动项。会议室的发言/工具卡/过程组/整轮折叠全部复用现有投影体系。

### 4.4 委派（能力组合）
员工在 agent scope 内调用 `tool-subagent`，目标指向另一名员工（解析为对应 agent scope）。**兄弟员工之间不能直接用 subagent `send_message`，要经 dasep-team mailbox 转发**（发送方 → mailbox → 目标 inbox → steer 投递）。

### 4.5 真人叫停 / 接管
团队 owner → host RPC `team/interrupt`（仿 agent-team，仅 Lead 语义：只停当前 turn、不清 inbox、任务归属不变）或经任务中心「停止」+ 审批单据冻结。**不自动杀任务**（沿用任务中心看门狗哲学）。叫停已落地为「四道闸门」：投喂侧 `assertNotInterrupted` + 执行侧 `session/cancel` + 工具侧 `interruptedBlock`（只拦写类工具、读类放行）+ 授权侧。

### 4.6 员工列表 / 团队管理 / 单聊派单（产品 UI 与 RPC）

「员工列表」工作台覆盖员工全生命周期：**新建向导 5 步**（① 基本信息 ② Skill 配置（引用硬拒）③ 能力白名单（服务端二次校验）④ 运行参数（模型/credentialScope/sandboxMode/contextMode【已下线（P2-1）】/long_term_memory）⑤ 试聊）。单聊 = 打开该员工专属 DSH session；团队管理 = 成员列表（员工+真人）+ 拉人进组 + 策略编辑。

**核心 RPC（`rpc.channel: dasep-employee`）**：`employee/list` · `employee/upsert` · `employee/delete` · `employee/test` · `skill/listInstalled` · `team/list` · `team/upsert` · `team/addMember` · `team/removeMember` · `chat/open` · `chat/send` · `task/dispatch` · `task/list` · `teamChatSend` · `mailboxSend` · `employee/roster` · `employee/setStatus` · `approvalRespond` · `meetingRespond` · `meetingVote` · `meetingRound` · `sessionRestart` · `employee/distillMemory`（手动触发蒸馏，见 §6.4）。

> **边界**：页面只收集意图与表单，**判定全在服务端**（引用硬拒 / 能力交集 / RBAC），前端不做任何越权判断。

---

## 5. 权限模型：数字员工融入 RBAC（不新增层级）

数字员工**不是新的授权主体**，是真人用户的**执行代理**。判定主体始终是发起它的真人用户：

```
员工可见工具集 = hiddenToolNames(发起人权限矩阵, 员工capabilityAllowlist, 团队级默认档)
                ∩ (权限档 × 任务复杂度档 × 技能轴)
                ∩ dasep-rbac 白名单（资产 → 角色 → 员工开关 三层前置校验）
```

- `canUse(kind, name)` 的 caller 仍是真人用户；员工白名单只负责**收窄**，绝不放宽。
- 团队标签（`teamId = 角色组`）可给团队批量授权，求解顺序沿用「商户 → 部门 → 团队 → 个人，deny 优先」。
- 员工动作审计：`employeeId` + 发起人 `userId` 双记。

| 判定层 | 负责方 | 数字员工的角色 |
|---|---|---|
| 系统权限三档/沙箱 | `permission-matrix.json` | 员工继承发起人档，可被团队默认覆盖（只收窄） |
| 资产/角色/员工开关 | `dasep-rbac`（三层前置校验） | 员工执行前再过一遍 |
| 配额 | `dasep-entitlement` | 团队级配额前置 |
| 审批 | `dasep-approval` | 员工写操作/高危动作进审批流，真人批 |
| 审计 | 双通道（操作 + 数据访问） | 加 `employeeId` 维度 |

---

## 6. 长期记忆（架构 + 实现状态）

> 对标 Grok Bot：记忆应跨轮复利累积，而非每次任务重置。dasep 底座（三层状态 md + `context_mode`【**已下线（P2-1）**：假开关，仅文案带出，装配链已停止消费】）原本就有，本次补齐「读 / 投影 / 自动蒸馏写入」三块，现已**全部接通**。

### 6.1 三态模型（状态 md）

落 `~/.dasep/employee/`，由 `employee-state-store.ts` 读写，装配时由 `buildEmployeeStateSections` 注入 system prompt：

| 作用域 | 路径 | 注入场景 |
|---|---|---|
| 员工 | `employees/<id>/SELF.md` | 单聊 |
| 群 | `teams/<id>/TEAM.md` | 群聊 |
| 群员工 | `teams/<id>/<employeeId>.md` | 群聊（该员工在本团队上下文） |

- 带字符预算截断（`STATE_SECTION_CHAR_BUDGET=4000`）。
- **人改 md 不被系统覆盖**：结构化段（决策与约定等）以磁盘为准；模型独占写的 `## 自动蒸馏` 段见 §6.4。

### 6.2 读取（已接通）

- `dasep_employee.long_term_memory`（默认 1=开）；创建/编辑向导可关。
- host 装配桩（`dasep-employee-assembly.ts` 的 assemble 补刀）按开关决定是否注入 SELF.md / TEAM.md。
- `context_mode` 仍保留（`fresh`/`memory`），长期记忆开关是更上层的门控。**【已下线（P2-1）】** 假开关确认（无行为消费者），装配链/向导已停止消费；列保留兼容既有数据。

### 6.3 零成本投影（已接通，零 token）

- `employee-state-projection.ts`：任务完成/叫停、会议收会时，从任务板**真源**重写 TEAM.md（复用 `renderTeamSummary`），零 LLM 调用、可重现。
- 与蒸馏互不覆盖：投影重写结构化段时**保留** `## 自动蒸馏` 段（见 §6.4）。

### 6.4 自动蒸馏写入（已实现，三作用域）

- **模块**：`employee-memory-distill.ts`（新建）。LLM 把员工一轮回复里「跨会话有价值」的持久信息抽进状态 md 的 `## 自动蒸馏` 段。
- **三作用域全覆盖**：员工（SELF.md）/ 群（TEAM.md）/ 群员工（`<employeeId>.md）。作用域由会话维度推导：`chat`→只员工；`team`→群+群员工；`task`→员工+按任务 teamId 补群+群员工。
- **触发点**：`employee-assembly.ts` 的 `agent/assistant-stream` end 帧（`flushReply` 内，员工回复落定的收口）——天然带 sessionId + 回复文本，fire-and-forget、best-effort。
- **LLM 句柄注入**：壳侧 `registerDistillLlm((opts) => generateText(opts))`（`host/dasep-employee-assembly.ts`）。因 host 桩走源码、RPC 走产物是两套模块实例，句柄挂 `globalThis[Symbol.for('dasep-employee.distillLlm')]` 保证共享。
- **写入函数**：`distillEmployeeSelf` / `distillTeamState` / `distillTeamMemberState`（落在 `employee-state-store.ts`，按标题新建/替换蒸馏段、合并已有笔记避免重复累积）。
- **手动/测试触发**：RPC `employee/distillMemory`（`{ employeeId, text, teamId? }` → `{ scopes }`）。
- **fail-open**：员工停用 / `long_term_memory=0` / LLM 未注入 / 回复 <40 字 / 模型调用失败 —— 全部静默跳过，**绝不阻断员工回复与任务主流程**。

### 6.5 与投影并存

`rewriteSelfState` / `rewriteTeamState` 渲染结构化段后，从旧 md 抽取 `## 自动蒸馏` 段原样保留；人直接手改该段会被模型下次重写合并（与投影段同口径）。

---

## 7. 已落地能力清单（确定性）

> 以下均为已编译进 `backend/dist` 并通过 typecheck / 单测的能力（运行时效果需本机 `pnpm dev:all` 重启验证）。

### 7.1 健壮性 / 容错

| 能力 | 落点 | 说明 |
|---|---|---|
| 群聊前端轮询 | `useTeamChat.ts` 3s 增量轮询 + `after` 游标；`chat-store` 支持 `after` | 闭环最后一公里（P0-1） |
| 任务板列表轮询 | `TaskBoardPanel` 15s 轮询 | AI 改状态真人可见（P2-5） |
| 定时器防重入 | 3 定时器（outbox/leadIntent/supervisor）加模块级 in-flight 锁 | 止住并发重投（P0-2） |
| mailbox 投递原子占位 | `claimForDelivery` → `sendChat` → `markDelivered`；失败 `resetClaim`；`recoverPending` 先 `resetStaleClaims(5min)` | 不丢不重（P0-2） |
| 死信隔离 | `dasep_mailbox.dead_letter`；投递失败累加 `delivery_attempts`，达上限（接 `fault.maxRetries`，默认 3）转死信停重投 | 毒丸不再永久占循环（P2-2） |
| 死信管理面 | `mailboxDeadLetters` / `mailboxRevive` / `mailboxPurgeDead`；任务板折叠区块「⚠ 投递失败（N）」 | 单条重投 / 批量归档（F2） |
| Lead 意图取单原子化 | `takePending` 合并「取+计数+占位」为单次 `UPDATE...RETURNING` | 毒丸不再误判（P1-5） |
| SLA 回收冷却 + 认领防抖 | `reclaim_count` / 冷却闸门（只约束原负责人）；连续回收达 `sla.maxReclaims` → 死信升级人工 | 防「认领-超时-回收」死循环（F5） |
| Lead 意图合并/冷却 | 同团队同 Lead 尚有 awaiting 意图且未超窗口（默认 30s）→ 追加原文不新建、仍投喂一次 | 防真人连发刷屏（F6） |
| 会话重建（rebuild） | `dasep_employee_session.turn_count/task_count`；达阈值换新会话 + 交接说明；设置页「会话」tab | 解决反复压缩质量衰减（P0-4 模块侧） |
| 停用清理（禁言口径） | `setStatus(disabled)` 前置校验 in_progress>0 拒停；`employeeRemove` 须先停用；`runningTurns.clearByEmployee`；`teamRemove` 清任务会话映射 | 不关会话（P1-4） |
| 停用宽限窗口 | `disabled_at` + `REPLY_DISABLED_GRACE_MS=10min`；窗口内回复照常落地 | 停用瞬间回复不丢 |
| 系统回执 bug 修复 | `SYSTEM_SENDER_ID` 固定零号 UUID 替代 `'system'`，SLA 六处回执不再被 `USER_ID_RE` 拒 | 停滞催办/超时回收回执真正发出 |

### 7.2 调度 / 性能

| 能力 | 落点 | 说明 |
|---|---|---|
| 三条索引 | `idx_dasep_task_status` / `idx_dasep_mailbox_state` / `idx_dasep_emp_session_key` | 消除全表扫（P1-1） |
| 批量接口 | `taskList({teamIds})` / `approvalPending({teamIds})`；前端由扇出改单次调用 | 10 团队 10 次→1 次（P1-2） |
| 投递租约心跳 | `touchClaim` 30s 刷新 `delivery_claimed_at`；`claimAndDeliver` 内心跳+超时+finally 清理 | 防长投喂被误判 stale 双投（T2） |
| 投递单条超时 | `withFeedTimeout` 5min | DSH 卡死不拖垮 60s 巡检（T1） |
| 重试退避 | `next_retry_at`（30s/60s/120s…封顶 15min）；死信阈值接 `maxRetries` | 不再 5 分钟烧完（T3） |
| 审批超时通知 | `sweepTimeouts()` + `onExpired`；审计 `approval/timeout-reject` + 团队聊天室系统回执 | 员工不再静默失败（T4） |

### 7.3 授权 / 身份

| 能力 | 落点 | 说明 |
|---|---|---|
| @ 派发去重 | `teamChatSend` 按 `chat-@:${msg.id}:${employeeId}` sourceKey 查重 | 追问不再刷屏任务（P0-3） |
| 员工发言服务端定案 | `teamChatSend` 员工路径校验 存在+在职+团队成员；senderId/Name 服务端解析 | 堵冒名（A2） |
| 真人群聊成员校验 | `teamChatSend` 真人路径须为团队 human 成员；`LOCAL_HUMAN_USER_ID` 本机占位白名单 | 堵跨团队注入（A3） |
| 审批代批团队校验 | `decide` 按 ask 所属团队 human 成员判定 | 堵跨团队互批（A6） |
| 会议发言者姓名定案 | `resolveSpeakerName` 服务端取库 | 堵冒名写纪要（A4 部分） |
| IM 绑定防劫持 | 同 key 静默覆盖 → 抛冲突错；改绑需 `takeover=true`；`imUnbind` 校验 binder | 防外部消息被劫持（A5 部分） |
| 审核开关（隐藏） | 设置页撤下「派单前人工审核」三控件（零消费者，避免「配置骗人」） | 域层字段保留兼容（P1-3） |

### 7.4 协作 / 产品

| 能力 | 落点 | 说明 |
|---|---|---|
| 叫停四闸门 | 投喂/执行/工具/授权侧四拦截 | 从「UI 装饰」到真打断（§14） |
| Lead 三件套 | `task_assign` / `team_task_status` / `task_cancel` | Lead 派单/查状态/取消（§12） |
| 审批归属聚合 | `employee-approvals.ts`：sessionId→员工→团队/任务；Lead 仅代批 autoDecidable；`approvalTimeoutMinutes` 接 config | 任务板可操作 + Lead 可代批（§13） |
| 工作空间 + 授权回灌 | `dasep_team.workspace_path`；授权结果回灌 Lead | 团队根目录 + Lead 可见（§15） |
| 会话 cwd 落库 + 重开 | `dasep_employee_session.cwd` + `restartSession` | 漂移判定 + 显式重建（§16） |
| 按批次任务卡片 | 聊天窗口内嵌「本次拆分任务」卡片（MCP UI），群聊同样支持；`task_assign` 返回带 `taskId`，`taskListByIds` 渲染 | 不用跳任务板筛（已落地） |
| 代码归属收回模块 | 数字员工全部收归 `dasep-modules/dasep-employee` | 架构清晰（§17） |
| 一句话建团队 | 内置技能 `dasep-employee-team-builder` + 确认卡 + 单事务落库 | 通用、不按行业预设（§7.6） |
| 常驻职责（Routine） | `dasep_employee_routine` / `_event` 两表 + `routine-store` + `employee-routine-scheduler`（schedule/event 两路）+ `employee-routine-runner`（排队唤醒、不打断当前轮）；挂 60s 巡检 tick；RPC `routineList/Upsert/Remove/Toggle`；任务完成/叫停、会议收会处入队事件 | 防雪崩三闸门：单轮上限、过期补偿窗口、in-flight 防重入；事件重投去重、毒丸转 `skipped` |

### 7.5 员工提示词：模块自建一整套（2026-11-01 重构）

**决策**：员工会话**不再复用主程序任务对话的提示词**，`system-prompt/assemble` 里把
`assembly.sections` **整套替换**成模块自己生成的段落，`assembly.contexts` 清空。

> 为什么不再「打补丁」：旧做法是「主程序装配好人设前缀 + 每个工具的用法守则 `tool:<name>` +
> DASEP Runtime Permissions + 业务表单说明，再按白名单事后剪枝」。三个固有毛病：
> ① 剪枝只认段名前缀，新增/改名工具的守则剪不掉 → 提示教模型用它没有的工具；
> ② 三档权限文案在主程序 `host/dasep-prompt.ts` 里，员工只换档名 → 边界文案与真实档脱钩；
> ③ 夹带 todo/goal、业务表单、plugin 管理等员工用不上的段，纯烧 token。

**落点**：`backend/src/domain/employee-prompt.ts`（纯函数，零 import）+ `employee-assembly.ts` 装配。

| 段 | 内容 | 数据来源（全是运行时动态读） |
|---|---|---|
| `dasep:employee/identity` | 名字/昵称/职责/人设 + 对话常识 + 状态文件口径 + 工作空间 | 员工行 + 是否注入了状态 md |
| `dasep:employee/permissions` | **三档权限提示词**：三档含义全列、当前档打标、边界与受保护路径逐项渲染、四条硬规则（禁自提权） | `config/permission-matrix.json` 的 `policy[mode]` + `getSandboxMode(sessionId)` |
| `dasep:employee/tools` | **本地工具目录**：`名字(参数?) — 描述`，按矩阵工具组分组、协作面单列；并按实际能力补「有没有命令行/能不能写/能不能联网」常识 | `assembly.tools`（**真正的 wire 清单**）的 name/description/parameters |
| `dasep:employee/skills` | 员工技能 + 描述 + 何时用；配了但没装的标「当前不可用」 | `dasep_employee_skill` × `ctx.get('skills').list()`（60s 缓存） |
| `dasep:employee/settings` | 工作空间 / 模型 / 上下文模式【已下线（P2-1）】 / 长期记忆开关 / 本地时间 + 交付纪律 | 员工行 |
| `dasep:employee/collab` | 团队协作协议（含 Lead 专属动作纪律） | `collab-contract.ts`（不变） |
| `dasep:employee/state:*` | 状态 md（SELF / TEAM / 我在本团队） | `employee-state-store.ts`（不变） |

**三条硬约束**
1. 段落一律 `interpolate: false` —— 人设是用户手写的，可能含 `{{ }}`；DSH 的变量插值是严格的，
   未注册变量会让整次装配抛错。
2. **唯一保留的外来段是 `mcp:<server>`** —— MCP 服务端自己下发的工具说明书，属于「工具的一部分」。
3. 提示词是**说明书不是权限边界**：能不能调、能不能写仍由 restrict / 白名单 / 写文件守卫决定；
   两边用的是同一份矩阵与同一份 wire，所以「提示里说的」与「实际能做的」不会漂移。

**观测**：每轮一条 `员工提示词：已整套替换（主程序 sections 全部丢弃）` info 日志，带
`mode / dropped / keptForeign / sections / chars / usableTools / unresolvedTools / skillMissing`。

> 已知取舍：员工会话不再继承主程序的用户偏好注入、业务表单说明、todo/goal 引导 —— 这些是
> 面向真人任务对话的能力，员工走的是「配置 + 协作」两条轴；要加就给员工的段里加。

### 7.6 一句话建数字员工团队（2026-11-09）

**能力**：在管家聊天窗口说一段业务自述 + 「帮我建个团队」，系统生成岗位方案供真人过目，
点「确认创建」后一次性创建员工、绑定技能与能力白名单、创建团队群并把员工拉进群。

**通用性是硬要求**：功能适用于任何行业。代码与提示词里**没有**行业词表、岗位库、默认岗位或示例业务；
岗位数量、岗位名、职责、人设、团队名全部由模型从用户自己的那段自述推导。能力清单
（`config/permission-matrix.json` 的 `toolGroups`）与技能清单（当前 `dasep_skill` 中已安装且启用的记录）
每次请求**现读注入**提示词，模型只能从当次清单里挑名字。

| 环节 | 落点 | 说明 |
|---|---|---|
| 内置技能双注册 | `skills/team-builder/SKILL.md` → DSH `ctx.skills`；`builtin-skill.ts` → `dasep_skill` seed + 管家补绑 | 不写 DB 记录则 `/` 菜单不可见、员工技能绑定硬拒；存量库的管家也要补绑 |
| 提示词真源 | `skills/team-builder/references/`：方法 / 输出契约 / 能力口径 | 与代码分离，md 漏打包时有内联通用契约兜底 |
| 草案生成 | `domain/team-provision/draft-generator.ts` | 唯一生成路径：装配提示词 → 调 LLM → 抠 JSON → 清洗 → `validateTeamDraft`；不合格带反馈重试一次并放大 token 预算；模型不可用明确报错，**不回落写死的假草案** |
| 意图拦截 | `domain/intent.ts#createTeam`（先于 task）+ 桌面 `ChatPanel` 本地拦截 | 桌面走确认卡，IM / DSH 走 Lead 的 `team_provision_preview` / `commit` 两个工具 |
| 确认卡 | `frontend/workspaces/employees/TeamDraftCard.tsx` | 独立于 DSH 事件流；生成草案、改名都不写库，**只有点「确认创建」才落库** |
| 单事务落库 | `db/team-provision-store.ts#provisionTeam` | **复用既有表**：`dasep_employee` / `dasep_employee_skill` / `dasep_employee_capability` / `dasep_team` / `dasep_team_member`，不新建表；服务端强制内置管家进群任 Lead、名字冲突自动加后缀、技能按已安装启用再过滤 |

**生效链路**：后端 `backend/dist` 重编 → 模块前端 `frontend/dist`（vite）→ 壳 `dasep-desktop/dist/modules/`
拷贝 → 壳 reload；改 `host/*.ts` 才需要重启 DSH。

---

## 8. 分层落地状态

| 层 | 范围 | 状态 |
|---|---|---|
| P0 配置与加载 | 员工/团队 SQLite 模型 + 共享纯函数 + DAO + 模块骨架 | ✅ 已落地 |
| P1 单员工执行面 | 员工 = DSH 可继续子代理；assemble 注入角色 + restrict 注入能力；冷恢复 | ✅ 已落地 |
| P2 团队运行时 | `dasep-team`：roster + 持久 mailbox + 任务板 DAG/CAS | ✅ 已落地 |
| P3 编排复用 | TaskRouter → `dasep-workflow`（断点续跑/重试/幂等） | ✅ 已落地 |
| P4 会议 + 真人参与 | MeetingRoom + 聊天室 + 审批联动 + 叫停 | ✅ 已落地 |
| P5 产品化 | 团队构建器 UI + 配额/计费 + 审计报表 | ✅ 已落地（审计报表按需） |
| P6 适配器 | `OrchestrationAdapter`（Hermes 仅算法） | ⏸ 待客户强需求，架构已留隔离 |

---

## 9. 缺陷 / 未实现 / 本期不做

### 9.1 已知缺陷与遗留（已实现项中的不足）

| 项 | 严重度 | 说明 / 状态 |
|---|---|---|
| **A1 RPC 写操作服务端身份定案** | P0 遗留 | 模块 RPC handler 签名仅 `(args)`，宿主无传调用方身份通道；`callerUserId` 只读客户端自报 `args.userId`，缺省 `user:local`。任何能触达 RPC 的进程可冒充 userId 执行管理操作。需改 `dasep-core` 信封契约 + 接真实用户身份（S21），**跨仓改造**。A4/A5/A7 的完整身份部分都挂在它后面。 |
| **T5 RPC 调用级超时** | P2 | 所有 handler 直接执行，DB/IO 卡死 → 前端请求永久挂起，无统一超时与错误码。 |
| **T6 会话空闲回收（idle GC）** | P2 | 单聊主线/任务会话永久保留，只有显式 close / 停用 / rebuild。长期不活跃会话占 DSH 资源。 |
| **T7 会议 idle 自动关闭** | P2 | 不推进的会议永久 open，只有手动 `meetingClose`。 |
| **F1 provider/LLM 重试熔断** | P1 | 会话内执行失败无重试/降级/熔断；员工执行异常对用户不可见（仅日志）。 |
| **F3 任务 checkpoint 断点恢复** | P2 | `taskProgress` 只记进度，重启/回收后接手员工拿不到中间状态；SLA 回收只退回 pending，无上下文交接。 |
| **F4 可观测性指标** | P2 | 仅靠日志 + 审计表，无聚合指标/看板/告警；多处 `.catch(()=>{})` 静默吞异常。 |
| **A4 完整会议身份定案** | P1 部分 | 姓名定案 + 会议限权已做；完整真人身份（会议发言/投票/推进轮次）仍待 A1。 |
| **A5 完整 IM 绑定归属定案** | P1 部分 | 同 key 冲突 + 解绑校验已做；binder 身份定案待 A1。 |
| **A7 会话管理操作权限范围** | P2 | `interrupt/resume/sessionRestart/chatOpen` 任意调用者可操作任意员工，为多用户预留收紧。 |
| **M11 会话维度隔离收尾确认** | P1 | 已分 chat/task/team/test 四种 kind，仍需确认是否仍有上下文串味。 |
| **P2-3 群聊投喂 400 字截断** | P2 | 截断 + 回执已做，但仍硬编码，未参数化进 `employee-settings`。 |
| **T8 审核 pending_review 接线** | ⏸ 搁置 | 与「撤下审核开关」决策直接矛盾；要做需重新立项定清审核语义。 |

### 9.2 未实现能力（对标 Grok Bot 的差距，按优先级）

| 能力 | 优先级 | 说明 |
|---|---|---|
| **用户画像抽取层** | P1 | 从对话抽偏好/技术栈/约定，结构化注入 system prompt。Grok Bot 的「user profile」维度，dasep 完全缺。 |
| **Bot 间全自动接力** | P1 | 已补最小动作：员工可用 `task_delegate` 把本人名下任务 `forward` 转派给同事，或 `assist` 请同事协办一条子任务（落板 + 认领 + 投递 + 群播报）。仍缺：员工/Bot 之间凭消息互发即自动认领、自动再派的全自动机械接力；派单闸门目前仍以 Lead 为主。 |
| **Connectors 市场 + `@` 即时挂载** | P2 | 能力白名单已有，缺市场与挂载 UX。 |
| **Auto Review（模型预审工具调用）** | P2 | 审批前模型预判风险（least-privilege 互补）。 |
| **Presence 状态可视化** | P2 | idle/thinking/working/blocked/done（现有「执行中」指示不够）。 |
| **从演示学习（teach-a-task）** | P2 | 把用户演示的多步流程录成可复用 skill/routine。 |
| **记忆边界细化** | P2 | 跨员工共享知识库 + 个人隐私隔离（哪些记忆员工私有、哪些团队共享）。 |

### 9.3 本期不做 / 已决策不做

- **❌ 规模模式 / 豆包式新建会话**：数字员工是「人-同事」关系，不是「人-工具」。「新建」语义化为「归档当前主线 + 开新工作线程」（多行归档），**不是丢掉同事记忆**。
- **❌ 把记忆做成「一个大杂烩」**：保留员工级 SELF / 团队级 TEAM 的边界，不混成一个超大记忆反而噪声化（对齐 Grok Bot 的 Memory 归 Bot / Tools 归 account）。
- **⏸ 审核 pending_review 流程接线**：已撤下设置开关（配置位零消费者），重接需先重新立项定清语义，不与现有「派单直接派发」冲突。

---

> 文档维护：本文件为确定性架构与实现状态总览，开发流水与中间研究已并入 §7/§9 或归档删除。新增已落地能力请同步更新 §7；新发现缺陷/决策请同步 §9。
