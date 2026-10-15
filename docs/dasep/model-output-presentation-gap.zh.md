# 模型输出过程展示：DSH 原生 UI 调研 × DASEP 能力对比与优化策略

> 主题：调研 DSH（`vendor/deepseek-harness`）源码及其自带 Web/桌面 UI，在「模型输出过程的展示与渲染、流程、打断 / 暂停 / 长时间等待审核、执行中会话切走、多会话并发执行」上的实现，并结合 Claude Code / Codex / Cursor / Cline 等客户端横向对比，给出 DASEP 桌面端的能力差距、优化点与优化策略。
>
> 状态：**调研完成（2026-10-14）**。本文是**结论文档**（对比 + 优化点 + 策略），不含代码改动。
>
> 相关文档：`dsh-message-rendering-gap.zh.md`（内容渲染：Markdown / 代码块 / 图片）、`dsh-chat-resilience.zh.md`（加载 / 重连 / 重试健壮性）、`chat-perf-verify.zh.md`（聊天性能验证清单）。

---

## 〇、一句话结论

DSH 原生 UI 的「过程展示」不是「把思考 + 工具调用塞进一个折叠块」，而是一套**由投影（projection）驱动、可回放、分层显隐**的体系：**整轮折叠 → 二级过程组 → 单个推理 / 工具正文**三层，配合**四档展示模式**、**活动摘要 + 类别计数**、**工具参数详情**、**嵌套子调用（PTC）树**，并且所有状态都从**持久事件日志**折叠而来（重连 / 换端 / 回放完全一致）。

我们目前只有「思考执行折叠块（`ExecutionBlock`）+ 链日志（`ChainLog`）」这一层的**近似实现**，且关键信息（工具名 / 参数 / 结果、过程分组、摘要）大量缺失或只在链日志里以纯文本裸露。**最大差距不在渲染，而在「事件 → 投影 → 视图」这条链我们只做了最后一跳，且跳过了中间的语义层。**

---

## 一、DSH 的「过程展示」体系（源码级）

### 1.1 三层显隐模型

| 层级 | 名称 | 作用 | 源码 |
|---|---|---|---|
| L1 | **整轮折叠**（whole-turn folding） | 一轮里「过程」整体收起 / 展开，最终答案**永不隐藏** | `ui-chat` 的展示模式规则 |
| L2 | **过程组**（process group） | 把一轮内的推理 + 工具调用按规则切成若干组，一组一个摘要头 | `conversation-nodes/process-groups.ts`、`process-activity.ts` |
| L3 | **单项正文** | 单条推理 / 单个工具调用的展开内容（参数、结果） | `assistant.ts`、`tool.ts` |

硬约束：**内层展开不能越过外层收起**（外层收起时内层展开状态被重置但不换 key，`useDisclosure` 保留开合状态）。

### 1.2 四档展示模式

设置 → 通用设置 → **工作步骤展示**：

| 模式 | 行为 |
|---|---|
| `compact` 简洁 | 收起符合条件的已完成轮次过程 |
| `standard` 标准（默认） | 收起 + 运行中组显示实时类别详情 |
| `detailed` 详细 | 更宽的过程行保留 |
| `verbose` 完全展开 | 已完成轮次的过程行**始终可见**，不支持收起 |

旧值 `normal` → `standard`、`expanded` → `detailed` 有兼容映射。**模式只影响展示，不隐藏最终答案，也不改 Session 事件。**

### 1.3 过程分组规则（`process-groups.ts`）

`INDEPENDENT` 集合 = 遇到即**拆组**的节点：

```
user | steering | turn-trigger | model-retry | turn-error | turn-max-tokens | turn-tail
```

关键规则（与我们最不同的一点）：

- **工具类别变化不拆组** —— 连续 read/grep/read/grep 属于**同一组**，只在组头汇总「读取 4 次」。
- **Assistant 回复（有正文）拆组** —— 中间输出打断过程组，之后重新起组。
- **推理（reasoning）作为 `groupPart: 'reasoning'` 进入当前组**，`groupPart: 'response'` 才是回复。
- **`turn-process` 控件不拆组**（它是 L1 的整轮折叠控制行，不是内容）。
- 组内成员增长时用 `ProcessGroup.refresh` **增量重算摘要**（节点引用未变则复用上次摘要，避免每帧重算）。
- `extendedGroup` 只在「完整旧组仍夹在新可见成员之间」时复用组身份（key 稳定 → 不重挂载、不丢展开状态）。
- 重算按 `changedTurnOrders` 精确到轮，**普通更新不读其它轮的节点内容**（性能隔离）。

