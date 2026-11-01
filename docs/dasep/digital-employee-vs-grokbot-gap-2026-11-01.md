# 数字员工 vs Grok Bot 能力差距分析（2026-11-01）

- 研究对象：`dasep-modules/dasep-employee`（数字员工模块）
- 对标对象：xAI **Grok Bot**（persistent cloud AI agent / digital teammate）
- 触发：用户确认「数字员工是『人-同事』关系，不是『人-工具』关系，应类比 Grok Bot，而非豆包式新建会话」；并指出「长期记忆目前没有实现」。
- 结论先行：**长期记忆在 dasep 是「有骨架、未接通」**——`SELF.md`/`TEAM.md` 三层状态文件与 `context_mode` 字段已实现，但默认 `fresh`（不读），且**缺少自动蒸馏写入 + 用户画像抽取 + 跨线程统一注入**三块，所以「越用越懂你」还成立不了。
- 本文档结合 Grok Bot 技术文档 + 两份审计（2026-10-30 / 2026-10-31）+ 代码实读，列出差距、优先级、落地路径。

---

## 0. Grok Bot 的核心模型（来自官方文档，作为对标基线）

> 来源：`docs.x.ai/grok-bot/overview`、`x.ai/news/designing-grok-bot`、`docs.x.ai/grok-bot/computer-and-apps`、`primo.ai` 综述（2026-11-01 检索）。

Grok Bot 把产品核心对象定为 **Bots（持久 Agent）**，而不是 conversations（一次性对话）。五个原始概念：

1. **Bots** = 有名字、有头像、有岗位、有**自己的 memory + 自己电脑（runtime）+ 工具**的持久同事。「上下文会复利累积，而不是每次任务重置」(Context compounds instead of resetting to a fresh environment)。
2. **Chats** = 与 Bot 协作的对话界面（Bot 是常驻的，对话只是接口之一）。
3. **Prompts** = 一次性指令 / 存为 **Skills** / 自动触发为 **Routines**。
4. **Tools** = 浏览器、终端、文件、Connectors/MCP（account 级共享）。
5. **Artifacts** = Bot 产出的持久文件。

**Grok Bot 长期记忆 / 持续性的具体做法（对标要点）**：
- **Named Bot 跨轮持久**：记忆、文件、浏览器会话、偏好都跨 turn 保留（`overview` 原文）。
- **Memory 与 Routine 归属 Bot**（不是 account）：「Memory and Routines belong to the Bot because they reflect what that particular role knows and does over time」（`designing-grok-bot`）。**关键边界：能力（Tools/Skills）account 级共享，上下文（Memory/Routine）Bot 级私有**——避免把所有历史混成一个大记忆反而噪声化。
- **Routines（常驻职责）**：用户定义一次，按 schedule（每天 8:00 / 每 30 分钟）或 event（webhook / 新 issue / 新消息）自动激活 Bot；**工作可以完全没有人参与就开始**。"We initially treated Routines as secondary... moved them into the Bot's main interface."
- **Learn from demonstration**：看一次用户的多步工作流 → 存成 routine/skill，之后自动跑（"teach a task"）。
- **多 Bot 协同**：2–6 个 Bot 在 group chat 共享上下文、互相派活、传递 ownership；一个 Chief-of-Staff 协调多个 specialist，人只进 judgment call。
- **Own computer**：持久云电脑（浏览器/文件/终端），account 级共享；Bot 之间可接力干活。
- **Connectors/MCP**：Marketplace 装插件，account 级可用；对话里 `@` 挂 connector、`/` 引用 skill；优先用 connector 而非浏览器操作。
- **Approvals / Auto Review**：Allow / Always allow / Deny；Auto Review 用模型对工具调用与电脑操作做「Ask first / Allow automatically」规则，least-privilege 互补。

**Grok Bot 自己强调的「与人协作」相对形态**（正好印证用户判断）：
> "persistent teammates with a standing job and their own compute, instead of disposable one-shot chat sessions."
> 主线对象从 chat history 变成 **Bot roster**；对话只是接口，schedule/event/其他 Bot 都能启动工作。

---

## 1. dasep 现状：长期记忆「有骨架、未接通」

### 1.1 已落地的骨架（好设计，别丢）
- `employee-state-store.ts`：三层状态 md（`~/.dasep/employee/`）：
  - `employees/<id>/SELF.md` — 员工跨团队个人长期状态（单聊注入）；
  - `teams/<id>/TEAM.md` — 团队目标/决策/约定/任务板摘要（群聊注入）；
  - `teams/<id>/<employeeId>.md` — 该员工在本团队上下文。
  - 带字符预算截断（`STATE_SECTION_CHAR_BUDGET=4000`）、人改 md 不被系统覆盖（`## 决策与约定` 段以磁盘为准）。
