# 数字员工与团队（Digital Employee & Team）落地设计

> 目标：让客户在 dasep 内**自助创建数字员工与团队**（如「市场团队 = 线下推广员工 + 互联网推广员工」），
> 自行设定每个员工/团队的角色与能力；**host 统一调度**，把相关能力的人组织起来把一件事做完；
> 并具备**团队聊天室 / 讨论 / 开会**能力，**真人可全程参与**（下达任务、审批、发言投票、叫停）。
> 所有代码除了公共通用的代码或组件，严禁防到外部模块中，必须放到E:\Project\dasep\dasep-modules\dasep-employee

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
> **2026-10-29 复核（Lead 协调能力盘点）**：逐行实读 `dasep-modules/dasep-employee` +
> `dasep-common/src/digital-employee/` + `host/dasep-employee-assembly.ts` 后，按「**Lead 自主组群 →
> 选人 → 派单 → 监督 → 容错 → 进度管理 → 上报状态**」七段能力做了一次盘点：
> **协作底座（员工/团队/任务板/mailbox/聊天室/会议室/审计/IM）已齐，但「Lead 自主性」这条主线基本没接**——
> 没有系统内置 Lead、Lead 没有建群/选人/派单工具、员工没有回报进度与在群里发言的通道、
> 没有 SLA 看门狗与容错闭环。完整「已具备 / 缺失 / 不健全」三张表与后续阶段规划见 **§7.2 / §7.3**。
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
| `routingPolicy` | 任务如何拆分/派发给成员（按能力匹配 / 按子角色 / 全员）⚠️ **当前是死字段**：只在 DAO 里 `{}` 存取，全仓无消费点；真正生效归 **S32** |
| `isBuiltin` | 是否系统内置（内置 Lead 不可删除、可停用）⚠️ **当前无此列**，归 **S29** |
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
| 角色/人设注入 | `system-prompt/assemble` 瀑布（DSH 侧发射，prepend 挂插件自身 ctx） | `dasep-modules/dasep-employee/backend/src/employee-assembly.ts`（S7 落地；2026-11-01 自 `dasep-desktop/host/` 迁入模块，壳侧只留挂载桩；persona 段追加 `assembly.sections`） |
| 能力白名单（隐藏非白名单工具） | `ctx.tools.restrict({deny})`（裸函数调用）+ assemble 补刀 wire tools + pre-execute 兜底，agent scope | `dasep-employee/backend/src/employee-assembly.ts`（S7）+ `dasep-common/src/digital-employee/capabilities.ts`（`employeeDenyTools`） |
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

### 7.1 开发步骤清单（S1–S28 已落地，按顺序执行；S29+ 见 §7.3）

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

### 7.2 Lead 协调能力盘点：已具备 / 缺失 / 不健全（2026-10-29 代码实读）

> 盘点口径：以用户诉求「**Lead 自主组群 → 拉最合适的员工 → 分配任务 → 监督 → 容错 → 进度管理 →
> 上报状态**；系统内置 Lead；任意员工可单独派单；群里 @ 员工、员工应答接单」为对照，
> 逐项核对源码（不是看文档写了什么）。代码位置精确到文件与 RPC 方法。

#### 7.2.1 ✅ 已具备（有代码支撑，可直接使用）

| 能力 | 现有落点 | 证据 |
|---|---|---|
| 员工 CRUD / 启停 / 模型选择 / 市场模板采纳 | `employee/upsert`·`remove`·`setStatus`·`setModel`·`listMarket`·`adoptFromMarket` | `employee-rpc.ts` |
| **9 个内置员工模板**（含「项目经理（可作 Lead）」） | `config/market/digital-employees.json`，模块 `apply()` 差异插入 `dasep_employee_market` | `index.ts#seedMarketTemplatesFromConfig` |
| 团队 CRUD / 成员增删 / 指定 Lead | `teamUpsert`·`teamRemove`·`teamAddMember`·`teamRemoveMember`·`teamList`·`teamGet` | `employee-rpc.ts` |
| roster 投影（Lead / 成员 / 真人 + 名字永久不复用） | `projectRoster` + `employee/roster` | `roster.ts`、`employee-rpc.ts` |
| 员工 = **可继续 DSH 子会话**（冷恢复） | `employee-session-service`（幂等 open/close/sendChat） | `employee-session-service.ts` |
| 角色/人设注入 + 能力白名单裁剪 + 幻觉兜底 | `dasep-employee/backend/src/employee-assembly.ts`（assemble 段 + `restrict` + `pre-execute` deny；壳侧 `host/dasep-employee-assembly.ts` 仅挂载桩） | S7 |
| 员工间消息（mailbox 落盘、崩溃恢复不丢不重） | `mailboxSend` / `dispatchTask` / `notifyMeeting` / `notifyTeamChat` / `notifyTaskIntent` / `recoverPending` | `employee-mailbox-service.ts` |
| 共享任务板（DAG + CAS + owner claim/release/complete） | `taskCreate/List/Update/Claim/Release/Complete/Remove` | `employee-rpc.ts` |
| 任务检查点（进度 note/stage + 失败归因 + 重试计数） | `taskProgress` + `dasep_task.checkpoint/retry_count/last_error` | S16 |
| 目标拆解 → 串行 DAG → 派发 | `planGoalTasks` + `taskPlan` + `taskDispatch` | S15 |
| 团队聊天室（消息落 SQLite、真人发言、游标分页） | `teamChatList` / `teamChatSend` + `TeamChat` 组件 | S18 |
| **群聊 @员工 → 落板 + claim + 定向投喂** | `parseMentions` → `create+claim+dispatchTask` + 审计 `task/assign-chat` | S26a |
| **群聊无 @ → 投喂 Lead 判定** + Lead 回复捕获 + 消费者落板/回发 | `dasep_lead_intent` + host `assistant-stream` 捕获器 + 2s 消费者 | S26b |
| 单聊给 Lead 派活 → 登记 dm 意图 + 「进入团队聊天室」胶囊 | `chatSend` 分支 + `chatLeadTeam` | S26f |
| 真人参与四入口（下达 / 审批 / 投票 / 叫停） | `approvalPending/Respond`、`meetingVote`、`interrupt/resume/interruptState` | S21 |
| 会议室（多轮 transcript + 共识 + 纪要行动项 + 真人发言投票） | `meetingCreate/Get/Respond/Round/Close/Vote` + `meeting-summary` 纯函数 | S19/S20 |
| 审计双记 + 报表 | `dasep_audit` + `employee/auditList` + `AuditPanel` | S22/S24 |
| 团队配额 | `quota.ts`（maxEmployees/Members/Tasks/Meetings）+ DAO 校验点 | S24 |
| IM 桥接（微信/QQ ↔ 员工/团队 + outbox 回发） | `im-bridge` + `imBindings/imBind/imUnbind` + 2s outbox 消费者 | S25 |
| 数字员工市场页（第 4 tab，模块注册制） | `ctx.registerMarket` + `listMarket/adoptFromMarket` | S27 |

#### 7.2.2 ❌ 缺失（对照诉求，代码里找不到）

| # | 缺口 | 说明与证据 |
|---|---|---|
| **M1** | **没有系统内置 Lead** | S3 定案「首启空表、不插入任何员工」，`apply()` 只 seed 市场**模板**（`dasep_employee_market`）不建员工实例；`scripts/seed-digital-employees.mjs` 是 dev 手工脚本且**不在启动链**。→ 新装用户没有 Lead、没有员工，`dasep_employee` 无 `is_builtin`/`kind` 列可标记内置。 |
| **M2** | **Lead 不能自主组群/拉人** | `teamUpsert`/`teamAddMember` 只能由前端真人调用；Lead 的 DSH 会话里没有任何建群/拉人工具。 |
| **M3** | **没有「最合适员工」的选型依据** | `Team.routingPolicy` 是**死字段**（仅在 DAO 里 `{}` 存取，全仓无消费点）；`capabilityAllowlist` 存的是**工具名**不是语义技能，没有能力标签体系，也没有 `matchEmployees()` 之类的选人纯函数。 |
| **M4** | **员工侧零协作工具** | 员工会话只有 `capabilityAllowlist` 内的通用工具，`host/dasep-tools.ts` 与 `dasep-core/src` **没有任何 employee 工具** → 员工**不能回报进度、不能标记完成、不能给同事发消息、不能在群里发言**。这是 R2/R6/R9 三条闭环断掉的根因。 |
| **M5** | **员工回答回不到群聊** | `dasep_chat_message` 的写入方只有 3 处：真人发言、IM 入站、Lead 讨论回发。被 @ 员工在 DSH 会话里的回答**没有任何回写通道**（S26d 未做）→ 用户在群里 @ 了员工，群里看不到回答。 |
| **M6** | **无团队外派单通道** | `taskCreate` 强制 `teamId`；没有「个人任务」形态。单聊**普通员工**（非 Lead）只聊天、不落任务（原 S26g 未做）。 |
| **M7✅(S34)** | ~~无监督 / 无 SLA 看门狗~~ → 已落地：`claimed_at`/`sla_state` 字段 + 三段式超时检测 + 自动催办/回收（详见 S34✅）；仅剩前端 SLA 徽标（S26e）未做。 |
| **M8** | **无容错闭环** | `retryCount`/`lastError` 只由**人**写；没有自动重试、没有失败自动改派、没有死信队列、没有「员工会话失效/停用 → 自动回收任务」（owner 不自动释放，卡死即永久占用）。 |
| **M9** | **无进度汇总与状态上报** | 没有「团队进度快照 / 每个员工此刻在做什么」的查询（只有 `taskList` 按团队）；没有 Lead 定期向真人汇报的机制。 |
| **M10** | **员工不知道自己在团队里** | `buildEmployeePersonaSection` 只写 role + persona + 白名单，**不注入 roster、不注入协作协议**（如何接任务、向谁汇报、怎么回报）→ 模型无从知道该汇报、向谁汇报。 |
| **M11** | **会话维度未隔离** | `EmployeeChatKind` 声明了 `chat`/`test`/`team` 三维度，实际只用 `chat`；单聊、任务派发、会议提醒、群聊讨论全部 steer 进**同一个 DSH 会话**，上下文串味。 |

#### 7.2.3 ⚠️ 已实现但不健全（能用，但有坑）

| # | 问题 | 证据与后果 |
|---|---|---|
| **U1** | **「Lead 自动拉人进聊天室」是不可达的死代码** | `index.ts` 消费者里 roster **只从团队成员构建**，`parseMentions` 只在 roster 内匹配 → 命中的必然已是成员，紧随其后的 `if (!lead.members.some(...)) addMember` **永远为 false**。S26f 宣称的「被@员工不在团队则自动拉入」实际不会发生。 |
| **U2** | **Lead 意图队列「毒丸」阻塞** | `takePending()` 取最早一条，处理抛异常时**不 markDone** → 每 2s 重试同一条，后续所有意图永久排队；无重试上限、无死信。 |
| **U3** | **awaiting 意图无超时** | Lead 不回复（模型未答 / 会话失效）→ `dasep_lead_intent` 永久 `awaiting`，真人在群里得不到任何反馈，无提示无降级。 |
| **U4** | **群聊 >400 字静默丢弃** | `content.length <= 400` 才触发分派/Lead 投喂；超长真人消息既不落任务也不投喂 Lead，**UI 无任何提示**。 |
| **U5** | **团队无 Lead 时真人发言完全静默** | `leadEmployeeId === null` → 既不落任务也不投喂，无声失败。 |
| **U6** | **管理动作零审计** | `employee/upsert`、`remove`、`setStatus`、`teamUpsert`、`teamRemove`、`teamAddMember`、`teamRemoveMember`、`setModel` **全部无 `auditLog`**（实测 0 处）。S22 行已有意声明「管理操作不埋」，但从团队治理可追溯看是缺口（谁改了我的员工配置无从查）。 |
| **U7** | **群聊 UI 不刷新** | `TeamPanel` 只在挂载时 `teamChatList` 一次，**无轮询无推送**；即便后端补上员工回写，前端不手动重开群聊也看不到。 |
| **U8** | **mailbox 投递失败只在重启时重投** | `recoverPending()` 仅 `apply()` 时调一次 + 手工 RPC；**正常运行期间 queued 消息不会自动重试**（对比 outbox 有 2s 消费者）。 |
| **U9** | **回复捕获依赖 DSH 流** | 员工回复靠 `agent/assistant-stream` 的 text-delta 聚合；工具静默执行、`agent/disposed` 中断、无文本回合 → **回复丢失且无补偿**（S25 已声明的边界，同样会卡住待做的 S26d 回写）。 |
| **U10** | **配额不覆盖成本** | `quota` 只有 4 个数量上限，无 token / 并发 / 时长闸门 → §8.12 的「会议 N×R 成本」风险无落地约束。 |

> **一句话**：**底座齐、主线断**。员工/团队/任务/mailbox/聊天室/会议室/审计这些「零件」都造好了，
> 但把零件串成「Lead 自主带团」的那条线——**内置 Lead、选人、派单工具、回报通道、监督容错**——还没接。
> 修法见 §7.3。

### 7.3 后续阶段规划（S29–S36，按依赖顺序）

