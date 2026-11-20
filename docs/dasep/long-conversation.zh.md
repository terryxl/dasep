# 长会话能力：三方调研 + 落地记录（dasep × deepseek harness × 行业）

> 调研日期：2026-11-03｜落地日期：2026-11-03（清单 P0～P2 同批交付）
>
> **本文是长会话能力的单一真源**：
> - **第一部分 = 调研问答（Q1–Q12）**：三方摸底 + 缺口清单（D1–D9）。dasep 现状是**调研当时**的代码快照；
> - **第二部分 = 落地记录（L1–L15）**：现在的真相 —— 数据面在哪、开关在哪、为什么这么定、踩过什么坑、怎么复验、还剩什么。
>
> 合并说明：原 `长会话功能实现清单` / `长会话存储选型` / `长会话P0-2·P0-3·P0-5·P1-0·P1-1·P1-2·P1-2b·P1-3·P1-4·P2·P2b 落地说明` 共 13 份文档已合并进第二部分并删除（逐阶段 diff 清单与当轮输出未保留）。
> 附录 A = 原 Q13 来源与可信度（第一部分调研的证据底账）。
>
> 调研目的：为「把数字员工群聊、单聊两套独立实现统一为通用长会话能力（滑动窗口+历史摘要、长期记忆、跨会话记忆）」做三方摸底：dasep 现状 vs deepseek harness（DSH）vs 行业主流落地方案。
> 证据口径（第一部分调研）：
> - 「代码」= 本地源码 `文件路径:行号`，位于 `E:\Project\dasep`，可直接复查；
> - 「✅ 官方」= 官方文档 / 官方仓库 / 官方博客；
> - 「⚠️ 一方称」= 第三方博客 / 评测 / 论文，仅作旁证；
> - 「未确认」= 已调研但未查到公开证据或未实测。
>
> 四维度定义：① **滑动窗口/上下文截断**——对话超过模型上下文上限时如何取舍历史；② **历史摘要**——是否用 LLM 把旧轮次压缩为摘要（而非简单丢弃）；③ **长期记忆**——跨轮次累积的持久知识（人设/偏好/约定/状态）如何写入、存储、检索、注入；④ **跨会话记忆**——不同 session（新会话/重建/停用重开/任务间）之间记忆是否延续、边界与隔离如何定义。

---

## 0. 结论速览（当前状态，2026-11-03 落地后）

> dasep 三行是**落地后**的能力；调研当时的快照见 §Q2（保留作历史对照，勿据其判断现状）。

| 对象 | ①滑动窗口/截断 | ②历史摘要 | ③长期记忆 | ④跨会话记忆 |
|---|---|---|---|---|
| **dasep 主程序任务对话** | DSH compaction（0.8 / 16% 尾部；5 参数由设置注入 profile patch 顶层） | 有（DSH 自动摘要） | **有**：`MAIN.md` `## 自动蒸馏` + 记忆管理面（`memory.enabled` 默认关） | **有**：assistant 镜像 + FTS5 检索注入（默认关） |
| **dasep 数字员工单聊** | DSH compaction + 前端游标翻页 | 有（DSH 摘要）+ rebuild 交接真摘要（默认关） | 有：`SELF.md` + 自动蒸馏 + FTS 检索注入 | 有：`SELF.md` 跨 session + 全库 FTS 检索 |
| **dasep 数字员工群聊** | SQLite 游标分页；投喂 = 窗口 8 条原文 + 历史摘要 | **有**：群聊历史 LLM 摘要（增量缓存，默认开） | 有：`TEAM.md` + 群内成员 md + 蒸馏 + 检索 | 有：md 跨任务 + 群维度子会话镜像 |
| **DSH（deepseek-harness）** | 原生 compaction（80% 触发 / 保留 16% 原文尾部 / 无模型修剪 + spill） | 原生 LLM 摘要（8 段结构化 checkpoint、`/compact`） | **无学习式记忆**（仅 `AGENTS.md` 静态手工注入） | 不自动（显式 `@` 会话引用 + FTS 检索，默认关） |
| **行业主流** | 滑动窗口（Letta/LangGraph）/ 全量长上下文（Gemini）/ compaction（Claude Code） | 递归摘要 / 24h 会话摘要 / Dreaming 后台合成 / 多层摘要 | 记忆块（Letta）/ 记忆服务（mem0）/ 时间知识图谱（Zep）/ 产品级 saved memories | user_id 命名空间（mem0）/ thread 持久化（LangGraph）/ agent_id 永久对象（Letta）/ 项目级隔离（ChatGPT） |

**三句话**：

1. 维度 ①② 继续复用 DSH（compaction + 8 段摘要），dasep 只在其上加「阈值可配 + 群聊投喂侧摘要」——**vendor 零改动**（含配置注入都走 profile patch 顶层覆盖行，不碰源码；2026-11-06 方案 B 后不再走 preset 文本）。
2. 维度 ③④ 已由 dasep 自建补齐：状态 md（SELF/TEAM/成员/MAIN）+ 自动蒸馏 + FTS5 检索注入 + 双端记忆管理面 + 消息镜像（方案 A：SQLite 读权威、写入双写）。
3. 与行业剩余差距收窄到「**检索质量与记忆治理粒度**」：现在是 SQLite FTS5 字面检索（`spaceCjk` 按字 AND），无语义/向量召回、无记忆衰减、锁为整段级 —— 见 §L15。

---

## 第一部分 · 调研问答（Q1–Q12，2026-11-03 调研时快照）

> 本部分保留调研原貌：dasep 现状（Q2–Q3）是**调研当时**的代码快照，Q10 的优先级建议已全部落地。
> 判断现状请看 §0 与第二部分。

## Q1. 这次调研要回答什么问题？

**答**：数字员工产品包含「群聊（团队聊天室）」与「数字员工单聊」两个场景，目前各自有长期记忆、是两套独立实现（存储与 session 生命周期独立，详见 Q3）。目标是把它们统一为「通用长会话能力」：滑动窗口+历史摘要、长期记忆、跨会话记忆。本问答据此做了三方摸底：
- **dasep**：现状能力与欠缺（基于实际读代码，Q2–Q3、Q10）；
- **deepseek harness（DSH）**：身份核实、能力边界、欠缺（Q4–Q6、Q11）；
- **行业主流落地方案**：开发者记忆框架（Letta/mem0/Zep/LangGraph+LangMem，Q7）与产品级方案 + RAG 基建（Q8）；
- 三方差异总对比（Q9）与落地路线（Q12）。

---

## Q2. dasep 现状：三套聊天场景在四维度上各是什么水平？（调研时快照 → 现状见 §0 / §L）

**答**：以下全部基于源码阅读，证据到 `文件:行号`。

### 2.1 主程序任务对话（真人 vs 主 Agent，`dasep-desktop/src/pages/Chat.tsx`）

| 维度 | 现状 | 证据 |
|---|---|---|
| ①滑动窗口/截断 | **dasep 侧不做任何截断**，全部委托 DSH 后端 compaction（自动压缩，阈值 80%） | `dasep-desktop/src/pages/Chat.tsx:523-527` 注释「compaction/prune 做数据压缩 + system/message 清理由 DSH 后端负责」；`domain/employee-settings.ts:313-315` 注释「DSH 自带自动压缩（compaction-basic，auto 默认开、阈值 80%）」 |
| ②历史摘要 | **有**——DSH compaction-basic 自动将旧轮次 LLM 摘要后替换历史；前端无独立摘要逻辑 | `Chat.tsx:526` 注释「compaction 压缩消息 seq 区间 [startSeq,endSeq]，合并历史减少消息条数」 |
| ③长期记忆 | **无**——不注入任何状态 md，无用户画像/偏好积累 | 主程序全程走 `useChatSession`（`Chat.tsx:153`）；员工装配链 `employee-assembly.ts:962` 只在员工会话生效 |
| ④跨会话记忆 | **无**——新建任务 = 新 DSH session，完全独立 | `Chat.tsx:468-470` `createNewSession`；主程序无 dasep_employee_session 映射 |

### 2.2 数字员工单聊（真人 vs 员工，chatKind='chat'）

| 维度 | 现状 | 证据 |
|---|---|---|
| ①滑动窗口/截断 | dasep 侧无滑动窗口；历史留在 DSH session jsonl，由 DSH compaction 自动压缩；前端按游标翻页加载更早消息 | `employees/ChatPanel.tsx:225` `useChatSession(followSessionId)`；`ChatPanel.tsx:774-779` `hasMore/loadingMore/onLoadMore → chat.loadMore()` |
| ②历史摘要 | DSH compaction 自动摘要（同主程序）；另有**可选会话重建（rebuild）**：默认关，每 60 轮/20 任务重开一条新 DSH session，但交接说明**不是摘要**，只是锚点（你是谁、最近 10 个任务标题、cwd、状态 md 路径） | `employee-settings.ts:405-410` 默认 `rebuildEnabled:false, rebuildAfterTurns:60, rebuildAfterTasks:20`；`employee-session-service.ts:248-273` `buildChatHandover` 只列锚点不总结对话；`:236` `shouldRebuildSession` 仅对 chatKind='chat' 生效 |
| ③长期记忆 | **有**——SELF.md（员工个人状态）每轮注入系统提示，硬截断 4000 字符；自动蒸馏在每轮 assistant-stream end 帧触发 | `employee-state-store.ts:212` `STATE_SECTION_CHAR_BUDGET = 4000`；`:215-218` `clampForPrompt`；`employee-memory-distill.ts` 全文；`employee-assembly.ts:962` stateSections 注入 |
| ④跨会话记忆 | **部分有**——SELF.md 跨 session 延续（重建新 session 后仍注入）；但对话本身上下文随 DSH session 销毁而丢失，交接说明只给锚点 | `employee-session-service.ts:745-806` `maybeRebuildSession`；`employee-state-store.ts:249-278` `buildEmployeeStateSections` 每次装配都重读磁盘 md |

### 2.3 数字员工群聊（团队聊天室）

| 维度 | 现状 | 证据 |
|---|---|---|
| ①滑动窗口/截断 | 消息本体**无截断**——全部存 SQLite `dasep_chat_message`，前端 50 条/页游标分页 + 3s 轮询增量；但**投喂员工 LLM 时硬截断**：>400 字消息只截前 400 字给 Lead；群聊上下文只取最近 8 条且每条截 200 字 | `employee-rpc.ts:1607-1608` `content.slice(0, 400)`；`employee-mailbox-service.ts:116-127` `chatDigest` limit=8、每条 `slice(0, 200)`；`useTeamChat.ts:75` `TEAM_CHAT_PAGE=50`、`:88` `TEAM_CHAT_POLL_MS=3000`；`db/chat-store.ts:20` `CONTENT_MAX=2000` |
| ②历史摘要 | **无 LLM 摘要**——投给员工的「团队最近讨论」是最近 8 条原始文本拼接（非摘要）；自动蒸馏只蒸馏**员工自己的回复**，不蒸馏群聊历史 | `employee-mailbox-service.ts:111-114` 注释「完整原文员工可以自己用 team_chat_read 工具拉」；`employee-memory-distill.ts:164` 蒸馏的是员工回复内容 |
| ③长期记忆 | **有**——TEAM.md（团队级）+ 该员工在群里的 `<employeeId>.md`（成员级）每轮注入系统提示，各 4000 字符预算；SELF.md 也同时注入 | `employee-state-store.ts:249-278` 三段注入；`employee-memory-distill.ts:205-230` chatKind='team' 时蒸馏到 team + employee-team 两个 scope |
| ④跨会话记忆 | **部分有**——TEAM.md/成员 md 跨任务 session 延续；但群聊触发的员工执行走**每任务独立 session**（chatKind='task', sessionKey=taskId），任务之间对话上下文不延续；无 @ 的消息投到 Lead 的 **chatKind='chat' 主线 session**（非 team session） | `employee-mailbox-service.ts:269` `deliverTask → sendTaskChat`；`employee-session-service.ts:1155` `openChatImpl(employeeId, 'task', key)`；`:349` `notifyTaskIntent → deps.sessions.sendChat(to.id, body)` |

### 2.4 会话 / 存储 / 记忆边界（读代码确认）

**SQLite 表**（`~/.dasep/storage/dasep.db`，`digital-employee-schema.ts:5`）：

| 表 | 关键字段 | 用途 |
|---|---|---|
| `dasep_employee` | `context_mode(DEFAULT 'fresh')`, `long_term_memory(DEFAULT 1)`, `status`, `kind` | 员工档案；context_mode 仅作提示词文字标注（`employee-prompt.ts:417-418`） |
| `dasep_employee_session` | PK=`(employee_id, chat_kind, session_key)`；`chat_kind IN ('chat','test','team','task')`；`session_id UNIQUE`；`turn_count/task_count/rebuild_info/cwd` | 员工↔DSH session 映射。chat=单聊主线(key='')、task=每任务(key=taskId)、team=群聊(key=teamId) |
| `dasep_chat_message` | `team_id, sender_kind, content(≤2000 字), task_ids(JSON), created_at` | **群聊消息本体**，不双写 DSH；before/after 游标分页（`chat-store.ts:83-151`） |
| `dasep_mailbox` | `mailbox, sender, kind(chat/task/notice), payload, delivery_state` | 员工间消息队列/任务投递，at-least-once |
| `dasep_task` | `team_id, title, owner_id, status, source_key` | 任务板；@群聊消息落板（`employee-rpc.ts:1683`） |

**状态 md 三作用域**（`employee-state-store.ts:212,249-278`；`employee-prompt.ts:481-487`）：

