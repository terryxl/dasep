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
| `id` / `name` | 员工唯一标识 / 展示名（**永久不可复用**，仿 agent-team roster） | 配置主键 |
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
| 角色/人设注入 | `system-prompt/assemble` 瀑布（DSH 侧发射） | `dasep-desktop/host/dasep-prompt.ts` |
| 能力白名单（隐藏非白名单工具） | `ctx.tools.restrict({deny})` + `guard` 兜底，agent scope | `dasep-skill-guard/src/sections/tool-hiding.ts`、`guards.ts` |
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
| 配置真源 | 仿 `permission-matrix.json`：仓库 `config/` → 运行期 `~/.dasep/config/`（**JSON**，用户地盘用 `seedOnce`） | `dev-all` 的 `ensureRuntimeConfig()` |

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
│   types · loadDigitalEmployees · intersectCapabilities     │   │  审计双记：employeeId + 发起人 userId        │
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

## 4. 配置格式草案（config/digital-employees.json）

真源走 `config/` → 运行期 `~/.dasep/config/`（仿 `permission-matrix.json` 的播种/合并与 mtime 缓存）；
P5 产品化时可迁到 dasep 元数据存储（团队构建器 UI 直接管理，配置仍是投影）。

> **选 JSON 而非 YAML**：仓库 config 现有约定全是 JSON（`permission-matrix.json` / `tool-intent.json`），
> 零新依赖；团队构建器 UI 生成/回写无需 YAML 序列化器；能力硬拒、mtime 缓存逻辑可与 `loadPermissionMatrix` 完全同构。

```json
{
  "version": 1,
  "employees": [
    {
      "id": "offline_promoter",
      "name": "线下推广专员",
      "role": "负责线下活动落地、地推物料、门店对接",
      "persona": "你是市场团队里的线下推广专员，擅长把线上方案翻译成可落地的线下动作……",
      "model": "deepseek-official",
      "credentialScope": "marketing-creds",
      "sandboxMode": "workspace-write",
      "capabilityAllowlist": ["write", "edit", "read", "webFetch", "tool-subagent"],
      "memoryScope": "team-marketing",
      "contextMode": "fresh"
    },
    {
      "id": "online_promoter",
      "name": "互联网推广专员",
      "role": "负责投放、内容分发、社媒运营",
      "persona": "你是市场团队里的互联网推广专员，精通信息流投放与内容裂变……",
      "model": "deepseek-account",
      "credentialScope": "marketing-creds",
      "sandboxMode": "workspace-write",
      "capabilityAllowlist": ["write", "edit", "read", "webFetch", "webSearch", "tool-subagent"],
      "memoryScope": "team-marketing",
      "contextMode": "fresh"
    }
  ],
  "teams": [
    {
      "id": "marketing_team",
      "name": "市场团队",
      "lead": "offline_promoter",
      "members": [
        { "employee": "offline_promoter", "teamRole": "线下推广" },
        { "employee": "online_promoter", "teamRole": "互联网推广" }
      ],
      "humans": [
        { "userId": "u_liu_market", "teamRole": "市场负责人" }
      ],
      "routingPolicy": { "strategy": "capability-match" },
      "meetingPolicy": { "maxRounds": 3, "consensus": "majority", "allowVote": true },
      "quota": { "maxConcurrentTasks": 2, "dailyTokenBudget": 1000000 },
      "sandboxMode": "workspace-write",
      "credentialScope": "marketing-creds"
    }
  ]
}
```

---

## 5. 关键流程

### 5.1 创建员工 / 团队
1. 用户在「团队构建器」UI 填角色/能力/真人成员（前端只收集，不判定权限）。
2. 提交 → host RPC `digital-employee/upsert` → 写入 `config/digital-employees.json` 运行期副本。
3. Orchestrator 的 `TeamRegistry` 热加载（mtime 缓存，仿 `loadPermissionMatrix`）。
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
| **P0 配置与加载** | `config/digital-employees.json`（**JSON**，非 yml）schema + 共享加载器（mtime 缓存、坏文件降级、引用硬拒）+ 模块骨架 | 新增 `config/digital-employees.json`、`dasep-common/src/digital-employee/`、`dasep-modules/dasep-employee/`（manifest + backend 只读 RPC + 只读列表页）；`dev-all` `seedOnce` | 改文件即生效；坏文件降级；团队引用不存在员工被拒；emp.employees 页可见列表 |
| **P1 单员工执行面** | 员工 = DSH **可继续子代理**：`assemble` 注入角色 + `restrict`/`guard` 注入能力白名单（`intersectCapabilities` ∩ 可见集）+ 冷恢复验证 | 复用 `dasep-prompt.ts`、`tool-hiding.ts`、subagent；`dasep-employee` backend 装配 | 配出的员工只能看见被授权工具；重启后员工可恢复 |
| **P2 团队运行时** | **能力插件 `dasep-team`**：roster（Lead/teammate）+ 持久 mailbox（queued→delivered 恢复）+ 任务板（DAG + CAS），照抄 agent-team 语义 | 新增 `dasep-plugins/execution-collaboration/dasep-team/`（参考实现已读）；`dasep-employee` requires 加 `dasep-team` | 消息不丢不重；任务板 CAS 防覆盖；roster 投影可见 |
| **P3 编排复用** | TaskRouter 接到 **`dasep-workflow`**：任务 = workflow 定义（人工节点/分支/循环），断点续跑 + 重试 + 幂等；长任务落 `ctx.jobs` + 任务中心 | 复用 `dasep-workflow` + concurrency-and-tasks T 系列；`dasep-employee` backend 编排 | 「市场团队」示例端到端跑通并可从断点续跑 |
| **P4 会议 + 真人参与** | MeetingRoom 多轮讨论/表决 + 聊天室（真人消息/投票）+ 审批联动 + 叫停 | 新增 `dasep-component/src/components/team-chat/`；复用投影 + `dasep-approval` | 真人与员工同框开会，产出纪要；员工写操作被真人审批拦截 |
| **P5 产品化** | 团队构建器 UI（可视化配置 → upsert RPC）+ 团队配额/计费 + 审计报表（employeeId 维度） | `dasep-employee` frontend + `dasep-entitlement` | 客户自助创建并管理团队 |
| **P6（可选）适配器** | `OrchestrationAdapter` 抽象，Hermes 仅提供算法（客户强需求时） | `dasep-employee` backend 接口隔离 | 可插拔，不接管执行 |