### 1.4 活动摘要与类别计数（`process-activity.ts` + README 规则）

组头摘要 = 「排名前三的类别 + 次数」，例如「读取 3 次、搜索 1 次、命令 1 次」。

- **14 个工具类别**：`read` / `readImage` / `search` / `write` / `edit` / `commands` / `code` / `webSearch` / `webFetch` / `subagents` / `plan` / `questions` / `tools` + 无类别。
- 工具名精确匹配；`_inspect` 后缀优先于 `subagent_` / `terminal_` 前缀判定。
- **同 `callId` 只计一次**（准备 / 派发 / 结果三阶段不重复计数）。
- 类别按**次数降序**、同数按**首次出现**排序。
- 未结束组用**实时类别**（标准模式附详情），已结束组用**排名前三文案**。
- **150ms 最短运行中标题保留**（防摘要高频抖动）；中英文组合连接词规则分开处理。

### 1.5 工具详情字段优先级（24 项）

工具行摘要从参数里按优先级取字段，取第一个非空：

```
title → description → objective → task → task_name → name → question → questions
→ prompt → message → command → cmd → queries → query → pattern → url → uri
→ file_path → path → target → action → status
```

合并空白、去首尾空白、**截断 160 个字素簇**（末尾 `…` 计入上限）。于是每个工具行都能显示「人话摘要」，而不是裸 JSON。

### 1.6 工具调用树（`tool.ts`）

- **root 调用 + 递归嵌套子调用**（PTC / `run_code` 派发），`MAX_DEPTH = 256`，环检测（`acceptsEdge`）。
- 三种 phase：`preparing`（流式 delta 阶段，**不可展开、不提供完整参数**）→ `start`（`tool/call`）→ `result`（`tool/result`）。
- **中断语义**：轮次 / 步骤已关闭但工具没拿到结果 → 合成一条 `isError: true, error: { code: 'interrupted' }` 的伪结果（`Interrupted` 工具结果），让「被打断的调用」在 UI 上明确失败，而不是永远转圈。
- `projectedBlocks` 用 **WeakMap 缓存投影结果**：子调用引用未变 + 中断坐标未变 → 复用同一个对象（React memo 有效）。
- 视图按工具名走 **keyed slot `tool.call.toolview`**：业务包注册 wire 工具名 → 原子卡片；未注册的用通用卡片「工具调用 · <工具名>」。**运行时拥有 call/result 配对、生命周期与递归拓扑，业务 UI 只画原子视图。**

### 1.7 流式渲染协议（`llm-streaming.zh.md`）

- **`StreamChunk` 封闭可辨识联合**：`block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta` / `block-end` / `usage` / `finish`，用 `index` 关联交错 delta。
- **双路径**：
  - **实时**：`assistant/live-chunk`（瞬态 Client-only event）→ 按帧合并发布（`publication: 'animation-frame'`，`usage`/`finish` 为 `none`）。
  - **持久**：`assistant/message` 内嵌**紧凑 stream**（`AssistantStreamRecord[]`：起始时间 + 时间戳间隔 + 成员数组）→ 可回放、重连一致。
- 两者由**同一批 `match`/`update`** 处理：`assistant.ts` 的 `updateChunk` 同时吃 live-chunk 与已落定 message，重连后从持久 stream 重建完全相同的视图。
- `blockIsVisible` 判定：`tool-call` 恒不可见（工具由 Tool 节点单独渲染）；`text`/`reasoning` 必须 `trim() !== ''`。

### 1.8 打断 / 暂停 / 停止（`session.zh.md` + `agent-lifecycle.zh.md`）

- `session/cancel`（Remote unary，幂等）→ 驱动 `AgentCancelCause`。
- `turn/end` 的 `reason` 是封闭联合：`completed` / `aborted{reason}` / `blocked` / `error{error}` / `max-tokens` / `interrupted`（崩溃恢复合成）/ `forked`（fork 种子合成）。
- **取消后仍在流式的位置**：`assistant/message` 带 **`interrupted: true`**，**保留已送达的 text/reasoning 前缀**，未派发的 tool-call 直接缺席。→ UI 能精确显示「说到一半被打断」，而不是丢掉半截内容或伪造完整消息。
- **`max-tokens` 优先于 `completed`**：任一步骤截断 → 整轮 `max-tokens`，UI 能区分「正常结束」与「被截断」（琥珀色警告点）。
- DSH 没有「暂停（pause）」语义，只有「取消（cancel）」。**暂停是客户端概念**（见 §3）。
- 崩溃 / 进程硬中断：`agent-loop resume` 事后补 `interrupted` closer，**崩溃前的事件保持完整**（不会丢历史）。

