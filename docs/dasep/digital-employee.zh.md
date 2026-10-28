# 数字员工与团队（Digital Employee & Team）落地设计

> 目标：让客户在 dasep 内**自助创建数字员工与团队**（如「市场团队 = 线下推广员工 + 互联网推广员工」），
> 自行设定每个员工/团队的角色与能力；**host 统一调度**，把相关能力的人组织起来把一件事做完；
> 并具备**团队聊天室 / 讨论 / 开会**能力，**真人可全程参与**（下达任务、审批、发言投票、叫停）。
>
> 本文是落地思路（设计 + 分阶段方案），不写实现代码。
>
> **2026-10-27 复核优化**（基于初稿 + 源码/文档实读后重写）：
> - ⚠️ **关键新证据**：DSH 其实**已有 `ctx.agentTeams` 实验子系统**（持久 mailbox + 共享任务板 + roster 投影），
>   语义上就是"团队运行时"底座 —— 初稿完全没提。处置：`experimental/` 禁止引用（铁律），
>   **照抄其语义自建稳定版 `dasep-team`**，等官方 promotion 后再评估换官方包（§3.2）。
> - ➕ **真人参与**：初稿只设计了"数字员工之间开会"，补齐"真人都可以参与"的四入口
>   （下达任务 / 审批拦截 / 会议发言投票 / 叫停接管），见 §1.4、§5.3。
> - ➕ **权限主体对齐**：数字员工不新增授权主体层级，员工 = 真人用户的**执行代理**，
>   权限求解 = 发起人权限 ∩ 员工白名单 ∩ 团队标签（沿用五源合流），见 §6。
> - ➕ **编排复用 `dasep-workflow`**：TaskRouter 的任务分解/派发/断点续跑直接落在 workflow DAG + 人工节点上，
>   不另造编排引擎（§3.4、§5.2）。
> - ➕ **与任务中心/并发闸门衔接**：团队任务落到 `ctx.jobs` + 任务中心三桶 + 全局并发闸门 + 预算（§3.5）。
>
> 配套权威约束：`docs/dasep/permission-model.zh.md`、`dsh-capability.zh.md`、`tools-api.zh.md`、
> `model-output-presentation-gap.zh.md`、`session-delete.zh.md`、`mcp.zh.md`、
> `concurrency-and-tasks.zh.md`、`unified-permission-rbac.zh.md`。

---

## 0. 一句话结论（先给判断）

- **调度中心 = dasep 自建（模块化四层）**：`dasep-team` 团队运行时能力插件（照抄 DSH `agent-team` 语义：roster / 持久 mailbox / 共享任务板）
  **+** `TaskRouter`（复用 `dasep-workflow` 的 DAG + 人工节点做任务分解派发）**+** DSH 执行/控制面
  （credentials / LLM / session / permission / sandbox，安全边界依赖它）。
- **Hermes 这类多 agent 框架不接管执行，也不作为必选调度中心**：它是 **Python 独立运行时**
  （自带 gateway 进程、每 profile 独立进程、SQLite 记忆、cron），与 DSH 同时使用 = 双运行时 +
  双凭据/权限/沙箱边界 + UI 重画，破坏「客户端不可信、服务端二次校验」铁律。
  只保留两条合法路径：① **抄它的产品语义**（profile=员工、kanban=任务板单一真源、人工 gate=审批）——
  这些已被 DSH `agent-team` + `dasep-workflow` + `dasep-approval` 等价覆盖；② 客户强需求第三方 agent-pack 时，
  在 Orchestrator 后挂**算法适配器**（Hermes 只提供任务分解/路由/共识算法，被编排的 agent 仍由 DSH 执行）。详见 §3。
- **DSH 能不能当调度中心？** 拆开看：
  - 执行调度（谁有权、哪套密钥、哪个模型、哪个沙箱）：✅ DSH 已经是，且必须留在 DSH。
  - 团队运行时（成员身份/消息投递/任务板）：✅ **DSH 有参考实现**（experimental `agent-team`），自建稳定版照抄语义。
  - 编排调度（任务怎么拆、谁先说、怎么共识）：⚠️ DSH 无原生多 agent 会议运行时，需自建薄层（复用 workflow）。
  - 定时/长任务/资源调度（何时跑、并发上限、预算）：✅ `ctx.schedule` + `ctx.jobs` + 任务中心规划已有。

---

## 1. 核心概念模型

### 1.1 数字员工（DigitalEmployee）

一个**被配置化的可继续子代理（continuable subagent）**，不是新引擎，是对 DSH agent scope 的一层声明式包装。

| 字段 | 含义 | 在 dasep 的落点 |
|---|---|---|
| `id` / `name` | 员工 UUID 主键（**系统生成，不可改**） / 展示名（**永久不可复用**，仿 agent-team roster；name 是业务唯一键） | 配置主键（UUID） |
| `role` | 角色描述（市场/文案/研发…） | `system-prompt/assemble` 注入 |
| `persona` / `systemPrompt` | 角色提示词（可模板） | 同上，DSH 侧瀑布注入 |
| `model` | 使用的模型 | `llm-pi-ai` provider / `dasep-models` |
| `credentialScope` | 用哪套密钥/身份（最小权限） | DSH `credentials` ref（`describe(refs)`） |
| `capabilityAllowlist` | **能力 = 工具白名单** | `toolGroups`/`commandClasses`/`connector` 子集 |
| `memoryScope` | 记忆/知识边界（隔离） | 独立 DSH session + 可选向量库 namespace |
| `sandboxMode` | 权限档（只读/写入/完全） | 继承团队或单设，复用三档 |
| `canDelegate` | 能否委派子任务给其他员工 | 复用 `tool-subagent` |
| `contextMode` | `fresh`（不带历史）/ `fork`（继承 Lead 已完成轮次） | 仿 agent-team `spawnTeammate` |

> 关键认知：**「能力」不是新词，就是现有的工具面**。员工能做什么 = 其 `capabilityAllowlist`
> 与当前权限档、任务复杂度档、技能轴三者求交集后的可见工具集（复用 `hiddenToolNames(matrix, mode, available)` 逻辑）。
> 能力治理完全落在已有的 `config/permission-matrix.json` 体系内，不另起炉灶。

### 1.2 团队（Team）

一组员工 + 真人成员的组合 + 协作策略。

| 字段 | 含义 |
|---|---|
| `id` / `name` | 团队标识 |
| `lead`（supervisor） | 协调者员工（主持会议、做最终汇总；**只有 Lead 能 spawn/打断成员**） |
| `members[]` | 成员员工 id + 在团队内的子角色（如「线下推广」「互联网推广」） |
| `humans[]` | **真人成员**（dasep 账号），可发言/投票/审批/叫停（见 §1.4） |
| `routingPolicy` | 任务如何拆分/派发给成员（按能力匹配 / 按子角色 / 全员） |
| `meetingPolicy` | 会议轮次上限、共识判定规则、是否允许表决 |
| `sandboxMode` / `credentialScope` | 团队级默认，成员可覆盖 |
| `quota` | 团队级预算/并发上限（承接 `dasep-entitlement` 配额前置） |

> ⚠️ **与权限体系「团队」的区别（易混点）**：`unified-permission-rbac.zh.md` 已定
> 「团队 = 角色组，是**授权主体标签**，**不构成第四层层级实体**」——那是给人批量授权的**主体模型**。
> 本文的「团队」是**运行时协作单元**（一组员工 + 真人 + 协作策略）。两者不冲突：
> 数字员工团队的权限仍按既有主体模型求解（§6），**不新增层级、不拥有资源**。

### 1.3 任务（Task）与会议（Meeting）

- **Task**：一次协作的运行时实例。Orchestrator 解析目标 → 可能先开会对齐 → 分解 → 派发各员工 → 汇总。
  任务有**状态机**：`pending`（未开始/已释放）→ `in_progress`（带 owner）→ `completed`；
  `blockedBy` 构成 DAG；每次变更 **compare-and-set（revision）**，陈旧副本更新被拒（仿 agent-team task-board）。
  长任务实例落 `dasep-workflow` 的 `workflow_run`（断点续跑、重试、幂等）。
- **Meeting（团队会议室）**：Task 内的一个多轮讨论子过程。协调者主持，成员轮流「发言」，
  每轮把**会议记录（meeting transcript）**注入对应员工 session 再取回其发言；达到 `meetingPolicy` 的共识条件即结束并产出。
  真人成员可作为发言者/投票者参与（§5.3）。

### 1.4 真人参与（HITL in the team，用户重点需求）

真人不进 DSH 的 agent 体系（不是 agent），通过四个入口参与：

| 入口 | 机制 | 复用资产 |
|---|---|---|
| **① 下达任务 / 发言** | 团队聊天室发消息 → host RPC → 转 supervisor/指定成员的 steer 消息（注入其 session） | 现有会话 UI + `Agent.steer()` 语义（仿 agent-team mailbox 投递） |
| **② 审批拦截** | 员工执行写操作/高危动作 → 走 `dasep-approval` 审批单 → 真人批/拒 → 结果回员工执行 | `business-approval.zh.md` 全链路 + `dasep-notify` 通知 |
| **③ 会议发言 / 投票** | 真人作为会议成员发言（文本进 transcript）、按 `meetingPolicy` 投票 | 会议室 UI + 事件流投影 |
| **④ 叫停 / 接管** | 真人（团队 owner）`interrupt` 员工当前轮次（不删其 inbox）；或经审批单据冻结任务 | 仿 agent-team `interrupt`（仅 Lead 可） + 任务中心「停止」 |

> 产品语义：**数字员工代表真人执行**。审计/合规上，员工动作必须同时记录
> `employeeId` + 发起人 `userId`（责任可追溯，对齐现有双通道审计）。

---

## 2. 与 dasep 现有架构的对齐（复用清单，不重造）