> 建议先用「市场团队（线下推广 + 互联网推广）+ 市场负责人（真人）」做端到端示例贯穿 P1–P4，
> 尽早验证会议、委派与真人闭环。

### 7.1 开发步骤清单（S1–S25，按顺序执行）

| 步骤 | 动作 | 落点文件 | 验证 |
|---|---|---|---|
| **S1** | 示例配置模板（市场团队 + 双员工 + 真人成员，`version:1`） | `config/digital-employees.json` | JSON 可解析，结构符合 schema |
| **S2** | 共享层：类型 + 加载器 + 纯函数 | `dasep-common/src/digital-employee/{types,digital-employees,index}.ts` | mtime 缓存/降级/引用硬拒单测 |
| **S3** | 播种接入 + 配置登记 | `scripts/dev-all.js`（`seedOnce('digital-employees.json')`）、`config/README.md` | 首次播种生成，已存在不动 |
| **S4** | 模块骨架：manifest + backend 只读 RPC + 只读列表页 | `dasep-modules/dasep-employee/{plugin.manifest.yml,backend/index.ts,backend/src/employee-rpc.ts,frontend/*}` | `emp.employees` 页列出员工/团队 |
| **S5** | 共享层测试 + 端到端手工验证 | `tests/digital-employees.test.ts` | `npx vitest run tests/digital-employees.test.ts` 全绿；手改文件即时反映 |
| **S6** | 员工会话装配：按配置 spawn 可继续子代理 | `dasep-employee/backend`（requires 加 `dasep-session`） | 员工 id → DSH session 建立 |
| **S7** | 角色/能力注入：persona → assemble；白名单 ∩ 可见集 → restrict | 复用 `dasep-prompt.ts`、`tool-hiding.ts` | 员工只看见授权工具（含 light 档摘除） |
| **S8** | 冷恢复验证 | `dasep-employee/backend` | 重启后员工可继续对话 |
| **S9** | 能力插件 `dasep-team`：roster + spawnTeammate（名字永久不复用） | `dasep-plugins/execution-collaboration/dasep-team/` | 团队 CRUD + roster 投影 |
| **S10** | 团队管理 RPC + 前端团队页 | `dasep-employee` backend/frontend（requires 加 `dasep-team`） | 建/改/删团队即时反映 |
| **S11** | 持久 mailbox：queued→delivered 落盘 + 崩溃恢复 + 去重 | `dasep-team` 能力插件 | 消息不丢不重；重启恢复 |
| **S12** | 员工间消息：兄弟经 mailbox 转发路由 | `dasep-team` + `dasep-employee` backend | 兄弟互发可达，父子直连不误用 |
| **S13** | 共享任务板：DAG + blockedBy + CAS + owner claim/释放 | `dasep-team` 能力插件 | 陈旧副本被拒；owner 可释放 |
| **S14** | 任务板投影 + 前端任务卡片 | `dasep-employee` frontend | 任务状态/owner 可见 |
| **S15** | TaskRouter：任务解析 → workflow 定义（人工节点/分支/循环）→ 派发 | `dasep-employee` backend（requires 加 `dasep-workflow`） | 任务被正确分解派发 |
| **S16** | 长任务落 `ctx.jobs` + 任务中心三桶 + 断点续跑/重试/幂等 | 复用 concurrency-and-tasks T 系列 | 中断后从检查点续跑 |
| **S17** | 「市场团队」示例端到端 | 示例配置 + backend | 任务 → 员工执行 → 汇总交付 |
| **S18** | 聊天室组件 + hooks | `dasep-component/src/components/team-chat/` | 组件可在模块与壳复用 |
| **S19** | MeetingRoom：多轮 transcript 注入各成员 session → 共识判定 | `dasep-employee` backend | 按 meetingPolicy 出纪要 + 行动项 |
| **S20** | 会议室 UI（复用投影/过程组渲染） | `dasep-employee` frontend + `dasep-component` | 多轮讨论可视化 |
| **S21** | 真人参与四入口：下达/审批拦截/投票/叫停 | `dasep-employee` backend（requires 加 `dasep-approval`） | 写操作进审批；interrupt 只停当前 turn |
| **S22** | 审计双记 + 合规测试 | `dasep-employee` backend | `employeeId` + `userId` 全链路留痕 |
| **S23** | 团队构建器 UI（可视化 → upsert RPC → 服务端二次校验） | `dasep-employee` frontend | 客户自助建团队，越权能力被拦 |
| **S24** | 团队配额/计费 + 审计报表 | 复用 `dasep-entitlement` | 超配额被拦；报表按员工可查 |
| **S25** | `OrchestrationAdapter` 抽象（可选） | `dasep-employee` backend | 可插拔，不接管执行 |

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
- **IM 通道层（微信/QQ 机器人真人入口）**：`docs/dasep/im-gateway.zh.md`（`dasep-msg-gateway` 能力插件设计，照抄 Hermes 消息网关语义）
- 前端模块机制：`dasep.modules.yml` + `plugin.manifest.yml`