| 步骤 | 动作 | 落点 | 验收 |
|---|---|---|---|
| **S29** | **系统内置 Lead 协调者**：`dasep_employee` 加 `is_builtin` 列（历史库幂等补列）+ 内置 Lead 模板进 `config/market/digital-employees.json`；`apply()` 保证「**至少有一个内置 Lead**」（缺失即建、已删同名不再建；不可删除、可停用）；前端员工列表标注「内置」徽标 | `dasep-storage` schema + `dasep-employee` backend `apply()` + 前端 | 全新库首启即有可用 Lead；删掉后重启不再重建；停用后不被派单 |
| **S30** | **员工协作工具集（EmployeeToolkit）**：在员工会话内注入 4 个协作工具（**不受 `capabilityAllowlist` 裁剪**，属协作必需面；员工身份由 `sessionId` 反查，**不信任入参**）——`task_report`（进度/完成/失败归因，带 taskId）、`teammate_message`（经 mailbox 给同事发消息）、`team_chat_say`（以自己身份在群聊发言）、`task_list_mine`（读自己待办） | `host/dasep-employee-assembly.ts`（或新 `host/dasep-employee-tools.ts`）+ `dasep-common` 参数校验纯函数 | 员工能在会话里回报进度、标记完成、给同事发消息、在群里发言；非员工会话调不到；伪造 employeeId 被服务端拒绝 |
| **S31** | **回写通道（原 S26d）**：host 捕获器按 `sessionId` → 反查员工 → 查其「当前任务上下文 / 被@来源」→ 写 `dasep_chat_message`（`senderKind='employee'`）+ 可选 `taskProgress`/`complete`。含**防循环**（员工发言不触发分派，沿用 S26a 口径）与 `agent/disposed` 补偿（U9） | `host/dasep-employee-assembly.ts` + `dasep-employee` backend 新方法 | 群里 @ 员工 → 员工回答出现在群里；任务完成自动回写 `completed` |
| **S32** | **选人：能力标签 + 匹配纯函数**：员工加语义能力标签 `capabilityTags`；新增 `dasep-common/src/digital-employee/matching.ts`（`scoreEmployee(goal, emp)`：role/persona/skills/标签/当前负载/历史成功率加权）；`Team.routingPolicy` **真正生效**（`capability-match` / `role` / `round-robin` / `least-loaded`），消掉 M3 死字段 | `dasep-common` 纯函数 + `dasep-storage` 列 + `employee-rpc.ts` | 给定目标能排出 Top-N 员工并给出理由；`routingPolicy` 有消费点且单测覆盖 |
| **S33** | **Lead 自主组群**：给 Lead 会话注入 `team_form` 工具（建群 + 按 S32 匹配结果拉人 + 返回成员名单）；服务端二次校验（仅 Lead 会话可调用、成员须 active、受 quota 约束）；审计 `team/auto-form` | `dasep-employee` backend + host 工具注册 | 向 Lead 说「组个团队做 XX」→ 自动建群并拉入最合适的 N 个员工，聊天室可见成员与协作消息 |
| **S34✅** | **监督与 SLA 看门狗**：`dasep_task` 加 `claimed_at`（claim 写 / release 清）+ `sla_state`（看门狗写 `ok/stale/overdue`）；心跳信号复用 `updated_at`（**不另加 `heartbeat_at`/`due_at`**，简化）。后台巡检挂在 `dasep-employee` backend `supervisorTimer`（60s，与 U3 同一 tick）调 common `evaluateWatchLevel` 做三段式（容忍 / 告警 / 劝退）：`in_progress` 任务 `updated_at` 停 >15min → `stale`（聊天室催办，不回收）；>45min 或 总时长 >2h → `overdue`（自动 `release` 退回待认领 + 通知 Lead 重派）+ 审计。只在评级翻转时动作一次防刷屏。 | `dasep-storage`(schema/DAO) + `dasep-employee` backend(`index.ts` 巡检) + `watchdog-core`(common) | 卡死任务能被自动发现、告警、回收；不再出现「任务永久 in_progress」（**前端 SLA 徽标 S26e 仍未做**） |
| **S35✅** | **容错闭环**：`dasep_task` 加 `dead_letter` 列（规避 `status` CHECK 重建）；纯函数 `classifyTaskFault`（transient / business / unknown）+ `MAX_TASK_RETRY=3`。后台巡检挂 `supervisorTimer`（60s，与 S34/U3 同一 tick）三动作：① **owner 失效回收**——`in_progress` 任务的 owner 员工停用/不存在 → 自动 `release` + 通知 Lead；② **失败死信闭环**——`in_progress`+有 `last_error`+未死信的任务，超限(`retryCount≥3`)/业务失败/无信息 → `markDeadLetter` 转死信 + 通知 Lead 人工介入，瞬态未超限 → 自动 `release` 退回待认领重试 + 通知 Lead；③ **U8 mailbox 周期重试**——每轮 `mailboxService.recoverPending()` 重投运行期卡住的 queued 消息（幂等）。意图队列重试上限+死信+awaiting 超时降级（U2/U3）已在 S34 之前落地。 | `dasep-storage`(schema/DAO) + `dasep-employee` backend(`index.ts` 巡检 + `domain/task-fault.ts`) | 失败任务有终态不悬空（死信，不再永久 in_progress）；owner 失效任务自动回收；坏消息不再阻塞队列；Lead 不回复有兜底。**前端死信徽标/重投状态展示仍未做** |
| **S36** | **进度上报与团队快照**：新增 `team/statusSnapshot`（任务按状态聚合 + 每个员工当前任务/阶段/最后心跳 + 阻塞链）；Lead 定期汇总发言（可配 `reportInterval`）；员工 `task_report` 自动写 `checkpoint` + `heartbeat`；群聊**实时化**（轮询/推送 + 员工发言流式呈现，补 U7） | `dasep-employee` backend RPC + 前端 `TaskBoard`/`TeamPanel` | 一句话问「现在什么进度」有准确快照；群里消息自动刷新、员工发言可见 |

> **依赖顺序**：S29（有 Lead）→ S30（员工会说话）→ S31（说的话能回群）→ S32/S33（Lead 会选人组群）
> → S34/S35（管得住、错得起）→ S36（看得见）。
> **S30 是全局枢纽**：不做 S30，S31/S34/S36 都没有数据入口（员工无法主动上报任何东西）。
> **工程级落地设计见 §7.3.1（关键实现决策）～ §7.3.4（构建与验证清单）**——上表只定范围，下文定到文件与接口。

#### 7.3.1 关键实现决策（动手前先钉死）

**D1 · 员工协作工具的注册位置与身份解析（S30/S33 的技术前提）**

- vendor 证据：`vendor/deepseek-harness/packages/core/tools/src/index.ts` 重复注册报错文案——
  *「for a per-agent variant, register through that agent's `agent.ctx` instead」*⇒ DSH **支持 agent 作用域工具注册**。
- **主路径**：在 `dasep-desktop/host/dasep-employee-assembly.ts` 已有的 `applyEmployeeProfile`
  （pre-step / assemble 两处都会走到）里，对员工 agent 调 `agent.ctx.tools.register(toolDef)`，
  **工具定义闭包捕获 sessionId**；`execute` 内经 `sessionStore.getBySession(sessionId) → employeeStore.get(...)`
  反查员工身份（复现 `employeeCapabilityFor` 模式）——**绝不信任入参身份**。
  幂等：`states` Map 记「该 agent 已注册的工具名集合」，白名单变化不重复注册。
- **兜底**：若 agent 作用域 register 在当前版本不可用，退化全局 `ctx.tools.register` +
  `tools/pre-execute` 拦非员工会话（`states.get(agent) === undefined → deny`）。
- 工具契约照 `dasep-office-tools.ts`：`name/description/parameters/output{schema,render}/execute`。
- 工具定义本体放 `dasep-desktop/host/dasep-employee-tools.ts`（新文件），参数校验纯函数放
  `dasep-common/src/digital-employee/collab-tools.ts`（单测覆盖）。

**D2 · 工具 execute 的数据写入路径**