| 新概念 | 复用现有原语 | 真源 / 文件 |
|---|---|---|
| 员工 = 可继续子代理 | DSH continuable subagent（持久化子 Session + 冷恢复 + 激活准入） | `vendor/deepseek-harness/docs/subsystems/subagent.zh.md` |
| **团队运行时（roster/mailbox/task board）** | **能力插件 `dasep-team`**（`dasep-plugins/execution-collaboration/`）：照抄 DSH `experimental/agent-team` 语义自建（不 import） | `dasep-plugins/execution-collaboration/dasep-team/` + `vendor/.../packages/experimental/agent-team/`（只读参考） |
| 角色/人设注入 | `system-prompt/assemble` 瀑布（DSH 侧发射，prepend 挂插件自身 ctx） | `dasep-desktop/host/dasep-employee-assembly.ts`（S7 落地；persona 段追加 `assembly.sections`） |
| 能力白名单（隐藏非白名单工具） | `ctx.tools.restrict({deny})`（裸函数调用）+ assemble 补刀 wire tools + pre-execute 兜底，agent scope | `dasep-employee-assembly.ts`（S7）+ `dasep-common/src/digital-employee/capabilities.ts`（`employeeDenyTools`） |
| 密钥/身份隔离 | DSH `credentials`（key 只能在 DSH 内注入） | `dasep-model-router` |
| 沙箱/权限档 | 三档 `sandboxMode`，confining 后端 | `config/permission-matrix.json` |
| 员工委派/员工间消息 | `tool-subagent`（委派）+ mailbox 转发（**兄弟间须经 mailbox，不能直接用 subagent `send_message`**，见 §8 · 3） | `dsh-tool-subagent-control`、agent-team mailbox |
| 任务编排/派发/断点续跑 | **`dasep-workflow`**（DAG + 人工节点 + 检查点 + 重试/幂等） | `dasep-plugins/execution-collaboration/dasep-workflow/` |
| 长任务/定时/并发闸门/预算 | `ctx.jobs` + `ctx.schedule`/`ctx.interval` + 任务中心（运行中/等待中/排队三桶）+ 全局闸门 | `docs/dasep/concurrency-and-tasks.zh.md`（T2a/T5/T6/T9…） |
| 真人审批 | `dasep-approval`（收件箱、idempotencyKey、重放安全） | `business-approval.zh.md` |
| 会话/记忆隔离 | DSH session + `~/.dasep/dsh/storages/sqlite/main.db` | `dasep-meta` RPC |
| 会议室活动渲染 | 事件 → 投影 → 节点树 → 视图（工具卡/过程组/整轮折叠） | `model-output-presentation-gap.zh.md` |
| **功能模块插件（编排 + UI 主体）** | `dasep-modules/dasep-employee/`：团队构建器 / 聊天室会议室 / 任务板 UI + backend（TeamRegistry 装配、TaskRouter、MeetingRoom） | `dasep-modules/dasep-employee/`（照 `dasep-automation` 形态） |
| **共享 UI 组件** | `dasep-component/src/`：聊天室等跨模块组件与 hooks | `dasep-component/` |
| 共享类型/加载器/纯函数 | `dasep-common/src/digital-employee/`（能力插件与模块 backend 共同消费；判定方向不得反转） | `dasep-common/src/digital-employee/` |
| 配置真源 | 员工/团队实例落 **SQLite**：应用业务库 `~/.dasep/storage/dasep.db`（`getDbRoot()`，与 `dasep_skill`/`dasep_automation` 同文件；`dasep_` 前缀表，复用 `IAppDb`）；无预置数据 | `dasep-storage` 的 `IAppDb`（仿 `dasep-meta`） |

> ⚠️ **模块化不变量**（`module-plugin-spec.zh.md` §1）：功能模块插件**不得实现任何原子业务决策**
> （授权/审核/护栏/额度/记忆各有唯一 owner），只编排能力插件与页面——mailbox 投递语义、任务板 CAS、
> 能力交集判定归 `dasep-team` / `dasep-common`，**不进模块 backend**。违反即架构错误。

> ⚠️ 两条铁律必须遵守（来自 `permission-model.md` / `llm-request-assembly.md`）：
> 1. **权限档/工具可见性是独立轴**：员工能力白名单必须和「权限档 × 任务复杂度档(light/strong) × 技能轴」求交集，
>    否则会出现「配置了能力但员工看不见 = 没能力」（light 档会把非 `LIGHT_TOOL_IDS` 全摘）。
> 2. **LLM 装配不可请求期改写**：角色/能力只能在 `system-prompt/assemble` 与 `agent/created` 时注入，
>    不能运行时改 `options.messages`（已被 deepFreeze + 不变量钉死）。

---

## 3. 调度中心选型：DSH 够不够？要不要接 Hermes？

这是本文的核心决策点。先理清两边**现在分别是什么**，再给结论。

### 3.1 DSH 现在是什么

- **控制面 + 单体执行面**：持有 credentials、LLM client、session 生命周期、permission/sandbox。
  任何"员工"的真实执行（调模型、用工具、读密钥）都必须经过 DSH 这几道，否则：
  - 凭据会落到不可信的客户端（桌面端开源，可被自行编译/二次分发）；
  - 权限/沙箱围栏失效（围栏是服务端真边界，fail-closed）。
- **单 agent / 单会话语义**：`session/prompt` 只能追加（无替换/删除接口），多 agent 协作只能靠 `fork` 出新会话、
  或靠 `tool-subagent` 委派。**没有原生的「多 agent 在一件事里多轮互相对话」正式运行时。**

### 3.2 ⭐ 新证据：DSH 已有 `ctx.agentTeams` 实验子系统（团队运行时参考实现）

初稿遗漏了这一点。DSH 在 `packages/experimental/agent-team` 实现了完整的**团队运行时**：

| 能力 | 语义 | 出处 |
|---|---|---|
| **Team 身份与 roster** | 每个 root session 的 agent 是隐式 Lead；`spawnTeammate` 创建具名 continuable child；阶段 `provisioning → active/failed`；名字永久不复用 | `agent-team/src/roster.ts` |
| **持久 mailbox** | 任意成员 → 任意成员发消息；`queued` 先落盘再投递，`queued-minus-delivered` 构成崩溃恢复；running 目标 step 边界收、inactive 冷恢复；**不丢不重**（进程内重试 + target 去重） | `src/mailbox.ts`、`src/journal.ts` |
| **共享任务板** | 任务 = 完整版本化快照；`blockedBy` DAG；CAS（`expectedRevision`，陈旧副本报 `TEAM_TASK_STALE_REVISION`）；owner claim/释放/Lead 分配；writeScopes 重叠警告 | `src/task-board.ts`、`src/task-view.ts` |
| **Web 投影** | `SessionProjectionMap.agentTeam` 把 roster + 任务板投影给浏览器客户端；`failure` 旁路报告 | `src/projection.ts` |
| **等待/中断** | `waitForChange`（10s~1h 有界等待）；`interrupt`（仅 Lead，只停当前 turn、不清 inbox） | `src/activity.ts`、`src/lifecycle.ts` |
| 限制 | `maxMembers=16` / `maxTasks=256` / `maxPendingMessagesPerMember=64` / `maxMessageBytes=65536`；单进程共享 checkout；扁平不可变 roster；owner 不自动释放；mailbox 非跨进程 exactly-once | 包 README |

**处置结论（重要）**：
1. `experimental/` 是**禁引用区**（`dsh-capability.zh.md` §3.3：无稳定性承诺，禁止引用），不能直接挂载。
2. 但它的**设计语义就是本功能要的东西**——把它当参考实现，在 dasep 侧自建**稳定版 `dasep-team` 插件**
   （`execution-collaboration` 层），照抄四件事：**持久 mailbox 恢复、任务板 CAS DAG、roster 投影、Lead 权限模型**。
   自建版按 dasep 的约束落地（落 `dasep` 元数据存储、走 host 桥、不碰 vendor），成本远低于从零设计。
3. 官方 promotion（从 experimental 转正式包）后，再评估换官方包；自建版若语义对齐，替换成本应限于适配层。

> **上游跟踪快照（2026-10-27，npm registry 实查）**：
> - 本地 vendor 快照 = `0.1.7-rc.2`（2026-09-24 构建，09-27 落地），约一个月前；上游已走到 **0.2.x 线**（0.2.0-rc.1 于 09-28 开始，0.2.1-alpha.5 / 0.2.1-rc.3 于 10 月中旬）。
> - **agent-team 仍是 `@deepseek-ai/dsh-experimental-agent-team`**（未提升；`@deepseek-ai/dsh-agent-team` 不存在）——「照抄语义自建」的处置不变。
> - ⚠️ 语义演进信号：0.2.1-alpha.2 起该包描述从 *durable peer mailbox* 改为 *direct peer messaging*，且 exports 精简（移除 `./remote`/`./typert`/`./invariant`）——**上游自己在重构团队消息语义**。
> - 自建 `dasep-team` 时以此为准：**以 0.1.7 的「持久 mailbox（queued→delivered 恢复）」为蓝本**（数字员工要可靠投递），不跟随上游 alpha 新语义；仅当 agent-team 被正式提升或 0.2.x 稳定后再评估对齐/换官方包。

> 这直接回答了「DSH 能不能做调度中心」：**团队运行时的底座 DSH 已经设计好了**，dasep 要做的是
> 把它从 experimental 语义落成自己的稳定服务，而不是去接 Hermes。

### 3.3 Hermes 现在是什么（证据）

- **Python 独立运行时**：`uv` + Python 3.11 安装，自带 CLI/gateway/TUI，每 profile 独立配置
  （`config.yaml` + `SOUL.md` 身份 + SQLite 记忆 + gateway 进程 + cron）。
- **v0.6.0 多 agent 编排**：orchestrator 分解任务 → spawn 专家子代理（隔离上下文、并行执行）→ 结构化结果回传聚合；
  **Kanban 板**（SQLite 单一真源）做协调：卡片/assignee/状态、依赖图自动路由、崩溃后从在飞卡片续跑、人工 gate（Telegram 审批）。
- **定位**：一个**独立的自托管 agent 框架**（与 DSH 同层，甚至更偏"个人助手"产品），不是 DSH 的编排插件。

**⇒ 与 DSH 同时使用的真实成本**：

| 维度 | 双运行时（DSH + Hermes） |
|---|---|
| 凭据/权限/沙箱 | **两套边界**；Hermes 侧密钥、工具权限、沙箱都不在 DSH 管控内，破坏「客户端不可信、服务端二次校验」 |
| 会话/记忆 | Hermes 有独立 SQLite 记忆 + 独立会话模型，与 DSH session 双轨并存 |
| UI | 会议室/聊天室要重画一套（Hermes 是 web dashboard，不是现有投影体系） |
| 进程 | 每个 Hermes profile 一个进程，N 员工 = N Python 进程 + DSH 进程，资源与运维翻倍 |
| 审计 | 员工动作分两套日志，责任追溯断裂 |