### 1.9 长时间等待审核（`approval.zh.md` + `user-questions.zh.md`）

- **`ctx.approval`**：`ApprovalRequest` 只带 `agent / toolName / callId / reason? / signal?`，**刻意不带工具参数** —— 应答者通过 `callId` 把提示挂到**已流式输出的工具调用卡片**上，不渲染第二份可能漂移的参数副本。
- **`ApprovalOutcome` 封闭且 fail-closed**：`allowed-once`（唯一放行）/ `rejected` / `cancelled` / `unavailable`。缺失 / 抛异常 / 不合规的应答者 → `unavailable`（**拒绝**）。
- **按会话策略 `ApprovalPolicy`**：`ask`（默认，委托应答者链）/ `never`（直接 `rejected`，不分发）。生效值 = 会话日志最后一条 `approval/policy` → **可回放重建**。
- 审计事件 `approval/asked` + `approval/decided` **成对**，**只写日志、不进模型 transcript**。
- `signal` 中止 = **撤回问题**（`cancelled`），迟到的回答被丢弃。
- **`ctx.userQuestions`**：`AskUserQuestionItem`（`id` / `question` / `detail?` / `header?` / `options?` / `multiSelect?` / `intent?`），`intent: { kind: 'plan-review', approve, callId? }` 让识别该标签的 UI 用「计划审批」形态渲染；**intent 只改呈现，协议编码不变**。
- 只有**运行时根**（runtime root）能问人：owned child（子 agent）没有人类应答者，问了会**永久阻塞** —— 所以 `ask()` 直接拒绝（`CALLER_NOT_LIVE` / `DELEGATED_CALLER`）。这是「子 agent 不能弹审批」的结构性保证。

### 1.10 后台任务 / 长运行工具（`jobs.zh.md`）

- **`ctx.jobs`**:注册表拥有**身份、访问围栏、生命周期状态、输出环**；生产方只拥有执行资源。
- `JobStatus`：`running | stopping | completed | killed | failed`。
- **输出环（有界）**：`retainBytes` 默认 256KB，`settledRetainBytes` 默认 16KB。**模型消耗式游标**（`read`）与**观察者绝对偏移**（`readAt`）读同一批字节、互不干扰。
- **丢掉最早字节 → lossy 标记，不是报错**；`spillPaths` 指向完整 stream 文件（**比任何 chunk 活得久**，环淘汰后仍能点名文件）。
- **产出是值而非流的 job**（subagent 报告、workflow 结果）→ `JobOutcome.result`，模型**结算后第一次读**携带一次。
- **`maxConcurrentJobsPerOwner` 默认 10**，按精确拥有者统计 `running + stopping`。
- 浏览器经 `job.list` / `job.follow`（Remote stream）触达名册与输出；`job.kill` 记 reason「cancelled by the user」。
- 结算**首胜**（first-wins），`settled` 事件带 `awaited` 标记（避免重复播报）。

### 1.11 多会话 / 会话切走（`web-client.zh.md` + `session-projection.zh.md`）

- **Client 三层**：`ClientSessions`（reference / scope / binding，**投影不含全局 current 选择**）→ `SessionManager`（list baseline + 实时 list/control update + **惰性 Session 实例** + projection store + pull 与后到 update 的**冲突顺序**）→ 每个 `Session`（连续事件 window + pagination + follow + prompt/control state + adapter 可消费的 observable snapshot）。
- **`SessionProjection`**：纯同步 `apply` fold + `wire.view`。**客户端不折叠事件，只收成品值**（`ProjectionSnapshot`，`asOfSeq` 是共享水位线）。→ 多会话 / 多视图读同一投影不重复计算。
- **连接断线**：Session control 与 Workspace stream **保留最后一次发布的值**，重连后用新 opening baseline **原子替换**（不闪空、不叠旧）。持久 journal 校验 seq range、按 generation 的 opening snapshot 替换窗口。
- **会话切走 = 后台继续跑**：执行在 Host 侧（agent loop），Client 只是观察者；切走只是停止观察 + 保留最后快照，切回时重放到最新。**面板状态在内存，不跨会话串台**（`sidebarRight` 明确「任何会话的 tab 都不会出现在另一个会话里」）。