| 路径 | 作用域 | 谁写 | 字符预算 |
|---|---|---|---|
| `employees/<empId>/SELF.md` | 员工个人（跨团队） | end 帧自动蒸馏 + 手动 RPC `employee/distillMemory`（`employee-rpc.ts:546-564`） | 4000 字/段 |
| `teams/<teamId>/TEAM.md` | 团队级 | 自动蒸馏（team/task 带 teamId 时） | 4000 字/段 |
| `teams/<teamId>/<empId>.md` | 团队内成员 | 同上 | 4000 字/段 |

蒸馏 **fail-open**：LLM 不可用/超时 90s/回复 <40 字 → 静默跳过，绝不阻断主流程（`employee-memory-distill.ts:164-190`）。

**消息进入 LLM 上下文的装配链**：

```
主程序: 真人 → DSH session/prompt → DSH 自管历史(compaction)，无 dasep 装配
单聊:   真人 → chatSend → sendChat → DSH session/prompt(steer)
        装配 = 身份+权限+工具+技能+设置+协作+SELF.md(+TEAM+成员md)
群聊:   真人 → teamChatSend → 落 SQLite
        ├─ @员工 → 建任务 → dispatchTask → sendTaskChat(task session)
        │      投喂 = "[任务派发] title\n\n[团队最近讨论]\n<8条×200字>"
        └─ 无@ → notifyTaskIntent → sendChat(Lead, chat 主线 session)
               投喂 = "[任务意图·真人] ... <8条×200字> ..."
```

---

## Q3. 「群聊、单聊是完全独立的两套」到底独立在哪里？

**答**：代码层面，两套**对话流水**确实独立，但**记忆文件与蒸馏管线是共用的**，所谓「完全独立」需要精确化为三层：

| 层 | 群聊 | 单聊 | 是否独立 |
|---|---|---|---|
| 消息存储 | SQLite `dasep_chat_message`（`chat-store.ts:5` 注释：群聊消息**不双写 DSH**） | DSH session jsonl | ✅ 独立（两套存储不互通） |
| session 映射 | 任务维度 `chatKind='task'`（sessionKey=taskId）+ Lead 的 chat 主线 | `chatKind='chat'`（sessionKey=''） | ✅ 独立（`dasep_employee_session` 主键即三要素） |
| 装配链 | `employee-assembly.ts`（身份/权限/工具/技能/状态 md） | 同左 | ❌ 共用 |
| 长期记忆 | TEAM.md + 群内成员 md（+SELF.md） | SELF.md | ⚠️ 同一套 `employee-state-store.ts` 的**不同作用域文件** |
| 蒸馏 | `employee-memory-distill.ts`（team/task 带 teamId 时写群+群员工） | 同文件 chat 作用域 | ❌ 共用同一管线 |

**推论**：要统一的目标在「会话/存储/上下文」这一层——单聊消息（DSH jsonl）与群聊消息（SQLite）两套真相、三种 session kind（chat/task/team，且 team kind 实际主流程未创建，见 U1）各自为政。长期记忆层反而不需要重做，需要做的是「检索化 + 边界细化」（Q10 P1）。

---

## Q4. deepseek harness（DSH）到底是什么？

**答**：**DSH = DeepSeek Harness（`@deepseek-ai/dsh-root` v0.1.7-rc.2，MIT），DeepSeek AI 官方开源的「Agent Harness / 本地优先 Coding Agent 运行时」，不是 DeepSeek-R1 的 RL 训练 harness。** 「一切皆插件」架构，内核跑在 Cordis fork 上，提供 web/desktop/cli 三种装载方式。

- 包名/版本/协议：`vendor/deepseek-harness/package.json:2-4`（`@deepseek-ai/dsh-root`、`0.1.7-rc.2`、MIT）；Node `^22.19||>=24`（:9）。
- 仓库/文档：`vendor/deepseek-harness/README.md:9,34,75`（github.com/deepseek-ai/deepseek-harness；deepseek-harness.github.io；MIT）。
- ✅ 官方：https://www.deepseek.com/harness/en/ 与 https://www.deepseek.com/harness/en/privacy/ —— 自述为 "locally-first, extensible Coding Agent / agent runtime"，`npx @deepseek-ai/dsh web` 即可装载。
- ⚠️ 旁证：https://awesome-deepseekharness.github.io/ 、https://harness-deepseek.org/ 、npm 社区插件生态（如 dsh-hypercompact 等第三方压缩插件）。
- 与 DeepSeek 的关系：官方出品，但**与官方 API 解耦**——经 `llm-deepseek` / `llm-pi-ai` 等适配器接模型；dasep 把它 vendored 作为会话/Agent 底座（参见 `docs/dasep/dsh-storage-sqlite.zh.md` §一）。

---

## Q5. DSH 在四维度上提供什么能力？

**答**：以下基于 `vendor/deepseek-harness` 源码。

### 5.1 ① 滑动窗口 / 上下文截断——原生、非朴素硬切

- 抽象 `CompactionEngine`（`packages/compaction/compaction/src/index.ts:119-193`），默认实现 `BasicCompactionEngine`（`compaction-basic/src/index.ts:113-114`），自动触发挂在 `agent/pre-step`（:158-176）。
- 触发阈值：`thresholdRatio = 0.8`（`compaction-basic/src/config.ts:20`）、`headroomTokens = 65536`（`config.ts:75`）；压缩后保留最近 **`retainRatio = 0.16`** 原文尾部（`config.ts:23`；`region.ts:133-140`）。
- 约束：工具调用/结果对**绝不切分**（`region.ts:143-147,349-355`）；system 头不进压缩区。
- 溢出恢复：收到 `CONTEXT_WINDOW_EXCEEDED` → 强制压一轮后重试（`compaction-basic/index.ts:190-234`）。
- **无模型修剪先行**：`toolResultPruner` 对超长 tool/result 做 head/middle/tail 字符预算裁剪 + image-offload，再重测量（`compaction-basic/index.ts:292-326`；`compaction-tool-result-pruner/src/index.ts:43-53`）；大结果经 `ctx.spillStore` 落盘。

### 5.2 ② 历史摘要——原生 LLM 摘要、结构化、可叠加

- `summarizeWithLlm`：重放对话前缀、把摘要指令作为最后一条 user 消息（保 KV cache）（`summarizer.ts:120-181`）；固定 **8 段结构化 checkpoint**（:32-67）；摘要包在 `<compacted-summary>` 标签内作为一条 user 消息（:22-23,188-194）。
- 遇到旧 checkpoint 要求**合并而非照抄**（:66）；提交用 `surfaceOp:{op:'replace',startSeq,endSeq}`，配 `compaction/start|summary|end` 持久事件（`region.ts:210,237,491,506-509`）。
- 安全约束：摘要必须比原文小否则抛错（`region.ts:418-422`）；`/compact` 手动触发（`command-compact/src/index.ts:14`）。

### 5.3 ③ 长期记忆——DSH 没有学习式/累积式记忆

- 全仓 grep 无 memory service；最接近的是 **`agent-instructions`**：加载 `AGENTS.md`/`CLAUDE.md`(+`.local.`)+`$DSH_HOME/AGENTS.md`，会话开场注入、文件变更时增量投影（`agent-instructions/src/index.ts:4-7`；`config.ts:11-14`），单文件上限 1MiB。性质 = **手工维护、workspace 级、静态**，不是自动累积的记忆。
- `.agents/notes` 是仓库自身 AI 开发工具，`packages` 内 grep `ctx.notes` 0 命中，**非运行时记忆面**。
- **真正的员工长期记忆是 dasep 自建的**（见 Q6）。

### 5.4 ④ 跨会话记忆——DSH 不自动

- 按需 `@[label](dsh-session:<id>)` 引用另一会话的 surface 快照，渲染成「## Referenced sessions」只读块，预算默认占上下文 20%（`session-reference/src/index.ts:55-64,299-377`）。
- 跨会话 FTS5 检索 `ctx.sessionQuery`，但受 workspace 约束、**默认关闭**（`:memory:` + `openAt never`）（`tool-session-query/src/operations.ts:65`；`dsh-storage-sqlite.zh.md` §二/§六）。
- settings/credentials 全局跨会话，但属于配置而非「对话记忆」。

---

## Q6. DSH 原生 vs dasep 自建：边界在哪？

**答**：

| 能力 | 归属 | 证据 |
|---|---|---|
| 会话 JSONL 持久化/续聊、token 计量 | DSH 原生 | `dsh-storage-sqlite.zh.md` §一 |
| 自动压缩（80% 触发、16% 尾部）、LLM 摘要（8 段 checkpoint）、`/compact` | DSH 原生 | `compaction-basic/src/config.ts:20,23`；`summarizer.ts:32-67` |
| 工具结果修剪/spill | DSH 原生 | `compaction-tool-result-pruner/src/index.ts:43-53` |
| 可继续子代理（持久 Session + cold resume） | DSH 原生 | `subagent/src/continuation.ts:1-13` |
| AGENTS.md 静态注入 | DSH 原生 | `agent-instructions/src/index.ts:4-7` |
| 跨会话显式 `@` 引用、FTS 检索（默认关） | DSH 原生 | `session-reference/src/index.ts:55-64` |
| **长期记忆三层状态 md（SELF/TEAM/成员）** | **dasep 自建** | `employee-state-store.ts:1-26` |
| **对话→记忆自动蒸馏** | **dasep 自建** | `employee-memory-distill.ts:1-23`（一轮回复落定 → LLM 写「## 自动蒸馏」段） |
| `longTermMemory` 开关、`contextMode`（开场带多少历史） | **dasep 自建**（DSH 源码中 contextMode 0 命中） | `domain/types.ts:34-38`；`employee-prompt.ts:410-420` |
| 会话分类 chat/team/task | **dasep 自建** | `employee-memory-distill.ts:14`；DSH 内核 `kind` 只是消息来源 user/parent/hook（`core/session/src/types.ts:190-193`） |

**核心判断**：维度①② DSH 原生完整、dasep 直接复用；维度③④ DSH 几乎空白，dasep 自建的状态摘要层刻意与 DSH 对话流水分离（记忆文件注入 system prompt，不混入 messages 历史）。

---

## Q7. 行业主流方案①：开发者记忆框架怎么做？（Letta/mem0/Zep/LangGraph+LangMem）

**答**：

### 全景对比表（✅=官方文档/仓库，⚠️=一方称）