**⇒ 结论**：Hermes 作为**运行时**接入**不成立**。它的**产品语义**值得抄，且已被现有资产等价覆盖：

| Hermes 语义 | dasep 等价物 |
|---|---|
| profile = 独立身份（模型/技能/工具） | 数字员工配置（§1.1） |
| kanban = 任务板单一真源（崩溃可续） | `dasep-team` 任务板 + `dasep-workflow` 检查点 |
| 人工 gate（approve/shelf/modify） | `dasep-approval` 审批（收件箱 + 幂等） |
| 编排器分层委派 + 选择性上下文共享 | TaskRouter + 会议 transcript 注入 |

### 3.4 推荐架构：模块化四层，Hermes 仅作可选算法适配器

```
┌──────────────────────── dasep-modules/dasep-employee · 功能模块插件（上层编排单元） ────────────────────────┐
│  frontend：团队构建器 · 聊天室/会议室 UI（复用 dasep-component 组件）· 任务板视图                            │
│  backend：TeamRegistry 装配 · TaskRouter · MeetingRoom（apply(ctx)，只编排、不实现原子决策）                 │
│  refs：dasep-team / dasep-session / dasep-workflow / dasep-approval / dasep-notify · rpc.channel: dasep-employee│
└────────────────────────────────┬────────────────────────────────────────────────────────────────────────────┘
                                │ dasepRPC（真人消息/审批/投票/叫停）+ 能力插件引用
┌────────────────────────────────▼────────────────────────────────────────────────────────────────────────────┐
│  dasep-plugins/execution-collaboration/dasep-team · 能力插件（原子决策唯一 owner）                              │
│   · roster（Lead/teammate/human）· Mailbox（queued→delivered，崩溃恢复）· TaskBoard（DAG + CAS + owner）        │
│   （照抄 DSH experimental agent-team 语义自建；等官方 promotion 后评估替换）                                   │
└────────────────────────────────┬────────────────────────────────────────────────────────────────────────────┘
                                │ 每员工 = 一个 DSH 可继续子代理（continuable subagent）
┌────────────────────────────────▼────────────────────────────────────────────────────────────────────────────┐
│  DSH 控制面/执行面（权威）：credentials · LLM · permission-matrix · session(sqlite) · sandbox · restrict 白名单 │
└────────────────────────────────┬────────────────────────────────────────────────────────────────────────────┘
                                 │
┌────────────────────────────────▼──────────────────────────┐   ┌──────────────────────────────────────────────┐
│  dasep-common/src/digital-employee（共享层，被能力插件与    │   │  真人入口（非 agent）：① 下达/发言 ② 审批     │
│   模块 backend 共同消费）                                  │   │  ③ 投票 ④ 叫停（interrupt）                 │
│   types · intersectCapabilities（纯函数；读库/事务归 DAO）  │   │  审计双记：employeeId + 发起人 userId        │
│  （另：dasep-component/src/components/team-chat 等共享 UI）│   └──────────────────────────────────────────────┘
└────────────────────────────────────────────────────────────┘
```

**为什么这样分：**
1. **安全模型零破坏**：每个员工仍是 DSH 内的 agent scope，credentials/permission/sandbox 全复用。
2. **有参考实现，不是从零造**：团队运行时照抄 agent-team 语义（mailbox 恢复/任务板 CAS/roster 投影）。
3. **会议室 UI 直接复用**：会议发言/工具卡/过程组走现有「事件→投影→视图」管线，不用为 Hermes 重画一套。
4. **不重复造轮子**：编排复用 `dasep-workflow`（DAG + 人工节点 + 断点续跑），调度复用 `ctx.jobs`/`schedule`/任务中心。
5. **可演进**：未来做「开放 agent 市场 / 第三方 agent-pack」时挂 `OrchestrationAdapter`，Hermes 只提供算法。

### 3.5 "调度"的四种语义（避免混为一谈）

| 调度语义 | 由谁负责 | dasep 落点 |
|---|---|---|
| **执行调度**（谁有权/哪套密钥/哪个模型/哪个沙箱） | DSH（已是） | 不新增 |
| **团队运行时调度**（成员身份/消息投递/任务板） | `dasep-team`（照抄 agent-team） | 新增插件 |
| **编排调度**（任务怎么拆、派给谁、怎么共识） | `TaskRouter` → `dasep-workflow` | 复用 + 薄层 |
| **资源调度**（定时触发/长任务/并发闸门/预算） | `ctx.schedule`/`ctx.jobs` + 任务中心 + 闸门 | 复用（concurrency-and-tasks T 系列） |

### 3.6 决策表

| 维度 | DSH 直接当调度中心 | 自建四层（推荐） | 直接接 Hermes 接管 |
|---|---|---|---|
| 凭据/权限/沙箱 | ✅ 天然复用 | ✅ 复用 | ❌ 重叠/破坏边界 |
| 团队运行时（roster/mailbox/任务板） | ⚠️ 有 experimental 参考，无稳定版 | ✅ 照抄语义自建 | ✅ 框架自带（但双轨） |
| 多 agent 会议编排 | ❌ 非原生 | ✅ 薄层 + workflow | ✅ 框架自带 |
| 会议室 UI 复用 | ✅ | ✅ | ❌ 要重画 |
| 客户端不可信铁律 | ✅ | ✅ | ❌ 易漏 |
| 运行时成本 | 低 | 中（一次自建） | 高（双运行时常驻） |
| 演进/去耦合 | — | ✅ 适配器可选 | ⚠️ 锁死外部演进 |
| 落地成本 | 低(但做不全) | 中 | 高(且风险大) |

---

## 4. 数据库模型（员工 / 团队，SQLite 多表关联）

**存储定位**：员工/团队是**有状态的实体**（状态、任务数、成员关系、多对多 skill/能力），
落 **SQLite**——应用业务库 `~/.dasep/storage/dasep.db`（`getDbRoot()`，与 `dasep_skill`/
`dasep_automation` 同文件；**不是** DSH 的 `~/.dasep/dsh/storages/sqlite/main.db`，会话库保持
DSH 权威），复用 `dasep-storage` 的 `IAppDb` 持久连接（仿 `dasep-meta` 的
`dasep_session_meta`/`dasep_message_meta`），表名 `dasep_` 前缀避开 DSH 的 `units`/`u_*`。
**无预置数据**：幂等建表（仿 `ensureMetaSchema`），建表不插任何行，
客户从 0 创建；测试员工经 dev-only diff-insert 注入（见 S3）。

> 权限策略（`permission-matrix.json` 等）仍是 JSON 不动——员工**能力交集**是查库结果 × 权限策略在册工具求交集，
> 与"存储在哪里"解耦；`dasep-common/src/digital-employee/` 的纯函数保持与文件/库无关。

**Schema 的角色（辅助创建，而非预置数据）**：员工"长什么样"由共享层
`dasep-common/src/digital-employee/types.ts`（TS 类型 + 校验规则）+ 前端表单配置定义，
**驱动新建向导 5 步**（字段渲染、校验、枚举、必填），向导产物经 `employee/upsert` 事务写入。

**表结构（`dasep-storage/src/db/digital-employee-schema.ts`）**：

```sql
CREATE TABLE IF NOT EXISTS dasep_employee (
    id                TEXT    NOT NULL,           -- UUID 主键（系统生成，不可改）；外键全经 UUID 关联
    name              TEXT    NOT NULL,           -- 展示名 / 业务唯一键（永久不复用）
    role              TEXT,
    persona           TEXT,
    model             TEXT    NOT NULL DEFAULT 'deepseek-official',
    credential_scope  TEXT,                       -- 引用凭据 scope（最小权限）
    sandbox_mode      TEXT    NOT NULL DEFAULT 'workspace-write',
    memory_scope      TEXT,
    context_mode      TEXT    NOT NULL DEFAULT 'fresh',
    status            TEXT    NOT NULL DEFAULT 'active',  -- active / disabled
    created_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at        INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_employee_skill (      -- 员工 ↔ skill 市场已安装 skill（多对多）
    employee_id  TEXT NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,
    skill_id     TEXT NOT NULL,                       -- 引用 skill 市场 registry；加载期引用硬拒
    PRIMARY KEY (employee_id, skill_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_employee_capability ( -- 员工 ↔ 工具白名单（多对多）
    employee_id  TEXT NOT NULL REFERENCES dasep_employee(id) ON DELETE CASCADE,
    tool_name    TEXT NOT NULL,
    PRIMARY KEY (employee_id, tool_name)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_team (
    id               TEXT NOT NULL,
    name             TEXT NOT NULL,
    lead_employee_id TEXT REFERENCES dasep_employee(id) ON DELETE SET NULL,
    routing_policy   TEXT NOT NULL DEFAULT '{}',      -- JSON
    meeting_policy   TEXT NOT NULL DEFAULT '{}',      -- JSON
    quota            TEXT NOT NULL DEFAULT '{}',      -- JSON
    sandbox_mode     TEXT,                            -- 团队默认档（只收窄）
    credential_scope TEXT,
    created_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at       INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_team_member (        -- 统一成员表：员工 或 真人（多态）
    team_id     TEXT NOT NULL REFERENCES dasep_team(id) ON DELETE CASCADE,
    member_type TEXT NOT NULL CHECK (member_type IN ('employee','human')),
    employee_id TEXT REFERENCES dasep_employee(id) ON DELETE CASCADE,
    user_id     TEXT,                                 -- 真人 → dasep 通讯录 userId
    team_role   TEXT,                                 -- 团队内角色名（线下推广/市场负责人…）
    CHECK ((member_type = 'employee' AND employee_id IS NOT NULL AND user_id IS NULL)
        OR (member_type = 'human'    AND user_id     IS NOT NULL AND employee_id IS NULL)),
    UNIQUE (team_id, member_type, employee_id, user_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_emp_skill   ON dasep_employee_skill (skill_id);
CREATE INDEX IF NOT EXISTS idx_dasep_team_member ON dasep_team_member (team_id, member_type);
```

**多表关联（客户诉求：后期可扩展）**：员工带 skill/能力/团队关系全部 JOIN 可得——
`dasep_employee` ⋈ `dasep_employee_skill` ⋈ `dasep_employee_capability` ⋈ `dasep_team_member` ⋈ `dasep_team`；
运行态（S11 mailbox、S13 任务板、S22 审计）后续表直接挂 `employee_id` / `team_id` 外键，同库不另开。