- DB 字段 `dasep_employee.memory_scope` + `context_mode`（`digital-employee-schema.ts:27-28`，默认 `'fresh'`）。
- `employee-session-service.ts:284` 装配提示词写死了一句：「2. 长期记忆若已启用，优先从 memory 读，而不是猜；」——**说明设计意图是有的**。
- 注入入口 `buildEmployeeStateSections(employeeId, teamIds)` 已可产出段，assembly 可消费。

### 1.2 没接通的三块（=「长期记忆没实现」的真因）
| 缺口 | 现状 | 后果 |
|---|---|---|
| **A. 默认不读** | `context_mode` 默认 `'fresh'`；没有 UI/设置把员工切到 memory 模式；装配链里 `buildEmployeeStateSections` 是否被实际调用、何时调用，需要确认（grep 未见 assembly 强消费）。 | 员工每次开聊都是「空白脑子」，SELF.md 即使写了也不进 prompt。 |
| **B. 无自动蒸馏写入** | SELF.md/TEAM.md **只靠人手动编辑 + `appendEmployeeNote` 追加笔记**（state_write 工具）。**没有任何机制在会话结束后自动把「聊了什么、决定了什么、学到了什么」蒸馏回写 md**。 | 记忆不会增长——「越用越懂你」不成立；md 永远是空的或人手工维护。 |
| **C. 无用户画像抽取** | 没有「从对话里抽 user profile（偏好/技术栈/约定）」的抽取层；Grok Bot 的 memory 是「结构化事实关于用户」，dasep 连这个维度都没有。 | 跨线程/跨员工复用的是「团队状态摘要」，不是「用户偏好画像」。 |

> 一句话：dasep 的 memory 是**只读展示位 + 手动笔记本**，不是 Grok Bot 那种**自动累积、跨轮复利**的持久记忆。用户说「没有实现」在体验层是准确的。

### 1.3 与 Grok Bot 的边界差异（重要，别抄错）
Grok Bot 明确：**Memory/Routine 归属 Bot（员工级），Tools/Skills 归属 account（组织级）**。dasep 当前：
- 员工级 SELF.md（✅ 对应 Bot memory）；
- 但**没有 Routine/常驻职责**（见 §3 T-类）；
- Skills 维度 dasep 有 `capability_tags`（✅ 对应 account 级能力），但无「用户教的流程自动沉淀为可复用 skill」。

---

## 2. 差距矩阵（dasep 现状 ↔ Grok Bot）

| 能力域 | Grok Bot | dasep 现状 | 差距 | 优先级 |
|---|---|---|---|---|
| **持久身份** | Named Bot：名字/头像/岗位/记忆跨轮常驻 | 员工有 name/nickname/persona/avatar（`dasep_employee`） | 基本对齐；缺「presence/状态可视化」（idle/thinking/working/blocked） | P2 |
| **长期记忆·读取** | 每次对话带 Bot memory | SELF/TEAM md 已实现，**默认 fresh 不读** | 接上 `context_mode` 开关 + assembly 默认消费 | **P0** |
| **长期记忆·写入（蒸馏）** | 自动累积（对话→memory） | 仅手动 `appendEmployeeNote` | 缺自动课后蒸馏回写 | **P0** |
| **长期记忆·用户画像** | 结构化 user profile 抽取 | 无 | 缺抽取层 | **P1** |
| **记忆边界** | Memory 归 Bot / Tools 归 account | SELF(员工) + TEAM(团队) + 成员 md（结构对） | 缺「跨员工共享知识库」与「个人隐私隔离」细粒度 | P2 |
| **常驻职责 / Routine** | schedule + event 触发自动工作 | 无（工作只能人发起 / mailbox 被动投喂） | 缺定时/事件驱动常驻任务 | **P1** |
| **从演示学习** | "teach a task" → 沉淀 skill/routine | 无 | 缺工作流录制沉淀 | P2 |
| **多 Agent 协同** | 2–6 Bot group chat + 互派活 + chief-of-staff | 团队群聊 + Lead 派单 + 串行 DAG（已有） | 基本对齐；缺「群聊里 Bot 互发消息自动接力」（目前靠人/Lead 路由） | P1 |
| **独立运行时** | 每个 Bot 持久云电脑（浏览器/文件/终端） | DSH 会话 + 沙箱档（窄/中/宽） | 概念对应；dasep 是本地沙箱而非云电脑，够用 | 已具备 |
| **Connectors/MCP** | Marketplace 装插件，account 共享，`@` 挂接 | 员工有 capability/skill（工具白名单） | 缺「 connectors 市场 + `@` 即时挂载」体验层 | P2 |
| **Approvals / Auto Review** | Allow/Deny + 模型级 Auto Review | 审批流 + Lead 代批 + 超时（审计已落地） | 基本对齐；缺「模型自动预审工具调用」 | P2 |
| **会话生命周期** | 对话只是接口之一，可 idle GC | 已补 rebuild（压缩）+ 空闲未做 | 见审计 T6：无 idle GC | P2 |
| **可观测/复盘** | transcript 可回看 | 审计双记 + session log | 基本对齐 | 已具备 |