host 侧直开应用库：`createAppDb()` + 现成 DAO（`createTaskBoardStore/createChatStore/
createMailboxStore/createAuditStore/createTeamStore/createEmployeeSessionStore`）。
DSH 进程与模块 backend 写同一个 `~/.dasep/storage/dasep.db` 已是既定模式（assembly 在 DSH
进程只读开库验证过）；写入一律走 DAO 既有校验/CAS，**不做裸 SQL、不跨进程调模块 RPC**
（模块 channel 是前端面）。**改完 host/*.ts 必须重启 DSH**（铁律）。

**D3 · 协作工具不受 capabilityAllowlist 裁剪**

协作工具是「协作必需面」，常驻集合：
`EMPLOYEE_COLLAB_TOOL_IDS = ['task_report','task_complete','task_list_mine','teammate_message','team_chat_say','team_form']`。

- `employeeDenyTools(names, allowlist)`（`dasep-common/.../capabilities.ts`）加第三参
  `alwaysKeep?: readonly string[]`（纯函数改动，单测覆盖）；restrict 与 assemble 补刀两处过滤都带上。
- ⚠️ 第二条摘工具的轴别漏：**light 任务档**（`dasep-auto-tool-profile`）会把非 `LIGHT_TOOL_IDS`
  摘光 ⇒ 在其过滤点为「员工会话」加豁免集（员工会话 ∩ 协作工具 → 常驻）。否则员工落 light 档
  时协作工具全部不可见，S30 等于没做。

**D4 · 补列纪律**：所有新列走 `ensureDigitalEmployeeSchema` 幂等 `ALTER TABLE` 补建
（历史库曾有漏列名产生脏列的坑）；改完必须用**旧库副本**验证一次补列幂等。

**D5 · 里程碑与验收基线**：每阶段独立可验收、可上线；全量测试基线 106+（S25 时点），
每阶段增量用例随改随加；`scripts/e2e-market-team.mjs` 作为端到端回归，P4 后扩「自主组群」场景。

#### 7.3.2 里程碑详细设计（P1–P6）

里程碑与 S 编号映射：P1=S29(+U6)、P2=S30(+M10)、P3=S31(+U2/U3/U4/U5/U9+M6)、
P4=S32+S33(+U1)、P5=S34+S35(+U8)、P6=S36(+U7)。

---

**P1 · 内置 Lead + 管理审计（S29 + U6）**

| 项 | 内容 |
|---|---|
| DDL | `dasep_employee` 一次补三列：`kind TEXT NOT NULL DEFAULT 'worker'`（worker/lead）、`is_builtin INTEGER NOT NULL DEFAULT 0`、`capability_tags TEXT NOT NULL DEFAULT '[]'`（P4 用，一次补列省一次 DDL） |
| 配置 | `config/market/digital-employees.json` 新增内置 Lead 模板（id 固定 `builtin-lead`，name「系统协调者」，role/persona 写明协调职责与协作协议） |
| 装配 | `backend/src/index.ts#apply()` 加 `ensureBuiltinLead()`：`is_builtin=1 AND kind='lead'` 缺失 → 从模板建员工实例（`market_template_id='builtin-lead'` 溯源）；存在即跳过 |
| 防删 | `employee/remove` 对 `is_builtin=1` 直接拒（「内置员工不可删除，可停用」）；前端员工卡片「内置」徽标 + 隐藏删除入口 |
| U6 | 管理类 RPC 补 `auditLog`：`upsert/remove/setStatus/setModel` → `employee/admin-*`；`teamUpsert/teamRemove/teamAddMember/teamRemoveMember` → `team/admin-*`；actorKind='human' |
| 验收 | 全新库首启即有可用内置 Lead；删除被拒；停用后 dispatch/指派路径拒单（加校验）；审计报表可见管理动作 |

**P2 · 员工协作工具集（S30，全局枢纽）**

落点：新增 `dasep-desktop/host/dasep-employee-tools.ts` + 改 `dasep-employee-assembly.ts`
（per-agent 注册 + wire 常驻）+ `dasep-common/src/digital-employee/{collab-tools,capabilities}.ts`。

| 工具 | 参数 | 行为（execute，身份由 sessionId 闭包定） |
|---|---|---|
| `task_report` | `taskId, note, stage?, error?` | `taskBoardStore.progress`（CAS；同步刷新 heartbeat，P5 消费）+ 审计 `task/report` |
| `task_complete` | `taskId, summary` | `complete`（清 session.active_task_id）+ 审计 `task/complete-tool` |
| `task_list_mine` | — | owner=自己 的 pending/in_progress 轻量列表 |
| `teammate_message` | `toName, content` | name→id（限同团队或全库 active）→ mailbox enqueue+投递（复用 S12 语义） |
| `team_chat_say` | `content`（teamId 缺省=所属唯一团队） | `chatStore.send(senderKind='employee')` + 审计 `chat/employee-say` |
| `team_form` | （P4 接线，同一注册面） | 见 P4 |

- M10 顺带修：`buildEmployeePersonaSection` 追加**协作协议段**（静态文案 + 动态 roster：
  接单→`task_report` 汇报进度→`task_complete` 收尾；找同事 `teammate_message`；对群 `team_chat_say`；
  roster 从 team_member 查并标注真人成员）——模型终于知道「该汇报、向谁汇报、怎么汇报」。
- 坑位：D3 的 light 档豁免；`run_code` 照旧从 deny 剔除。
- 验收：员工会话 wire 可见 5 工具；非员工会话不可见且调用被 pre-execute 拦；伪造 toName 拒；
  CAS 陈旧错误可见；light 档员工仍可见协作工具。

**P3 · 回写通道 + 健壮性（S31 + U2/U3/U4/U5/U9 + M6）** ✅ 已落地（2026-10-29）

- **S31 数据前提**：`dasep_employee_session` 补列 `active_task_id TEXT`——`dispatchTask`/群聊落板
  时写入，complete/release 清空。host 捕获器 `flushReply` 据此反查：员工会话有活跃任务且其回复
  非 IM 路由 → 回写 `dasep_chat_message(senderKind='employee')`（群里 @ 场景的回答从此可见）。
  **只回写消息，不做自动语义判断**（完成/失败一律走 P2 工具，模型语义判断不可靠）。
- 防循环：群聊分派消费者仅对 `senderKind='human'` 触发（S26a 口径已有，补断言测试防回归）。
- U9：注册 `agent/disposed` 监听 → 该 agent 未 flush 的 turn 立即 `flushReply`（补偿丢回复）。
- U2：消费者 `markDone` 移入 `finally`；`dasep_lead_intent` 补列 `attempts`，≥3 → 置 `failed`
  终态不再取 + 审计——毒丸不再阻塞队列。
- U3：巡检（与 P5 同一 timer）扫 `awaiting` 超 60s → 以 Lead 身份回聊天室
  「暂无处理结果，请稍后重试或直接 @ 指定员工」→ `markFailed`。
- U4：>400 字改为「截断前 400 投喂 + 聊天室回执『消息较长，已转交 Lead（前 400 字）』」，不再静默。
- U5：团队无 Lead → 回执「团队未设置 Lead，请先在团队设置中指定」，不再无声。
- M6（团队外派单）：个人任务不进 `dasep_task`（SQLite 无法 ALTER 放宽 team_id 约束，且个人任务
  不需要 DAG/CAS）——新轻表 `dasep_personal_task`（id/employee_id/title/description/status/
  checkpoint/retry_count/last_error/created_at，单 owner 无并发冲突）+ `chatSend` 收件人是普通员工
  时按意图落个人任务并 `dispatchTask` 投递（原 S26g 语义）。
- 验收：群里 @ 员工 → 回答进群；构造毒丸 intent 队列不死、后续意图正常消费；Lead 不回复有兜底；
  单聊普通员工可落个人任务并被投递、重启恢复。

> **落地备注（相对上面设计的 4 处调整，均为减改动面 / 防返工）**
> 1. **S31 未引入 `active_task_id`**：基础回写只做「员工会话输出 → 所属团队聊天室」，
>    不依赖 session 记活跃任务（P2 的 `task_report`/`task_complete` 走显式 taskId，本就不需要它）。
>    「回复语义关联到具体任务」并入 P6 快照时再议。
> 2. **捕获点复用既有的 `agent/assistant-stream`**（原本是 S25 IM 回发用的），不新造钩子；
>    U9 在同一处补 `agent/disposed` 立即 flush。
> 3. **巡检器骨架提前到 P3 建**（`supervisorTimer` 60s），U3 与 P5 的 SLA/容错挂同一 tick，
>    P5 直接续写不再另建 timer。
> 4. **防双发写死**：`flushEmployeeReplyToChat` 对「该会话存在 awaiting 意图」直接跳过——
>    Lead 的意图回复由消费者以 Lead 身份回发，回写再写一次会同一句话进群两条。
>    与 P2 `team_chat_say` 不冲突（assistant 文本 vs tool call 天然分离）。

**P4 · 选人匹配 + Lead 自主组群（S32 + S33 + U1）**

- 新增 `dasep-common/src/digital-employee/matching.ts`：
  `scoreEmployee(goal, emp) → {score, reasons[]}`（capabilityTags 命中 0.4 / role+persona 关键词 0.3 /
  当前负载越低越高 0.2 / 近期完成率 0.1，权重集中常量可调）+
  `pickEmployees(goal, pool, policy)`：`capability-match`（默认）/ `least-loaded` / `round-robin`。
- `routingPolicy` **真正生效**（消 M3 死字段），消费点三处：Lead 意图消费者指派、`taskPlan` 的
  `assignTo` 缺省、S33 拉人名单。
- **S33**：`team_form` 工具（闭包身份校验 `kind='lead'`，非 Lead 会话调用被拒）→ `goal` 文本 +
  `maxMembers?`（封顶 quota.maxMembers，默认 3）→ matching 排序取 Top-N → 建团队
  （name 自动「目标摘要-日期」）+ addMember + 审计 `team/auto-form` + 聊天室播报成员名单与分工。
- **U1 修复**：Lead 意图消费者的 roster 构建 = 团队成员 ∪ **全库 active 员工**——
  `parseMentions` 在全库名单上匹配，「@ 非成员 → 真实 addMember 拉入」从此可达（死代码复活）。
- 验收：对 Lead 说「组个团队做 XX」→ 自动建群拉人并播报；@ 一个非成员员工 → 真实拉入；
  `routingPolicy` 有消费点且 matching 单测覆盖（含空标签/无候选降级）。

> **已落地（2026-10-29）**，相对上表的实现调整：
> - 落点按架构约束收进模块：`matching.ts`（**零 import 纯函数**，不在 dasep-common）
>   + `employee-matcher.ts`（DAO 取数合成层）+ `collab-contract.ts` 新增 `team_form` 契约。
> - `team_form` 单独分组（`EMPLOYEE_LEAD_TOOL_IDS`）：**不进**员工协作全集，装配层按
>   `employee.kind` 决定过不过 wire，execute 内再兜一层身份校验（两层互不依赖）。
>   普通员工看到却用不了只会污染动作空间。
> - **补全「标签写入链路」**（原设计遗漏，否则 0.4 权重恒为 0）：市场表补 `capability_tags`
>   列 → 10 个内置模板带标签 → 采纳复制 → `employee/upsert` 透传（≤16 项/≤24 字/去重）
>   → 内置 Lead 从模板取标签（缺列兜底）。
> - `routingPolicy` 消费点：③`team_form` 拉人、②`taskPlan` 的 `assignTo` 缺省（团队内优先、
>   空团队降级全库）、①`employee/match` RPC 新增。
> - 负载统计：`ITaskBoardStore` 无按 owner 查询接口 → 遍历团队汇总（团队数受配额封顶，
>   可接受；上量后再补 DAO 聚合）。成功率 P6 前取中性 0.5。

**P5 · 监督与容错（S34 + S35 + U8）**

- DDL：`dasep_task` 补列 `claimed_at INTEGER`、`due_at INTEGER`、`heartbeat_at INTEGER`、
  `sla_state TEXT`（ok/warn/overdue/reassigned/dead）；`claim` 时写 claimed_at+heartbeat_at
  （心跳由 P2 `task_report` 持续刷新）。
- **巡检器**（60s interval，`index.ts` timer 模式，卸载清理）：
  ① in_progress 且 heartbeat 超 `warnAfter`（默认 10 分钟）→ `sla_state='warn'` + Lead 身份群聊催办；
  ② 超 `reassignAfter`（默认 30 分钟）→ `release` + `sla_state='reassigned'` + 按 routingPolicy
  改派 Top-1（排除原 owner）；无候选 → `'dead'` + 上报真人聊天室；
  ③ owner 员工停用 / 会话失效 → 立即回收 release（修「owner 永久占用」）。
- **容错闭环**：`task_report` 携 error → retry_count+1，`< maxRetry`（默认 3）自动重投 dispatchTask；
  ≥ → `'dead'` + Lead 上报。mailbox 运行期 30s 周期 `recoverPending`（U8，复用 outbox timer 模式）。
- 验收：卡死任务自动 warn→催办→改派，不再永久 in_progress；失败任务有终态不悬空；
  坏 mailbox 消息不无限堆积；员工停用后其任务被回收。

**P6 · 进度快照 + 群聊实时化（S36 + U7）**

- RPC `team/statusSnapshot`：任务按状态聚合 + 每员工当前任务/stage/最后心跳/阻塞链
  （JOIN dasep_task × team_member × employee_session.active_task_id）。
- Lead 定期汇报：团队配置 `reportInterval`（quota JSON 扩展字段，默认关）→ 巡检器按间隔以
  **确定性文本**发快照到聊天室（不走 LLM 零成本；LLM 汇总后议）。
- U7：`TeamPanel` 5s 轮询 `statusSnapshot` + `teamChatList`（sinceId 增量游标）；
  前端 SLA 徽标（warn 橙 / dead 红）+ 进度快照面板。
- 验收：「现在什么进度」一句话有准确快照；群聊消息自动刷新、员工发言可见。

#### 7.3.3 U1–U10 修复落点映射

| U | 里程碑 | 一句修法 |
|---|---|---|
| U1 死代码 | P4 | roster 构建扩到全库 active 员工，「@非成员拉入」真实可达 |
| U2 毒丸 | P3 | markDone 进 finally + attempts≥3 终态 |
| U3 awaiting 悬挂 | P3 | 巡检扫 60s 超时 → Lead 兜底回执 + markFailed |
| U4 超长静默 | P3 | 截断投喂 + 聊天室回执提示 |
| U5 无 Lead 静默 | P3 | 回执「未设置 Lead」 |
| U6 管理零审计 | P1 | admin 类 RPC 全补 auditLog |
| U7 群聊不刷新 | P6 | 5s 轮询 + 增量游标 |
| U8 mailbox 运行期不重试 | P5 | 30s 周期 recoverPending |
| U9 disposed 丢回复 | P3 | agent/disposed 立即 flush |
| U10 配额无成本闸门 | 后议 | token/并发闸门等 dasep-entitlement 有运行时后对接（S24 已留接点） |

#### 7.3.4 构建与验证清单（每阶段收尾必跑）

1. 改 `dasep-storage` / `dasep-common` / `dasep-core` → `tsc -p tsconfig.json` 重编 dist（不改等于没改）。
2. 改 `dasep-desktop/host/*.ts`（assembly / employee-tools）→ **重启 DSH**。
3. 改模块前端 → `dasep-employee/frontend` 内 `node node_modules/vite/bin/vite.js build`
   + 重建 `dasep-desktop/dist` 两级；判据 `grep -r <新串> dasep-desktop/dist`。
4. 测试：`node --test tests/digital-employees.test.ts dasep-desktop/tests/digital-employee-store.test.ts dasep-desktop/tests/employee-session-service.test.ts dasep-desktop/tests/task-board-store.test.ts`（全绿基线 106+）。
5. 端到端：`node scripts/e2e-market-team.mjs`（P4 后扩展自主组群场景断言）。
6. 新列/新表：用旧库副本跑一次启动，验证 ensure 补列幂等。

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
- **Lead 协调能力盘点与后续规划**：本文 §7.2（已具备 / 缺失 / 不健全三张表）+ §7.3（S29–S36）

---

## 10. 杂项：群聊协调 / 授权 / 工作空间 十问实读（2026-10-29）

> **本节定位**：§7.2 盘点的是「Lead 能不能带团」这条主线的**零件齐不齐**；本节盘点的是
> **群聊场里的协作语义**——「谁负责 / 谁被允许执行 / 状态谁答 / 叫停谁接 / 越权谁批 / 文件写到哪」。
> 口径：以 P1–P4 已落地后的**当前源码**为准（不是看设计文档），坐标精确到 `文件:行`。
> 只做记录与判断，不改代码。

### 10.1 十问结论速查

| # | 用户提问 | 当前实现（代码实读） | 判定 |
|---|---|---|---|
| Q1 | 人发一条消息，**由谁负责**？其他员工不许执行 | 真人消息含 `@` → 每个被 @ 员工各落 1 任务（`ownerId`=被@人）+ `claim` + 定向投喂（`employee-rpc.ts:655-667`）；工具层 owner 双检（`employee-collab-tools.ts:191,235`）。未 @ 的员工**根本收不到消息**，因此「不许执行」是靠「不告知」实现的 | ⚠️ 可用但脆弱 |
| Q2 | **叫名字 / @ 某个员工，只能他回** | 只有被 @ 者的**任务会话**收到 `[任务派发·Lead] 标题`；其自然语言回复经 P3 回写进群（`employee-reply.ts:67`）。但被 @ 者**看不到原群上下文**（前面几条讨论它拿不到），只能看到任务标题 | ⚠️ 半闭环 |
| Q3 | 群里发任务，**Lead 怎么分配** | 无 @ → 投喂 Lead（`employee-rpc.ts:668-671`）→ Lead 回复 → 消费者：**取 `mentions[0]` 一个目标**，用 `planGoalTasks(真人原文)` 拆子任务全部塞给这一个人（`index.ts:394-418`）。**Lead 自己的拆解与分工方案被丢弃** | ⚠️ 单点，浪费 Lead 判断 |
| Q4 | Lead **直接 @ 某几个员工**分头干 | 不支持：消费者只取第一个 mention（`index.ts:397`）。真人侧支持多人 @（各一条），但每条都是**整段原文**（无拆分） | ❌ 缺 |
| Q5 | 人问「某任务现在什么状态」，**谁接** | 无 @ → 仍是投喂 Lead → Lead **没有任何读团队任务板的工具**（只有 `task_list_mine` 读自己名下，`employee-collab-tools.ts:255`）→ 只能凭上下文编。更糟：若 Lead 回复里带 @，消费者会**当成派活再建一批任务** | ❌ 缺 + 有副作用 |
| Q6 | **叫停**谁接、怎么调度 | `employee/interrupt` 只写 `dasep_employee_session.interrupted_at`（`employee-session-service.ts:303`），**全仓无任何消费者**（只被前端用来显示「已叫停」标签）；且只作用于 `chat` 维度，S37 的 `task` 维度会话完全不覆盖；Lead 无叫停工具 | ❌ 装饰性 |
| Q7 | 群里没有合适的人，**Lead 自动拉人** | U1 已修：roster 扩到「团队 ∪ 全库 active」（`index.ts:383-393`）→ @ 非成员会真 `addMember`（`index.ts:400-403`）；`team_form` 可按标签/关键词/负载组**新**群（`employee-collab-tools.ts:359-418`）。但**不能往已有群加人** | ✅ 拉人 / ⚠️ 只能新建 |
| Q8 | 员工越界申请文件权限，**Lead 能否评估并直接授权** | 审批管道在（`approval-store` 进程内 pending + `employee/approvalPending/Respond`），但：Lead 无审批工具、无策略评估、列表**不带 sessionId 过滤**（`employee-rpc.ts:996` 调 `listPendingApprovals()` 无参）、`respondApproval` **无归属校验**、120s 未答即驳回（`approval-store.ts:97`） | ❌ 缺（且越权面敞着） |
| Q9 | **群聊的工作空间**怎么弄 | 没有这个概念：`dasep_team` 有 `sandbox_mode/credential_scope` 列但**零消费**；员工建会话走 `dsh.create({})`（`employee-session-service.ts:226`）——不传 `workspaceId`/`cwd`，DSH 回落 `process.cwd()`（`session-controller/src/index.ts:139`，dev 下 = `vendor/deepseek-harness`，见 `scripts/dev-all.js:880`） | ❌ 缺 |
| Q10 | 员工**跨多个工作空间** / Lead **临时授权**工作空间 | 无任何机制。但 DSH 侧能力是齐的：`session.create` 接受 `workspaceId`/`cwd`，沙箱可写边界 = **会话 cwd**（`sandbox-policy/src/index.ts:168`），且支持 per-session 档位覆盖（`session.append('sandbox/mode',…)`，`sandbox-policy/src/session-mode.ts:54`）→ 属**没接线**，不是做不到 | ❌ 缺（有路可走） |

**一句话**：**Q1/Q2/Q7 有真实代码支撑，Q3 半残，Q4/Q5/Q6/Q8/Q9/Q10 全线缺失**。
而且缺的这几条共用同一个根因：**群聊只是一个「消息表 + 一个分派 if 分支」，不是消息总线**——
员工看不见群、群看不见任务真值、任务不认会话与目录，所以「谁负责 / 谁答 / 谁批」都无处落脚。

### 10.2 已具备（有代码，别重造）

| 能力 | 落点 | 说明 |
|---|---|---|
| **任务归属排他（工具层）** | `employee-collab-tools.ts:189-192,233-236,267` | `task_report`/`task_complete` 校验 `task.ownerId === 自己`；`task_list_mine` 只列自己名下。**别人拿不到 taskId 也改不了**——这是「不许越权执行」目前唯一真正生效的一层 |
| **@ 定向分派（真人 → 员工）** | `employee-rpc.ts:643-667` | `parseMentions` 最长前缀匹配（`chat-router.ts:26`）→ 每人一条任务 + claim + `dispatchTask`（落 `task` 维度会话，`employee-mailbox-service.ts:111-124`） |
| **Lead 收到任务意图** | `employee-rpc.ts:668-686` | 无 @ → `notifyTaskIntent`（`mailbox kind='task-intent'`）→ 投给 Lead 主线会话 + 登记 `dasep_lead_intent(awaiting)` |
| **Lead 回复捕获 + 落板** | `host/dasep-employee-assembly.ts:556-565` + `index.ts:347-494` | `agent/assistant-stream` 聚合 → `markReplied` → 2s 消费者：含 @ 落板指派，无 @ 作讨论回发 |
| **Lead 自动拉人（U1 已修）** | `index.ts:383-403` | roster 扩池后「@ 非成员 → addMember」可达，并在群里播报「已创建任务…指派 @XX」 |
| **Lead 自主组群** | `employee-collab-tools.ts:359-418` | `team_form`：匹配选人 → `teams.upsert`（受 quota 校验）→ 群里播报分工；非 Lead 调用被 execute 双层拒 |
| **员工回复回群（P3）** | `employee-reply.ts` + host `flushReply` | 含防双发（会话有 awaiting 意图 → 跳过，交消费者）与 U9 `agent/disposed` 补偿 |
| **不丢不重的投递底座** | `employee-mailbox-service.ts` + outbox 2s 消费者 | mailbox 落盘 queued、失败留队、重启重投；IM 回发 outbox 同款 |
| **任务板真值（DAG/CAS/检查点）** | `dasep_task`（`digital-employee-schema.ts:198-217`）+ `task-board-store` | `blockedBy` 串 DAG、`revision` CAS、`checkpoint/retry_count/last_error` |
| **审计双记** | `dasep_audit` + `employee/auditList` | 员工动作记 `employeeId` + 发起 `userId`（管理 RPC 的 U6 也已补） |

### 10.3 待实现缺口（G1–G12，含证据与影响）

| # | 缺口 | 证据 | 影响 |
|---|---|---|---|
| **G1** | **群消息对员工不可见** | `notifyTeamChat`（`employee-mailbox-service.ts:140`）**全仓零调用**；员工会话无任何读 `dasep_chat_message` 的工具（协作工具全集只有 6 个，`collab-contract.ts:22,42`） | 「群」对员工只是**单向投喂口**。@A 之后 B 完全不知道群里在讨论什么；Lead 说「请在聊天室跟进讨论」是自己给自己说 |
| **G2** | **Lead 只能指派一个人，且不用 Lead 的拆解** | `index.ts:397-398`：`target = mentions[0]`；子任务来自 `planGoalTasks(intent.originalText)`（真人原文，按换行/编号/顿号拆，`task-router.ts:29`） | 「@ 某几个员工分头干」做不到；Lead 的推理（谁适合哪块）被系统丢弃，拆解质量取决于用户有没有打序号 |
| **G3** | **没有任务状态读取面** | 员工侧：只有 `task_list_mine`（本人）；Lead 侧：同一个（且它通常没有 owner 任务）。`employee/taskList` 是**前端 RPC**，不是工具 | 人问「进度如何」→ Lead 只能编；也无法回答「谁在做什么 / 卡在哪」 |
| **G4** | **「查状态」与「派活」共用 `@` 这一个信号** | `index.ts:395-439`：回复里出现 @ 即无条件 `taskBoard.create` | 状态查询、催办、讨论里点到名字 → **误建任务**（标题=达人原文，重复堆积）。无意图分类、无幂等 |
| **G5** | **叫停无效** | `interrupted_at` 唯一读者是 `interruptState` RPC（给 UI 显示标签）；`dispatchTask`/`sendTaskChat`/工具 execute 都不看它；`interrupt` 只写 `chat` 维度（`employee-session-service.ts:303`） | 「叫停」= 界面上一行灰字。任务型会话照跑，投喂照发；Lead 也没有叫停入口 |
| **G6** | **任务 ↔ 会话无归属，回写落「第一个团队」** | `employee-reply.ts:88-90`：`myTeams[0]`；`team_chat_say`（`employee-collab-tools.ts:338`）同款 | 一个员工属多个团队时，A 群的任务回复会出现在 B 群；没有 `active_task_id` 可反查（§7.3.2 P3 备注里主动延后了） |
| **G7** | **群聊非实时** | `useTeamChat.ts` 只在挂载/切团队时 `load()` 一次，无轮询无 SSE；`TeamChat.tsx` 无刷新按钮 | 员工/Lead 的回写要**手动重开页面**才看见（U7 未修，P6 才做） |
| **G8** | **群聊没有 mention 交互，也没有结构化元数据** | `dasep_chat_message` 只有 `content` 文本（`digital-employee-schema.ts:255-266`），无 `kind`/`mentions`/`reply_to`；`TeamChat` 输入框无 `@` 候选弹层 | 人必须**手打准确员工名**（错一个字 → 静默降级为「无 @」→ 走 Lead，可能被误判成任务）；消息里看不出「这条已指派给谁」；系统回执只能冒充 `human`（zero-UUID，`employee-rpc.ts:258`） |
| **G9** | **员工没有工作空间** | `dsh.create({})`（`employee-session-service.ts:226`）→ `defaultCwd = process.cwd()`；dev 下 DSH 进程 cwd = `vendor/deepseek-harness`（`scripts/dev-all.js:880`）→ **员工会话的沙箱可写边界就是 DSH 安装目录** | 员工写不进用户的工作空间；反过来能改到 harness 源码树。群附件也只是 `📎 名字 (大小)` 文本行（`TeamChat.tsx:37`），不是真文件，员工拿不到 |
| **G10** | **per-employee / per-team 权限字段全死** | 员工 `sandboxMode`（默认 `workspace-write`，`employee-store.ts:265`）、`credentialScope`、`memoryScope`、`contextMode`；团队 `sandboxMode`/`credentialScope`——**全部只有读写，没有消费点** | 员工的「权限档」实际继承全局单值：`sandbox-mode-store` 的 `current` 是**进程级单变量**（`sandbox-mode-store.ts:22`，名字叫「当前会话档」但实现是全进程）。⇒ 一个人（或一个员工）切到「完全控制」，**所有员工一起放开** |
| **G11** | **审批链路缺「代理审批」** | Lead 无审批工具；`employee/approvalPending` 调 `listPendingApprovals()` 无参（跨会话串）；`respondApproval(id, allow)` 不校验调用者身份（`approval-store.ts:248-270`）；120s 超时即 `rejected` | 员工越界只能弹给真人；多员工并发时弹条混在一起分不清是谁；「Lead 评估后授权」没有落点 |
| **G12** | **无监督/心跳/改派/快照** | `dasep_task` 无 `claimed_at/heartbeat_at/due_at/sla_state`（DDL 见 `digital-employee-schema.ts:198`）；`supervisorTimer`（`index.ts:500`）只做 U3 awaiting 超时 | 任务卡死无人知；员工停用/会话失效后任务永久占用；P5/P6 未开工 |

### 10.4 需优化（不健壮，U11–U20）

| # | 问题 | 证据 | 后果 / 修法方向 |
|---|---|---|---|
| **U11** | **意图重试会重复落板** | `index.ts:404-463`：建任务在 `markDone` 之前；中途抛异常 → 下轮 `attempts+1` 重跑**整段** | 同一意图可能建出两三套任务。修法：意图表加 `result_json` + 幂等键（`intentId` 派生 taskId），或先写「已落板」再投递 |
| **U12** | **同一消息重复 @ 会重复建任务** | `employee-rpc.ts:657`：无 messageId 幂等 | 用户改个字重发 / 网络重试 → 任务翻倍。修法：任务上加 `source_message_id` 唯一约束 |
| **U13** | **系统回执冒充真人** | `SYSTEM_USER_ID` zero-UUID + `senderKind:'human'`（`employee-rpc.ts:258,674-680`） | 审计里无法区分「真人说的」与「系统提示」；导出聊天记录会误读。修法：`sender_kind` 加 `system` |
| **U14** | **团队归属取 `myTeams[0]`** | `employee-reply.ts:90`、`employee-collab-tools.ts:338` | 依赖 `teamStore.list()` 顺序，多团队场景静默错群。修法：任务/会话携带 `teamId`（G6 同源） |
| **U15** | **400 字硬阈值** | `employee-rpc.ts:646-647` | P3 已补「截断 + 回执」，但阈值是拍脑袋：结构化长需求必被腰斩。修法：按 token 预算截断，或分段投递（前 N 字 + 「继续」令牌） |
| **U16** | **人名靠字符串前缀匹配，无消歧** | `parseMentions`（`chat-router.ts:26`） | 错别字 / 改名 / 同名 → 静默变「无 @」→ 走 Lead，可能被 G4 误判成派活。修法：消息落 `mentions` 结构化列（由前端选择器产出），文本解析只作兜底 |
| **U17** | **工具失败全部 return 文本，不抛** | `employee-collab-tools.ts:93-96` | 模型侧可纠正，但**上层无法告警/统计**；「员工一直失败」只能靠人工翻审计。修法：结构化 `{ok:false}` + 计数到审计，超阈值群内可见 |
| **U18** | **`team_form` 撞 quota 时把 storage 错误原样丢给模型** | `teams.upsert` 内 `throw 团队配额超限`（`employee-store.ts:457-464`） | 模型看到「[dasep-storage] 团队配额超限」容易胡乱重试。修法：工具内先读 quota 判，给出「改为把某人加进现有群」这类可行动提示 |
| **U19** | **「Lead 意图」与「个人任务」二选一，判据单一** | `employee-rpc.ts:432-454`：`teams.find(t => t.leadEmployeeId === employeeId)` 命中即按 Lead 意图处理 | 一个员工同时是 A 团队 Lead、又在 B 团队当普通成员时，真人单聊给它派**普通活**会被当成 A 团队的意图 → 在 A 群播报无关任务 |
| **U20** | **无并发/成本闸门、无「谁在做什么」** | quota 只有 4 个数量上限（`quota.ts`，DAO 已执行）；无 token/并发/时长 | 团队一放量就烧钱；M9 快照仍缺（P6） |

### 10.5 建议的补齐路径（按依赖排序，可直接落 S 编号）

**① 群消息升级为「消息总线」（解 Q1/Q2/Q4/Q8 的共同底座）**

- `dasep_chat_message` 补列：`kind`（`text`/`system`/`assign`/`status`）、`mentions`（JSON 员工 id 数组，**由前端选择器产出**）、`reply_to`、`task_ids`（JSON）。
- 分派逻辑从 `teamChatSend` 的 if 分支里**抽出来**成「消息事件处理器」（一次写入 → UI / 员工可见性 / 分派三处消费）。现在的写法把「写库」与「分派」耦合在一个 RPC handler 里，IM 入站与工具写入都不触发分派——短期是对的，长期是分叉。
- 排他执行补一层：任务加 `exclusive`（默认 true），非 owner 调用工具已拒（在），**再补「非 owner 不得 claim」**（现在员工没 claim 工具，一旦给 Lead 加 `task_assign` 就要同步加锁）。

**② Lead 工具化派单与查询（解 Q3/Q4/Q5）**

新增三个 Lead 专属工具（与 `team_form` 同分组 `EMPLOYEE_LEAD_TOOL_IDS`，按 `kind` 过 wire + execute 兜底）：

| 工具 | 语义 | 为什么必须工具化 |
|---|---|---|
| `task_assign(targets[], subtasks[])` | 显式「子任务 → 员工」二元组批量落板 + claim + 投递 | 现在靠**解析自然语言里的 @** 来猜分工，既丢 Lead 的拆解，又会把「讨论中点到名字」误判成派活 |
| `team_task_status(teamId?)` | 读任务板聚合（按状态/owner/heartbeat） | Lead 现在**读不到任何团队任务**，一问进度就编 |
| `task_cancel(taskId, reason?)` | 叫停并回收（`release` + `sla_state='cancelled'` + 群里播报） | 叫停现在只是 UI 标签 |

配套：**文本 @ 解析降级为兜底**——Lead 回复只有在**没有任何工具调用**时才走旧解析路径，且此时 @ 只当「讨论对象」，不再建任务（消 G4 误建）。

**③ 群上下文对员工可见（解 G1）**

两条路，建议先做便宜的：
- **注入式**：`TEAM.md` 段已存在（`employee-state-store.ts`），让 `task_complete`/`TaskBoard` 变更时 `rewriteTeamState` 同步刷新「进行中/已完成」；员工每轮就能看到团队在做的事（零新表、零新工具）。
- **工具式**：`team_chat_read(limit?, before?)` —— 员工主动翻群。要配 wire 白名单（同协作工具常驻）与 2000 字预算。

**④ 叫停真生效（解 Q6/G5）**

- 落点在 `dispatchTask` / `sendTaskChat` / 工具 execute 三处**入口检查** `interrupted_at`（最便宜，先止血）；
- 真叫停还要打到 DSH 会话：会话维度改用 `chatKind`+`sessionKey` 双键（现在只查 `chat`），并对**运行中的 turn** 走 DSH 的中断通道；
- 给 Lead 一个 `task_cancel`（见 ②）作为「群里的叫停入口」。

**⑤ 工作空间与授权（解 Q9/Q10/G9/G10/G11）**

DSH 侧能力核对结论（都可直接接）：

| 需要 | DSH 现有能力 | 落点 |
|---|---|---|
| 员工绑定工作空间 | `session.create({ workspaceId \| cwd })`（`session-controller/src/index.ts:687-694`） | `openChatImpl` 把 `employee.workspaceId`（新列）或 `team.workspaceId` 传进去，替换现在的 `create({})` |
| 「群聊的工作空间」 | 同上（团队级 workspace 一列搞定） | `dasep_team` 已有 `sandbox_mode` 死列，**同批加 `workspace_path`（或 workspaceId）**，`ensureDigitalEmployeeSchema` 幂等补列 |
| 跨多个工作空间 | 一条会话 = 一个 cwd（沙箱边界 = 会话 cwd，`sandbox-policy/src/index.ts:168`） | **员工 × 工作空间 = 多会话**：`sessionKey = ${taskId}@${workspaceKey}`；不要指望一条会话跨两个根 |
| Lead 临时授权某个工作空间 | ① 建一条绑定该 workspace 的新会话 + 把任务派进去（**推荐**，边界清晰、可撤销=关会话）② `session.append('sandbox/mode', {mode})` per-session 提档（`session-mode.ts:54`）——**只改档位不改边界**，等于「完全访问」，慎用 | 授权 = 任务上的 `writeScopes`（已有列、**现在纯死字段**）+ 会话 cwd 组合；`writeScopes` 从「重叠警告预留」升级为「允许写的目录白名单」 |
| 员工越界的审批 | 审批仍走 skill-guard `ask` → `approval-store` | 若要「Lead 代批」：给 Lead `approval_list` / `approval_decide` 工具，**服务端限定「只能看/批本团队成员会话的 pending」**，`listPendingApprovals` 补 sessionId 过滤（现在无参）、`respondApproval` 补调用者校验；审计记 `actorKind='employee', employeeId=leadId`（双记口径不变） |

> ⚠️ 关键前置：`sandbox-mode-store` 是**全进程单值**（`sandbox-mode-store.ts:22`）。在把它改成 per-session 之前，
> 「给某个员工单独调档」在实现上是**改所有员工**——这是 Q10 最容易踩的坑。

**⑥ 监督与快照（P5/P6，解 G12/Q5 的「谁在做什么」）**

沿用 §7.3.2 P5 设计即可，唯一调整：**心跳要由工具自动打**（`task_report` 已写 checkpoint，顺手写 `heartbeat_at`），
不要指望模型记得报告；`team_task_status` 与 `statusSnapshot` 共用同一聚合函数（一个给 Lead 工具，一个给前端面板）。

### 10.6 顺手记录（做这些改动时必然踩到的坑）

1. **改 `host/*.ts` 必须重启 DSH**；改 `dasep-storage`/`dasep-common` 必须 `tsc` 重编 dist——「改了没生效」十次有九次是这两条。
2. **新表/新列**必须同时进 `ensureDigitalEmployeeSchema` 的「首建 exec 列表」与「后半段补建分支」（§7.3 的 P3 备注已记一次踩坑）。
3. **工具分组**：新增 Lead 工具要进 `EMPLOYEE_LEAD_TOOL_IDS`（**不进** `EMPLOYEE_COLLAB_TOOL_IDS`），且 light 档豁免要用 `EMPLOYEE_COLLAB_TOOL_ALL`；装配层按 `kind` 摘、execute 内再兜一层——两层都不许省（`collab-contract.ts:35-51`）。
4. **`dasep_chat_message.content` 上限 2000**（`REPLY_MAX_CHARS`）；回写已截断，新加的结构化字段别按这个长度想当然。
5. **`teamStore.list()` 顺序**是当前多处「取第一个」的隐含依赖（U14），改排序会连带改行为。
6. 本机并行改动较多，改 `host/dasep-employee-assembly.ts` 或模块前端前先 `git status`。

---

## 11. 三个「最该先修的不健壮点」修复记录（2026-10-29 实做）

§10 盘出 12 个缺口后，先落地了最伤的三条（其余仍在 §10.4 的清单里）。三条都是「静默失效」型——
代码看着有，运行时等于没有。

### 11.1 员工看不见群 → 补「读」的能力 + 投喂带前文

**病灶**：`notifyTeamChat` 全仓零调用，员工侧只有 `team_chat_say`（写）没有读。被 @ 的员工拿到的
第一条消息就是「[任务派发·Lead] 标题」，群里前面讨论过什么它完全不知道；Lead 那句
「请在聊天室跟进讨论」对员工是空话。

**改法**（两层，缺一层都不算修好）：

| 层 | 落点 | 说明 |
|---|---|---|
| 拉（主动） | `team_chat_read` 工具 | `collab-contract.ts` 加进 `EMPLOYEE_COLLAB_TOOL_IDS`（自动享三轴豁免：能力轴 `keepCollabTools` / 轻档 `EMPLOYEE_COLLAB_TOOL_ALL` / 身份轴 `exec.agent` 反查）；`employee-collab-tools.ts` 实现，只读、只能读自己所属团队，默认 20 条可调 1–50 |
| 推（被动） | `chatDigest()` | `dispatchTask` / `notifyTaskIntent` 投喂时附「团队最近讨论」（8 条 × 每条截 200 字）。摘要随 payload 落盘，`recoverPending` 重投时原样带上 |

配套把 `team_chat_say` / `team_chat_read` 的选团队逻辑抽成 `pickTeam()`（多团队必须显式 `teamName`，
避免 A 群的话落到 B 群）。协作协议 prompt 段加第 ④ 条：「不确定前文先用 `team_chat_read`」。

**为什么不做「广播给全员」**：群消息广播会让 N 个员工同时被唤醒跑一轮（cost 爆炸），
且「谁负责」的边界反而糊掉（被广播的人也会想回话）。读=按需，是更便宜的解法。

### 11.2 沙箱档从「进程级单值」改成「按会话」

**病灶**：`sandbox-mode-store` 只有一个 `current`，注释写「当前会话」，实际全进程一个值。
一个窗口（或一个员工）切「完全控制」，所有会话一起放开；`dasep_employee.sandbox_mode` /
`dasep_team.sandbox_mode` 两个字段**没有任何消费点**，因为 store 装不下「按员工」。

**改法**：`defaultMode` + `Map<sessionId, SandboxMode>`，API 全部保留 sessionId 可选
（不传 = 读/写默认档，兼容设置页 / 首条提问前会话未建 / assemble 拿不到 agent 三种场景）。

| 消费点 | 改动 |
|---|---|
| `dasep-tools-controller` RPC | `sandbox/setMode` 收 `sessionId`；前端 `setSandboxMode(mode, sessionId)` |
| `dasep-capability#resolveTurnCapability` | `getSandboxMode(sessionId)` |
| `dasep-prompt#buildRuntimeContextText` | 加 sessionId 参，`Current permission` 按会话 |
| `dasep-auto-tool-profile` | `profilePin(sessionId)`（矩阵 `toolProfile.byMode` 按会话取） |
| `skill-guard/guards` | `currentMode(facts.sessionId)` |
| `skill-guard/tool-hiding` | `desiredFor(agent)` 用 agent 的 sessionId；订阅回调带 sessionId 日志 |
| `dasep-business` 导出工具 | 只读档判定按会话（否则「会话 A 只读」时导出仍放行） |
| `employee-session-service` | 建/复用员工会话时 `setSandboxMode(员工档 ∩ 团队档, sessionId)` —— **per-employee 字段从此真正生效** |

三条语义约束：
1. **团队 `sandbox_mode` 是「只收窄」上限**：团队 read-only，员工配完全访问也只按 read-only。
2. 员工/团队都读不到合法值 → **不写**，会话回落默认档（不擅自放宽或收紧）。
3. `'none'`（员工设置弹窗的「无权限」历史选项）**映射成 `read-only`**。此前它按脏值丢掉 →
   回落 workspace-write，等于「点了无权限反而给写权限」，这是顺手修掉的越权面。

⚠️ 行为变化（预期内）：员工会话现在用**员工档**（建员工默认 `workspace-write`），
不再跟随聊天窗口的「默认操作权限」。想给员工更宽/更窄，去员工设置里改，别指望切窗口。

### 11.3 Lead 意图消费幂等（任务不再翻倍）

**病灶**：消费者 `takePending → 建任务 → chat 播报 → markDone`，中途任何一步抛异常，
`markDone` 就落不下；attempts<3 时下一轮整段重跑 → **同一批子任务被重复创建**（任务板翻倍、
员工被重复派活、群里重复播报）。

**改法**：`dasep_task` 加 `source_key`，`(team_id, source_key)` 唯一（partial index，NULL 不参与）；
`TeamTaskInput.sourceKey` / `ITaskBoardStore.findBySourceKey`；消费者用
`lead-intent:<intentId>:<子任务序号>` 作键：

- 命中既有 → 跳过 `claim` + `dispatchTask`（上一轮已派过）；
- 全部命中 → **不再播报**聊天室（避免刷屏）；
- 并发撞唯一索引 → 回查当幂等命中，不当失败。

人工/普通工具建任务不带 `sourceKey`（保持「允许同名」）。老库由
`ensureDigitalEmployeeSchema` 幂等补列 + **无条件重建唯一索引**（ALTER 补列不会带索引）。

### 11.4 验证

- `tsc`：`dasep-common` / `dasep-storage` / `dasep-core` / `dasep-business` / `dasep-employee` /
  `dasep-skill-guard` 全部通过；`dasep-desktop` 的 `tsconfig.json`（前端）与
  `tsconfig.host.json`（host，此前从没被检查过）都干净 —— 顺手修了两个历史类型错：
  `EmployeeCapability.employee` 缺 `kind`、`connector-market#updateInstance` 未判空。
- 回归：`tests/employee-sandbox-and-idempotency.test.ts`（8 例）——档位隔离 / 回落 /
  清档 / 空白 sid / 非法值 / 订阅签名 + 幂等建任务 / 不同键各一条。
- 前端产物：`vite build` 重建 `dasep-desktop/dist`（**改完前端不重建 = 跑的还是旧包**）。
- ⚠️ **生效还需重启 DSH**（`host/*.ts` 与模块 dist 都是启动时加载）。

### 11.5 这三条修完后，仍然没做的（按性价比排序）

1. **Lead 三工具**（`task_assign` / `team_task_status` / `task_cancel`）：Q3/Q4/Q5 的共同解，
   也是「Lead 只能编状态」的唯一解。**下一步就做这个**——`team_task_status` 与前端面板共用
   一个聚合函数，别各写一份。
2. **审批归属校验**：`listPendingApprovals()` 仍无 sessionId 过滤（多员工审批串在一起）、
   `respondApproval` 仍无归属校验。**前置已完成**（§11.2 的 per-session 档位），现在可以把
   「pending 归属到会话 → 会话归属到员工」串起来了。
3. **叫停落地**：`interrupted_at` 仍只有 UI 读者；至少要在 `pre-step` / `sendChat` 前检查一次。
4. **工作空间**：`dasep_team.workspace_path` 仍未加，员工会话仍 `create({})`（cwd = DSH 进程 cwd）。
   跨空间 = 员工 × workspace 多会话（`sessionKey` 加空间后缀），不是一条会话多根。

## 12. Lead 三件套 + 审批归属校验（2026-10-29 实做，接 §11.5 的 1、2）

§11.5 列的四条里，第 1、2 条已经做完。这两条是同一个问题的两半：**Lead 没有手（派活/看板/叫停），
也没有嘴（拿不到、批不了员工卡在审批上的请求）**，所以它在群里的所有「我来安排」都只能变成一句话。

### 12.1 Lead 三件套：`task_assign` / `team_task_status` / `task_cancel`

**此前 Lead 的动作空间只有 `team_form`（组群）**。派活靠一条歪路：Lead 在回复里 @ 某人 →
`leadIntentTimer` 取 `mentions[0]` → 用 `planGoalTasks(真人原文)` 拆子任务。三个后果：

1. 只能派给**一个人**（`mentions[0]`），「@ 两个员工分工」直接丢掉后一个；
2. 子任务来自**真人原话**的机械拆解，Lead 自己的分工方案（谁做哪块）**完全不入库**；
3. 「问任务什么状态」→ Lead 手上没有任何读全队的工具（`task_list_mine` 只读自己名下）→ 只能编。

**三个工具**（`EMPLOYEE_LEAD_TOOL_IDS`，装配层按 `kind !== 'lead'` 从 wire 摘除，execute 内再校验一层）：

| 工具 | 入参 | 行为 |
|---|---|---|
| `task_assign` | `tasks[{assignee,title,description?,after?}]`（1–8 条）+ 可选 `teamName` | 按名字解析在职员工 → 不在团队则 `addMember` 拉进来 → 建任务（`ownerId`）→ `claim` 进 in_progress → `dispatchTask` 投喂该员工的任务会话（带团队最近讨论）→ 聊天室播报分工 + 审计。单条失败不影响同批其它条（返回逐条失败原因） |
| `team_task_status` | 可选 `teamName` / `includeCompleted` / `limit`（1–80） | 只读：全队任务 + owner 名 + 进度 note/stage + 失败归因 + 是否已叫停，按「进行中 → 待认领 → 已结算」排序。**没有副作用**（旧路径下 Lead 回答里带 @ 会被当成派活再建一批任务，这条彻底堵掉） |
| `task_cancel` | `taskId` + 可选 `reason` | CAS 置终态 + 标记叫停 + 写原因进 checkpoint → 给负责人发停止通知（`mailbox.send`）→ 聊天室播报 + 审计。已完成/已叫停不重复处理 |

**两道身份闸门**（`leadTeamOf()`）：① `kind === 'lead'`；② 目标团队的 `leadEmployeeId` 必须是自己
—— 一个员工可能在 A 队是 Lead、在 B 队只是成员，`pickTeam()` 只看「我是成员」，B 队的活不许它派。

**「叫停」为什么复用 `completed` 而不是第四种 status**：`dasep_task.status` 带
`CHECK (status IN ('pending','in_progress','completed'))`，SQLite 放宽 CHECK 必须重建表（有外键 + 两个索引），
代价远大于收益。改法：加 `cancelled_at INTEGER` 列，`status='completed' AND cancelled_at IS NOT NULL`
即「已叫停」。终态天然不可 claim（claim 只收 pending）、不可 progress（只收未结算），语义自洽；
UI 与统计按 `cancelledAt` 渲染「已叫停」，不会把叫停伪装成完成。

**为什么还要喂 prompt**：只加工具不加协议段，Lead 拿到「把 X 做了」照样可能只回一句话。
`buildCollabProtocolSection()` 新增 `selfIsLead` 入参（host 从 `cap.employee.kind` 取），为 Lead 追加
五条动作纪律：先看板再派 → 派完播报 → 问进度先查板 → 没人就组群/直接拉人 → 自己也能接活但优先分出去。
普通员工的协议段一字不变（写了会让它去调自己没有的工具）。

### 12.2 审批归属校验：`respondApproval(id, allow, sessionId?)`

**病灶**：`respondApproval(id, allow)` 只认 id —— 谁拿到 id 都能批。多会话/多员工并发时，
A 会话的授权条可以把 B 会话挂起的请求批掉（甚至批成「允许」）。`listPendingApprovals(sessionId?)`
本来支持过滤，但**回应侧完全没有归属概念**，单靠列表过滤挡不住。

**改法**：

| 层 | 改动 |
|---|---|
| `approval-store` | `respondApproval` 返回 `ApprovalRespondOutcome`（`{ok:true}` / `{ok:false, reason:'not-found'\|'session-mismatch'}`）；带 `sessionId` 且不匹配 → **不消费**（ask 仍挂在原会话，等它自己的条或 120s 超时），绝不替别人放行/拒掉 |
| `dasep-tools` RPC | `approval/respond` 收可选 `sessionId` 并透传；日志区分 `ok/reason`，`session-mismatch` 与「已失效」两种文案分开（否则排查多会话问题全是噪音） |
| 前端 `approvalPendingStore` | `respondApproval(id, allow, sessionId?)`；`PermissionAskBar` 传**自己那条** sessionId。**刻意不从 pending 缓存反查归属**——那样「拿别人的 id 反查出别人的会话」等于没校验 |
| `employee/approvalRespond` | 同样收可选 `sessionId`；不传 = 管理台代批（保持旧语义） |

`employee/approvalPending` 也加了可选 `sessionId` 过滤（管理台默认仍是全量汇总视图）。
任务中心的「等待中」桶继续走全局列表——它只展示、不回应（回应的是另一套业务审核单
`approval/ticket-*`），不构成越权入口。

### 12.3 验证与仍有边界

- `tsc`：`dasep-common` / `dasep-storage` / `dasep-core` / `dasep-employee`(backend) /
  `dasep-desktop`(前端 + `tsconfig.host.json`) / 员工模块前端 全部通过。
- 新回归 `tests/employee-lead-tools-and-approval.test.ts`（8 例）：参数校验 3 例 + Lead 协议段 1 例 +
  任务板叫停 2 例（pending/in_progress 两态叫停、`cancelledAt` 落地、已结算再叫停被拒、陈旧 revision 被拒）+
  审批归属 2 例（不匹配不消费 / 匹配才 settle / 不带 sessionId 的全局入口仍可用）。
- 前端产物：员工模块 `frontend/dist` 与 `dasep-desktop/dist` 都已 `vite build` 重建。

**仍然没做**（顺序即性价比）：

1. **员工会话的审批没人看得见**：员工跑在无 UI 的任务会话里，`approval/request` 挂起后 120s 静默按拒绝处理。
   归属校验只是把「谁不能批」立住，**「谁能批」还空着**——下一步应给 Lead 加
   `team_pending_approvals` + `approval_decide`（带策略评估：只自动放行「团队工作区内写」这类低危项，
   越界/命令类仍上抛真人）。前置已完成（§11.2 的 per-session 档位 + 本节归属链）。
2. **叫停只到状态层**：`task_cancel` 置终态 + 通知负责人，但**打不断正在跑的那一轮**
   （`interrupted_at` 仍只有 UI 读者，且只管 chat 维度）。落点：`sendChat` 投喂前 + `pre-step` 各查一次，
   并按 `taskId` 找到对应任务会话直接 cancel。
3. **`task_assign` 无幂等键**：同一批反复派会重复建任务（Lead 自己决定要不要这么干，工具不拦）。
   若要防抖，给 create 传 `sourceKey = manual:<leadId>:<hash>`——但会牺牲「同名重派」的合法场景，
   暂不加。
4. **工作空间**：`dasep_team.workspace_path` 仍未加，员工会话仍 `create({})`（cwd = DSH 进程 cwd）。
   跨空间 = 员工 × workspace 多会话（`sessionKey` 加空间后缀），不是一条会话多根（§10.4）。

## 13. 员工会话的审批：从「没人看得见」到「任务板可操作 + Lead 可代批」（2026-10-29）

§12.3 的「仍然没做」第 1 条（员工会话的审批没人看得见）已落地。这条不改任何策略规则，
补的是**归属与出口**——把一条只有 `{sessionId, toolName, reason}` 的裸 ask，
变成「哪个员工、为哪个任务、在哪等着、还剩多久、谁能批」的可决策对象。

### 13.1 三个断点（此前为什么形同不存在）

| 断点 | 事实 |
|---|---|
| 看不见 | 员工跑在**无 UI 的任务会话**里，`approval/request` 挂起后只有聊天窗的 `PermissionAskBar` 会展示——而那个会话根本没有聊天窗 |
| 等不及 | `APPROVAL_ASK_TIMEOUT_MS = 120s`，超时**静默按拒绝** settle；人就算立刻打开任务板，也来不及 |
| 认不出 | 前端只拿到 `sessionId`，没有 `sessionId → 员工/任务` 的映射 ⇒ 即使列出来也只是 5 个 UUID |

### 13.2 归属 enrich（`employee-approvals.ts`，新文件）

`createEmployeeApprovalService({ sessions, employees, teams, taskBoard })` 一次性提供：

- `list(filter?: {teamId?, employeeId?})` → `EmployeeApprovalItem[]`（等得最久的排前）；
- `get(askId)`；
- `decide({askId, allow, by})`。

归属解析：`sessionId → dasep_employee_session`（`getBySession`）→ 员工 → **任务**（`chatKind='task'`
时 `sessionKey` 就是 `taskId`）→ 团队。

- 任务会话：`teamId = task.teamId`（**按任务归属，不按员工多团队猜**）；
- 非任务会话：仅当员工只属于**一个**团队时才落 teamId，多团队一律 `null`——宁可任务板看不到，
  也不把 A 团队的授权挂到 B 团队下。
- 解析失败（库异常 / 会话未登记）→ 降级成「无归属」，**不让整个列表挂掉**。

### 13.3 谁能批：`autoDecidable` 策略

判定只看两个**结构化字段**，不看 `reason` 文案（模型写的自然语言不可靠）：

```
autoDecidable = !ask.escalation && toolName ∈ {write, edit, str_replace_editor, notebook_edit, apply_patch, multi_edit}
```

| 决策者 | 可批范围 | 说明 |
|---|---|---|
| 真人（任务板） | 全部 | 人是最终授权者；高危项只做红色提示，不拦人 |
| Lead（`approval_decide` 工具） | 仅 `autoDecidable` | 越界提权 / 命令 / 网络类返回 `forbidden`，提示「交给真人」 |

⚠️ **`escalation` 缺省是 `true`**（`askForApproval` 的 fail-safe：认不出来源就当提权）。
所以任何「模拟策略询问」的调用/测试都必须显式传 `escalation: false`，否则一律被判成高危。

### 13.4 任务板（人这一侧）

`TaskBoard.tsx` 的「进行中」tab 新增**等待授权**区块：5s 轮询 `employee/approvalPending({teamId})`，
每条显示「员工 · 工具 · 任务标题 · 原因 · 剩余时间」+ 允许/拒绝；任务行上同时标
`⚠ 等待授权（工具名）`，把「任务停滞」和「在等权限」区分开。只在进行中 tab 轮询（历史是只读台账）。

RPC 侧 `employee/approvalPending` 支持三种过滤（`sessionId` / `teamId` / `employeeId`，都不传 = 全量），
有聚合服务时返回 enrich 形状，没有时回落裸 `listPendingApprovals`（向后兼容）。

### 13.5 30 分钟窗口：`markHeadlessSession`

`approval-store` 新增「无 UI 会话」登记表（进程内 `Set`，**同步、零 IO**，因为它在授权通道的关键路径上）：

- `markHeadlessSession(sessionId, on)` —— 员工模块在**建会话成功后**登记；启动时按
  `sessionStore.listAllSessionIds()` **预热**（否则重启后老任务会话仍按 120s 被拒）；
- `HEADLESS_APPROVAL_TIMEOUT_MS = 30 * 60_000`；
- `ApprovalAskView` 新增 `expiresAt`（= askedAt + 实际窗口），前端倒计时**必须读它**，
  别再写死 120s（`PermissionAskBar` 已改为优先 `expiresAt`、缺失时回落本地常量）。

超时语义仍是 fail-closed（30 分钟没人理 → 按拒绝）。`askForApproval` 另留 `timeoutMs` 出口给特殊场景。

### 13.6 Lead 这一侧：两个新工具

`EMPLOYEE_LEAD_TOOL_IDS` 现在**六个**：`team_form` / `task_assign` / `team_task_status` /
`task_cancel` / `team_pending_approvals` / `approval_decide`。

| 工具 | 入参 | 行为 |
|---|---|---|
| `team_pending_approvals` | `teamName?` | 只读：本队挂起的授权，逐条标「✅可代批」或「⛔必须真人 + 原因」，附已等时长 |
| `approval_decide` | `askId` / `allow` / `reason?` | 先校验「这条请求属于我担任 Lead 的团队」（`item.teamId ∈ myLeadTeams`）→ 策略闸门 → `decide` → 审计 `approval/decide-tool` + 聊天室播报 |

Lead 协议段新增第 ⑥ 条动作纪律（只写进 `selfIsLead=true` 的会话）：先看挂起 → 低危代批 →
高危 @ 真人，别反复硬试。

### 13.7 验证

- `tsc`：`dasep-common` / `dasep-core` / `dasep-employee`(backend) / 员工模块前端 /
  `dasep-desktop` 前端 + `tsconfig.host.json` 全部 EXIT=0。
- 新回归 `tests/employee-approval-proxy.test.ts`（5 例）：参数契约 + Lead 工具清单 + 归属 enrich
  与策略判定（含「别的团队看不到」）+ 决策三态（Lead 越界被拒且**不消费** / 真人批高危 / Lead 批低危 /
  重复批 not-found）+ 30 分钟窗口（含 `timeoutMs` 出口）。
- 旧回归全过：`employee-lead-tools-and-approval` 8/8、`employee-sandbox-and-idempotency` 8/8、
  `skill-guard-dsh` 17/17、`authorization+permission-matrix+digital-employees` 69/69。
- 前端产物：员工模块 `frontend/dist` 与 `dasep-desktop/dist`（含 `dist/modules/dasep-employee/`）均已重建。

### 13.8 仍然没做

1. **叫停仍打不断正在跑的那轮**：`task_cancel` 只到状态层；`interrupted_at` 仍只有 UI 读者。
   落点：`sendChat` 投喂前 + `pre-step` 各查一次，并按 `taskId` 找到任务会话直接 cancel。
2. **授权结果没有回灌 Lead**：Lead 批完只在聊天室播报一句，下一条 prompt 里没有「我刚批了什么」
   的结构化记忆——它容易重复问/重复批。落点：把近 N 条 `approval/decide-tool` 审计拼进协作段。
3. **`team_pending_approvals` 不区分「等了多久算异常」**：没有告警阈值（比如 >5 分钟在聊天室提醒一次）。
4. **工作空间**（同 §12.3 第 4 条）：`dasep_team.workspace_path` 仍未加，员工会话仍 `create({})`，
   沙箱可写边界 = DSH 进程 cwd。这条不做，「越界写」的判定基准本身就是错的。

## 14. 叫停真正生效：从「UI 装饰」到「打断活跃轮 + 四道闸门」（2026-10-29）

§12.3 / §13.8 反复出现的「`interrupted_at` 只有 UI 读者」已修。此前「叫停」的真实状况是：
**RPC 存在、库里写字段、UI 画徽标 —— 但没有任何代码读它来做决定**，员工该跑照跑、工具照调、
消息照投，甚至 UI 里连一个「叫停」按钮都没有（人既叫不停也恢复不了）。

### 14.1 四道闸门（执行侧消费者）

| 闸门 | 位置 | 行为 |
|---|---|---|
| ① 打断活跃轮 | `employee-session-service` → DSH `session/cancel` | 叫停时对每个被叫停的会话调 `cancel`（内部 `agent.cancel({kind:'user'}, {keepInbox:true})`），**打断正在跑的那一轮但不丢待处理消息**。`session/not-found`（没 attach / 没在跑）按正常情况处理，不算失败 |
| ② 投喂闸门 | `assertNotInterrupted`（`sendChat` / `sendTaskChat`） | 被叫停的会话**拒收新消息**（报「已于 X 被叫停，消息未投递」）。mailbox 侧投递失败会留 `queued`，恢复后 `recover()` 重投 —— 消息不丢 |
| ③ 工具闸门 | `createEmployeeCollabTools` 统一包装 | 被叫停后**写类工具**（task_report / task_complete / teammate_message / team_chat_say / task_assign / task_cancel / team_form / approval_decide）一律返回 `ok:false` + 人话理由，模型只能收尾。**读类工具放行**（team_chat_read / team_task_status / team_pending_approvals）—— 被叫停的员工仍需要能看前文，拦了只会让它编。闸门自身查库失败 → **放行**（fail-open，不能因查不到状态打死全部工具） |
| ④ 级联任务会话 | `interrupt` / `resume` | 「叫停这个员工」= **全停**：chat 主线 + 该员工所有 active 任务会话（员工真正干活在任务会话里）。恢复同样级联，否则任务会话永久卡死 |

### 14.2 入口（此前根本没有按钮）

- **员工单聊面板（ChatPanel）**：头部新增「叫停 / 恢复」按钮（含 title 说明后果）。此前 UI 只有「已叫停」副标题，RPC 与按钮两头都缺。
- **任务板（TaskBoard）**：任务行新增「叫停」（pending / in_progress 可见，confirm 二次确认）。走新 RPC `employee/taskCancel`：置终态 → 投「为什么停」进负责人的**任务会话** → 打断他的活跃轮。
- **Lead 工具 `task_cancel`**：同一套语义（§12.1），现在补上了「真的打断」—— 此前它只到状态层。

### 14.3 顺序约定（容易踩）

「叫停」要**先通知后打断**：先把「为什么停」投进负责人会话，再落叫停标记 / 打断。
反过来投喂会被 ② 拦成 queued，人永远看不到原因。`task_cancel` 与 `employee/taskCancel` 都按这个顺序。

### 14.4 顺手修的真 bug：Lead 判定按「成员行」筛

`dasep_team.upsert` **不会**把 Lead 自动写进 `members`（两处独立字段）。此前 `leadTeamOf` /
`task_cancel` 从「我所属团队」（只看成员行）里筛 Lead → 真实数据下 Lead 大概率不在成员行里，
**所有 Lead 工具都会报「你不属于任何团队」**。修为 `myLeadTeamsOf`：按 `leadEmployeeId === 我` 判定。

### 14.5 已知边界

1. **排队消息可能让员工「复活」**：DSH `cancel({keepInbox:true})` 保留 pending inbox，
   且 keepInbox 时 `wakeRequested` 不清 —— 若叫停时队列里还有未处理消息，turn 结束后可能自动起一轮。
   缓解：新起的轮里写类工具被 ③ 拦（只会输出文字/只读），且再点一次叫停即可（此时队列已空）。
   彻底修需要 DSH 侧「按会话暂停」的语义，暂不做。
2. **叫停不可逆**：任务叫停进终态（completed + cancelled_at），想继续只能重新派。
   员工维度叫停可恢复（ChatPanel「恢复」按钮）。
3. **任务模式的 ChatPanel 没有「叫停」按钮**：任务会话的叫停走任务板（能拿到 taskId 与终态语义）。
4. DSH `session/cancel` 是**同步本地操作**；若未来 vendor 改成 Promise 返回，模块侧已做 fire-and-forget 兼容。

### 14.6 验证

- 新回归 `tests/employee-interrupt.test.ts`（7 例）：打断活跃轮 + `session/not-found` 容错 +
  级联任务会话 + 投喂闸门（chat / task 两维度，恢复后可再投）+ 任务维度只停单条 +
  会话没建不报错 + 工具闸门（写拦读不拦）+ `task_cancel` 全链（含「叫停文案要说明是否真的打断了」）。
- 全部员工相关回归 45/45（含 Lead 工具 / 审批代理 / 沙箱幂等 / skill-guard 17 例）+ 权限组 69/69。
- `tsc`：employee backend / 模块前端 / desktop host 全绿；模块 `frontend/dist` 与
  `dasep-desktop/dist`（含 `dist/modules/dasep-employee/`）均已重建。

## 15. 团队工作空间 + 授权结果回灌（2026-10-29，收尾 §13.8 的第 2、4 条）

§12.3 / §13.8 里一直挂着的两条：**员工没有工作空间**（`dsh.create({})` → cwd = DSH 进程 cwd，
所以「越界写」的判定基准本身就是错的）、**Lead 批完授权就失忆**。这一节把两条都收了。

### 15.1 工作空间：`dasep_team.workspace_path`

| 层 | 落点 |
|---|---|
| schema | `dasep_team.workspace_path TEXT`；`ensureDigitalEmployeeSchema` 对老库幂等 `ALTER`（`PRAGMA table_info` 缺列才补） |
| 契约 | `Team.workspacePath: string \| null`、`TeamInput.workspacePath?`（合并语义：显式传覆盖，`''`/`null` 清除，未传保留） |
| 存储 | `employee-store` 的 `RawTeamRow` / `toTeam` / `upsert` 三处映射；审计 `team/admin-upsert` 带上 `workspacePath` |
| 会话 | `createWorkspaceResolver()`（`employee-session-service`，可单测）→ `openChatImpl` 里 `dsh.create({ cwd })` |
| 入口 | ① 员工模块「新建团队」表单新增**工作空间**输入；② `employee/teamUpsert` 收 `workspacePath`；③ Lead `team_form` 收 `workspacePath` |
| prompt | 协作段追加 `【团队工作空间】<path>（团队文件默认读写在这里；往这个目录之外写会触发授权询问）` |

**为什么 cwd 就是权限边界**：DSH 的沙箱可写根 = 会话 cwd。员工以前落在 harness 目录里干活，
「只在团队目录内写」这个策略实际上无从判定 —— 现在团队空间 = 任务会话 cwd，
`workspace-write` 档的语义才真正成立。

**解析口径**（`createWorkspaceResolver`）：

- `task` 会话：按 `task.teamId` 取**任务所属团队**的空间（跨团队干活不串目录）；
- `chat`/`test`/`team`：员工所属 + 担任 Lead 的团队里，**去重后恰好一个**已配置空间才用；
  0 个 = 未配置、多个 = 含糊 → 一律 `undefined`（不猜，回落默认 cwd）；
- 目录不存在 → `mkdirSync(recursive)` 建出来；非绝对路径 / 建不出来 → `undefined` + warn（fail-open，
  建不出会话比落错目录更糟）。

**已知边界**：

1. **只影响新建会话**。已存在的员工会话（含任务会话）cwd 已定，改团队空间不会迁移它们 ——
   要生效得让这些会话关闭/新建任务。文档不承诺「改配置即刻搬家」。
2. 路径校验只在**入口**（`team_form` 契约 / `teamUpsert` RPC，用跨平台纯字符串判定
   `isAbsolutePath`）；存储层不校验，因此脏值兜底在 resolver（回落默认 cwd）。
3. 仍是**一员工一空间**。真正的「跨多工作空间」= 员工 × workspace 多会话（`sessionKey` 带空间后缀），
   本轮没做 —— 见 §15.4。

### 15.2 授权结果回灌 Lead

`collabInfoFor`（host assembly）在员工担任 Lead 时，额外查 audit 表最近 5 条
`approval/decide-tool` + `approval/respond`（按「我担任 Lead 的团队」过滤、按 askId 去重、
时间倒序），渲染成人话行，经 `CollabInfo.recentApprovalNotes` 注入协作段：

> 【最近授权处理记录】这些请求**已经处理过**，不要再重复批准或拒绝：14:05在「测试队」放行了 小明 的 write 操作（原因：任务目录内写）

细节：

- 只对 `selfIsLead === true` 生效（普通员工没那批工具，写了只会污染动作空间）；
- 空数组 / 不传 → 不追加（常驻段不能有噪音）；
- `decide-tool` 从 `detailJson.subjectEmployeeId` 取员工名，任务板 `respond` 只有 `sessionId` →
  反查 `dasep_employee_session` 得员工名；脏 detail 行按默认值渲染，不丢整条；
- 查库失败 → warn + 不带记录（fail-open，不能因为回灌把 persona 段打崩）。

### 15.3 顺手修：Lead 在 persona 侧也拿不到协作段

`dasep_team.upsert` **不把 Lead 写进 `members`**。`collabInfoFor` 此前只按「成员行」筛团队 ⇒
**真实数据下 Lead 的 `teams` 是空数组 ⇒ 连 Lead 协议段都注入不上**（§14.4 修的是工具侧，这次是 prompt 侧）。
现改为 `leadEmployeeId === employeeId || members 含我` 双条件。

### 15.4 仍然没做

1. **跨工作空间会话**：现在「一个员工 × 一个团队空间」。要支持「同一员工同时干 A、B 两个团队、
   各在各的目录」，需要一个员工挂多条 `chatKind='task'` 之外的会话（`sessionKey = taskId@workspaceKey`），
   以及 Lead 的「临时授权某员工用某空间」—— 属新机制，不在本轮。
2. **已有会话不迁移**（见 15.1 边界 1）。若要做「改空间即刻生效」，得提供「重开任务会话」的入口。
3. **没有「工作空间」的权限收窄**：`workspace_path` 只决定 cwd；谁能改它只受团队管理 RPC 管控
   （真人），Lead 只能在建团队时设一次 —— 这条是有意的（改空间 = 改可写边界，不该让模型随手改）。
4. **配额 / 磁盘占用不统计**：工作空间写满没有预警。

### 15.5 验证

- `tsc`：`dasep-common` / `dasep-storage` / `dasep-core` / `dasep-employee`(backend) /
  员工模块前端 / `dasep-desktop` 前端 + `tsconfig.host.json` 全部 EXIT=0。
- 新回归 `tests/employee-workspace.test.ts`（8 例）：落库 + 合并语义（不传保留 / `''`+`null` 清除）/
  老库幂等补列（先建全库再 `DROP COLUMN` 模拟旧库）/ 任务会话按任务团队取空间并自动建目录 /
  chat 单空间才取、多空间一律 undefined / Lead 不在成员行也能取到 / 相对路径忽略 /
  `team_form` 绝对路径四写法（盘符、正斜杠、UNC、POSIX）与相对路径拒绝 / 协作段工作空间文案。
- 全部员工相关回归 **54/54**（含 `employee-lead-tools-and-approval` 9 例、`employee-approval-proxy` 5、
  `employee-interrupt` 7、`employee-sandbox-and-idempotency` 8、`skill-guard-dsh` 17）+ 权限组 **69/69**。
- 前端产物：员工模块 `frontend/dist` 与 `dasep-desktop/dist`（含 `dist/modules/dasep-employee/`
  的 `TeamCreatePanel-*.js`）均已重建。

## 16. 会话 cwd 落库 + 重开会话（2026-10-29，收尾 §15.4 第 2 条）

§15 把团队工作空间接上了，但只对**新建**会话生效。团队改了空间、或某条任务上下文跑偏需要清空，
老会话的 cwd 已经钉死 —— 而「越界写」的判定基准就是会话 cwd。于是出现一个说不清的中间态：
**配置改了、行为没变、UI 上还看不出来**。这一节把「改空间 → 真生效」闭环。

### 16.1 `dasep_employee_session.cwd`

| 层 | 落点 |
|---|---|
| schema | `cwd TEXT`；老库幂等 `ALTER`。**V2 重建分支必须 `sessionNames.add('cwd')`** —— 漏了会在「老库无 session_key」的升级路径上报 `duplicate column name: cwd`（真踩过） |
| 契约 | `EmployeeSession.cwd: string \| null`、`record(..., cwd?)` |
| store | `record` 的 `cwd` 三态：`undefined` = **不动该列**（不把已知值抹成未知）／`null` = 显式置空（新会话确实回落默认 cwd）／字符串 = 写入 |

同时修了 `record` 的 ON CONFLICT 语义（旧版只更新 `last_active_at`，会留下两个坑）：

- **`interrupted_at` 必须清空** —— 否则「重开一条被叫停的会话」会继承叫停标记，新会话一开就拒收消息；
- **`created_at` 要刷新** —— 该列语义是「这条会话建立时间」，重开就是新会话的时间。

### 16.2 漂移判定

- `sameWorkspace(a, b)`（导出纯函数）：忽略大小写、`\` 与 `/`、末尾分隔符；**空/未知一律判不等**
  （否则漂移会静默漏报）。不做 `realpath`：宁可漏报也不谎报「需要重开」。
- `expectedCwdOf()`：复用 `createWorkspaceResolver`，但传 `{ ensureDir: false }` —— 判定阶段
  不该有建目录的副作用（§15 的 resolver 会 mkdir）。
- `EmployeeChatOpenResult` 新增 `cwd` / `expectedCwd` / `workspaceDrifted`；
  `openChat` / `getChat` / `openTaskChat` / `getTaskChat` 全部带上。
- **历史行 `cwd` 为 NULL → 判不漂移**：老数据没有这个信息，宁可少提示，也不要在升级后一片黄条。

### 16.3 `restartSession(employeeId, chatKind, sessionKey)`

顺序四步，每步都有理由：

1. **先打断旧会话的活跃轮**（`cancelTurn`）—— 不打断的话它还会往旧 cwd 写东西，而纠正 cwd 正是本操作的目的；
2. **再建新会话**（`resolveCwdForCreate`，确保目录存在）→ 落沙箱档 / 员工模型；
3. **覆盖映射**（同主键 UPSERT，旧 `sessionId` 脱离映射）；
4. **任务维度补投一条上下文**（`buildRestartBootstrap`）。

补课文案刻意**不复述进度摘要**：进度真源是任务板 + `~/.dasep/employee/teams/<id>/` 的状态 md，
让员工自己先看目录现状（上一轮产物还在原地），比塞一段可能过期的摘要可靠。文案明确写
「不要从头重做」。

### 16.4 入口

| 位置 | 形态 |
|---|---|
| 任务板任务行 | 「重开会话」（有 owner 即可见），confirm 说明「上下文会丢、文件产物不受影响」 |
| 员工对话面板 | **漂移提示条**（告警色，非错误红）：`会话仍在旧工作目录 X，团队现在是 Y` + 「重开会话」 |

**不给 Lead 工具**：重开会话 = 丢上下文，与 §15.4 第 3 条同源（改可写边界不该让模型随手做），
只由真人触发。**永不自动重开**。

### 16.5 边界

1. **旧会话变孤儿**：`sessionId` 脱离映射后不再被 `listAllSessionIds` 过滤，可能出现在「新建任务」侧栏
   （DSH 侧仍然存在这条历史）。要彻底清理得等 DSH 提供会话删除接口。
2. **上下文不可恢复**：这是设计取舍 —— 想保留历史就用「＋新建」（单聊）或另开任务。
3. 漂移只按「记录 cwd vs 团队当前空间」判定；团队**从未配置**空间时不判漂移（无从比较）。

### 16.6 验证

新回归 `tests/employee-session-restart.test.ts`（12 例）：`sameWorkspace` 归一化 /
`buildRestartBootstrap` 文案 / `record` cwd 三态 + 清叫停 + 刷新时间 / 漂移判定与重开后消除 /
历史 NULL 不谎报 / 重开全链（打断旧轮、映射换新、补课投喂、旧 sessionId 离开映射）/
叫停态重开后可投喂 / 单聊重开不补课 / 任务查不到仍建会话 / 无旧会话 / DSH 未装配不动映射 / task 必须带 key。

## 17. 代码归属修正：数字员工全部收回模块（2026-10-29，架构）

**触发**：用户明确「数字员工的代码不应该放在 common / core / component / storage / desktop 里，
除了公共的」—— 数字员工是**可选模块**，不装它的客户端不该为它付出包体与加载成本。

### 17.1 搬迁清单

| 原位置 | 内容 | 新位置 |
|---|---|---|
| `dasep-common/src/digital-employee/`（10 文件 / 1244 行） | 领域契约、能力纯函数、roster / mailbox / task-router / meeting-summary / quota / chat-router / configuredLlm | `dasep-modules/dasep-employee/backend/src/domain/` |
| `dasep-storage/src/db/`（11 文件） | 员工 / 团队 / 会话 / 任务板 / 邮箱 / 会议 / 审计 / IM 绑定 / Lead 意图 / 个人任务 / 团队聊天 DAO | `.../backend/src/db/` |
| `dasep-storage/src/db/digital-employee-schema.ts` | 19 张 `dasep_*` 表 DDL + `ensureDigitalEmployeeSchema` | 同上 |

搬迁后 `dasep-common` 与 `dasep-storage` 里**已无任何员工符号**（只留一行注释说明去向）。

### 17.2 新结构的三条约定

1. **`domain/` 是模块私有的共享层**：零外部依赖的纯类型 + 纯函数，前后端都用。
   后端相对路径 `./domain/index.ts`；前端走 alias `@domain`（`vite.config.ts` 的 `resolve.alias`
   + `tsconfig.json` 的 `paths` 两处同源）—— 前端只取类型与纯函数，`import type` 编译后消失，
   纯函数则打进模块自己的 bundle（本来就是模块自己的代码）。
2. **`db/` 由模块自己 ensure**：`ensureDigitalEmployeeSchema` 在模块 `apply()` 时调用 ——
   **不装模块 = 不建表**，这正是把 DDL 收进模块的收益。
3. **跨包引用**：`host/*.ts` 继续以相对路径直读模块**源码 `.ts`**（既有约定，DSH `file://` 直载）；
   **测试一律走模块 `dist/*.js`** —— 不要指望 Node 的类型剥离递归吃下 `.ts` 后缀链。

### 17.3 踩过的坑（同类改造会再遇到）

| 坑 | 现象 | 处理 |
|---|---|---|
| `import { type X }` 形态 | 脚本按「逗号切分整串比对」，`"type Employee"` 匹配不上 → 符号残留指向已删除的导出 | 比对前 strip `type ` 前缀 |
| 内联类型 `import('@dasep-ai/common').IEmployeeStore` | 正则只匹配 `import { }` 形态，内联类型漏网 | 单独处理内联形态 |
| 相对路径深度 | 统一写成 `../domain`，但 `src/*.ts` 与 `src/db/*.ts` 深度不同 | 按文件目录计算 |
| `.ts.ts` 双后缀 | `relSpec` 对已带后缀的目标又加了一次 | 幂等：已以 `.ts` 结尾则不加 |
| V2 重建分支漏刷新列快照 | 老库（无 `session_key`）升级报 `duplicate column name: cwd` | 重建后 `sessionNames.add('cwd')` |

### 17.4 顺手修掉的两个既有问题

1. **过期断言**：`collab-contract.test.ts` 断言协作工具 5 个，实际已是 6 个（§12/§13 加了
   `team_pending_approvals` / `approval_decide`）—— 测试没跟上，长期红着没人跑。
2. **`lead-intent-store.test.ts` 的死循环**：`takePending()` 是**只取不消费**（消费靠 `markDone`），
   测试却写成 `while (takePending() !== undefined) drain` ⇒ 只要库里有 pending 就永远同一条。
   单文件跑不挂（空库直接退出），整套跑必挂 —— 已改为 `takePending → markDone` 显式消费。

### 17.5 仍未迁 / 已确认解耦（2026-10-29 复核）

> 复核结论：桌面壳对员工代码的**静态打包依赖已消除**。原第 1 项（前端三处）实际在 S27（市场模块注册制）+ §16（侧栏 RPC 探测）已做完，本项作废。

**已解耦（无需搬）**
- **desktop 前端三处员工感知** ——
  - `pages/market/Market.tsx` 走 `registerMarket` 扩展点（引用公共类型 `MarketItemRecord`，见下），壳不静态打包员工 UI；
  - `hooks/useSidebarSessions.ts` / `components/workspace/WorkspaceExplorer.tsx` 用 RPC `dasep-employee/employee/sessionIds` 运行时探测 + `try/catch` 降级（模块没装 → 空集，不崩）。
  - ⇒ 壳前端已无对 `dasep-employee` 的静态 import。

**保留不动（用户拍板：能共用的别搬）**
1. `dasep-common/src/im/`（IM 桥接，微信/QQ 绑定）：独立子域，连带 `dasep-im` 插件，单列。
2. `common/ui/bundle.types.ts` 的 `MarketItemRecord`：技能市场与员工市场共用的通用记录形状，留公共。
3. `dasep-desktop/host/dasep-employee-assembly.ts`：DSH 宿主桥（挂 cordis 钩子 / assemble 注入 / reply 捕获），本就在 host 装配，搬不搬意义有限且需动 `scripts/patch-*.mjs` ⇒ 保留。

**⚠️ 原破口（原漏列）：`host/dasep-auto-tool-profile.ts` 静态 import 模块后端 —— 已于 2026-10-29 落地方案 B 解耦**
- 原静态依赖：`EMPLOYEE_COLLAB_TOOL_ALL`（纯常量，`collab-contract.ts`）+ `createEmployeeSessionStore` / `createEmployeeStore`（DAO，`db/index.ts`）；功能已 fail-open，但**静态 import** 让「客户端仓库完全不装 `dasep-employee`」时 host 加载失败（ESM 解析不到）—— 这是「可选模块不付成本」的底线破口。
- **方案 B 已落地**：模块 `apply()` 注册 `ctx.dasepEmployeeCollabToolIds`（= `EMPLOYEE_COLLAB_TOOL_ALL`）+ `ctx.dasepEmployeeSessionResolver`（封装现有探测，复用模块 `sessionStore`/`employeeStore` 单例，DAO 不暴露 host）。
  host 改缓存 **ctx 引用**（非值，规避「服务晚到」陷阱——模块晚装也立即可见）+ 加 `employeeExt()` 取值 helper；`isActiveEmployeeSession` 调 `employeeExt().sessionResolver`、`employeeCollabKeepForSync` 用 `employeeExt().collabToolIds`；删两处静态 import + 内部 DAO 实例变量。
  ⇒ **壳（前端 + host）现已对员工模块零静态依赖**：模块不装 → ctx 属性 undefined → 协作豁免空集 + 员工判定 false（fail-open），host 干净加载。
- 影响面：`isActiveEmployeeSession` 3 点（835/959/1292）+ `employeeCollabKeepForSync`（835/1302）；15s TTL 缓存与 fail-open 行为保留。先例 `ctx.dasepEmployeeApi`（同文件 `:349` 已注册）。
- ⚠️ **生效需重启 DSH**（host `*.ts` 改动 + 模块 `dist` 重编）。

### 17.6 验证

- `tsc`：common / storage / core / employee-backend / 员工模块前端 / desktop 前端 / desktop host /
  `dasep-plugins/dasep-team` / 根 `host` / `dasep-doc-engine` 全部 0 error（12 个 tsconfig 全扫）。
- 回归：`tests/` 员工相关 **88/88**（含新增 `employee-session-restart` 12）；
  `dasep-desktop/tests/` 员工相关 **118/118**（audit 4、chat 3、collab-contract 7、
  digital-employee-store 19、market 3、p3 5、p4 11、session-key 3、session-service 19、
  im-bridge 8、lead-intent 6、meeting 13、task-board 11、chat-router 6）。
- 产物：员工模块 `frontend/dist` 与 `dasep-desktop/dist` 均重建（壳 `✓ built`，exit 0）。