**写入路径**：UI/RPC → DAO（`EmployeeStore` / `TeamStore`，仿 `MetaStore`，只经 `IAppDb`）→ SQLite；
向导提交一个**事务**写员工 + skill + capability（或建团队 + 成员）。加载侧：Store 查询 + 进程内缓存（写后失效），
能力硬拒/交集仍由纯函数判定（`intersectCapabilities` × 权限策略在册），与存储无关。
```

---

## 5. 关键流程

### 5.1 创建员工 / 团队
1. 用户在「团队构建器」UI 填角色/能力/真人成员（前端只收集，不判定权限）。
2. 提交 → host RPC `digital-employee/upsert` → **事务写入 SQLite**（`dasep_employee` + skill/capability 关联表）。
3. Orchestrator 的 `TeamRegistry` 从 `EmployeeStore`/`TeamStore` 读库（进程内缓存，写后失效）。
4. **服务端二次校验**：能力白名单必须与 `permission-matrix` 在册工具名求交集（`hiddenToolNames` 逻辑），
   越权能力直接回落硬拒（绝不放开）；真人成员须在 dasep 通讯录/账号体系内解析为 `userId`。

### 5.2 派发任务（host 统一调度）
```
用户（真人）下达任务
  → TaskRouter 解析目标
  → 是否需要开会? (按 routingPolicy / 任务复杂度)
      是 → MeetingRoom 开会对齐 (见 5.3)
      否 → 直接按 capability-match 派发给最匹配员工
  → 任务实例落 dasep-workflow（workflow_run，含人工节点/断点续跑/重试/幂等）
  → 员工经各自 DSH agent scope 执行（assemble 注入角色, restrict 注入能力）
  → 员工可用 tool-subagent / mailbox 委派子任务给其他员工（能力组合）
  → lead 汇总各员工产出 → 交付（产出可经审批再落地）
```

### 5.3 团队聊天室 / 讨论 / 开会（MeetingRoom，含真人）
多轮循环，每轮：
1. 协调者（lead 员工）基于当前 `meeting transcript` 产出「主持发言 / 议题 / 待决议项」。
2. 按 `meetingPolicy` 顺序，每位成员员工被调用一次：把 **会议记录 + 自己的角色提示** 注入其 DSH session
   （`system-prompt/assemble` 注入角色；transcript 作为首条上下文），取回该成员发言。
3. 真人成员入口：聊天室输入（转 steer 消息进 transcript）/ 投票（`allowVote`）/ 审批（员工动作拦截）。
4. 发言追加进 `meeting transcript`（落 DSH session 事件流 / dasep-team mailbox，复用投影渲染）。
5. 判定共识（`majority` / `supervisor-final` / 达到 `maxRounds`）→ 结束并产出会议纪要 + 行动项。

> 会议室的"发言/工具卡/过程组/整轮折叠"全部复用 `model-output-presentation-gap.zh.md` 的投影体系，
> 因为每个成员发言本质是一次 DSH turn，天然适配现有节点树渲染；真人消息经 RPC 进同一 transcript 流。

### 5.4 委派（能力组合的关键）
员工在执行的 agent scope 内调用 `tool-subagent`，目标指向另一名员工（由 Orchestrator 解析为对应 agent scope）。
**兄弟员工之间不能直接用 subagent `send_message`（只允许父子相邻 agent），要经 dasep-team mailbox 转发**
（发送方 → mailbox → 目标 inbox → steer 投递），形成「A 员工派 B 员工做子任务」的能力拼图。

### 5.5 真人叫停 / 接管
真人（团队 owner）→ host RPC `team/interrupt`（仿 agent-team `interrupt`，仅 Lead 语义：只停当前 turn、
不清 inbox、任务归属不变）或经任务中心「停止」+ 审批单据冻结。**不自动杀任务**（沿用 concurrency-and-tasks 三段式看门狗哲学）。

### 5.6 员工列表 / 团队管理 / 单聊派单（产品 UI 与 RPC）

用户入口是「员工列表」工作台（`dasep-employee` workspace），一个页面覆盖员工全生命周期管理：

```
┌─ 员工列表工作台 ──────────────────────────────────────────────────────────────┐
│ 左栏：团队树                     │ 主区：员工卡片网格                          │
│  ├─ 全部员工                     │  ┌──────────┐ ┌──────────┐ ┌──────────┐   │
│  ├─ 市场团队 ▼                   │  │ 角色图标  │ │ 角色图标  │ │ 角色图标  │   │
│  │   ├─ 线下推广专员 ●执行中      │  │ 线下推广  │ │ 互联网推广│ │ 新媒体   │   │
│  │   └─ 互联网推广专员 ○空闲      │  │ 3 任务    │ │ 0 任务    │ │ 待审批   │   │
│  ├─ 技术团队                     │  │ [单聊][派单]│ │ [单聊][派单]│ │ [单聊][派单]│ │
│  └─ 停用员工                     │  └──────────┘ └──────────┘ └──────────┘   │
│  [+ 新建员工]                    │  （筛选：状态/团队/Skill/能力）            │
└───────────────────────────────────────────────────────────────────────────────┘
```

- **新建向导 5 步**（对齐 §4 schema）：① 基本信息（名称/角色描述/persona，可让 agent 生成文案）
  ② **Skill 配置**（勾选 skill 市场已安装的 skill，加载期做**引用硬拒**——skill 未安装不允许保存）
  ③ 能力白名单（按工具分组勾选，保存后服务端二次校验 ∩ permission-matrix 在册）
  ④ 运行参数（模型 / credentialScope / sandboxMode / memoryScope / contextMode）
  ⑤ 试聊（立即临时 spawn 会话验证 persona + skill 效果，走 F2 装配）
- **单聊**：打开员工 = 打开该员工专属 DSH session（复用普通会话 UI，渲染链不变）；
  会话输入框旁快捷操作：**派单**（任务描述 → TaskRouter）、加入会议、查看生效 skill 列表。
- **团队管理**：成员列表（员工 + 真人，角色 Lead/成员）；**拉人进组** = 从员工列表勾选 → `team/addMember`，
  真人从通讯录解析 `userId`；团队策略编辑（routingPolicy / meetingPolicy / quota / 权限档）。

**RPC 清单（`rpc.channel: dasep-employee`）**

| RPC | 说明 | 阶段 |
|---|---|---|
| `employee/list` · `employee/upsert` · `employee/delete` | 员工 CRUD（upsert 服务端二次校验，引用硬拒） | F1(S4) 列表 / S23 构建器 |
| `employee/test` | 试聊（临时 spawn 会话） | F2 / S8 |
| `skill/listInstalled` | 读 skill 市场已安装清单（供勾选） | F1 |
| `team/list` · `team/upsert` · `team/addMember` · `team/removeMember` | 团队 CRUD + 拉人进组 | F3 / S9–S10 |
| `chat/open` · `chat/send` | 单聊会话（员工 inbox） | F2 / S6 |
| `task/dispatch` · `task/list` | 单员工派单（TaskRouter → dasep-workflow） | F6 / S15 |

> **边界**：页面只收集意图与表单，**判定全在服务端**（引用硬拒 / 能力交集 / RBAC 权限）——模块不变量，
> 前端不做任何越权判断。

---

## 6. 权限模型：数字员工如何融入 RBAC（不新增层级）

### 6.1 原则
数字员工**不是新的授权主体**，是真人用户的**执行代理**。判定主体始终是发起它的真人用户：

```
员工可见工具集 = hiddenToolNames(
                    发起人（真人）权限矩阵,      // 既有五源合流结果，不新增第六源
                    员工 capabilityAllowlist,    // 声明式裁剪
                    团队级默认档                  // sandboxMode/credentialScope
                 )
                ∩ (权限档 × 任务复杂度档 × 技能轴)   // 三轴交集，防"配置了但看不见"
                ∩ dasep-rbac 白名单（资产 → 角色 → 员工开关 三层前置校验）