---

## 3. 需要添加/优化的能力（按优先级）

### P0（先让「记忆」真正存在）
1. **接通长期记忆读取**
   - `context_mode` 从 `fresh` 默认改为可由设置切换（建议默认 `memory` 对员工类开启）；
   - 确认 `buildEmployeeStateSections` 在单聊 + 群聊装配链路被**默认消费**（当前疑似只在手动路径）；
   - 设置页加「长期记忆」开关（员工维度），并明确「开 = 带 SELF/TEAM md；关 = fresh」。
2. **自动课后蒸馏回写**
   - 会话结束 / 任务完成 / 会议 close 时，加一次轻量蒸馏：把「结论/决策/学到的偏好/待办」写回 SELF.md（员工级）与 TEAM.md（团队级）。
   - **复用现有 `renderTeamSummary` + `rewriteTeamState`**（已支持保留人写段），避免再写一套。
   - 单聊蒸馏落 SELF.md；群聊蒸馏落 TEAM.md + 成员 md。
   - 成本控制：蒸馏走小模型或仅在「有关键结论」时触发（参考 `task_complete` 已有 summary 字段，可直接投影）。

### P1（让「越用越懂你」+ 常驻工作成立）
3. **用户画像抽取层**
   - 新增 `user_profile`（账户/员工级）抽取：从对话里抽偏好/技术栈/约定，结构化存（JSON 或 md 段），注入 system prompt。
   - 这是 Grok Bot memory 的「user profile」维度，dasep 目前完全缺。
4. **常驻职责 / Routine（事件+定时触发）**
   - 对应 Grok Bot Routines：员工可挂「每天 8:00 出简报」「新 issue 触发调研」等；
   - 触发源：定时器（复用 supervisor 60s 巡检框架）+ 事件（webhook / 新邮件 / 新群消息）；
   - 审计已确认 mailbox 投递 + 定时器防重入机制成熟，可在此之上加 routine 调度。
5. **多 Bot 自动接力**
   - 群聊里 Bot 之间消息目前需人/Lead 路由；补「Bot 互发 → 自动认领/派活」的轻量路由（不抢 Lead 决策权，只做机械接力）。

### P2（打磨/体验）
6. **Presence 状态可视化**：idle/thinking/working/blocked/done（Grok Bot 用头像动效承载），dasep 可在员工卡/聊天头显示。
7. **Connectors 市场 + `@` 即时挂载**体验层（能力已在，缺市场与挂载 UX）。
8. **从演示学习（teach-a-task）**：把用户演示的多步流程录成可复用 skill/routine。
9. **会话 idle GC**（审计 T6）、**Auto Review 模型预审**。
10. **记忆边界细化**：跨员工共享知识库 + 个人隐私隔离（哪些记忆是员工私有、哪些可团队共享）。

---

## 4. 不建议的方向（用户已拍板）
- **❌ 「规模模式 / 豆包式新建会话」**：数字员工是「人-同事」关系，不是「人-工具」。`新建` 应语义化为「归档当前主线 + 开新工作线程」（多行归档，见 2026-11-01 对话），**不是丢掉同事记忆**。Grok Bot 的原话即「persistent teammates... instead of disposable one-shot chat sessions」。
- **❌ 把记忆做成「一个大杂烩」**：Grok Bot 明确 Memory 归 Bot、Tools 归 account；dasep 应保留员工级 SELF / 团队级 TEAM 的边界，不要混成一个超大记忆反而噪声化。

---

## 5. 落地建议顺序（与现有审计衔接）
1. **P0-读**：`context_mode` 设置开关 + assembly 默认消费 SELF/TEAM md（半天，纯接线，无新表）。
2. **P0-写**：会话/任务/会议结束时自动蒸馏回写（复用 `rewriteTeamState`/`appendEmployeeNote`，1–2 天，需小模型蒸馏或投影）。
3. **P1-画像**：user_profile 抽取（2–3 天）。
4. **P1-Routine**：定时/事件常驻职责（2–3 天，复用 supervisor 框架）。
5. P2 打磨项。

> 注：以上 P0/P1 均不破坏现有架构（状态 md 已存在、写入 API 已存在、装配段构造已存在）。**核心工作量在「自动蒸馏触发」与「设置开关接线」**，而非从零造记忆系统。这与用户「应类比 Grok Bot」的判断一致——dasep 的底座是对的，差的是「让记忆自动流动起来」。

---

## 6. 待用户确认
- 长期记忆默认开还是关？（建议员工类默认开、任务类按需）
- 蒸馏用「小模型摘要」还是「直接投影任务板结论」？（后者零成本、可重现，推荐先上）
- Routine 是否列入本期？还是先保 P0 记忆读写？