| 维度 | MemGPT/Letta | mem0（OpenMemory） | Zep（含 Graphiti） | LangGraph + LangMem |
|---|---|---|---|---|
| 一句话定位 | 有状态 Agent 运行时：把上下文当 OS 内存，Agent 自己读写记忆 | 外挂式记忆中间件：LLM 抽原子事实写向量库，按 user_id 检索 | 企业级时间知识图谱 Context Graph：bi-temporal 事实 + 混合检索 | 图编排自带 checkpointer/trim/summarize + LangMem SDK 抽长期记忆 |
| ①滑动窗口/截断 | `compaction_settings.mode=sliding_window`：保留最近 ~70%、压缩最老 ~30%（按 token 预算步进）✅ [docs.letta.com/guides/core-concepts/messages/compaction](https://docs.letta.com/guides/core-concepts/messages/compaction/) | 不接管当前窗口——由宿主框架负责，mem0 只决定写哪些事实 ✅ [docs.mem0.ai/integrations/langchain](https://docs.mem0.ai/integrations/langchain) | 不直接截断；`get_context` 按相关性动态拼装（默认最近 2 条消息作 query）✅ [help.getzep.com/retrieving-memory](https://help.getzep.com/retrieving-memory) | `trim_messages(strategy="last", max_tokens=…)` + `RemoveMessage` + Summarization 中间件 ✅ [docs.langchain.com/oss/python/langchain/short-term-memory](https://docs.langchain.com/oss/python/langchain/short-term-memory) |
| ②历史摘要 | Compaction 用独立小模型把老消息压成 summary（上限 50k 字符）；官方承认会丢原文措辞与出处，需 recall search 兜底 ✅ [docs.letta.com/concepts/conversations/index.md](https://docs.letta.com/concepts/conversations/index.md) | 不做「整段对话摘要」一等原语，官方推荐应用层自己 summarize 后 `mem0.add(metadata={type:"profile_summary"})` ✅ [mem0.ai/library/agent-memory/open-source-ai-agents-with-built-in-memory](https://mem0.ai/library/agent-memory/open-source-ai-agents-with-built-in-memory) | 自动多层派生摘要：episode/thread/user summary（user 中心节点）✅ [getzep.com/blog/zep-context-types](https://www.getzep.com/blog/zep-context-types/) | `SummarizationMiddleware` 超阈值后 LLM 把老消息替换为 summary，最近消息保留 ✅ [docs.langchain.com/oss/python/langchain/context-engineering](https://docs.langchain.com/oss/python/langchain/context-engineering) |
| ③长期记忆 | **Core memory blocks**（每轮拼进 system prompt，Agent 用工具自编辑）+ **Archival memory**（向量库按需拉回）+ **Recall**（历史搜索）✅ [letta.com/blog/memory-blocks](https://www.letta.com/blog/memory-blocks)、[docs.letta.com/v1-sdk/memory/archival-memory](https://docs.letta.com/v1-sdk/memory/archival-memory) | LLM ADD-only 事实抽取入向量库 + Memory Decay（最近访问 1.5× boost、闲置压到 0.3×，软排序不删除）+ 可选 Graph Memory ✅ [mem0.ai/blog/introducing-memory-decay-in-mem0](https://mem0.ai/blog/introducing-memory-decay-in-mem0) | Context Graph：node=实体、edge=事实，edge 带 `t_valid/t_invalid/t_observed` bi-temporal；矛盾即失效旧边不删除 ✅ [arxiv.org/pdf/2501.13956](https://arxiv.org/pdf/2501.13956) | BaseStore（KV+向量）跨 thread 持久化；LangMem `create_memory_manager`/`create_manage_memory_tool`/`create_search_memory_tool` 提供完整记忆生命周期 ✅ [blog.langchain.dev/langmem-sdk-launch](https://blog.langchain.dev/langmem-sdk-launch/) |
| ④跨会话记忆 | Agent 是 server-side 永久对象，memory/history/tools 永久挂 agent_id；可并发多个 conversation 线程共享 ✅ [pypi.org/project/letta/0.15.0](https://pypi.org/project/letta/0.15.0/) | `user_id`/`agent_id`/`run_id` 命名空间天然跨会话（官方原话：3 个 Slack 用户 = 3 个独立 store）✅ [mem0.ai/blog/how-to-add-memory-to-langchain-agents](https://mem0.ai/blog/how-to-add-memory-to-langchain-agents) | 以 user graph 为单位，thread 是图上的 episode，一个 user 所有会话共享一张图 ✅ [help.getzep.com/how-to-share-context-across-users-using-graphs](https://help.getzep.com/how-to-share-context-across-users-using-graphs) | Checkpointer 按 thread_id 持久化整个 graph state，支持 replay/fork/time-travel；长期记忆靠 `(user_id, application_context)` namespace 跨 thread ✅ [docs.langchain.com/oss/python/langgraph/use-time-travel](https://docs.langchain.com/oss/python/langgraph/use-time-travel) |
| 最痛的坑 | Agent 自编辑可能写飞人设（需 tool rules + 测试）；compaction summary 丢出处 ⚠️ [neatguycoding.com](https://neatguycoding.com/posts/2026-05-18-weaviate-podcast-letta-ai-with-sarah-wooders-weaviate-podcast-117/) | 幻觉被固化；临时情绪误存为长期偏好；ADD-only + 软衰减 → stale fact 不删除（用户搬走没明说，旧推荐仍冒出）✅ [mem0.ai/blog/memory-eviction-and-forgetting-in-ai-agents](https://mem0.ai/blog/memory-eviction-and-forgetting-in-ai-agents) | 写路径 LLM 密集：Zep 自曝 P95 检索曾 200ms→2s、LLM 成本 3–5×，重构 30× 后恢复 ✅ [getzep.com/blog/scaling-agent-memory-zep-30x](https://www.getzep.com/blog/scaling-agent-memory-zep-30x/) | Checkpoint blob 无限膨胀必须主动 trim（官方论坛专门讨论）✅ [forum.langchain.com/t/how-to-handle-growing-checkpoint-blob/4448](https://forum.langchain.com/t/how-to-handle-growing-checkpoint-blob/4448/1)；LangMem 是 primitives 不是托管服务 ⚠️ [emasterlabs.com/langmem-sdk](https://emasterlabs.com/langmem-sdk) |

### 对 dasep 的直接启示
- **Letta 的 Core memory blocks ≈ dasep 的 SELF/TEAM md**（都常驻 system prompt），但 Letta 多了「Agent 用工具自编辑 + archival 向量外存」，dasep 缺后者 → Q10 P1 的检索层。
- **mem0 的 user_id 命名空间**正好对应对 dasep 的员工/团队/群员工三作用域——说明 dasep 的作用域设计方向正确，缺的是「检索 + 软衰减 + 去重合并」（当前蒸馏按标题替换、合并已有笔记，无相似度去重与时效衰减）。
- **Zep 的坑最有警示**：写路径 LLM 密集（每次 ingestion 都抽实体）成本爆炸——dasep 若把「每轮蒸馏」升级为「每轮图抽取」要按 30× 量级做容量规划；先保持每轮 end 帧蒸馏、低频合并更稳妥。
- **LangGraph checkpointer 的 time-travel/fork** 是 dasep 会话重建（rebuild）可借鉴的形态：重建时把旧 checkpoint 保留而非销毁，可审计、可回滚。

---

## Q8. 行业主流方案②：产品级方案（ChatGPT/Claude/Gemini）与 RAG 基建怎么做？

**答**：

### 产品级对比表

| 维度 | ChatGPT | Claude（Anthropic） | Gemini |
|---|---|---|---|
| ①截断 | 非固定窗口，「不会为每次回复都搜聊天记录」，按相关性动态引用 | 硬截断→接近上限自动 compaction；Claude Code 另给 `/clear`（手写交接摘要）、`/rewind`、subagent（干净子上下文只回收结论） | 1M+ token **全量预填**，截断降级为可选；官方点名「删旧消息/总结/RAG」是别家做法，但承认特定场景仍有价值 |
| ②摘要 | Memory summary 概括个性化信息；改进版持续更新上下文摘要；**Dreaming** 后台从多对话合成记忆状态（无需显式要求） | **memory summary 每 24h 更新**，为每次新对话提供上下文；每项目独立 project summary；Claude Code compaction 保架构决策/未解决 bug、丢冗余工具输出 | 产品层不做对话摘要 |
| ③长期记忆 | **saved memories 与聊天记录分开存储**，删原聊天不删记忆；可搜索/排序/优先级/版本历史；来源含聊天、自定义指令、资料库、已连接应用 | 消费侧聚焦工作上下文（角色/项目/偏好/进行中工作），可查看编辑全部记忆；开发者侧 **memory tool**：create/read/update/delete 跨会话持久文件，just-in-time 按需读回 | 无独立记忆层，长期复用靠 **context caching**（缓存大段输入按小时计费，Flash 约便宜 4 倍） |
| ④跨会话 | 记忆作用于所有未来回复；可分别开关引用 saved memories / chat history；**项目级隔离记忆**（同项目内互引、项目外不互引）；Custom Instructions 全局 | 摘要喂每次新对话；**聊天搜索跨会话底层用 RAG**（显示为 tool call）；chat 与 Cowork 记忆打通 | 跨请求复用同一大上下文靠 context caching（工程层，非用户记忆） |
| 主要坑 | 改进版记忆**不在 BAA 保障范围、勿输 PHI**；受监管 Enterprise 默认关闭 | 坏 autocompact 丢关键线索（压缩那一刻模型最不聪明）；记忆随数据保留策略存，会话删则摘要删 | 长上下文按 token 付费：99% 准确率 × 100 条 = 成本爆炸；Lost in the Middle 中间信息遗忘 |

来源（✅ 官方）：https://help.openai.com/zh-hans-cn/articles/8590148-memory-in-chatgpt ；https://support.anthropic.com/en/articles/11817273-using-claude-s-chat-search-and-memory-to-build-on-previous-context ；https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool ；https://ai.google.dev/gemini-api/docs/long-context?hl=zh-cn ；https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents ；https://claude.com/resources/articles/using-claude-code-session-management-and-1m-context ；https://openai.com/jv-ID/index/chatgpt-memory-dreaming/ ；⚠️ Lost in the Middle：https://arxiv.org/pdf/2307.03172v2

### RAG / 向量库基建要点

- **向量库选型**（⚠️ 均为一方称：arXiv 基准 + 第三方评测）：pgvector（已用 PG/中小规模，ACID+SQL 混合查询）｜Qdrant（全功能库最低延迟，中位 4.55ms，量化省内存）｜Milvus（十亿级性能/美元最佳，运维重）｜Chroma（原型/MVP，生产扩展弱）｜FAISS（纯吞吐库，866 QPS 但无运维特性）。来源：https://arxiv.org/pdf/2608.12812v1.pdf 、https://www.firecrawl.dev/blog/best-vector-databases-2025 、https://blog.milvus.io/blog/choosing-a-vector-database-for-ann-search-at-reddit.md
- **关键环节**：chunk_size≈400–600 token、overlap 10–15%、保留元数据、父子分块（小块检索、大块喂模型）⚠️ https://stochasticsandbox.com/posts/building-reliable-rag-systems-2026-04-28/ ；**Contextual Retrieval**（索引前用 LLM 给每 chunk 补上下文再 embedding，官方实测 top-20 检索失败降 35%）✅ https://www.anthropic.com/engineering/contextual-retrieval ；向量+BM25 混合、RRF(k=60) 融合 ⚠️ https://agenticai.varasrinivas.com/courses/leading-agent-development/rag-review-cheat-sheet.pdf ；rerank（召回 30–50 用 cross-encoder 重排取 top 3–5，最高 ROI）⚠️ 同上；**官方量化**：Contextual Embeddings + BM25 降检索失败 49%，再叠 reranker 降 **67%** ✅ 同上。
- **RAG 做对话长期记忆的做法与边界**：
  - 做法：历史对话按 turn/session 切块入向量库，新问题检索最近对话 ⚠️ [neurips2023-enlsp.github.io/papers/paper_38.pdf](https://neurips2023-enlsp.github.io/papers/paper_38.pdf)；
  - **结构化记忆层更优**：Mem0 抽取/合并 salient 信息（+graph），LoCoMo 上 p95 延迟降 91%、token 省 >90%（⚠️ 厂商自测，论文：https://arxiv.org/pdf/2504.19413 ）；便宜 BM25 也可砍 98% 输入 token、保留水平不劣于全量（⚠️ https://www.preprints.org/manuscript/202608.1369 ）；
  - **缺陷（⚠️ 论文）**：长上下文+RAG 比基线提升 22–66%，但时序推理比人类低 **73%**、对抗问题比基座低 **83%**（https://arxiv.org/pdf/2402.17753 ）；记忆粒度（turn/session/摘要）各有局限；
  - **边界**：需「用户之前提过的具体事实/偏好/跨会话回归」用记忆层/检索；连续多轮指代用近期上下文；Anthropic 官方分层：compaction / note-taking / subagent / just-in-time retrieval（✅ https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents ）。

### 对 dasep 的直接启示
- **产品级三点对齐目标**：① 记忆与聊天记录分开存储、可查看/编辑/删除（ChatGPT/Claude 都有管理面）→ dasep 的蒸馏段目前「人改会被模型重写合并」，缺管理 UI 与版本；② 跨会话 = 摘要（Claude 24h summary）+ 检索（聊天搜索 RAG）双轨 → dasep 目前只有 md 注入单轨；③ 记忆边界 = 项目级/团队级隔离（ChatGPT 项目隔离）→ 对应 dasep「记忆边界细化」缺口（§9.2 P2）。
- **RAG 教训对 dasep**：不要用裸 RAG 全量喂群聊历史；用「结构化抽取/摘要 + 检索」组合；检索只注入 top-k 而非全量 4000 字，可显著省 token（Mem0 实测 90%+，⚠️）。

---

## Q9. 三方能力差异总对比（核心表，调研时快照）

**答**：以 dasep 现状为基准，逐项对比 DSH 原生与行业主流代表性做法。

| 子项 | **dasep（现状）** | **DSH（deepseek-harness）** | **行业主流（代表性）** |
|---|---|---|---|
| ①截断触发 | 主程序/单聊：委托 DSH；群聊：投喂 400 字硬截断 + 8×200 字拼接（代码 `employee-rpc.ts:1607-1608`、`employee-mailbox-service.ts:116-127`） | token 预算压缩：80% 触发、headroom 65536、保留 16% 原文尾部；先无模型修剪再压缩（`compaction-basic/src/config.ts:20,23,75`） | 滑动窗口保留最近 70%（Letta）✅；trim_messages 按 token（LangGraph）✅；长上下文全量塞入（Gemini）✅ |
| ①截断后历史形态 | 单聊/主程序：DSH 摘要替换；群聊：消息本体永久保留在 SQLite，可翻页找回 | 摘要替换 + 16% 原文尾部保留；工具结果可 spill 落盘 | Letta：摘要 + recall memory 原文可搜 ✅；LangGraph：checkpoint blob 可 time-travel 恢复 ✅ |
| ②摘要触发 | 仅靠 DSH compaction 自动（80%）；rebuild 交接=锚点非摘要、默认关；群聊无摘要 | 自动（agent/pre-step）+ 手动 `/compact`；8 段结构化 checkpoint、可叠加合并 | ChatGPT Dreaming 后台合成 ✅；Claude 24h 会话摘要 ✅；Zep 多层派生摘要 ✅；LangGraph SummarizationMiddleware 阈值触发 ✅ |
| ②摘要结构化 | 无（DSH 侧 8 段结构，dasep 不感知）；蒸馏段是「## 自动蒸馏」自由文本 | 8 段固定结构（决策/进展等），合并旧 checkpoint | Letta summary 50k 字符上限；Zep episode/thread/user 三层；LangMem consolidation 合并多说法为一条 ✅ |
| ③记忆存储 | 状态 md 文件（SELF/TEAM/成员），`~/.dasep/employee/` | 无学习式存储；仅 AGENTS.md/CLAUDE.md 静态文件（1MiB 上限） | 向量库（mem0/Letta archival）✅；知识图谱（Zep）✅；BaseStore（LangMem）✅；产品级 saved memories 独立存储 ✅ |
| ③写入机制 | 自动蒸馏（end 帧触发、fail-open、<40 字跳过）+ 零成本投影（任务真源重写 TEAM.md） | 无（记忆由人写 AGENTS.md） | LLM 事实抽取（mem0 ADD-only）✅；Agent 自编辑（Letta core memory 工具）✅；后台 consolidation（LangMem ReflectionExecutor）✅ |
| ③检索/注入 | **全量注入**：每轮把三份 md 各 4000 字拼进 system prompt，无向量检索 | 无检索（静态注入 + 显式 @ 引用） | 语义检索 top-k 注入（mem0/Zep/LangMem/Letta archival 全部是检索式）✅；混合检索 vector+BM25+图遍历（Zep）✅ |
| ④跨会话机制 | 状态 md 跨 session 延续（单聊重建后、群聊任务间）；主程序无；会话分类 chat/task/team 三套映射 | 不自动；显式 @ 会话引用（20% 预算）+ FTS（默认关） | user_id/agent_id 命名空间（mem0）✅；thread_id 持久化 + time-travel（LangGraph）✅；agent_id 永久对象（Letta）✅；项目级隔离（ChatGPT）✅ |
| ④边界/隔离 | 员工私有（SELF）vs 团队共享（TEAM/成员 md）已分；跨员工共享知识库与隐私隔离未做（§9.2 P2） | workspace 级隔离 | user 级独立 store（mem0）✅；项目级隔离（ChatGPT）✅；account 级跨用户合并（Zep）✅ |
| 成本/运维 | 蒸馏 = 每轮一次 LLM 调用（fail-open）；压缩 = DSH 每次额外一次 LLM 调用（未单独计费） | 压缩额外一次 LLM 调用（G4）；社区已有本地无模型压缩插件旁证痛点 ⚠️ | Zep 写路径 LLM 3–5× 成本教训 ✅；RAG 检索省 token 90%+（⚠️ 厂商自测）；长上下文按 token 付费（Gemini）✅ |

**一句话总评**：**DSH 是「会话压缩」专家（①②），行业是「记忆」专家（③④），dasep 站在两者中间——复用了 DSH 的①②，自建了③④的雏形（状态 md + 蒸馏），但③④的「检索化、边界化、可管理化」与行业差距最大。**

---

## Q10. dasep 有哪些欠缺？需要做哪些优化？（按优先级，调研时快照；D1–D9 已全部处理，见 §L1 / §L12）

**答**：先列完整欠缺清单（读代码得出），再给优先级排序与优化建议。所有建议服务于「把两套独立实现统一为通用长会话能力」。

### 10.1 欠缺清单（证据）

| # | 欠缺项 | 证据 | 严重度 |
|---|---|---|---|
| D1 | **主程序任务对话完全没有长期记忆**——新建任务即失忆，无用户画像/偏好积累 | `Chat.tsx:153` 走 useChatSession；无状态 md 注入 | 高 |
| D2 | **群聊历史无 LLM 摘要**——只有最近 8 条原始文本拼接（每条 200 字截断），更早上下文员工看不到 | `employee-mailbox-service.ts:111-127` | 高 |
| D3 | **群聊投喂 400 字硬截断**——>400 字消息 Lead 只看到前 400 字 | `employee-rpc.ts:1607-1608` | 中 |
| D4 | **会话重建交接不是对话摘要**——只给锚点（名字/任务标题/cwd/md 路径），不总结旧对话；且默认关闭、仅 chat kind 生效 | `employee-session-service.ts:236,248-273`；`employee-settings.ts:405-410` | 中 |
| D5 | **无向量/RAG 检索层**——长期记忆全靠系统提示全量注入，4000 字硬截断，无关记忆也占 token；蒸馏段无相似度去重 | `employee-state-store.ts:212,249-278` | 中 |
| D6 | **context_mode（fresh/memory）是假开关**——只写一行提示词文字，不实际裁剪历史 | `employee-prompt.ts:417-418`（DSH 侧 contextMode 0 命中，见 Q11 G3） | 低 |
| D7 | **chatKind='team' session 主流程未创建**——schema/workspace/蒸馏都支持，但实际群聊消息走 chat（Lead 主线）与 task（@员工）；teamChatDelete 按 'team' 过滤可能清错 session | `employee-mailbox-service.ts:269,349`；`employee-session-service.ts:1155`；未确认 U1 | 中 |
| D8 | SELF.md 在员工删除时不随 TEAM.md 清理 | `employee-state-store.ts:140-157` | 低 |
| D9 | 群聊删消息后清上下文依赖前端两步走（后端删 SQLite → 前端删 DSH session → 前端调 teamChatForget），中间崩溃留脏映射 | 前端群聊删除流程 | 低 |

另有主程序级「用户画像抽取层」「记忆边界细化」在 `digital-employee.zh.md` §9.2 列为未实现（P1/P2），与本清单 D1/D5 同源。

### 10.2 优先级排序与优化建议

**P0 —— 决定统一架构的（本阶段先做）**

| 建议 | 目标 | 参考（行业/DSH） |
|---|---|---|
| **A. 确立统一长会话分层模型**：对话流水层（DSH session，复用 DSH compaction/摘要）+ 记忆层（状态 md + 摘要 + 检索）两层抽象，单聊/群聊/主程序共用同一套记忆层接口（读写/注入/边界） | 消除「两套独立」：存储双轨（SQLite 群聊消息 vs DSH jsonl 单聊消息）需要决策——方案① SQLite 为消息权威 + DSH 只跑上下文（对齐群聊现状，单聊迁入）；方案② 双写并对齐游标/删除语义。无论哪种，`dasep_chat_message` 与 session jsonl 的关系要在模型层说死 | mem0 的 user/agent/session 三层 scope ✅；LangGraph 短期（checkpointer）+长期（BaseStore）两层 ✅ |
| **B. 群聊历史 LLM 摘要（D2）**：把 `chatDigest` 的 8×200 拼接升级为「LLM 摘要 + 最近 N 条原文」两级结构，让员工能看到团队更早上下文；摘要频率（每 M 条/每任务投喂时）参数化 | 补上群聊「历史摘要」维度；对齐单聊已有的 DSH 摘要能力，三场景拉平 | Zep 的 thread summary ✅；Claude 24h project summary ✅；DSH `summarizer.ts` 8 段结构可复用 |
| **C. 投喂截断参数化（D3）**：400 字硬编码 → `employee-settings` 参数 + 截断前先摘要兜底（长消息给摘要而非头 400 字） | 消除「长消息后半段丢失」；与 B 复用同一摘要管线 | mem0 抽取式记忆天然压缩 ✅ |

**P1 —— 记忆能力补强的（P0 定型后）**

| 建议 | 目标 | 参考 |
|---|---|---|
| **D. 记忆检索层（D5）**：状态 md / 蒸馏段建立向量索引（embedding + 语义检索），按当前对话 query 检索 top-k 记忆注入，替代「三份 md 全量 4000 字」；蒸馏写入时做相似度去重/合并 | 对齐行业「检索式记忆」；省 token（参考 mem0 自测省 90%+ ⚠️）；解决「无关记忆也占满 4000 字」 | mem0 ✅；Zep 混合检索 ✅；LangMem search tool ✅；Anthropic Contextual Retrieval ✅ |
| **E. 会话重建交接升级为真摘要（D4）**：rebuild 交接说明 → LLM 摘要（关键决策/待办/未决问题/约定），与 DSH compaction 摘要并存（compaction 摘要旧对话给模型看，交接摘要给新会话立上下文）；rebuild 默认开启策略 + 保留旧 checkpoint（可回滚） | 让「跨会话」真正延续对话理解而非只延续锚点 | Claude Code `/compact` 手写交接 ✅；LangGraph checkpoint 保留 ✅ |
| **F. 主程序任务对话接入记忆（D1）**：用户画像/偏好抽取（对齐 Grok Bot user profile 与 ChatGPT saved memories），把主程序也纳入统一记忆层（独立命名空间） | 主程序不再「新建任务即失忆」 | ChatGPT saved memories ✅；Claude memory tool ✅ |
| **G. 记忆边界与可管理性**：员工私有 vs 团队共享明确规则 + 记忆查看/编辑/删除 UI（对齐产品级管理面）；蒸馏段「人改会被模型重写」问题给出优先级规则 | 补 `digital-employee.zh.md` §9.2 的「记忆边界细化」 | ChatGPT 记忆管理 ✅；Claude 记忆查看编辑 ✅；mem0 user 隔离 ✅ |

**P2 —— 收尾与治理**

| 建议 | 目标 | 参考 |
|---|---|---|
| **H. context_mode 落地（D6）**：fresh/memory 要么真正控制历史裁剪（接入 DSH 或 dasep 侧 messages 裁剪），要么删除该字段，避免「配置骗人」 | 与现有「撤下零消费者配置」口径一致（`digital-employee.zh.md` §9.1 已撤过同类控件） | — |
| **I. chatKind='team' 收口（D7/U1）**：确认 team session 创建路径，统一群聊会话语义（当前 @ 走 task、无@走 chat，混在 Lead 主线），避免 teamChatDelete 清错 session | 群聊会话边界可审计 | LangGraph thread 语义统一 ✅ |
| **J. 压缩成本计入计费（DSH G4）**：DSH compaction 每次一次额外 LLM 调用，纳入 token/成本统计与员工配额 | 成本可观测 | Zep 写路径成本教训 ✅ |
| **K. 清理 D8/D9**：员工删除级联清理 SELF.md；群聊删消息的两步流程改事务化/补偿 | 生命周期一致 | — |

---

## Q11. dsh 有哪些欠缺？dasep 侧如何应对？

**答**：

| # | DSH 欠缺 | 证据/说明 | 对 dasep 影响 | dasep 现状/对策 |
|---|---|---|---|---|
| G1 | **无长期记忆/员工画像存储与自动蒸馏** | 全仓无 memory service；只有 AGENTS.md 静态注入（`agent-instructions/src/index.ts:4-7`） | dasep 必须自持（方向正确） | ✅ 已自建（状态 md + 蒸馏） |
| G2 | **跨会话不自动**，只能用户显式 `@` 引用 | `session-reference/src/index.ts:55-64` | 跨会话记忆要 dasep 自建 | ✅ 已用 md 注入绕开；P1 检索层进一步补强 |
| G3 | **无「会话开场带多少历史」模式开关**；`contextMode` 在 DSH packages 0 命中 | Q6 表；`employee-prompt.ts:417-418` | fresh/memory 只是提示词声明，DSH 内核不会真裁剪历史 | ⚠️ P2 建议 H：落地或删除 |
| G4 | **压缩依赖一次额外 LLM 调用**（成本+延迟） | `summarizer.ts:120-181`；社区已有本地无模型压缩插件旁证 ⚠️ | dasep 计费需计入这次摘要调用 | ⚠️ P2 建议 J |
| G5 | **会话日志仅 JSONL、无 SQLite 后端** | `dsh-storage-sqlite.zh.md` §一/§二 | dasep 只能自建消息元数据表做审计 | ✅ 已自建 `dasep_chat_message` 等（群聊侧）；单聊侧审计仍缺 |
| G6 | **跨会话 FTS 默认关闭且受 workspace 约束** | `tool-session-query/src/operations.ts:65` | 企业级历史搜索需显式启用落盘 | ⏸ 按需启用 |
| G7 | **subagent Activation 是进程本地**，重启靠 cold resume | `subagent/src/continuation.ts:1-13` | 无跨进程共享内存 | ✅ cold resume 已按此设计 |
| G8 | **公开 API pre-stable，会 breaking changes** | `package.json:2-4`（0.1.7-rc.2） | 依赖稳定性风险 | ✅ 锁版本 vendored；升级需回归 |
| G9 | **无 embedding/rerank 模型面** | vendor 全仓无 embedding/rerank | 长期记忆语义召回必须 dasep 自建 | ⏸ P1 建议 D（检索层需自带 embedding） |

**一句话**：DSH 的欠缺集中在「记忆」这一层（G1/G2/G3/G9），而这恰好是 dasep 已经在自建补的（方向正确）；剩下的是工程治理（G4 成本、G5 审计、G6 检索开关、G8 版本）与一个语义坑（G3 contextMode 假开关）。

---

## Q12. 落地路线：把两套独立实现统一为通用长会话能力

**答**：

### 统一分层模型（建议）

```
┌ 应用层：单聊 UI · 群聊 UI · 主程序 Chat   （三套前端，共用长会话组件/游标/分页约定）
├ 记忆层（dasep 自建，三场景共用）：
│   状态 md（SELF/TEAM/成员）· 自动蒸馏（end 帧触发）
│   + 历史摘要（群聊 LLM 摘要、rebuild 交接真摘要，复用 DSH summarizer 思路）
│   + 检索（embedding + top-k 注入，替代全量 4000 字）
│   + 用户画像（主程序接入）· 记忆管理面（查看/编辑/删除/边界）
├ 会话层（DSH 原生，权威）：session jsonl · compaction（80%/16% 尾部）· 8 段摘要 checkpoint · 可继续子代理
└ 存储层：dasep.db（业务权威：员工/团队/消息/任务/记忆元数据） ↔ DSH 会话库
```

### 三步走

| 步骤 | 内容 | 验收标准 |
|---|---|---|
| **Step 1 · 定型与拉平** | Q10 P0：定分层模型与存储双轨决策；群聊历史 LLM 摘要（B）；投喂截断参数化（C） | 三场景在「摘要」维度能力拉平；双轨存储关系写入架构文档 |
| **Step 2 · 记忆补强** | Q10 P1：检索层（D）；rebuild 真摘要 + 保留旧 checkpoint（E）；主程序接入记忆（F）；记忆边界与管理面（G） | 单聊/群聊/主程序共用一套记忆层接口；检索注入可开关并默认生效 |
| **Step 3 · 收口治理** | Q10 P2 + Q11 对策：context_mode 落地或删除（H）；team session 收口（I）；压缩成本计费（J）；生命周期清理（K）；FTS 按需启用 | 无「配置骗人」字段；会话边界可审计；成本可观测 |

**两条提醒**：
1. **不要为了统一而统一记忆**：`digital-employee.zh.md` §9.3 已决策「不做一个大杂烩记忆」——保留员工级/团队级边界（对齐 Grok Bot Memory 归 Bot），统一的是「接口与生命周期」而非「文件合并」。
2. **检索层上线前先画 token 账**：蒸馏每轮一次 LLM 调用 + DSH 压缩每次一次 LLM 调用 + 检索 embedding——参考 Zep 30× 教训，按「每轮 N 次 LLM 调用」做容量规划。

---

## 第二部分 · 落地记录（as-built，2026-11-03）

> 本部分由原 13 份文档合并而来（清单见文首「合并说明」）。
>
> **合并口径**：只保留四类长期有用的信息 —— ① **数据面**（表 / 文件 / 开关在哪）；② **决策与理由**（为什么这么定，别再翻案）；③ **踩坑**（不看会重复踩）；④ **复验方法与剩余待办**。
> 逐阶段的「改动文件逐条清单 + 当轮 tsc/build 输出 + 临时冒烟脚本断言明细」已丢弃 —— 它们只对当轮有意义，代码本身即真源。
>
> **状态**：清单 P0～P2 全部落地（P2-3 未评估，见 §L15）。所有新能力一律「**默认关 / 默认等价现状**」，这是本项目贯穿始终的硬纪律。

---

### L1. 落地总表

| 项 | 内容 | 状态 | 主落点 |
|---|---|---|---|
| P0-1 | 统一长会话分层模型（接口 + 双端独立配置） | ✅ 骨架 + 已被消费 | `dasep-common/src/long-conversation/{types,interfaces,config}.ts` |
| P0-2 | 群聊历史 LLM 摘要（触发 / 缓存 / 增量 / 注入） | ✅ | `employee/backend/src/team-chat-digest.ts` + `db/team-digest-store.ts` |
| P0-3 | 投喂截断参数化 + 长消息摘要兜底 + DSH compaction 阈值注入 | ✅ | `employee-rpc.ts`（teamChatSend）、`team-chat-digest.ts#summarizeLongMessage`、`scripts/dev-all.js` |
| P0-5 | 记忆面计费归集（`memory/*` 审计 + 月度聚合）+ 推理链路轮次 token 统计 | ✅ | `memory-billing.ts`、`db/audit-store.ts#memoryCostMonthly`、`dasep-common/src/utils/turn-token-summary.ts` |
| P1-0 | 消息镜像 + 会话映射收口（方案 A，员工侧先行） | ✅ | `dasep_session_message` + `long-conversation-store.ts` |
| P1-1 | 主程序阶段 2 补写 + 群聊 content 上限参数化 | ✅ | `host/dasep-main-longconv.ts` + `dasep_main_session` |
| P1-2 | 长期记忆检索层（FTS5 起步） | ✅ | `db/longconv-fts.ts` + `dasep_longconv_fts` |
| P1-2b | 会话重建（rebuild）交接升级为真摘要 | ✅（默认关） | `employee/backend/src/session-handover-summary.ts` |
| P1-3 | 主程序任务对话接入长期记忆（MAIN.md + 检索 + 蒸馏 + 计费） | ✅ | `host/dasep-main-memory-{inject,distill}.ts`、`host/dasep-main-assistant-mirror.ts` |
| P1-4 | 记忆边界规则 + 两侧记忆管理面 | ✅ | `dasep-common/src/long-conversation/memory-scope.ts`、`host/dasep-main-memory-govern.ts`、`employee-rpc.ts#memory*` |
| P2-1 | context_mode 下线（假开关） | ✅ | `employee-prompt.ts`、`EmployeeWizard.tsx` |
| P2-2 | team 会话语义收口（每群一条 / 删群硬删） | ✅ | `employee-store.ts#removeAllTeamSessions` |
| P2-3 | 压缩/蒸馏成本计入计费 + 配额前置 | ⏳ 部分：归集已做（P0-5）；entitlement 配额前置**已拍板不做** | 见 §L15 |
| P2-4 | 记忆与消息生命周期一致性（删除链路） | ✅ | FTS 物理清理 + 删链路矩阵（§L10.3） |
| P2-5 | 跨会话历史检索启用 | ✅ 已覆盖（FTS 全库检索即跨会话，无需新开关） | `longconv-fts.ts#retrieveMessages` |

---

### L2. 分层与数据面（现在的真相）

```
应用层：单聊 UI · 群聊 UI · 主程序 Chat（共用 @dasep-ai/component 的 ChainLog / useChatSession）
记忆层（dasep 自建，三场景共用接口 IMemoryStore）：
  md 状态（SELF/TEAM/成员/MAIN）· 自动蒸馏 · 群聊历史摘要 · FTS5 检索注入 · 记忆管理面
会话层（DSH 原生，权威）：session jsonl · compaction(0.8/0.16) · 8 段摘要 checkpoint
存储层（读写权威 = SQLite dasep.db）：消息镜像 / 群聊消息 / 会话映射 / 摘要缓存 / FTS / 审计
```

**SQLite 表（`~/.dasep/storage/dasep.db`）**

| 表 | 关键列 | 语义 |
|---|---|---|
| `dasep_employee_session` | PK `(employee_id, chat_kind, session_key)`、`session_id UNIQUE`（反查索引） | 员工↔DSH session 映射；`chat_kind ∈ chat/test/team/task` |
| `dasep_session_message` | `id`、`session_id`、`role(user/assistant/system/tool)`、`content`、`sender`、`seq`、`created_at`；`UNIQUE(session_id, seq)` | **会话维度消息镜像**（员工单聊/任务 + 主程序）。群聊聊天室消息**不进此表** |
| `dasep_main_session` | `session_id` PK、`scenario='main'`、`owner='main'`、`context_key=''` | 主程序映射（员工表 `chat_kind` CHECK 不含 main，故独立小表） |
| `dasep_chat_message` | `team_id`、`sender_kind`、`content`、`task_ids`、`created_at` | 群聊聊天室消息**权威**（S11：不双写 DSH） |
| `dasep_team_digest` | PK `team_id`、`digest_until_id`、`summary`、`updated_at` | 群聊历史摘要缓存 + 增量边界 |
| `dasep_longconv_fts` | FTS5 contentless：`message_id`、`source('session'\|'chat')`、`content`（写入前 `spaceCjk`）、`created_at` | 检索索引；正文不存副本，命中后 JOIN 回源表 |
| `dasep_audit` | `action`（`memory/summarize\|distill\|retrieve`）、`detail_json`（token 全在 json） | 记忆面计费，**未加列、未建平行账本** |

**记忆文件（md）**

| 路径 | 域 | 谁写 | 锁文件 |
|---|---|---|---|
| `~/.dasep/storage/MAIN.md` 的 `## 自动蒸馏` 段 | `main`（真人） | 主程序蒸馏（`host/dasep-main-memory-distill.ts`）+ 人手写 | `MAIN.md.lock.json` |
| `~/.dasep/storage/PREFERENCE.md` | 偏好（与记忆**双轨独立**） | `host/dasep-preference-collector.ts`（每 5 条用户消息） | — |
| `<资源根>/employee/employees/<empId>/SELF.md` | `self` | 员工蒸馏 + 手动 RPC | `<文件名>.manual-lock.json` |
| `<资源根>/employee/teams/<teamId>/TEAM.md` | `team` | 蒸馏 / 任务板投影 | 同上 |
| `<资源根>/employee/teams/<teamId>/<empId>.md` | `team-member` | 同上 | 同上 |

---

### L3. 群聊摘要与投喂（P0-2 / P0-3）

**投喂结构三级形态**（`team-chat-digest.ts#build`，同一链路按开关与数据量自动选）：

1. `summary.enabled=false` → **完全等价旧行为**：最近 8 条 × 每条 200 字原文拼接；
2. 开摘要但窗口外历史量小（< `compactionThresholdRatio × 窗口字符`）→ 原文直附，零模型成本；
3. 达到阈值 → `[历史摘要]`（LLM，缓存）+ `[最近消息]`（窗口 8 条原文）。

**增量演进**（`dasep_team_digest.digest_until_id` 为边界）：边界命中 → 复用缓存零 LLM；新增历史 ≤600 字 → 原文直附只滚边界；>600 字 → LLM 合并（旧摘要 + 新增 → 新摘要，按 `summary.maxChars` 截断）；覆盖消息被删（`getByIds` 查不到边界 id）→ 整体重建；`teamChatDelete` 成功后 `invalidate(teamId)`。窗口外历史拉取**封顶 4000 字**。

**LLM 通道**：复用 `getDistillLlm()`（host 注入的 `generateText` 包装，与长期记忆蒸馏同一条），超时 **30s**（在线投喂路径，短于蒸馏的 90s），`maxTokens=1024`。**fail-open**：未注入/超时/空 → 回退「缓存摘要 + 新增原文」，投喂不丢不阻断；`build()` 整体失败 → 空串（退化为「无前文」）。

**截断参数化**：`teamChatSend` 的 400 字硬截断改为读 `dialog.feedTruncateChars`（截断、聊天室回执文案、审计 `fed` 三处同源）；`@` 解析仍用原文。`summary.longMessageFallback=true` 时超长消息改走 `summarizeLongMessage()` 提炼要点（失败回落硬截断），审计 `chat/long-truncated` 带 `mode: summary|truncate`。

**DSH compaction 装配与阈值注入（vendor 零改动；2026-11-06 方案 B 重写）**：

```
设置-通用 · 长会话（config.yml 顶层 longConversation.dialog.slidingWindow，5 个参数）
  → scripts/compaction-override.mjs（纯函数：读配置 + 生成顶层覆盖行，带单测）
  → scripts/dev-all.js#buildCordisPatch()（启动 / --ensure-dsh-env 时）
  → profile patch **顶层**三条 id-targeted 覆盖行：
      compaction-basic / command-compact / tool-result-pruner（disabled:false + config）
  → 就地改 base bundle 的同名条目（不是 insert，避免重复 id）→ 顶层装配 → 阈值生效
```

**2026-11-06 实测结论：推翻此前 U6「compaction 真启用」的判断**。启动日志从 11-05 13:02 起**每次**都报 `preset-dasep (@deepseek-ai/dsh-agent-preset): pending (waiting for service: agentPresets)`，该 preset 一次都没激活；4 个会话 jsonl 里 `compaction/*` 事件 **0 条**、日志压缩告警 **0 条**、手动 `/compact` 也只是普通 `user/message`（当轮还以 `PI_AI_ERROR` 结束）。也就是说界面阈值与 `preset-dasep.yml` 里给 intern-s1 写死的 `modelPolicies`（0.7 / 2048 / 4096 / 2048）都落在一张**从未被加载的配置单**上，且 `modelPolicies` 优先级（`config.ts#resolveTargetPolicy`）高于顶层值 → 界面开关是假的。

**方案 B 的取舍**：不修 preset 激活（一激活会一次性拉起其中几十个插件，影响面大），改为**顶层装配**压缩三件套。可行性依据：base bundle 的 `- insert:` 本来就有这三条同名条目（官方 web-app overlay 只是顶层 `disabled: true`，因为想把「读取 tokenMeter 的压缩后端」搬进 preset 作用域）；`applyEntryPatches`（`boot/app-boot/lib/index.js:61-109`）对 `- id:` 是就地覆盖 `target[key]=value`；装配链按 bundle → profile → launcher 顺序在累积数组上应用（同文件 `:465-475`），profile 覆盖最后生效；`api/session-controller` 的 `ArchivedSessionGate` 证明 host plane 插件用 `ctx.on('agent/pre-step')` 能正常收到 agent 事件，且 `compaction-basic` 的 `inject=['llm','tokenMeter','sessions']` 都在顶层。

**参数是 5 个不是 2 个**：`headroomTokens`（vendor 默认 **65536**；32K 窗口下 `resolveCompactSpec` 的压力预算 `W−输出预留−headroom` 恒为负 → 抛 `TargetPressureConfigError` 后跳过，压缩永不触发）、`maxTokens`（摘要 LLM 输出上限，默认跟随 headroom）、`retainTokens`（绝对尾部 token 数，>0 时**盖掉** `retainRatio`，故界面允许填 0 表示用比例、二者二选一注入）此前既无 UI 也无注入，现全部收口；`preset-dasep.yml` 里的写死 `modelPolicies` 已删除，压缩组整体移出 preset（preset 内嵌同名 id 会污染 `entryMap`，让顶层覆盖打错目标）。

**生效时机**：改设置 → **保存即补写 profile patch**（2026-11-20 起，见下）→ **重启 DSH**（插件从 disabled → enabled 涉及实例化，HMR 不保证）。验收判据：会话 jsonl 出现 `compaction/start|summary|end` 事件、日志出现 `compaction (step pressure): shadowed ...`、`/compact` 被当命令执行。员工单聊/任务会话同享这份顶层配置。

**2026-11-20 补写（#9：修「保存了却不生效」）**：上面那条链只在 `dev-all` 启动时快照一次 —— 设置页改完 `maxTokens` 点保存，`config.yml` 变了、控制台报「已保存」，但 profile patch 里还是旧数，要等下次 `pnpm dasep` 才更新。现在 `setLongConversationConfig` 保存成功后顺手调 `dasep-config/syncCompaction`：

- 宿主侧 `dasep-desktop/host/compaction-patch-sync.ts` 读 `config.yml` 的 `dialog.slidingWindow`（清洗区间与 `compaction-override.mjs` 逐项一致）→ 生成同样的三条顶层覆盖行 → **手术式替换**（只删/写 `compaction-basic` / `command-compact` / `tool-result-pruner` 三条块及其托管注释，其余行逐字保留）→ tmp+rename 原子落盘；
- profile 定位：`DSH_HOME`（env 优先，否则 `~/.dasep/dsh`）下 `profiles/*/cordis.patch.yml`；**只有恰好一个 profile 时才写**，多个则回 `patchPath=null` + 原因（不猜谁在用）；
- 幂等：数值没变就不写盘（`changed=false`，不误报「需重启」）；`tests/compaction-patch-sync.test.ts` 5 项覆盖「只换三条 / 原位替换 / 幂等 / 无块时追加」；
- 仍**不热生效**：写完由设置页回显「已写入，重启生效」。`dev-all` 下次启动照旧按 `config.yml` 重算整份 patch，两边同源，不会打架。

---

### L4. 存储收口（方案 A）与消息镜像（P1-0 / P1-1）

**决策（已拍板）**：**方案 A** —— SQLite 为消息查询/审计/检索**读权威**，写入侧双写；DSH JSONL 保持 DSH 会话内部实现（续聊/compaction 替换/删除都在它自己那一层，两边**不做同步**）。存量 JSONL **不迁移**（新写双写，历史按需补录）。

选 A 而不选「JSONL 权威 + 镜像」的理由：DSH 没有删除钩子，镜像跟随 `surfaceOp`/compaction 区间推断成本高且易漏；A 的一致性风险集中在**写入点双写**一处，可用「SQLite 为读权威 + 失败 warn + 打点」收敛。

**双写点（时序纪律：先 DSH、后 SQLite，DSH `accepted` 之后才写，失败 fail-open 不阻断、不重投）**

| 端 | 写入点 | 写什么 |
|---|---|---|
| 员工 | 四个 DSH 受理点（`deliverText` / `sendChat` / `sendTaskChat` / `sendTeamChat`）单点收敛在 `mirrorFedMessage` | 投喂消息 |
| 员工 | `employee-assembly.ts` 回复捕获点（`flushEmployeeReplyToChat` 之前） | assistant 消息（chat/task 维度） |
| 主程序 | `Chat.tsx` 主发送 / followups 受理成功后 `mirrorMainMessage` → `POST /api/dasep-main-longconv` | 用户消息 |
| 主程序 | `host/dasep-main-assistant-mirror.ts`（`agent/assistant-stream` end 帧，debounce 500ms，`agent/disposed` 补偿 flush） | assistant 回复 |

**主程序重生成（onRegenerate）不补写**：DSH 复用上下文重生成、不新增用户消息，补写会造重复行。

**mapKey 约定**：群聊聊天室 `{team, owner:teamId, contextKey:teamId}`（读 `dasep_chat_message`）；员工单聊 `{chat, owner:empId, contextKey:''}`；任务 `{task, owner:empId, contextKey:taskId}`；群维度子会话 `{team, owner:empId, contextKey:teamId}`；主程序 `{main, owner:'main', contextKey:''}`。`chat_kind='test'`（试聊）归一为 `chat`；`'main'` 在员工侧实现**一律抛错/跳过**（防静默错写）。

**删除联动**：`dasep-message-delete` 消息删除后清镜像（`removeByIds`）；`dasep-session-delete` 会话删除后清消息 + 映射行（`removeBySession` + `clearMainSessionRow`）；`removeTeamSessions` 摘除会话时清镜像。全部幂等、单步失败不阻断。

---

### L5. 长期记忆检索层（P1-2，FTS5）

**介质选型**：SQLite FTS5 起步（同库、零外部依赖），向量库是**可替换扩展点** —— `retrieve` 签名与表结构不变，换介质只改 `longconv-fts.ts` 实现面。

**中文分词（必须记住）**：FTS5 默认 `unicode61` 把**连续 CJK 串当作一个 token**（「预算分配方案」整体一词）→ 双字词查询命中 0。解法 = `spaceCjk` 把汉字间插空格，**索引写入与查询词统一走该函数** → 每个汉字独立 token，中文按**字 AND** 召回（「预算」→ `"预" "算"`），bm25 排序正常。局限：字面检索，无同义/语义召回。

**表与清理**：`dasep_longconv_fts` 为 **contentless**（不存正文副本，命中后 `LEFT JOIN` 源表取原文）；写入单点 `indexMessageFts` 挂在 `session-message-store.append` 与 `chat-store.send` 成功之后（fail-open）；结果 `SELECT DISTINCT message_id` 收敛重复；P2-4 起删除改为**物理清理**（`deleteMessageFts` / `deleteFtsBySessionIds` / `deleteFtsByTeam`），LEFT JOIN 判空仍保留作兜底。

**scope 四态**（`retrieveMessages(query, scope, topK)`）：

| scope | 检索条件 |
|---|---|
| `self` | 该员工全部会话维度消息（覆盖 chat/test/task） |
| `team` | 聊天室（`source='chat' AND team_id=?`）∪ 群维度子会话 |
| `member` | 群维度子会话中该员工的消息（team 子集兜底） |
| `main` | `JOIN dasep_main_session` 命中该 sessionId 的会话维度消息 |

> ⚠️ **`dasep_main_session` 的 JOIN 只在 main 分支拼接**（`smJoin`）。早期把它写进公共 SQL，导致员工模块独立运行（无该表）时检索直接崩 `no such table` —— P2-4 已修，勿回退。

**注入链**：员工侧 `employee-assembly.ts#retrievalSectionsFor` → 作为**补充段**追加在状态 md 段之后（既有全量注入不变）；`enabled=false` 恒 `[]`。主程序侧 `host/dasep-main-memory-inject.ts` 注册 `dasep:main-memory` systemPrompt 段（order=101，紧随 preference=100）。

> ⚠️ **DSH `SystemPrompt.assemble` 对 text 回调不 await** → 异步检索塞不进去。做法：挂 `agent/pre-step`（waterfall，放行 next）异步检索、按 sessionId 进缓存（30s TTL、in-flight 去重、>500 条清最旧），`text` 回调**同步读缓存**。代价：**首步不注入**（缓存未暖），第二步起命中。

配置：`memory.retrieval.{enabled=false, topK=5, charBudget=1200}`（clamp 1~20 / 200~4000，parse 层与实现层双 clamp）；主程序注入段另有 `DEFAULT_MAX_CHARS=1375` 兜底截断（与 preference 同口径）。

**P2-5 结论**：跨会话检索**自 P1-2 起就是现状** —— `retrieveMessages` 从全量 FTS 表 MATCH、只按 scope 过滤，**没有「仅当前会话」限定**。不需要单独的「跨会话」开关。

---

### L6. rebuild 交接真摘要（P1-2b，双默认关）

- 触发：`maybeRebuildSession` 重建时读旧会话档案（`dasep_session_message` 按旧 sessionId 直读，输入封顶 12000 字符 / 单条截 500 字 / 最多 10 页）→ LLM 生成中文摘要（system 覆盖「在做什么 / 决策 / 进度下一步 / 待办阻塞 / 硬事实」五类，`maxTokens=1024`、30s）→ `buildChatHandover` 附在锚点段之前；末段追加「旧会话档案：会话 id …」引用行（旧消息**不销毁**）。
- **无摘要时输出与旧版逐字节一致**（undefined / null / 空串三态实测）。
- 双默认关：`session.rebuildEnabled=false` + `session.rebuildSummaryEnabled=false` → 未显式开启前行为完全不变。
- 计费：`memory/summarize`，`kind='rebuild-handover'`。

---

### L7. 主程序长期记忆（P1-3）

| 能力 | 实现 |
|---|---|
| 用户消息镜像 | 已在跑（P1-0/P1-1 顺带完成），自动进 FTS |
| assistant 回复镜像 | `host/dasep-main-assistant-mirror.ts`（见 §L4） |
| 检索注入 | `host/dasep-main-memory-inject.ts`（见 §L5） |
| 蒸馏写 MAIN.md | `host/dasep-main-memory-distill.ts`：`assistant-stream` end 帧 debounce 后 → 闸门 → 读 MAIN.md → `runDistill` → 写回 `## 自动蒸馏` 段 |
| 设置页打开文件 | `GeneralSettings` 长会话组「打开 MAIN.md」→ RPC `getMainMdPath` → `window.__dasepOpenPath(path)`；文件不存在给 toast 引导 |

- **`runDistill` 单一真源**：算法（`replyText<40 字 → null`、已有笔记截 1200、回复截 6000、`cleanDistill` 清洗）从员工侧 `employee-memory-distill.ts` 导出，主程序 host **import 它**。
  ⚠️ 曾经子代理在 host 内按同算法本地复刻，立刻出现 SYSTEM 文案漂移 —— **永远不要复刻**。
- **闸门**：`dasep_main_session` 映射行命中才镜像/蒸馏/注入（员工会话永远无此行 → 零交叉污染）。全局监听会收到员工会话帧，闸门是必需的。
- **开关**：`longConversation.memory.enabled`（默认 false）同时管蒸馏与注入；关 = 不注入不写盘 = 等价现状。
- **与 PREFERENCE.md 双轨独立**：偏好（沟通风格/格式/习惯）归 `preferenceEnabled`，事实/决策归 MAIN.md；互不影响，不强行合并。主程序也没有独立的「用户画像」表 —— 双轨已足够。

---

### L8. 记忆边界规则与管理面（P1-4）

**边界规则真源 = `dasep-common/src/long-conversation/memory-scope.ts`**，消费方**不得自行推导**：

| 装配上下文 | 注入的记忆域 |
|---|---|
| `employee-chat`（单聊） | `self` |
| `employee-task`（任务会话） | `self` + `team` + `team-member` |
| `employee-team`（群聊） | `team` + `team-member`（**不注入 SELF**） |
| `main-chat`（主程序） | `main`（永不消费员工域） |

导出 `memoryDomainsForContext(ctx)` / `canInjectDomain(domain, ctx)` / `domainBelongsToSide(domain)`；消费点 `employee-state-store.ts#buildEmployeeStateSections` 与 `employee-assembly.ts`。

**跨侧隔离的双向保证**：员工侧从不读 `MAIN.md`（装配链里没这条路径）；主程序侧从不读 `employee/**/*.md`（只 JOIN `dasep_main_session`）。两侧管理页各看半边 —— 这是边界规则的投影，不是 UI 选择。

**管理面**

| 侧 | 入口 | 通道 | 能力 |
|---|---|---|---|
| 主程序 | 设置**一级 tab**「记忆管理」（`MemorySettings.tsx`，`settingsMenu.ts` 注册） | `/api/dasep-main-memory-govern/*`：`list/add/edit/remove/clear/lockStatus/unlock`（共享读写层 `host/main-memory-store.ts`） | 列表（来源 `蒸馏`/`手动`）+ 行内编辑 + 删除 + 手动新增 + 清空蒸馏段 + 锁定横幅 + 文件路径注脚 |
| 员工 | 设置一级 tab「数字员工」→ **二级 tab**「记忆管理」（`employee-settings/settings.tsx`） | `employee/memoryList` / `memoryLockStatus` / `memoryAddEntry` / `memoryEditEntry` / `memoryDeleteEntry` / `memoryClearDistill` / `memoryUnlock` | 选员工 + 选团队 + 域切换（SELF / TEAM / 群内成员视角）+ 条目列表（来源徽标 + 所属段）+ 编辑/删除/新增/清空 + 锁定横幅 |

**覆盖规则（人改优先）**

```
蒸馏写段 → 锁文件存在？ ├─ 否 → 整段替换（默认，行为与落地前一致）
                          └─ 是 → 跳过本次写入 + 记日志（人删/改的条目不会复活）
```

**两侧 add 语义不同，别照抄**：

| 侧 | 写哪里 | 置锁 | 原因 |
|---|---|---|---|
| 主程序 MAIN.md | `## 自动蒸馏` 段尾 | **是（必要条件）** | 只有这一段、人机共写，不锁必被下轮蒸馏整段冲掉 |
| 员工 md | `## 决策与约定` 段尾（人手段） | **否** | 该段系统重写时保留磁盘内容，蒸馏只写 `## 自动蒸馏`，互不覆盖；锁住纯属副作用 |

两侧正文写入前统一过 `normalizeEntryText()`（换行/连续空白折叠成单空格）—— 蒸馏段一行一条，带换行会被解析成两条（**静默数据损坏**）。

**片段语义（管理面按段判来源）**：`## 目标/进行中/已完成` = 投影（任务板零 LLM 重写）；`## 决策与约定/## 备注` = 手动（系统重写保留）；`## 自动蒸馏` = 模型（锁存在时整段跳过）。

**与聊天记录严格分离**：删记忆不动消息（消息在 `dasep_session_message` + DSH jsonl）；删聊天/删会话不动记忆（唯一例外：删群清该群记忆目录，既有语义）。管理面 RPC 全程**不开消息库**。

---

### L9. 记忆面计费与成本可视化（P0-5 / P2b）

- 事件：`memory/summarize`（群历史摘要 / 长消息兜底 / rebuild 交接）、`memory/distill`（含 `kind=distill-main`）、`memory/retrieve`（不调 LLM，按注入段字符计）。全部 fire-and-forget，写失败只 warn。
- **token 是估算不是账单**：`DistillLlm` 只回文本、不带 usage → `estimateTokens = max(1, round(chars/3.6))`，detail_json 打 `estimated: true` + 字符数。与 host 供应商精确账本（`dasep-token-usage.json`）**口径不同、不可相加**，展示必须分开列示。
- 聚合：`IAuditStore.memoryCostMonthly({employeeId?, teamId?, action?, month?})` —— `WHERE action LIKE 'memory/%'` + `strftime('%Y-%m', ...)` 分月 + `json_extract(...)` 求和 + `GROUP BY month, employee_id, team_id, action`；RPC `employee/memoryCost`。
- UI：员工工作台九宫格第 6 项「记忆成本」→ `MemoryCostPage`（月份/动作/归属/群聊/次数/输入/输出/标注；`employeeId=null` 且 `distill` 渲染为「主程序（distill-main）」；每行「估算 ≈3.6 字/token」徽标）。
- **配额前置已拍板不做**：全仓无 `dasep_entitlement` 体系，员工侧不可用；记忆面只做「审计留痕 + 月度聚合」事后归集，不再留待办。
- 另有一条独立交付：推理链路「第 N 轮问答 · 输入 x k / 输出 y k tok」——`turn-token-summary.ts`（公共纯函数）+ `chainEntries.ts` 结构化 token（reply 有真实 usage 用真值、无则估算加 `≈`），`ChainLog.tsx` 一处渲染、双端全部面板生效。

---

### L10. 治理项（P2-1 / P2-2 / P2-4 / P2-5）

**10.1 context_mode 已下线（P2-1）**
全链唯一「消费」是在系统提示词写一行「上下文模式：xxx」，DSH 内核不认、dasep 侧无任何裁剪逻辑读它 → 100% 假开关，且前端三档（fresh/windowed/full）与 DB 默认（fresh）还不一致。**处理**：移除提示词文案行 + 前端控件与提交参数；**DB 列、store、RPC 参数、types 字段全部保留**（删列要重建表，风险不值当），列注释标「P2-1 预留列」。

**10.2 team 会话语义（P2-2）**
实测本就是「每群一条」：`sendTeamChat` → `openChatImpl(emp,'team',teamId)`，`(employee_id,'team',teamId)` active 即复用同一 DSH session；群聊关闭/员工移出群**不销毁**映射（重新入群幂等复用）；`sessionRestart` 走 UPSERT 换 sessionId。**删群才硬删**：`teamRemove → removeAllTeamSessions`（映射 + 镜像 + FTS 全清）。`chat_kind='task'` 删群时仍置 `closed` 保留取证 —— 有意不同，非遗漏。

**10.3 删除链路覆盖矩阵（P2-4，✅=本轮补齐 ◻️=原有）**

| 入口 | session_message | chat_message | team_digest | FTS | 映射行 | 记忆文件 |
|---|---|---|---|---|---|---|
| 删群单条消息 `teamChatDelete` | — | ◻️ removeMany | ◻️ invalidate | ✅（source=chat） | — | — |
| 删群 `teamRemove` | ✅（team 子会话） | ◻️ FK CASCADE | ◻️ FK CASCADE | ✅（事务内先删） | ✅ removeAllTeamSessions | ◻️ removeTeamStateDir |
| 删员工 `employeeRemove` | ✅（反查 session_id） | — | — | ✅ | ◻️ FK CASCADE | ✅ removeEmployeeStateDir |
| 删主程序会话 `session-delete` | ◻️ removeBySession | — | — | ✅（物理删） | ◻️ clearMainSessionRow | — |
| 删镜像单条/区间 | ◻️ | — | — | ✅ | — | — |

rebuild 档案 = 镜像表本身（P1-2b 按旧 sessionId 直读），`removeBySession` 即清，无额外资产。

---

### L11. 配置键总表（`LongConversationConfig`）

落盘：主程序 `~/.dasep/dasep-desktop/config.yml` 顶层 `longConversation`；员工 `employeeModule.longConversation`。**双端完全独立**（不同顶层键、各自 schema 与默认值）。

| 键 | 默认 | clamp | 消费点 |
|---|---|---|---|
| `dialog.slidingWindow.compactionThresholdRatio` | 0.8 | 0.5~0.95 | `compaction-override.mjs` + `dev-all.js` 注入 profile patch 顶层 compaction-basic（dev-all 启动时快照）；保存设置时另由 `dasep-config/syncCompaction` 立即补写 —— **两者都要重启 DSH 才生效** |
| `dialog.slidingWindow.retainRatio` | 0.16 | 0.05~0.5 | 同上（`retainTokens>0` 时被盖掉；群聊投喂链路不消费） |
| `dialog.slidingWindow.headroomTokens` | 2048 | 0~16384 | 同上；DSH 默认 65536 会让 32K 窗口压力预算恒负、压缩永不触发 |
| `dialog.slidingWindow.maxTokens` | 4096 | 512~32768 | 同上；摘要 LLM 输出上限，DSH 默认 = headroomTokens |
| `dialog.slidingWindow.retainTokens` | 0 | 0~16384 | 同上；0 = 用 `retainRatio`，>0 时二选一注入绝对值 |
| `dialog.feedTruncateChars` | 400 | 100~4000 | `employee-rpc.ts#teamChatSend` 投喂单条上限 |
| `dialog.chatMessageMaxChars` | 2000 | 200~8000 | 员工 `chat-store.send` 校验 + `employee-reply` 回复截断（主程序同构占位，无消费链路） |
| `summary.enabled` | true | — | 群聊历史摘要总开关（false → 8×200 原文拼接 = 旧行为） |
| `summary.maxChars` | 1200 | 200~8000 | 摘要段渲染截断（缓存/生成/原文直附三路统一 slice） |
| `summary.longMessageFallback` | false | — | 超长消息 LLM 提炼兜底（关 → 硬截断） |
| `memory.enabled` | 主程序 false / 员工 true | — | 员工侧 × 员工字段 `long_term_memory`（两者都开才注入）；主程序侧管 MAIN.md 蒸馏 + 注入 |
| `memory.sectionCharBudget` | 4000 | 500~16000 | 员工侧单段状态 md 预算（`buildEmployeeStateSections` 的 budget） |
| `memory.retrieval.enabled` | false | — | 检索注入总开关（关 = 恒 `[]` = 等价现状） |
| `memory.retrieval.topK` | 5 | 1~20 | 检索条数 |
| `memory.retrieval.charBudget` | 1200 | 200~4000 | 检索段字符预算 |
| `session.rebuildEnabled`（员工 session 组） | false | — | 会话重建总开关（只动 chat 主线） |
| `session.rebuildSummaryEnabled`（员工 session 组） | false | — | rebuild 交接是否走真摘要（关 = 锚点交接） |
| `session.rebuildSummaryMaxChars`（员工 session 组） | 1200 | 200~4000 | 交接摘要预算 |

---

### L12. 决策台账（原「功能实现清单」12 个未决问题 → 结论）

| # | 决策点 | 结论 |
|---|---|---|
| 1 | 消息权威存储：SQLite 收口 vs 双写对齐 | **方案 A**（SQLite 读权威 + 写入双写），已成落地事实 |
| 2 | compaction 阈值 | 沿用 0.8 / 0.16（= DSH 内置），设置页开放 0.5~0.95 / 0.05~0.5；改后需重启 DSH |
| 3 | 群聊摘要触发时机 | `0.8 × 窗口字符` 触发 + 增量边界 600 字 + `digest_until_id` 缓存；**在线生成**（30s 超时、fail-open），未改后台异步 |
| 4 | 群聊消息保留期 | 先**永久**（无保留策略），合规要求再加 |
| 5 | 向量库 / embedding | **FTS5 起步**；表结构与 `retrieve` 签名不变，向量库作为替换扩展点（未引入） |
| 6 | 记忆保留与衰减 | 先**永久累积**，无 mem0 式衰减 |
| 7 | 记忆边界规则 | 落 `memory-scope.ts#DOMAIN_RULES`（§L8 表），消费方不得自行推导 |
| 8 | 主程序画像是否注入员工会话 | **不注入**：`main` 域仅主程序；员工侧无该路径 |
| 9 | rebuild 默认策略 | **保持默认关**（未改默认开）；阈值参数化 + 仅 chat 主线（摘要档另有关） |
| 10 | context_mode 去留 | **下线**（保留 DB 列作预留，移除文案与控件） |
| 11 | 计费口径 | 归集**计入**，走 `memory/*` 审计 + 月度聚合；**配额前置不做**（entitlement 体系不存在） |
| 12 | 跨会话检索开放面 | **并入 FTS 检索**（P2-5：全库 MATCH + scope 过滤，无独立开关） |

---

### L13. 踩坑清单（不看会重复踩）

1. **FTS5 中文**：`unicode61` 把连续 CJK 当一个 token，双字词查询 0 命中 —— 必须 `spaceCjk`（写入与查询同法）。
2. **`dasep_main_session` 只能进 main 分支的 SQL** —— 拼进公共 SQL 会让员工模块独立运行崩 `no such table`。
3. **`assistant-stream` 帧形状**：只有 `start` 带 `turn`，`chunk`/`end` 只带 `attemptId` —— 必须 start 登记映射、chunk/end 反查（老根因复发点）。
4. **agent 作用域事件必须挂插件自身 ctx**（`on.call(pluginCtx, 'agent/xxx', h, {global:true})`），挂 scoped 一帧收不到且不报错。
5. **`SystemPrompt.assemble` 不 await text 回调** → 异步检索只能 `pre-step` 预热缓存 + 同步读，代价首步不注入。
6. **compaction 活实例在 agent-preset 子条目里**（顶层 `disabled: true`）→ 顶层覆盖打不到，必须改 preset 文本；且**无 HMR**，改阈值要重跑 dev-all + 重启 DSH。
7. **`DistillLlm` 不带 usage** → 记忆面 token 只能估算，且**不可与供应商账本相加**。
8. **MAIN.md 只有一个共写段** → 任何人工治理（含 add）必须置锁，否则下轮蒸馏整段冲掉；正文带换行会被解析成两条 → `normalizeEntryText`。
9. **员工侧 add 不置锁**（写人手段，与蒸馏段互不覆盖）—— 两侧语义不同，别照抄。
10. **`runDistill` 必须单源**：复刻一次就漂移。
11. **新能力默认关**：`retrieval.enabled=false` / `longMessageFallback=false` / rebuild 双关 / `memory.enabled` 主程序 false —— 默认等价现状是验收前提。

---

### L14. 验证方法（可复跑）

```bash
# 类型检查（四端）
node node_modules/typescript/bin/tsc -p dasep-common/tsconfig.json
node node_modules/typescript/bin/tsc -p dasep-modules/dasep-employee/backend/tsconfig.json
node node_modules/typescript/bin/tsc -p dasep-modules/dasep-employee/frontend/tsconfig.json --noEmit --incremental false
node node_modules/typescript/bin/tsc -p dasep-desktop/tsconfig.json
node node_modules/typescript/bin/tsc -p dasep-desktop/tsconfig.host.json

# 构建（模块前端 → 壳 dist/modules；host 插件清单改动必须先 make-overlay）
export CODEBUDDY_SAFE_DELETE_ENABLED=0
node scripts/build-module-frontends.mjs
node scripts/build-module-backends.mjs
node scripts/make-overlay.mjs
cd dasep-desktop && node node_modules/vite/bin/vite.js build
```

- **数据面冒烟**：`node:sqlite` 临时库直调 DAO（ensure → append → 游标读取 → remove → 复查），脚本**用后即删**（仓库不留）。
- **判定口径**：抓产物字符串（`grep <新文案> dasep-desktop/dist`、`dasep-modules/*/frontend/dist/*.js`）；接口存活用「无 token 打接口：401=路由在 / 404=插件没加载」。
- **UI 回归**：`digital-employee-test-case.zh.md` §41 TC-227~TC-231（删群消息/删单聊会话/删主程序会话/删群/删员工五条端到端）。

---

### L15. 剩余待办（未做 / 未评估，别再当已完成）

| 项 | 说明 |
|---|---|
| **P2-3 未评估** | 清单剩余治理项；归集侧已由 P0-5 覆盖，entitlement 配额已拍板不做 |
| 主程序侧记忆成本展示面 | 数据已可经 `employee/memoryCost` 读，`dasep-desktop` 无 UI（待排期） |
| 向量库升级 | FTS 是字面检索、无同义/语义召回；`member` scope 为 team 子集兜底；检索 query 仍是固定主题词 / 最新用户文本（非用户自定义） |
| 存量消息 FTS 重建 | 索引只覆盖开启后的新写入；老消息需一次性后台重建（幂等可重跑），未做 |
| rebuild 摘要 | 默认关；质量需灰度观察；摘要 LLM（≤30s）在 `openChatImpl` 重建分支内同步调用，可感知延迟 → 可改异步下一轮补投 |
| 「置顶」 | 未做（注入是整段拼接，顺序只影响模型注意力，无消费场景）；要做 = 条目移到段首，无数据结构变更 |
| MAIN 锁粒度 | 整段级（一次人工改动锁整段），条目级 tombstone 未做（`manual` 集合已在存正文，目前只用于来源标注） |
| 主程序真机联调 | 补写桥（Chat.tsx → host → dasep.db）与检索注入段的端到端未在真机跑过（DAO/契约与已验证路径同构） |
| assistant 镜像 sender | 镜像的 assistant / 投喂消息 `sender` 暂为 null（可用时补） |
| 群聊摘要延迟 | 摘要为**在线生成**（投喂路径内，上限 30s），首次触发会给首条派发/意图投喂增加延迟；要消掉需改后台异步生成 + 投喂等待语义 |
| contextMode 文档同步 | `digital-employee.zh.md` 等仍把 `context_mode` 描述为「行为开关」，应统一标注「已下线（P2-1）、列仅为预留」 |
| 员工会话 preset | 现回落 registry 默认（= dasep），因此自动同享主程序阈值；若将来要给员工配不同 preset，需在 `openChatImpl` 显式传 `agentPreset`（接口已支持） |

---

### L16. 群聊四连修（2026-11-04）：markdown / 任务会话隔离 / 推理可见性 / 群聊链路

**改动口径**：四个用户实报问题一次改完，全部落在员工模块（backend + frontend）。

1. **群聊 markdown 没转化**：TeamChat 之前正文是纯文本插值，现与单聊同一套 MarkdownText（自己气泡与左侧消息都转）。
2. **任务↔会话严格绑定**（数据结构 + 路由 + 查询三层）：
   - dasep_task 新增 origin_kind/origin_key（幂等补列，存量 NULL=旧任务）；task_assign 按发起会话盖章：单聊/试聊→(chat, 员工id)、群聊→(team, teamId)、任务会话→(task, taskId)；群聊直派 RPC 同样盖 (team, teamId)。
   - **播报隔离**：单聊/任务会话来源的任务，派发播报（task_assign）、完成播报（announceAndUnblock）、交付/验收/打回播报（employee-task-settle#say）一律不进团队群；只有群来源（或旧数据）落群。
   - **列表隔离**：employee/taskList 支持 originChatEmployeeId —— 单聊「任务列表」严格只回本单聊派出的任务。任务板仍是全量管理面，不过滤。
   - 工作空间本就按会话解析（群→团队 shared、任务→团队 tasks/<id>、单聊→员工空间），未改。
3. **推理过程不进对话时间线**：TeamChat 不再渲染 <reasoning> 折叠条（ReasoningMessage 删除）；推理只在「推理链路」tab 聚合。多选删除预选剔除隐形推理消息。
4. **群聊「推理链路」tab 补真数据**：新增 RPC employee/teamChatChain（按 teamId 列各成员 active 群会话 + dasep_session_message 镜像，最近活跃倒序）；链路 tab 上段=上下文链路（投喂/回复），下段=推理过程聚合。transport 新增可选 chain。

**涉及文件**：backend（digital-employee-schema / task-board-store / types / employee-collab-tools / employee-task-settle / employee-rpc / index）+ frontend（employee.rpc / ChatPanel / TeamPanel / TeamChat / useTeamChat）。
**验证**：后端/前端 tsc 通过；模块前端 + 壳 vite build 产物含 teamChatChain/originChatEmployeeId；tests/chain-entries.test.ts 7/7。
**注意**：改了 backend 源码与 schema，需**重启 DSH**（ensure 迁移幂等补列）；存量任务无来源章，在新过滤口径下不再出现在单聊任务列表。

---

### L17. 群聊推理链路 = DSH 逐事件全量回放（2026-11-04）

**问题**：群里链路每轮只有一条「提问」，且上一版补齐镜像的方案要重启 DSH、历史轮次不回填。

**改动**：群聊链路数据源从  镜像换成  首帧 snapshot.records
（只读观察、首帧即关流、不激活 Agent），经共享纯函数  回放成 ChainEntry[]，
直接喂单聊同一个 ；历史轮次也补齐，纯前端刷新即生效。会话严格按 team 过滤（不混单聊）。

**调研结论**：真实 DSH 日志 26 种事件类型，原链路只映射 7 种。补齐 19 种（会话配置 / 模型选择 /
请求上下文 / 工具注册变更 / 自动标题 / 排队消息拼入 / 回合步骤边界 / 命令执行 / 种子结束），统一收敛到
既有 7 种 kind、不设 inputTokens（防污染轮次 token 汇总）。另修 DSH 每轮  重发
系统提示被误当删除丢弃的问题：链路只剔除「用户主动删除」的 replace 区间，视图层折叠逻辑不变。

**验证**：真实 team 会话 29 事件 → 29 条链路条目（含 2 条系统提示）；单聊 79 条；
component/前端 tsc 0 错、 9/9、模块 + 壳 build 产物已确认。

### L18. 群聊链路补任务会话来源 + 平铺合并（2026-11-04）

**问题（用户实报）**：管家的链路出来了、小丽的还是"原来的"；且希望链路不按人分组、按群里消息回复平铺。

**根因（查库实锤）**：小丽（内容运营）在 `dasep_employee_session` 里**没有 `chat_kind='team'` 的行**，
全表只有管家一条 team 会话。她两次群内回复的来源：10:15 来自**单聊会话**（旧泄漏 bug，已修）；
10:24 来自**任务会话**（「@内容运营 在不在」被转成任务，回复经任务播报进群）。
`teamChatChain` 只查 team 会话 → 她没有链路可拉，链路 tab 里只剩 `<reasoning>` 原文聚合（无标题，
长得像"某个人的旧链路"，被误读成没更新）。顺带解开附录 U1：team 会话由
`employee-session-service.ts#sendTeamChat → openChatImpl(employeeId,'team',teamId)` 创建（幂等）。

**改动**：
- 后端 `employee/teamChatChain` 补来源：除 team 会话外，把**本团队名下任务**的任务会话
  （`chatKind='task'` 且 `sessionKey ∈ 本团队任务 id`）也算进群聊链路（群里 @ 常被转任务、
  回复经任务会话播报进群）；wire 加 `chainKind('team'|'task')` + `taskTitle`。**需 DSH 重载生效**。
- 前端链路 tab 平铺：全员会话条目按发生时间归并成**一条** ChainLog（不按人分组），
  每条带 `ChainEntry.actor` 员工名徽标（component 加可选字段 + ChainLog 渲染 `.chainActor`）；
  合并后 seq 重编号防 React 撞 key；`<reasoning>` 原文段补标题「推理过程原文（不进对话时间线）」。

**验证**：component tsc / backend tsc / 模块前端 + 壳 vite build 全过，dist 含新串。

---

## 附录 A. 来源与可信度说明（原 Q13，第一部分调研的证据底账）

### A.1 本地代码证据（可复查）

- `dasep-desktop/src/pages/Chat.tsx:153,468-470,523-527,526`（主程序走 useChatSession、新建会话、compaction 委托 DSH）
- `dasep-modules/dasep-employee/backend/src/employee-state-store.ts:1-26,140-157,212,215-218,249-278`（三作用域 md、4000 预算、注入）
- `backend/src/employee-memory-distill.ts:1-23,164,171-179,205-230`（蒸馏触发/scope/fail-open）
- `backend/src/employee-mailbox-service.ts:111-127,249,269,313,349`（群聊 8×200 摘要、投递路径）
- `backend/src/employee-session-service.ts:236,248-273,745-806,1155`（rebuild、openChatImpl）
- `backend/src/employee-settings.ts:313-315,405-410`（DSH 压缩注释、rebuild 默认值）
- `backend/src/employee-rpc.ts:546-564,1607-1608,1683`（distillMemory、400 字截断、任务落板）
- `backend/src/employee-prompt.ts:410-420,417-418,481-487`（contextMode 文字声明、状态段渲染）
- `backend/src/db/chat-store.ts:5,20,83-151`（群聊消息不双写 DSH、2000 字上限、游标）
- `dasep-modules/dasep-employee/frontend/workspaces/employees/ChatPanel.tsx:225,774-779`；`team-chat/useTeamChat.ts:75,88`（游标翻页、3s 轮询）
- `vendor/deepseek-harness/package.json:2-4`（@deepseek-ai/dsh-root 0.1.7-rc.2 MIT）
- `vendor/deepseek-harness/packages/compaction/compaction-basic/src/config.ts:20,23,75,78-79`（0.8/0.16/65536）
- `vendor/deepseek-harness/packages/compaction/compaction/src/index.ts:119-193`；`compaction-basic/src/index.ts:113-114,158-176,190-234,292-326`；`region.ts:133-147,210,237,349-355,418-422,491,506-509`；`summarizer.ts:22-23,32-67,66,120-181,188-194`；`command-compact/src/index.ts:14`
- `vendor/deepseek-harness/packages/agent-instructions/src/index.ts:4-7`；`config.ts:11-14`；`session-reference/src/index.ts:55-64,299-377`；`tool-session-query/src/operations.ts:65`；`subagent/src/continuation.ts:1-13`；`core/session/src/types.ts:190-193`
- 既有文档：`docs/dasep/digital-employee.zh.md`（§3 DDL、§6 长期记忆、§9 缺陷）、`dsh-storage-sqlite.zh.md`、`dsh-capability.zh.md`、`employee-runtime-config-params.md`、`chat-perf-verify.zh.md`

### A.2 ✅ 官方来源（URL）

- DSH：https://www.deepseek.com/harness/en/ 、https://www.deepseek.com/harness/en/privacy/ 、github.com/deepseek-ai/deepseek-harness
- Letta/MemGPT：docs.letta.com/guides/core-concepts/messages/compaction/ ；docs.letta.com/concepts/conversations/index.md ；docs.letta.com/v1-sdk/memory/archival-memory ；letta.com/blog/memory-blocks ；docs.letta.com/guides/agents/long-running ；pypi.org/project/letta/0.15.0/
- mem0：arxiv.org/pdf/2504.19413 ；docs.mem0.ai/platform/features/graph-memory ；docs.mem0.ai/integrations/langchain ；mem0.ai/blog/introducing-memory-decay-in-mem0 ；mem0.ai/blog/how-to-add-memory-to-langchain-agents ；mem0.ai/blog/memory-eviction-and-forgetting-in-ai-agents
- Zep：help.getzep.com/graph-overview ；help.getzep.com/retrieving-memory ；help.getzep.com/how-to-share-context-across-users-using-graphs ；getzep.com/blog/zep-context-types/ ；getzep.com/blog/scaling-agent-memory-zep-30x/ ；getzep.com/blog/stop-using-rag-for-agent-memory/ ；arxiv.org/pdf/2501.13956
- LangGraph/LangMem：docs.langchain.com/oss/python/langgraph/checkpointers ；docs.langchain.com/oss/python/langgraph/use-time-travel ；docs.langchain.com/oss/python/langchain/short-term-memory ；docs.langchain.com/oss/python/langchain/context-engineering ；docs.langchain.com/oss/python/langchain/long-term-memory ；blog.langchain.dev/langmem-sdk-launch/ ；forum.langchain.com/t/how-to-handle-growing-checkpoint-blob/4448/1
- 产品级：help.openai.com/zh-hans-cn/articles/8590148-memory-in-chatgpt ；help.openai.com/zh-hans-cn/articles/8096356-chatgpt-custom-instructions ；openai.com/jv-ID/index/chatgpt-memory-dreaming/ ；support.anthropic.com/en/articles/11817273-using-claude-s-chat-search-and-memory-to-build-on-previous-context ；platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool ；claude.com/resources/articles/using-claude-code-session-management-and-1m-context ；anthropic.com/engineering/effective-context-engineering-for-ai-agents ；anthropic.com/engineering/contextual-retrieval ；ai.google.dev/gemini-api/docs/long-context?hl=zh-cn

### A.3 ⚠️ 一方称来源（URL）

- arxiv.org/pdf/2307.03172v2（Lost in the Middle）；arxiv.org/pdf/2608.12812v1（向量库基准）；arxiv.org/pdf/2402.17753（RAG 时序/对抗缺陷）；arxiv.org/pdf/2610.14952；preprints.org/manuscript/202608.1369（BM25 记忆）
- firecrawl.dev/blog/best-vector-databases-2025 ；gennoor.com/resources/blog/vector-databases-enterprise-comparison ；chandanbhagat.com.np/vector-databases-from-hype-to-production-reality-p-3/ ；blog.milvus.io/blog/choosing-a-vector-database-for-ann-search-at-reddit.md ；stochasticsandbox.com/posts/building-reliable-rag-systems-2026-04-28/ ；agenticai.varasrinivas.com/courses/leading-agent-development/rag-review-cheat-sheet.pdf ；neurips2023-enlsp.github.io/papers/paper_38.pdf ；elegantsoftwaresolutions.com/blog/building-rag-systems-memory
- mem0.ai/blog/building-persistent-memory-for-a-therapy-ai-assistant（厂商自测）；aiagentmemory.org ；neatguycoding.com ；neoneye.github.io/agent-memory-atlas/ ；emasterlabs.com/langmem-sdk ；hivebook.wiki ；zylos.ai ；aiworkflowlab.dev ；awesome-deepseekharness.github.io ；harness-deepseek.org

### A.4 未确认项

- **U1**：~~chatKind='team' 的 session 由哪条路径创建~~ 已解（L18）：`sendTeamChat → openChatImpl(employeeId,'team',teamId)`，幂等建立。
- **U2**：DSH compaction-basic 的触发阈值单位（token 占比 vs 消息条数）与压缩后旧消息形态——DSH 是外部包，以源码为准但未实测。
- **U3**：useChatSession 的 session/page 分页粒度与首屏条数（组件包源码不在 pages 下）。
- **U4**：员工停用后 DSH session 是否被 host 真正销毁，还是仅 dasep 侧标记 interrupted。
- **U5**：QQ 绑定团队后员工回复如何回发（代码注释标注「属下一版」，`qq-channel.ts:311-312`）。
- **U6**：~~compaction 在 dasep 当前 profile 是否真启用/真触发~~ **已实测（2026-11-06）：此前从未启用** —— `preset-dasep` 自 11-05 起每次启动都 `pending (waiting for service: agentPresets)`，会话 `compaction/*` 事件 0 条；已按方案 B 改为 profile patch 顶层装配（见 §L11），**修复后的真触发仍待重启 DSH 后验收**。`contextMode=fresh` 是否真裁剪历史 messages 仍未实测（目前只见提示词声明）。
- **U7**：ChatGPT 长对话自动摘要的内部触发阈值/压缩模型未公开；Gemini 消费侧是否有类「用户记忆」功能官方文档未提及。
- **U8**：mem0 的 91%/90% token 节省为其自测，未经独立复现；向量库 QPS/延迟来自单篇 arXiv 基准，选型前应自行压测。

---

> 文档维护：本文是长会话能力的**单一真源**（调研 + 落地 + 决策 + 待办）。改动约定：
> ① 新增能力 → 补 §L 一节 + §L1 总表 + §L11 配置键；② 改决策 → 直接改 §L12 与对应 §L 段（**不要新开文档**）；
> ③ 未落地项只在 §L15 追加；④ 与 `digital-employee.zh.md` §6/§9 冲突时以本文为准（本文是 as-built）。