```

- `canUse(kind, name)` 的 caller 仍是真人用户；员工白名单只负责**收窄**，绝不放宽。
- 团队标签（`teamId = 角色组`）可给团队**批量授权**（如「市场团队可用投放连接器」），
  求解顺序沿用「商户 → 部门 → 团队 → 个人，deny 优先」。
- 员工动作审计：`employeeId` + 发起人 `userId` 双记（离职追溯/责任界定，对齐现有双通道审计）。

### 6.2 与既有资产的关系
| 判定层 | 负责方 | 数字员工的角色 |
|---|---|---|
| 系统权限三档/沙箱 | `permission-matrix.json` | 员工继承发起人档，可被团队默认覆盖（只收窄） |
| 资产/角色/员工开关 | `dasep-rbac`（三层前置校验） | 员工执行前再过一遍（`dasep-session` 已实现） |
| 配额 | `dasep-entitlement` | 团队级配额（§4 `quota`）前置 |
| 审批 | `dasep-approval` | 员工写操作/高危动作进审批流，真人批 |
| 审计 | 双通道（操作 + 数据访问） | 加 `employeeId` 维度 |

---

## 7. 分阶段落地（模块化四层落点）

| 阶段 | 范围 | 落点（复用 / 新增） | 验收 |
|---|---|---|---|
| **P0 配置与加载** | 员工/团队 **SQLite 模型**（`dasep_` 表 + 多对多关联 + 幂等建表，无预置数据）+ 共享纯函数 + DAO + 模块骨架 | 新增 `dasep-storage/src/db/digital-employee-schema.ts`、`dasep-common/src/digital-employee/`、`dasep-modules/dasep-employee/`（manifest + backend 只读 RPC + 只读列表页） | 首启空表；坏数据降级；团队引用不存在员工被拒；emp.employees 页可见列表 |
| **P1 单员工执行面** | 员工 = DSH **可继续子代理**：`assemble` 注入角色 + `restrict` 注入能力白名单（`intersectCapabilities` ∩ 可见集）+ 冷恢复验证 | 新增 `dasep-desktop/host/dasep-employee-assembly.ts`（S6–S7 已落地）+ `dasep-common/src/digital-employee/capabilities.ts`；`dasep-employee` backend 装配会话 + chat/send | 配出的员工只能看见被授权工具（S7 验收已过，纯函数+service 31/31）；重启后员工可恢复（S8 冷恢复验证） |
| **P2 团队运行时** | **能力插件 `dasep-team`**：roster（Lead/teammate/human + 名字永久不复用，S9 已落地契约）+ 持久 mailbox（queued→delivered 恢复）+ 任务板（DAG + CAS），照抄 agent-team 语义 | `dasep-plugins/execution-collaboration/dasep-team/`（S9 骨架 + roster 契约：投影纯函数在 `dasep-common/src/digital-employee/roster.ts`，IO 经 `employee/roster` RPC；mailbox/task board 随 P2）；`dasep-employee` requires 加 `dasep-team`（P2 起） | 消息不丢不重；任务板 CAS 防覆盖；roster 投影可见（S9 已过） |
| **P3 编排复用** | TaskRouter 接到 **`dasep-workflow`**：任务 = workflow 定义（人工节点/分支/循环），断点续跑 + 重试 + 幂等；长任务落 `ctx.jobs` + 任务中心 | 复用 `dasep-workflow` + concurrency-and-tasks T 系列；`dasep-employee` backend 编排 | 「市场团队」示例端到端跑通并可从断点续跑 |
| **P4 会议 + 真人参与** | MeetingRoom 多轮讨论/表决 + 聊天室（真人消息/投票）+ 审批联动 + 叫停 | 新增 `dasep-component/src/components/team-chat/`；复用投影 + `dasep-approval` | 真人与员工同框开会，产出纪要；员工写操作被真人审批拦截 |
| **P5 产品化** | 团队构建器 UI（可视化配置 → upsert RPC）+ 团队配额/计费 + 审计报表（employeeId 维度） | `dasep-employee` frontend + `dasep-entitlement` | 客户自助创建并管理团队 |
| **P6（可选）适配器** | `OrchestrationAdapter` 抽象，Hermes 仅提供算法（客户强需求时） | `dasep-employee` backend 接口隔离 | 可插拔，不接管执行 |

> 建议先用「市场团队（线下推广 + 互联网推广）+ 市场负责人（真人）」做端到端示例贯穿 P1–P4，
> 尽早验证会议、委派与真人闭环。

### 7.1 开发步骤清单（S1–S25，按顺序执行）

| 步骤 | 动作 | 落点文件 | 验证 |
|---|---|---|---|
| **S1** | 库表 schema（DDL + 索引，`dasep_` 前缀，仿 meta-schema 幂等建表） | `dasep-storage/src/db/digital-employee-schema.ts` | 首启建表通过，**不插入任何员工/团队**（空表） |
| **S2** | 共享层：类型 + 纯函数 + DAO | `dasep-common/src/digital-employee/{types,capabilities,index}.ts`、`dasep-storage/src/db/employee-store.ts`（`EmployeeStore`/`TeamStore` 仿 `MetaStore`） | 引用硬拒 / 交集单测；DAO 读写经 `IAppDb` |
| **S3** | 建表接入（启动链 ensure，仿 meta-schema）+ **dev diff-insert** | 启动链 + `scripts/seed-digital-employees.mjs`（预设**内联**在脚本，仓库不存员工数据 JSON；员工不带 id（主键 UUID 系统生成），**diff 判据=name**，团队 lead/member 用 name 引用解析成 UUID；语义=存在跳过、缺失追加） | 首启空表；测试员工差异插入（缺失追加、存在跳过），**不覆盖客户数据** |
| **S4** | 模块骨架：manifest + backend 只读 RPC + 只读列表页 | `dasep-modules/dasep-employee/{plugin.manifest.yml,backend/index.ts,backend/src/employee-rpc.ts,frontend/*}` | `emp.employees` 页列出员工/团队 |
| **S5** | 共享层测试 + 端到端手工验证 | `tests/digital-employees.test.ts`、`dasep-desktop/tests/digital-employee-store.test.ts` | `node --test tests/digital-employees.test.ts`（纯函数）与 `node --test dasep-desktop/tests/digital-employee-store.test.ts`（DAO 临时库）全绿；`node scripts/seed-digital-employees.mjs --db <临时库>` 两轮验证差异插入（缺失追加、存在跳过） |
| **S6** | 员工会话装配：按配置 spawn 可继续子代理 | `dasep-employee/backend`（requires 加 `dasep-session`）+ `dasep_employee_session` 表 + `createEmployeeSessionStore`（employee-store.ts）+ `backend/src/employee-session-service.ts`（窄化 `ctx.sessions`） | `node --test dasep-desktop/tests/employee-session-service.test.ts`（幂等复用/换会话/DSH 未装配降级）与 `node --test dasep-desktop/tests/digital-employee-store.test.ts`（映射 DAO）全绿；`chat/open` 返回 DSH sessionId（existing 区分复用/新建）；`chat/send` 预留、随 S7 注入装配挂载 |
| **S7** | 角色/能力注入 + chat/send：persona → assemble；白名单 → restrict；单聊发消息 | `dasep-desktop/host/dasep-employee-assembly.ts`（S6 模块 ctx 是普通对象收不到 DSH 事件，注入上移到 host 插件）+ `dasep-common/src/digital-employee/capabilities.ts`（`employeeDenyTools`/`buildEmployeePersonaSection`）+ `dasep-module-backend.ts` 透传 `ctx.sessions`（修 S6 真实可用）+ `employee-session-service.ts#sendChat`（幂等 open + `session/prompt` steer） | `node --test tests/digital-employees.test.ts`（deny/persona 纯函数）与 `node --test dasep-desktop/tests/employee-session-service.test.ts`（sendChat 幂等/停用/未装配/拒受理）全绿；`chat/send` 已挂载（persona/白名单在装配链生效）；host typecheck 仅剩存量 `dasep-connector-market.ts(474)` 错误（非本功能引入） |
| **S8** | 冷恢复验证 | `dasep-employee/frontend`（卡片「单聊」→ chatOpen 幂等复用/新建 + chatSend 投喂 + 失效「重建会话」= close→open 换新会话）+ `dasep-desktop/tests/employee-session-service.test.ts`（同库重启复用、失效透传不自动重发） | 重启后员工可继续对话（映射持久化 + 复用即继续）；会话失效由前端显式重建，不自动重发防消息重复；流式回复视图随 S16 |
| **S9** | 团队 CRUD + roster 投影 + 名字永久不复用（S10 的团队管理 RPC/前端并至此） | `dasep-storage/src/db/digital-employee-schema.ts`（`dasep_roster_name` 占用表 + 老库补建）+ `dasep-storage/src/db/employee-store.ts`（upsert 校验 / remove 登记，`assertNameClaimable`/`claimRosterName`）+ `dasep-common/src/digital-employee/roster.ts`（`projectRoster` 纯函数）+ `dasep-employee/backend`（RPC `roster`/`setStatus`/`teamUpsert`/`teamRemove`/`teamAddMember`/`teamRemoveMember`）+ `dasep-plugins/execution-collaboration/dasep-team/`（能力插件骨架，roster 契约已落地，mailbox/task board 随 P2）+ `dasep-employee/frontend`（新建团队对话框、团队详情面板拉人/移出、员工启停） | `node --test tests/digital-employees.test.ts dasep-desktop/tests/digital-employee-store.test.ts dasep-desktop/tests/employee-session-service.test.ts`（38/38 全绿：共享层 13 + DAO 12 + service 13）；`pnpm --dir dasep-modules/dasep-employee/frontend build` 成功；删除过的员工/团队名重建被拒（含同 id），未删除同名自身更新允许；`employee/roster` 返回 Lead/teammate/human + 名字占用投影 |
| **S10** | 团队管理 RPC + 前端团队页 | （S9 已并入：RPC `teamUpsert`/`teamRemove`/`teamAddMember`/`teamRemoveMember` + 前端团队详情/新建对话框已落地） | 建/改/删团队即时反映（S9 已验证） |
| **S11** | 持久 mailbox：queued→delivered 落盘 + 崩溃恢复 + 去重（不丢不重） | `dasep-storage/src/db/digital-employee-schema.ts`（`dasep_mailbox` 表 + 老库补建）+ `dasep-storage/src/db/mailbox-store.ts`（`createMailboxStore`：enqueue 校验/落盘、markDelivered 幂等、pendingAfterRestart 恢复候选、countPending 上限）+ `dasep-common/src/digital-employee/mailbox.ts`（`selectUndelivered`/`nextPending`/`validateEnqueue` 纯函数，上限照抄 maxPending=64/maxBytes=65536）；运行时接入随 S12 | `node --test tests/digital-employees.test.ts dasep-desktop/tests/digital-employee-store.test.ts dasep-desktop/tests/employee-session-service.test.ts`（44/44 全绿：共享层 16 + DAO 15 + service 13）；重启恢复=queued 重投、delivered 排除（同库重开用例）；markDelivered 重复调用返回 false（不重投）；seed 真实库补建 mailbox 表 + diff-insert 幂等通过 |
| **S12** | 员工间消息：兄弟经 mailbox 转发路由（员工 → 员工） | `dasep-modules/dasep-employee/backend/src/employee-mailbox-service.ts`（send=校验（存在且 active、from≠to）→ enqueue 落盘 → 复用会话服务 sendChat 投递进收件会话 → markDelivered；失败留 queued）+ `employee-rpc.ts`（`mailboxSend`/`mailboxRecover`）+ `backend/src/index.ts`（装配 mailbox store 单例 + 启动时 recoverPending）+ `frontend`（卡片「发消息」对话框：以谁的名义 → 发给谁 → 内容） | `node --test dasep-desktop/tests/employee-session-service.test.ts`（47/47 全绿含 S12 3 例：投递成功进 B 会话带 `[同事消息·A员工]` 前缀；from=to/停用/不存在拒绝且不入队；DSH 不可达留 queued → 重启同库 recoverPending 重投成功、再次恢复跳过不重投）；前端 build 成功 |
| **S12b** | **主键/外键 UUID 化**：dasep_employee / dasep_team 主键 = UUID（DAO upsert 不传 id → randomUUID 系统生成，slug 显式传入被拒）；外键全经 UUID 关联（skill/capability/session/member/lead 引用、mailbox sender/收件方均 UUID 校验）；`dasep_roster_name` 复合键 (kind,name) 保留（名字唯一占用语义，UUID 无法表达）、mailbox.id 保持 `mailbox-<uuid>`；seed 改 name diff（员工不带 id、团队 lead/member 用 name 引用解析成 UUID）；name 为业务唯一键 | 测试全绿（48/48，含新增「无 id → 自动 UUID + slug 被拒」用例）；seed UUID 版 e2e 通过（员工/团队 UUID、幂等重跑 skipped）；**真实库已清理重灌**（清空 8 张 dasep_* 表 slug 行 → UUID 版 seed 重灌，主键/外键全 UUID 无残留） |
| **S13** | 共享任务板：DAG + blockedBy + CAS + owner claim/释放 | `dasep-storage/src/db/digital-employee-schema.ts`（`dasep_task` 表：UUID 主键、team_id/owner_id 外键 UUID、blocked_by/write_scopes JSON、revision CAS 版本、status CHECK pending/in_progress/completed、索引 team+status/owner）+ `dasep-storage/src/db/task-board-store.ts`（`createTaskBoardStore`：create 校验 team/owner active/blockedBy 同团队/上限 256 → revision=1；update/claim/release/complete 全 CAS——`UPDATE ... WHERE revision=?` + `changes()` 判定，revision 不符抛 `TEAM_TASK_STALE_REVISION`（含 expected/actual）、revision 匹配但状态不满足抛状态机错误；claim=pending→in_progress 带 owner、release=in_progress→pending 清 owner、complete 保留 owner 作完成记录；owner 不自动释放）+ `dasep-common/src/digital-employee/types.ts`（`TeamTask`/`TeamTaskStatus`/`ITaskBoardStore`/`TEAM_TASK_STALE_REVISION`） | `node --test dasep-desktop/tests/task-board-store.test.ts`（**8/8 全绿**：创建 UUID+revision=1；title 空/团队不存在/停用 owner 拒；blockedBy 跨团队/不存在拒；陈旧 revision 更新被拒且报 expected/actual；claim 带 owner、已被持有/重复 claim 拒、release 清 owner；complete 保留 owner、completed 不可再 claim/release；上限 256 + remove 释放额度）；**全量 56/56 全绿**；真实库 ensure 补建 dasep_task 表成功（seed「已建表」） |
| **S14** | 任务板投影 + 前端任务卡片 | `dasep-employee` backend（`employee-rpc.ts` 挂 `taskCreate/taskList/taskUpdate/taskClaim/taskRelease/taskComplete/taskRemove` + `index.ts` 装配 `taskBoardStore` 单例 + `getTaskBoardStore`）+ frontend（`employee.rpc.ts` 方法对齐 + `TeamTaskWire`；`Employees.tsx` 团队详情面板内嵌任务板：任务卡片（title + 状态徽标 待认领/进行中/已完成 + owner 名 + 依赖数 + revision）、pending→认领（行内选员工）、in_progress→完成/释放、删除、新建任务（title + owner 可选）） | 前端 build 成功；任务状态/owner 可见；CAS 陈旧 revision 错误直接呈现提示刷新 |
| **S15** | TaskRouter：目标解析 → 子任务 DAG → 派发 | `dasep-common` `task-router.ts`（`planGoalTasks` 纯函数：编号/换行/分号/顿号拆分、去空去重、单段单任务）+ backend（`taskPlan` RPC：解析 → 串行 blockedBy 连成 DAG 创建 + 可选 assignTo；`taskDispatch` RPC：mailbox `kind='task'` 派发进收件员工会话，from 默认团队 Lead）+ frontend（任务板「规划任务」入口 + 任务卡片「派发」控件） | 目标被正确分解为子任务 DAG 并派发；mailbox 落盘不丢（DSH 未装配留 queued 恢复重投）；测试新增 planGoalTasks×4 + dispatchTask×2 |
| **S16** | 任务执行检查点：断点续跑 / 重试归因 / 失败计数 | `dasep_task` 加 `checkpoint`（JSON 执行检查点）+ `retry_count` + `last_error`（ensure 历史库幂等补列）；DAO `progress`（CAS 保护：revision 递增、completed 任务拒绝记录、空补丁幂等）；RPC `taskProgress`；frontend（进行中任务行内「记录进度」+ 任务卡片展示 进度/失败归因/重试次数） | 中断后从检查点续跑（任务单即断点载体，不 replay 会话）；失败归因区分瞬态/业务失败；复用 concurrency-and-tasks T 系列机制（CAS 幂等、三桶状态、不自动杀） |
| **S17** | 「市场团队」示例端到端 | `scripts/e2e-market-team.mjs`（内联 MARKET_TEAM 幂等 seed + 全链路演示：目标解析→串行 DAG→Lead 分配+mailbox 派发→员工执行回写（checkpoint/failed 归因/重试）→complete→汇总交付） | 一条命令跑通 任务→员工执行→汇总交付（3/3 完成率 + verdict 断言）；真实库与临时库均可跑 |
| **S18** | 团队聊天室组件 | `dasep_chat_message` 表 + `chat-store` DAO + backend `teamChatList/teamChatSend` + `dasep-component/src/components/team-chat/`（TeamChat 组件 + useTeamChat hook + scss）+ 前端团队详情面板内嵌聊天室 | 团队群聊消息落 SQLite（S11 定案，不双写 DSH；单聊仍走 DSH）；游标分页（首屏最近 N 条 asc / before 取更早）；员工与真人（user:\<uuid\>）可发言；组件可复用（transport/sender 注入）；员工侧拉取参与归 S19+（防 N×R LLM 成本） |
| **S18b** | 员工模型选择 | `dasep_employee.model`（空串=未设置）+ store `setModel`（`<provider>:<modelId>` 格式校验）+ RPC `employee/setModel` + 员工卡片模型下拉（直读 DSH `session/modelCatalog`）+ 会话装配 `session/selectModel`（新建员工会话后应用员工模型，失败 warn 降级） | 每个员工可选模型，不选 = 「模型与智能 · 个人自定义模型」默认（模型创建逻辑仍在设置页，员工侧只引用）；⚠️ DSH selectModel 会顺带持久化新全局默认（DSH 产品行为，聊天窗选模型同理），多员工场景互相覆盖默认属已知边界，后续可评估装配链覆写替代 |
| **S19** | MeetingRoom：多轮 transcript 注入各成员 session → 共识判定 | `dasep-employee` backend | 按 meetingPolicy 出纪要 + 行动项 |
| **S19✅** | 会议室（MeetingRoom）已落地 | `dasep_meeting` + `dasep_meeting_transcript`（UUID 主键/外键级联）+ `meeting-store` DAO + `meeting-summary` 纯函数（`actionItemOf`/`extractActionItems`/`tallyVotes`/`detectConsensus`/`buildMeetingSummary`）+ RPC `meetingCreate/Get/Respond/Round/Close` + mailbox `notifyMeeting`（kind='notice'，轮次推进时向团队 active 员工成员投喂会议提醒） | 发言者校验（员工 active 且成员 / 真人 user:\<uuid\> 且成员）；seq 单调；轮次上限（maxRounds）到达先 close；收会后封口；纪要缺省用确定性生成（结论行/表决统计/行动项提取），可显式传自定义纪要；真实 LLM 纪要归 S23 后（主持人会话生成，本组纯函数作校验/降级路径）；会议室 UI 归 S20 |
| **S20** | 会议室 UI（复用投影/过程组渲染） | `dasep-employee` frontend + `dasep-component` | 多轮讨论可视化 |
| **S20✅** | 会议室 UI 已落地 | `dasep-component/src/components/meeting-room/`（MeetingRoom 组件 + useMeetingRoom hook + scss，transport 注入复用 TeamChat 模式）+ `meetingListByTeam` RPC（团队会议按 createdAt 降序）+ 前端团队详情面板内嵌会议室（会议选择器 + 创建会议 + transcript 按轮次分组 + 真人发言 + 推进轮次邀请员工 + 收会出纪要/行动项） | 多轮讨论可视化（轮次徽标/员工标签/纪要行动项清单）；真人发言者当前占位 user:local（真实 userId 归 S21）；员工发言由执行方回写（UI 只读呈现）；会议选择器支持切换历史会议与发起新会议 |
| **S21** | 真人参与四入口：下达/审批拦截/投票/叫停 | `dasep-employee` backend（requires 加 `dasep-approval`） | 写操作进审批；interrupt 只停当前 turn |
| **S21✅** | 真人参与四入口已落地 | ① 下达/发言：真人聊天室消息 → mailbox `notifyTeamChat` 投喂团队成员员工（≤400 字防刷屏，from=Lead，失败不阻断落库）② 审批拦截：RPC `approvalPending/approvalRespond` 对接 `dasep-approval` 进程内授权问答（员工会话写操作被 skill-guard 拦下的挂起授权，真人批/拒结果回员工执行）③ 投票：`meetingStore.vote`（allowVote=true 才可投，落「表决: 同意/反对/弃权」transcript 行，收会后封口）+ 会议室 UI 投票按钮 ④ 叫停：`dasep_employee_session.interrupted_at`（ensure 幂等补列）+ `employee/interrupt`/`resume`/`interruptState` RPC + 员工卡片「叫停/恢复」按钮 | interrupt 只停当前轮（不删 inbox；真实 DSH turn 中断归 S23 后由执行方读标记暂停）；真人身份仍占位 user:local；审批面为薄封装（进程内 approval-store，前端授权条同源） |
| **S22** | 审计双记 + 合规测试 | `dasep-employee` backend | `employeeId` + `userId` 全链路留痕 |
| **S22✅** | 审计双记已落地 | `dasep_audit` 表（UUID 主键；actor_kind=employee/human；employee_id + user_id 双记；team_id/action/target/detail_json 元信息列；created_at 显式毫秒；employee/user/team 三索引）+ `audit-store` DAO（record 写失败不阻断业务 + list 过滤/严格更早游标/limit 1–200）+ 全链路埋点（chat/send、mailbox/send、task/create|update|claim|release|complete|progress|remove|plan|dispatch、teamChat/send、meeting/create|respond|round|close|vote、interrupt、resume、approval/respond——员工动作记 employeeId+userId 双记，真人动作记 userId 且 employeeId 空）+ RPC `employee/auditList` + 前端 rpc 方法 `auditList`（wire 对齐） | 只记元信息不落正文/敏感值（对齐 office-audit）；**不设 FK 级联**——员工/团队删除后审计行保留（离职追溯）；userId 默认占位 user:local（RPC args 可显式透传，真实 userId 由壳装配注入）；管理操作（upsert/setStatus/teamUpsert 等）不埋（配置管理非员工执行动作）；员工模型选择不埋 |
| **S23** | 团队构建器 UI（可视化 → upsert RPC → 服务端二次校验） | `dasep-employee` frontend | 客户自助建团队，越权能力被拦 |
| **S23✅** | 团队构建器已落地 | backend RPC `employee/upsert`（服务端二次校验：name 必填 / model `<provider>:<modelId>` 格式 / skill 引用硬拒 / 名字永久不复用——DAO 承担）+ `employee/remove`（级联删关联表 + 成员行；lead SET NULL）+ 前端「+ 新建员工」**5 步向导**（① 基本信息：名称/角色/persona ② Skill 配置：勾选已安装 skill ③ 能力白名单：常用 chips + 自定义输入，前端只收集判定在服务端 ④ 运行参数：模型下拉/credentialScope/sandboxMode/memoryScope/contextMode ⑤ 确认：汇总 + 保存 / 保存并试聊）+ 员工卡片「编辑」（向导预填）「删除」（confirm 后级联清理）+ 空态「+ 新建员工」入口 | 向导简化为单对话框内步骤切换（非分页跳转，语义对齐文档 §3 五步）；能力目录无现成分组 RPC——常用 chips（write/edit/read/webFetch/tool-subagent）+ 自定义文本，装配 restrict 二次交集生效；前端不做任何越权判定 |
| **S24** | 团队配额/计费 + 审计报表 | 复用 `dasep-entitlement` | 超配额被拦；报表按员工可查 |
| **S24✅** | 团队配额 + 审计报表已落地 | 配额：共享层 `quota.ts`（`TeamQuota`/`quotaViolations` 纯函数：maxEmployees/maxMembers/maxTasks/maxMeetings，缺省不限制、脏配置回落）+ DAO 校验点（team upsert 全量替换成员超限拒、addMember 超限拒、task create 未完成任务超限拒（completed 释放额度）、meeting create 历史会议超限拒）+ backend `teamUpsert` 收 quota（服务端二次校验：只收 4 个整数上限字段，脏字段丢弃）+ 前端团队对话框「配额 JSON」输入；审计报表：前端「审计报表」按钮 → 对话框（员工维度下拉 + 动作过滤 + audit/list 降序列表 + 「加载更早」before 游标 + employeeId/真人 userId 双记展示） | 全局订阅配额（token/并发/资产类目）由 `dasep-entitlement` 承担——该插件目前仅骨架（apply 空实现、无运行时 API），本层只做团队产品级配额，接点留给 control-plane 拉订阅后对接（文档 S24 行「复用 dasep-entitlement」实际落地为团队级 quota，全局门未接）；报表为前端视图，无独立导出 |
| **S25** | IM 接入：微信/QQ 通道 → 数字员工桥接（dasep-im 已开发完成的微信 iLink + QQ 官方 v2 接入数字员工/团队） | `dasep-core/src/im-bridge` + `dasep-employee` + `dasep-im` | 外部扫码连接后私聊路由员工、群聊路由团队聊天室、员工回复回发外部 |
| **S25✅** | IM 桥接已落地 | ① 契约/表：`dasep-common/src/im/index.ts` 桥接 DTO（`ImBridgeInboundMessage`/`ImOutboundRequest`/`ImBindingWire`/`ImUserWire`/`ImBridgeEmployeeApi`/`ImBridgeTransportApi`）+ `digital-employee-schema.ts` 四张映射表（`dasep_im_user` 外部真人身份自动注册、`dasep_im_binding` 会话键↔员工/团队、`dasep_im_reply_route` 会话回发路由、`dasep_im_outbox` 回发出站队列；UUID 主键、历史库幂等补建）+ `im-bridge-store.ts` DAO（ensureUser/getUser/upsertBinding/getBinding/listBindings/removeBinding/setReplyRoute/getReplyRoute/clearReplyRoute/enqueueOutbox/takePendingOutbox/markOutboxSent）② 路由/装配：`dasep-core/src/im-bridge/`（`router.ts` 纯函数：回环保护 drop / 员工 dm / 团队 group / 无绑定 guidance；`bridge.ts` createImBridge 装配器）③ 模块增强：`dasep-im` backend 暴露 `imTransportApi()`（send + selfAccountIds）挂 `ctx.dasepImApi`、连接建立时带 send 闭包（微信仅 dm / QQ dm+group）；`dasep-employee` backend 挂 `ctx.dasepEmployeeApi`（chatSend/teamChatSend）+ `ctx.dasepImBridgeStore` + 2s 轮询 outbox 回发消费者 + RPC `imBindings/imBind/imUnbind`（目标存在性校验 + 审计 im/bind、im/unbind）④ 桥接装配：**im 模块 apply 检测 employee 两件套齐备后 createImBridge + setInboundHandler**（清单顺序无关，短轮询兜底）；**`dasep.modules.yml` 已启用 `dasep.employee`**（S1–S24 遗留缺口：员工 RPC 运行时从未挂载）⑤ host 回复捕获器（`dasep-employee-assembly.ts`）：挂 `agent/assistant-stream`（global）按 (sessionId, turn) 聚合 text-delta → 查 reply_route → 写 outbox ⑥ 前端：员工卡片「绑定」弹窗 + 团队详情「IM 绑定」面板（`ImBindingPanel.tsx`：绑定列表/新建/解绑） | 测试 15/15 新增（router 回环/路由/引导 ×7 + im-bridge-store 身份/绑定/路由/outbox ×8）+ **全量 106/106**；编译链 common→storage→core→im→employee 全绿；员工/团队前端 build 通过；**缺口**：微信群事件（iLink 仅私聊）降级为引导；绑定 externalKey 需用户提供（QQ 群 channel_id 可手填；微信对端 openid 需从微信端获取）；outbox 回发为 2s 轮询（≤2s 延迟）；回复捕获按 turn 聚合 debounce 500ms（长回复不碎）；DSH turn 中断回发不适用（agent/disposed 未处理，已知边界）；真实 userId 装配仍 user:local 占位 |
| **S26✅** | 聊天室任务协作 + 单聊 Lead 拉员工进聊天室 | ① S26a 聊天室分派器：`employee/teamChatSend` 真人消息 ≤400 字才触发 → `parseMentions`（`dasep-common/src/digital-employee/chat-router.ts`：`(?<!@)@([\p{L}\p{N}_-]+)` + 最长前缀匹配防吞字）有 @ → 每个被@员工落板（taskBoardStore.create+claim+dispatchTask）+ 审计 `task/assign-chat`；无 @ 且有 Lead → `notifyTaskIntent` 投喂 Lead；员工发言不触发（防循环）② S26b Lead 分析回合：`dasep_lead_intent` 表（UUID 主键 + status 索引）+ `lead-intent-store.ts`（createAwaiting/markReplied/takePending/markDone/getAwaitingBySession）+ host 回复捕获器按 sessionId 回填 + employee backend 2s 轮询消费者：回复含 @ → `planGoalTasks` 拆子任务（串行 DAG）→ 指派首个被@员工 → claim + dispatchTask + 审计 `task/assign-lead`；回复无 @ → 判定讨论 → Lead 身份回发聊天室；`MailboxKind` 扩展 `'task-intent'` ③ S26f 单聊给 Lead 派新项目（方案甲：窗口升级多人聊天室）：`chatSend` 收件人是团队 Lead → 登记 dm 意图（`dasep_lead_intent.source='dm'`，不重复投喂）+ 审计 `chat/intent-dm`；消费者 chat/dm 统一行为——回复 @ 命中 → 被@员工不在团队**自动 addMember 拉入**（无提示）→ 落板 + 指派 + Lead 身份在团队聊天室发协作消息「已创建任务『原文』（N 个子任务）并指派 @XX，请在聊天室跟进讨论」；前端单聊面板检测 `chatLeadTeam`（chatFor 是某团队 Lead）→ 胶囊按钮「进入团队聊天室 →」（`chatLeadBar/chatLeadBtn`，黑白胶囊） | 新增测试 chat-router 6 用例 + lead-intent-store 6 用例（修复后待最终跑通确认）；编译链 common→storage→core→employee backend 全绿；host 仅剩既有错误 `dasep-connector-market.ts:474`（非本次改动）；前端 Employees.tsx + SCSS 已改；**未做**：S26c/d/e（SLA 看门狗、执行回发聊天室、前端 SLA 徽标）、S26g（单聊普通员工任务下发开关，方案已给待确认） |
| **S27✅** | 数字员工市场页（第 4 tab，模块注册制） | ① 契约：`dasep-common/src/ui/bundle.types.ts` 新增 `MarketContribution`（id/label/color/module/listEndpoint/adoptEndpoint）+ `BundleContext.registerMarket`；`bundle-registry.ts` 收集 `markets()`；壳市场页不写死模块市场内容 ② 表/DAO：`dasep_employee_market` 商品表（UUID 主键、name 唯一、source bundled/cloud）+ `dasep_employee.market_template_id` 溯源列（历史库幂等补列）+ `employee-market-store.ts`（listMarket 含 adopted/adoptedCount、getMarket、seedTemplates 差异插入幂等）③ 内置模板：`config/market/digital-employees.json`（正式配置，9 个：网络推广/内容运营/数据分析师/客服专员/销售顾问/项目经理(可作 Lead)/人事助理/软件架构/软件集成运维；模块启动读配置差异插入）④ RPC：`employee/listMarket` + `employee/adoptFromMarket`（采纳=复制模板建员工，同名冲突自动加序号「网络推广 2」，员工名永久不复用规则不变；审计 `employee/market-adopt`）⑤ 模块注册：`dasep-employee/frontend/index.ts` `ctx.registerMarket({id:'employee',label:'数字员工',color:'#f59e0b',...})` ⑥ 壳市场页：`Market.tsx` 动态 tab（`MARKET_TABS + registry.markets()`）、`MarketToolbar` tabs prop、`MarketGrid` employee 分支、`EmployeeMarketCard`（采纳/已采纳）+ `EmployeeMarketDetail`（角色/人设/能力白名单 chips + 采纳）、`marketIcons.user` 新图标 | 新增测试 bundle-market 2 用例 + employee-market-store 3 用例（5/5 通过）；四层编译链全绿；desktop 前端 `build:web` 通过（483 modules）；host 仅剩既有错误 `dasep-connector-market.ts:474`；**缺口**：云端拉取（source='cloud'）数据源后续接；采纳后员工管理仍在员工工作区（市场卡片不提供停用/卸载，避免双入口）；form-ref.test.ts 修复 import 坏链（formRef/quoteAsk 已上移 common/component），其中 2 个依赖 .tsx 的用例暂 skip（node --test 不支持 tsx，覆盖归属 dasep-component 包测试） |
| **S28✅** | QQ 机器人归属决策 + 市场第 4 tab「插件」（壳内置，DSH 闭环） | ① **决策**：不自研 QQ 协议层——官方插件 `@tencent-connect/dsh-qqbot`（腾讯×DSH 合作）能力全面（QQ v2 websocket 重连/心跳、端内「设置→QQ 机器人」扫码免重扫、私聊+群聊 requireMention、富媒体/视觉/文件、ask/approval 按钮、访问白名单、防循环 reply-limiter）；**客户使用时自己安装**，dasep 只打通安装后集成 ② **删除自研 QQ 段**：`dasep-im/backend/src/adapters/qq.ts`（+dist 4 文件）删除；`dasep-common/src/im/index.ts` 调整（`ImConnectMode='qr'|'external'`、QQ 通道 `connectMode='external'`+`externalHint`、删 `IM_METHODS.connect`、`ImQqCredentials` 保留注释弃用）；`im-rpc.ts`（import 去 QQ、`im/qrStart` qq 分支改 external 引导、删 `im/connect`、`im/connections` 仅 wechat）；前端 `Assistant.tsx`（删凭证表单 → external 引导文案）+ `im.rpc.ts`（删 connect）；修 S25 遗留签名不一致（`imChannelMethods(deps)` 与 index.ts 传参对齐） ③ **dasep-plugins 桥（壳内置，非模块）**：`dasep-desktop/host/dasep-plugins.ts`（cordis 插件，channel `dasep-plugins`，RPC 透传 DSH `ctx.pluginManager`：listBundles/listPlugins/inspect/install（随机 requestId 供取消）/setBundleEnabled/setPluginEnabled/remove/cancelInstall/registries；`ctx.pluginManager` 运行期判空 fail-open；注册进 `scripts/dev-all.js` DASEP_HOST_PLUGINS）④ **common 镜像契约**：`dasep-common/src/types/plugin-manager.types.ts`（`PluginBundleInfo`/`PluginInfo`/`PluginChangeResult`/`PluginSpecInspection`/`PluginRegistries`/`PluginInstallOutcome` 等，vendor plugin-manager types.ts 最小镜像）⑤ **前端第 4 tab「插件」**：`market.data.ts`（`MarketKind` 加 `plugins`、`MARKET_TABS` 加第 4 tab 绿点 #10b981、`CreateKind` 加 `plugin`）、`MarketAddMenu` 加「安装插件」项（puzzle 图标）、**懒加载**（`PluginMarketPanel` + `PluginInstallDialog` 均 `React.lazy`，点 tab 才渲染；构建产出独立 chunk）、`Market.tsx`（plugins 分支渲染面板、隐藏来源筛选/说明条）、`PluginMarketPanel.tsx`（bundle 卡片：版本/描述/启用徽标/启停/卸载 ConfirmDialog，复用市场卡片样式）、`PluginInstallDialog.tsx`（spec 输入 → inspect 预览名称/版本/是否 bundle → installBundle await 到 settle → 结果/失败原因/pnpm 日志/pendingBuilds，复用 cd-panel 弹层；**命令宽容输入**：`dasep-common/src/plugins/spec.ts` `extractPluginSpec` 纯函数把 npm/pnpm/yarn install/add、`dsh plugin [--profile x] add|update` 命令文本归一化为裸 spec（对齐 DSH Plugin Hub 自定义安装输入），单测 5/5，无法识别原样交由 DSH 报错）⑥ `client.ts` 加插件方法组（`DASEP_PLUGINS_CHANNEL`） | 编译链 common→host→im→employee backend 全绿（host 仅剩存量 `dasep-connector-market.ts:474`）；desktop `build:web` 通过（26.3s，PluginMarketPanel/PluginInstallDialog 独立 chunk 3.84/5.44 kB）；**待接（S28+ 主线）**：官方插件安装后与 dasep 的**集成桥接**——旁听 DSH `session/event`（识别 qqbot 会话 meta `qqbot:appId:scope:peerId`）+ `agent/assistant-stream`（global）→ 查 `dasep_im_binding`（channel='qq'）→ 写 chat_message/审计/任务板；QQ 群 ↔ 团队聊天室绑定（官方 agent 以 Lead preset 应答）；绑定键 `qqbot:appId:c2c:openid` / `qqbot:appId:group:groupOpenid`；微信保持现状（用户明说先不讨论） |

> **S15 偏差说明（2026-10-27）**：原计划 S15 依赖 `dasep-workflow` 生成 workflow 定义（人工节点/分支/循环），但探查确认 `dasep-workflow`（`dasep-modules` + `dasep-plugins/execution-collaboration`）**目前只有骨架**（manifest + 空 apply，无 schema/执行器）。S15 落地为 **TaskRouter 核心**：确定性目标解析（`planGoalTasks`）→ 串行子任务 DAG（复用 S13 `dasep_task`）→ mailbox `kind='task'` 派发（复用 S12 不丢不重投递链）。workflow 定义（分支/循环/人工节点）与 `requires: dasep-workflow` 均**推迟到 dasep-workflow 能力落地后对接**（对接点在 §7.1 S16 断点续跑；不影响本轮任务分解/派发主链路）。
>
> **S16 对接说明（2026-10-27）**：原行「长任务落 `ctx.jobs` + 任务中心三桶」已由壳层 `concurrency-and-tasks` T 系列承接（`host/task-center/`：全局 job 台账 T2a、任务中心三桶 T3/T16、三段式看门狗 T6/T14、幂等 T7、工具重试 T8——均已落地）；数字员工侧 `dasep_task` 即该体系中的 **L3 业务任务单**。本轮增量 = **任务单执行检查点**（断点续跑载体 + 失败归因/重试计数），员工会话内跑长执行、job 化等形态归 S17 端到端。真实库 seed 曾因 ensure 补列 DDL 漏列名产生脏列 `TEXT`/`INTEGER`，已 DROP COLUMN 清理并复验幂等。

---

## 8. 风险与约束（对接地狱 vs 复用）

1. **客户端不可信**：员工定义/路由策略若放前端判定会被绕过 → 必须在 DSH/host 服务端校验（配置只读内存、判定无 IO，仿 `dasep-rbac`）。
2. **session 单 agent 语义**：会议是多 agent，不能直接套一个 session；建模为「Lead session + 各成员独立 session + 共享 meeting transcript 事件流」（照抄 agent-team 的「Lead 日志 = 唯一真源」）。
3. **`experimental/` 引用禁令**：`agent-team` 只能照抄语义，**禁止 import**（`dsh-capability.zh.md` §3.3）。官方 promotion 后再评估替换。
4. **agent-team 自身限制（自建版要决定取舍）**：单进程共享 checkout（无文件隔离/合并）；扁平不可变 roster（不支持嵌套团队/改名/删除）；owner 不自动释放（interrupt/崩溃不释放任务归属）；writeScopes 仅提示不设锁；mailbox 非跨进程 exactly-once。
5. **兄弟员工通信**：subagent `send_message` 只允许父子相邻 agent（2026-10-14 已实施约束）；兄弟间必须经 dasep-team mailbox / 协调者转发，别误用。
6. **权限主体不新增层级**：数字员工团队 ≠ 权限体系「团队=角色组」；员工是执行代理，只收窄不放宽（§6）。
7. **双运行时成本**：接 Hermes 运行时 = 双凭据/权限/沙箱 + 双会话 + UI 重画 + N 进程常驻，破坏安全铁律（§3.3）。
8. **真人参与合规**：员工代表真人执行，动作必须双记 `employeeId` + `userId`；真人审批链路必须幂等（`idempotencyKey`）。
9. **工具可见性三轴**：员工能力白名单必须和 权限档 × 任务档(light/strong) × 技能轴 求交集，否则「看不见能力=没能力」。
10. **LLM 装配不可请求期改写**：角色/能力只能在 `assemble` / `agent/created` 注入，不能运行时改 messages。
11. **凭据隔离**：`credentialScope` 必须最小权限；团队级凭据不能让单个员工越权访问无关系统。
12. **会议成本**：多轮发言 = N 个员工 × R 轮 LLM 调用，需 `maxRounds` 上限 + `reasoningEffort` 管控 + 团队配额（§4 `quota`）+ 并发闸门（CPU×1.5，concurrency-and-tasks T5）。
13. **崩溃恢复不续跑 turn**：DSH 不自动续跑；长任务续跑靠 `dasep-workflow` 检查点（L3 任务单语义），别 replay 会话。
14. **看门狗只告警不自动杀**：团队任务可能"等人/等审批"合法静默，沿用三段式（容忍/告警/劝退）+ 心跳声明。

---

## 9. 与现有文档/专题的钩子
- 能力/权限轴：`docs/dasep/permission-model.zh.md`、`docs/dasep/unified-permission-rbac.zh.md`
- DSH 能力边界：`docs/dasep/dsh-capability.zh.md`、`dsh-rpc-endpoints.md`
- **团队运行时参考实现**：`vendor/deepseek-harness/docs/subsystems/agent-team.zh.md`、
  `vendor/deepseek-harness/packages/experimental/agent-team/README.zh.md`（**只读参考，禁止引用**）
- 编排复用：`dasep-plugins/execution-collaboration/dasep-workflow/README.md`、
  `docs/dasep/concurrency-and-tasks.zh.md`（任务中心/闸门/看门狗/幂等）
- 工具/委派 API：`docs/dasep/tools-api.zh.md`、`mcp.zh.md`、`.workbuddy/memory/2026-10-14.md`（agent 消息约束）
- 过程展示（会议室渲染）：`docs/dasep/model-output-presentation-gap.zh.md`
- 消息装配约束：`docs/dasep/context-exclusion.zh.md`
- 落库/元数据：`docs/dasep/dasep-metadata-storage.zh.md`
- 审批/真人参与：`docs/dasep/business-approval.zh.md`、`docs/dasep/business-approval-layout.zh.md`
- **IM 通道层（微信/QQ 机器人真人入口）**：`docs/dasep/im-gateway.zh.md`（`dasep-msg-gateway` 能力插件设计，**基于 OpenClaw 渠道代码移植**，Hermes 协议作企微细节补充）
- 前端模块机制：`dasep.modules.yml` + `plugin.manifest.yml`