### 1.12 性能设计要点（可直接借鉴）

| 机制 | 目的 |
|---|---|
| `asOfSeq` 一致读切 + 纯同步 fold | 多视图读同一水位线，不重复折叠 |
| Window 更新三条路径：`replace`（重建）/ `prepend`（只匹配新增 + 只重放受影响 Context）/ `append`（每 Definition 一次 match，常数时间 key 查找，**禁止遍历全窗口**） | 热路径常数时间 |
| `publication: 'animation-frame'` | 高频 delta 按帧合并，`usage`/`finish` 不发布 |
| WeakMap 投影缓存（`projectedBlocks`） | 引用未变 → 复用对象，memo 有效 |
| `ProcessGroup` 增量摘要 + 组身份复用 | 组头不每帧重算、不重挂载 |
| 惰性 Session 实例 + 分页窗口 | 未打开的会话不建 window |
| 滚动：`ResizeObserver` 补底 + 语义锚点恢复 + 跟随归属 | 长内容 / 图片撑高不漂底、前插不跳 |
| 轮次轨道按需挂载刻度（可视 + 预加载 + 键盘相邻） | 千轮不卡 |

---

## 二、横向对比：其它客户端怎么做

| 能力 | **DSH** | **Claude Code** | **Codex CLI** | **Cursor** | **Cline** | **DASEP（现状）** |
|---|---|---|---|---|---|---|
| 思考（reasoning）展示 | 折叠 + 四档模式 + 归入过程组 | 流式灰字（可折叠） | 折叠 reasoning 区块 | 折叠 thinking（部分模型） | 「Thinking…」可展开 | ✅ 折叠「思考过程」（`ExecutionBlock` 三级） |
| 工具调用展示 | **卡片 + 参数详情 + 类别摘要 + 树** | 一行 `Read(file)` + 展开输出 | 一行 + 展开输出 | 一行 + 内联 diff | **卡片 + 参数 JSON + 批准按钮** | ⚠️ 链日志裸行（`工具名 + title + detail` 纯文本） |
| 工具结果展示 | 卡片内折叠 + 失败 / 中断色 | 折叠面板 | 折叠面板 | 内联视图 | 折叠面板 | ⚠️ `<pre>` 纯文本 |
| 过程分组摘要 | ✅ 14 类别 + 计数 + 实时标题 | ❌（逐条列） | ❌ | ❌ | ❌ | ❌ |
| 整轮折叠 + 四档模式 | ✅ | 部分（Ctrl+O 切 verbose） | ❌ | ❌ | ❌ | ⚠️ 只有「整块折叠」一档 |
| diff 展示 | 一等 `DiffBlock` | ✅ 彩色 diff | ✅ diff | ✅ **最强**（inline accept/reject） | ✅ diff + 逐块应用 | ✅ `` ```diff `` 代码块行着色 |
| 打断（stop） | ✅ cancel + 保留前缀 + `interrupted` 标记 | ✅ Esc 中断 | ✅ Ctrl+C | ✅ Stop | ✅ 停止按钮 | ✅ 停止按钮 + 「已停止」标记 |
| 暂停（pause） | ❌（无此语义） | ❌ | ❌ | ❌ | ❌ | ❌ |
| 等待审核（长挂起） | ✅ approval seam + `callId` 挂卡片 | ✅ 权限提示（阻塞） | ✅ 审批 + 沙箱策略 | ✅ Tab 接受 / 拒绝 | ✅ **每步批准开关 + 逐条批准** | ⚠️ 输入框上方弹条（独立于工具卡片） |
| 审核超时 | 由 answerer 决定（fail-closed） | 阻塞等 | 阻塞等 | 阻塞等 | 阻塞等 | ✅ 120s → 按「禁止」处理 |
| 后台任务 / 长运行 | ✅ `jobs` + 输出环 + 名册 + kill | ✅ Bash 后台 + 输出重定向 | ✅ 后台 + 流式尾部 | ✅ 终端视图 | ✅ 终端视图 | ❌（无 job 名册 / 无输出环） |
| 多会话并发执行 | ✅ Host 侧并发 + Client 观察 | ✅ 多 session / tmux | ✅ | ✅ 多 composer | ✅ 多任务 | ⚠️ 单会话视图 + 侧栏「运行中」转圈（`running` 轮询） |
| 执行中切走 | ✅ 后台继续 + 重连原子替换 | ✅ | ✅ | ✅ | ✅ | ✅（Host 侧继续跑，切回重放） |
| 过程可回放（重连一致） | ✅ 持久 stream + 投影重放 | ✅ 本地 JSONL | ✅ rollout | ✅ | ✅ 任务历史 | ⚠️ 事件重放，但**视图层无投影，重放靠链日志** |

**读法**：DSH 与我们差距最大的是 **②工具调用 / 结果的结构化展示**、**④过程分组摘要**、**⑩后台任务**、**⑫多会话并发视图**。其中 ②④ 是**用户每天都看得到**的，优先级最高。

---

## 三、DASEP 现状精确盘点

### 3.1 我们已有的（保留）

- `useTurns.ts`：把 `messages` + `chain` 聚合成「轮次」（user + 该轮所有 ai + steps），带**轮次对象缓存**保证 memo 有效。
- `ExecutionBlock.tsx`：三级折叠「思考执行 · 共用时 Xs」，思考中带扫描高光，自动折叠规则（思考中展开 / 最终答案收起 / 历史收起）。
- `ChainLog.tsx`：模型调用链面板（提问 / 模型调用 / 模型回复 / 工具调用 / 工具结果），可展开 detail / prompt。**这是目前唯一的工具详情入口**。
- `MessageScrubber.tsx` + `VirtualTurnList.tsx`：轮次轨道 + 虚拟列表（`@tanstack/react-virtual`，`estimateSize 360`，`stickToBottomRef` + RO 补底）。
- `sessionActivityStore.ts`：侧栏会话行三态（运行中绿圈 / 未读绿点 / 时间），`running` 取自 `session/list`，**仅在有后台会话运行时轮询**（3s）。
- `PermissionAskBar.tsx`：输入框上方授权弹条，`scope: 'turn'`（本回合允许）/ `'once'`（仅本次），120s fail-closed，800ms 轮询 `approval/pending`。
- `MessageErrorBoundary.tsx`：单条消息渲染错误边界（刚加的 P0-2）。
- Markdown / 代码块（shiki）/ 图片 / 附件卡片 / 数学 / diff / JSON 树（见 `dsh-message-rendering-gap.zh.md`）。

### 3.2 我们缺的（按用户可见度排序）

| # | 缺失 | 影响 | DSH 对应 |
|---|---|---|---|
| **G1** | **工具调用卡片**：工具名 + 人话摘要 + 参数 + 结果结构化 | 用户看不懂「正在干什么」，链日志是调试面板不是 UI | `tool.ts` + `ui-tool` 的 `tool.call.toolview` |
| **G2** | **过程分组摘要**：一轮内推理 + 工具按类归组、组头「读取 3 次、搜索 1 次」 | 长轮次步骤刷屏，无法一眼看出「这轮干了什么」 | `process-groups.ts` + `process-activity.ts` |
| **G3** | **四档展示模式**（简洁 / 标准 / 详细 / 完全展开） | 用户无法按偏好控制过程显隐 | 设置 → 通用 → 工作步骤展示 |
| **G4** | **工具结果折叠 + 失败 / 中断色** | 长结果（编译日志）刷屏；中断的工具永远「转圈」 | `tool.ts` 的 `Interrupted` 合成结果 |
| **G5** | **后台任务名册 + 输出环**（`jobs`） | 长命令 / subagent 无法后台化、无法中途查看 / kill | `jobs.zh.md` |
| **G6** | **多会话并发视图**：并行跑多个会话时一屏总览 | 现在只能侧栏绿圈 + 逐个点进去看 | ClientSessions 三层 + projection |
| **G7** | **中断前缀展示**：`interrupted: true` 的半截回复明确标记 | 现在只用 `stopped` 在操作行加标记，正文无「说到一半」提示 | `assistant/message.interrupted` |
| **G8** | **工具行按名 keyed 渲染**（业务包注册原子视图） | 所有工具长一个样，write/edit 无 diff 预览 | `tool.call.toolview` slot |
| **G9** | **审批挂到工具卡片** | 现在弹条与工具行分离，用户要自己对应 | `ApprovalRequest.callId` |
| **G10** | **过程显隐状态跨模式保留**（`useDisclosure`） | 切模式会丢展开态 | `ui-chat` grouped rendering |
| **G11** | **重连后中间过程一致性**：live + 持久 stream 双路径统一 | 重连后链日志可能缺中间帧 | `assistant/live-chunk` 与 `assistant/message` 同管线 |
| **G12** | **token 用量行 / 轮次页脚**（耗时 / 用量） | 无成本感知 | `ui-chat` turn-token-usage |

---

## 四、优化点与优化策略

> 原则：**先补「事件 → 投影」这一层语义，再画 UI**。DSH 的 UI 之所以能四档自由切换、能重连一致、能分组摘要，是因为**视图是投影的纯函数**。我们现在直接把 chain 当视图数据源，导致每加一个展示能力都要重写一遍聚合逻辑。
>
> 分三期：**P0 补语义层 + 工具卡片**（用户每天可见）、**P1 分组摘要 + 展示模式**、**P2 后台任务 + 多会话视图**。

### P0-A：引入「过程节点投影」中间层（结构性，先行）

**问题**：`useTurns.ts` 把「聚合」和「展示」揉在一起 —— 它既决定轮次边界、又把 chain 步骤分类、还带 `streaming/finalAnswer` 折叠判定。加一个能力就要动它一次，且它依赖「`messages` 与 `chain` 的 seq 对齐」这一脆弱假设（当前靠 `user.seq` 找锚点，注释里也承认对不上会错位）。

**策略**：在 `useChatSession` 的原始事件流与 `useTurns` 之间，加一个**纯函数投影层** `chatProjection.ts`：

```
事件流（已有：turn/*、step/*、tool/call、tool/result、assistant/*）
   ↓ 纯同步 fold（无 React、无副作用、可单测）
ChatNode[]（assistant-step / tool-call / user / steering / turn-error / turn-max-tokens / turn-tail）
   ↓ 分组（纯函数，见 P1）
ProcessGroup[]{ summary, members }
   ↓ 视图
ExecutionBlock / ToolCard / TurnFooter
```

要点：
1. **投影只吃事件，不吃 `messages`** —— 彻底去掉「靠 seq 找锚点」的脆弱对齐。
2. 每个 `ChatNode` 带 `turn` / `step` / `anchorSeq` / `visibility`（对齐 DSH 的 Node 形状）。
3. **纯函数 + 单测**：给一段事件数组，断言产出的节点树 —— 这是 DSH 强制的验证要求（`conversation.zh.md`），也是我们现在完全没有的。
4. 复用已有 `chain` 作为**过渡期**输入，但投影输出成为唯一视图数据源。

**收益**：G2/G3/G4/G7/G10 全部变成「在投影上加一个字段 / 一个纯函数」，不再改聚合。

### P0-B：工具调用卡片（G1 + G4 + G8）

**目标**：每个工具调用是一张卡片，而不是链日志里的一行纯文本。

字段（对齐 `ui-tool`）：
- **头部**：工具图标（按类别）+ 工具名 + **人话摘要**（按优先级从参数取：`command` / `file_path` / `pattern` / `query` / `url` / `prompt` … ，160 字素簇截断）+ 状态（preparing / running / done / error / interrupted）。
- **展开**：参数（JSON 树或按类型格式化）+ 结果（折叠，首屏限高，可「展开全部」）+ 耗时。
- **写操作类**（`write` / `edit`）：展开后直接渲染 **diff**（复用已有 `` ```diff `` 着色）。
- **失败**：红色；**中断**：灰色 + 「已中断」文案（不再转圈）。
- **preparing 阶段**：不可展开，只显示「正在准备内容 NKB」（DSH 口径：`Math.ceil(raw.length / 1024)`，是参数字符串近似值，不是文件字节）。

**按名渲染**：先做通用卡片（覆盖 90% 的工具），再对高频工具（read / write / edit / exec_command / web_search / subagent）做专用视图。**不要一开始就做 slot 注册体系**（DSH 那套是插件架构需要，我们是单体应用，用 `switch(toolName)` + 组件映射即可）。

### P0-C：工具结果与参数的展示分层（G4）

- 结果**默认收起**，头部显示「结果 · N 行 / N KB」+ 首行摘要。
- 超过阈值（如 40 行 / 4KB）→ 内部滚动容器 + 「展开全部」。
- 错误结果**默认展开**（用户必须看到失败原因）。
- 用户可**复制整个结果**（终端 / 编译输出高频需求）。

### P1-A：过程分组与活动摘要（G2，最高性价比）

**目标**：一轮里连续的工具调用不再逐条刷屏，而是收成一组 + 组头摘要。

规则（直接照搬 DSH，已验证）：
- **拆组边界**：有正文的 Assistant 回复 / 用户消息 / steering / turn-error / turn-max-tokens。
- **不拆组**：工具类别变化（read → grep → read 同组）。
- **摘要**：按类别计数，取前三，「读取 3 次、搜索 1 次」；类别按次数降序、同数按首现。
- **未结束组**：显示实时类别 + 详情（如「正在读取 `foo.ts`」）。
- **150ms 最短标题保留**（防抖动）。
- **推理归组**：推理作为组内 `reasoning` 部分，不单独起组。

**类别映射**（简化为我们的工具集）：`read` / `search` / `write` / `edit` / `command` / `web` / `subagent` / `plan` / `question` / `other`。

**性能**：组摘要增量重算（节点引用未变 → 复用），**不每帧全量重算**。

### P1-B：四档展示模式（G3 + G10）

设置项「工作步骤展示」：**简洁 / 标准 / 详细 / 完全展开**，落 `localStorage`。

- 简洁：只显示组摘要行，展开需手动。
- 标准（默认）：运行中组展开实时详情；完成后收成摘要行。
- 详细：摘要行 + 推理预览。
- 完全展开：所有过程行常显，不支持收起。

**状态保留**：切模式**不重置**用户已手动展开的组（`useDisclosure` 语义，用 key 稳定的组件 + 状态上提，避免重挂载）。

### P1-C：审批挂到工具卡片（G9）

现在 `PermissionAskBar` 是独立弹条，与工具行分离。改进：审批请求携带 `callId`（我们的 `ApprovalAskView` 已有该字段可确认），**在对应工具卡片内部**渲染「允许 / 拒绝」按钮（同时保留输入框上方的兜底条，防止卡片不在视口）。

### P1-D：中断语义完整化（G7）

- `turn/end reason.kind === 'aborted'` 时，**该轮正文气泡尾部**加「（已中断）」提示，而不只是操作行的「已停止」标记。
- 未完成的工具调用卡片 → 状态置 `interrupted`（灰色 + 「已中断」），不再转圈。
- 若 DSH 提供 `assistant/message.interrupted === true`，优先用它（保留已送达前缀，更精确）。

### P2-A：后台任务（G5）

参照 `jobs`，但**裁剪到我们需要的 20%**：

- **job 名册**（会话级）：`running / completed / killed / failed`，带 label + 进度行。
- **输出环**：保留最近 N KB（如 256KB），模型游标 + UI 观察游标分离。
- **UI**：会话内一个「后台任务」抽屉 / 停靠面板，列表 + 点开看输出 + kill 按钮。
- **触发**：给「可能长的工具」（exec_command / subagent / 大范围搜索）加 `background: true` 选项。
- **落点**：需要 `dasep-core` 侧配合（Host 侧 registry），不是纯前端。

> 说明：这一项**依赖 DSH 的 `ctx.jobs` 是否已在我们的装配里可用** —— 若 `vendor` 已带 `dsh-jobs`，直接消费 `job.list` / `job.follow` RPC 即可（前端主导）；否则需要自己实现。**开工前先确认 vendor 是否暴露 jobs 端点。**

### P2-B：多会话并发视图（G6）

- 现状：侧栏绿圈 + 逐个点进去。**对「同时跑 3 个会话」的场景不够**。
- 方案（渐进）：
  1. **P2-B1**：侧栏运行中会话显示**实时摘要行**（当前工具名 / 过程组摘要），通过已有 `sessionActivityStore` 的轮询扩展（或 `session/follow` 的 projection）。
  2. **P2-B2**：可选「多会话分屏」（2 栏），各自独立的 `ChatHistory` 实例 + 独立 `follow` 订阅。
  3. **P2-B3**（远期）：会话级 projection store，切走时保留最后快照、切回原子替换（对齐 DSH）。

### P2-C：轮次页脚（token 用量 / 耗时，G12）

已完成轮次底部显示「耗时 Xs · 输入 N tok · 输出 M tok」，带设置开关（详细 / 简洁）。数据来自 `assistant/message` 的 `usage`。

---

## 五、优先级与依赖

| 优先级 | 项 | 用户可见度 | 依赖 | 预估工作量 |
|---|---|---|---|---|
| **P0-A** | 投影中间层 | —（结构性） | 无 | 大 |
| **P0-B** | 工具调用卡片 | 高 | P0-A | 中 |
| **P0-C** | 结果 / 参数分层 | 高 | P0-B | 小 |
| **P1-A** | 过程分组摘要 | 高 | P0-A | 中 |
| **P1-B** | 四档展示模式 | 中 | P1-A | 小 |
| **P1-C** | 审批挂卡片 | 中 | P0-B | 小 |
| **P1-D** | 中断语义完整化 | 中 | P0-A | 小 |
| **P2-A** | 后台任务 | 中 | **需确认 vendor jobs 端点** | 大 |
| **P2-B** | 多会话并发视图 | 中 | 无 | 中 |
| **P2-C** | 轮次页脚 | 低 | P0-A | 小 |

**推荐路径**：`P0-A → P0-B → P0-C → P1-A → P1-D → P1-B → P1-C →（确认 jobs）P2-A → P2-B → P2-C`。

**第一条能立刻见效的**：P0-A + P0-B（工具卡片）—— 用户当天就能看到「模型在干什么」从「一行纯文本」变成「一张有摘要、有参数、有结果、有 diff 的卡片」。

---

## 六、关键源码索引（DSH）

| 主题 | 路径 |
|---|---|
| 流式协议 / 紧凑 stream | `docs/subsystems/llm-streaming.zh.md`、`packages/llm/*` |
| 投影契约 | `docs/subsystems/session-projection.zh.md` |
| Conversation 组装 / Window 更新 | `docs/subsystems/conversation.zh.md` |
| Chat 过程节点（渲染主体） | `packages/client/ui-chat/src/client/conversation-nodes/`（`README.zh.md` 是规则总纲） |
| ├ Assistant 节点 | `conversation-nodes/assistant.ts` |
| ├ Tool 节点（树 / 中断 / 缓存） | `conversation-nodes/tool.ts` |
| ├ 过程分组 | `conversation-nodes/process-groups.ts`、`process-activity.ts` |
| ├ 整轮折叠控件 | `conversation-nodes/turn-process.ts` |
| └ 展示模式 / 摘要 / 字段优先级 | `conversation-nodes/README.zh.md` |
| 工具卡片渲染 | `packages/client/ui-tool/README.zh.md`、`ui-trajectory/` |
| 审批 | `docs/subsystems/approval.zh.md`、`packages/interaction/user-approval/` |
| 用户提问 | `docs/subsystems/user-questions.zh.md`、`packages/interaction/user-questions/` |
| 后台任务 | `docs/subsystems/jobs.zh.md`、`packages/jobs/*` |
| 会话生命周期 / 打断 | `docs/subsystems/session.zh.md`、`docs/agent-lifecycle.zh.md` |
| 客户端分层 / 多会话 | `docs/subsystems/web-client.zh.md` |
| 工具执行流水线（策略 / 钩子 / 审批时机） | `docs/tool-execution-pipeline.zh.md` |
| 右侧 Sidebar（tab / 资源 / 预览） | `docs/subsystems/sidebar-right.zh.md` |

**DASEP 侧落点**：

| 主题 | 路径 |
|---|---|
| 事件 → 消息 / 链（现状聚合） | `dasep-desktop/src/components/chat/useChatSession.ts` |
| 轮次聚合（待被投影层取代） | `dasep-desktop/src/components/chat/turn/useTurns.ts` |
| 思考执行折叠块 | `dasep-desktop/src/components/chat/turn/ExecutionBlock.tsx`、`StepRow.tsx` |
| 链日志（过渡期工具详情） | `dasep-desktop/src/components/chat/ChainLog.tsx` |
| 消息渲染 / 轮次布局 | `dasep-desktop/src/components/chat/ChatHistory.tsx` |
| 虚拟列表 + 轨道 | `dasep-desktop/src/components/chat/VirtualTurnList.tsx`、`MessageScrubber.tsx` |
| 会话活动三态 | `dasep-desktop/src/store/sessionActivityStore.ts` |
| 授权弹条 | `dasep-desktop/src/components/chat/PermissionAskBar.tsx` |
| **新增目标** | `dasep-desktop/src/components/chat/projection/chatProjection.ts`（投影层，P0-A） |
| **新增目标** | `dasep-desktop/src/components/chat/turn/ToolCard.tsx`（工具卡片，P0-B） |

---

## 七、附：三条「一句话记住」的设计铁律

1. **视图是投影的纯函数** —— 不要在 React 里做聚合，也不要在视图里读原始事件。先把事件折成节点树，再画。
2. **过程三层分离**（整轮折叠 / 过程组 / 单项），**内层展开不越外层收起** —— 这是 DSH 用四档模式仍不乱的根因。
3. **中断、失败、截断都是一等状态** —— `interrupted` / `isError` / `max-tokens` 必须有专属 UI 表达，绝不退化成「转圈」或「静默消失」。
