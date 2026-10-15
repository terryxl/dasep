# DASEP 同时多对话多任务后台并发执行 —— 调研与方案

> 调研对象：`vendor/deepseek-harness`（下称 DSH）+ 本仓库 DASEP 桌面版 + 业界主流方案。
> 证据口径：DSH 侧全部来自源码/官方文档实读（路径 + 行号/常量名可回溯）；业界侧来自公开资料（文末列出来源）。
> 姊妹篇：`business-approval.zh.md`（业务审核 HITL）。本文**不重复**审批链路，只在两者交汇处（长任务等人工）做指路。
> 相关：`dsh-capability.zh.md`（复用路线铁律）、`permission-model.zh.md`、`dsh-chat-resilience.zh.md`（前端兜底）。
>
> **2026-10-14 复核与优化**（在初稿基础上，源码逐条实读后修正/增强）：
> - ⚠️ **关键纠正 §1.2.1**：`ctx.remote.job.list` 是**按会话围栏**的（拿不到全局台账）；全局台账要在 host 桥
>   **直读 `ctx.jobs.list()`（不传 caller）** + `ctx.sessions.list()` 分组。**T2 因此拆成 T2a/T2b。**
> - ➕ **§1.2.2** `job.follow`/`kill` 的围栏与返回语义（`follow` 非消耗式；`kill` 返回 `requested` 而非"已停止"）。
> - ➕ **§2.5** 多进程/多线程/事件循环**决策树**（回答"到底用哪个"）；**§2.6** DSH 已有 4 类进程级隔离接缝盘点。
> - ➕ **§4.3** 守卫监控升级为**三级信号（存活/进展/产出）+ 心跳协议 + 三段式看门狗**（压误报）。
> - ➕ **§4.4(a)** 错误分类矩阵（哪些失败该重试、哪些绝对不该）；层 1 补充**幂等键与审批 `idempotencyKey` 统一**。
> - ➕ **§4.6** 任务中心数据来源纠正 + 与审批收件箱**统一为三桶**（运行中/等待中/排队）。
> - ➕ 落地清单新增 **T14 心跳协议 / T15 队列持久化 / T16 任务中心统一视图**；§五 +6 条坑；§六 +5 条待决。

---

## 〇、一句话结论

**DSH 的单进程事件循环 + 会话级内核写锁 + `ctx.jobs` 后台任务运行时，已经能支撑 DASEP 的多对话并发；
不建议引入多进程/多线程 agent 执行器 —— 缺的不是算力并行，而是「任务台账 + 守卫看门狗 + 容错策略」三件事。**

具体：

1. **真的需要多进程的场景只有一类**：会话**跨宿主进程**横向扩展（多 DSH 实例共用一个会话库）。DSH 已备好接缝
   （内核级 `session.lock` + `session/writer-held` 错误码），但 DASEP 桌面版是**单机单实例**，
   现在上多进程是**过度设计**。**多线程更不该用**（§2.5：agent 运行时是有状态的，跨线程共享堆要全量加锁，
   实测 8 线程比 4 线程更慢且失败率翻倍）。
2. **同会话内绝对不能并行**（同一份 append-only 日志、单一写游标）。要"多任务并行"必须**多会话**或**子 agent**。
3. **守卫有明确缺口**：DSH 有 LLM 流空闲超时（300s）、工具超时（需工具自声明）、模型重试（5 次 / 500ms 起 / 10s 上限 / 0.1 抖动）、
   崩溃恢复（不自动续跑），但**没有全局 stall/heartbeat 看门狗、没有 token 预算/限流器、工具失败不自动重试**
   （前两项 DASEP 已在宿主插件层补齐：看门狗 T6/T14、用量计量 T9-lite —— 但**只告警 / 只可见，不自动刹车**）。
   这正是 DASEP 该补的地方，且只需补在**宿主插件层**，不碰 vendor。
4. **★ 全局任务台账的正确取数（初稿需纠正）**：`ctx.remote.job.list` **是按会话围栏的**（只看得到"该会话自己的 + 无主 job"），
   **没有全局 roster API**。全局台账要在 **host 桥直读 `ctx.jobs.list()`（不传 caller）** + `ctx.sessions.list()` 分组。
   单 job 的流/停止仍走 Remote 面，但**必须带该 job 的 owner `sessionId`**。（§1.2.1）
5. **落地顺序建议**：先"看得见"（任务台账 + 状态投影）→ 再"管得住"（三段式看门狗 + 取消）→ 再"扛得住"（重试/幂等/断点）。
   ★ 其中 **T1（工具补 `timeoutMs`）必须是第一件事** —— 一个漏声明的工具就是一次永久挂起。

---

## 一、DSH 现状能力（源码级事实）

### 1.1 并发模型：单进程事件循环，粒度到「工具调用」

| 维度 | 现状 | 证据 |
|---|---|---|
| 进程模型 | **单 Node 进程**，所有会话共享一个事件循环 | 核心包无 `worker_threads`（仅浏览器自动化 / Excel 解析 / boot worker 用） |
| 多会话并行 | ✅ 同进程内 `Map<SessionId, Agent>`，各会话独立推进 | `api/session-controller` |
| 会话内并行 | ❌ 同一会话的 turn **严格串行**（单写游标、append-only 日志） | `session.zh.md` 事件溯源模型 |
| 会话内 step 并行 | ❌ 模型回合按 step 顺序推进 | `agent-loop/src/index.ts` |
| **工具调用并行** | ✅ 同一 step 内，`isConcurrencySafe === true` 的工具**并行** | `core/tools/src/index.ts:1307` |
| 工具并行上限 | **默认 10**（`DEFAULT_MAX_PARALLEL_TOOL_CALLS`），可配 | `agent-loop/src/constants.ts:5`、`index.ts:335` |
| 非并发安全工具 | **形成屏障（barrier）**：独占调用前后的并行批次被切断 | `agent-loop/src/tool-calls.ts:200-206` |

> **`exclusive` 屏障是理解 DSH 并发的钥匙**：一个写文件的工具会把同一 step 的并行批次切成两段顺序执行。
> 这天然避免了"并发写同一文件互相覆盖"，也是 DSH 不需要 worktree 隔离的底气之一（见 §2.3 对比）。

### 1.2 后台任务运行时：`ctx.jobs`（这是现成的任务台账骨架）

`packages/jobs/jobs` 是抽象 Service Definition，`jobs-local` 是进程内 Provider。

```ts
// JobStatus: 'running' | 'stopping' | 'completed' | 'killed' | 'failed'
interface JobSpec {
  kind: JobKind                 // 'bash' | 'subagent' | (插件 declaration-merge 扩展)
  label: string                 // 模型可见的一行标签
  owner?: SessionId             // 拥有者会话 —— 访问围栏 & 生命周期清理
  outputLimitBytes?: number     // 模型面输出字节上限
  output?: readonly JobOutputSource[]  // 拉取式输出源（子进程 readFrom）
  run(job: JobHandle): JobHooks // 同步启动，返回 { cancel(reason), done }
}
```

关键语义（全在 `docs/subsystems/jobs.zh.md`）：

- **有界输出环**：每 job 一个环，保留量 `retainBytes` **默认 262144（256 KiB）**，结算后裁到 `settledRetainBytes` **16384（16 KiB）**。
  模型用**消耗式游标**读（`jobs.read`），观察者用**绝对偏移**读（`jobs.readAt`），互不干扰。溢出读返回 `lossy` 而非报错。
- **准入并发**：`maxConcurrentJobsPerOwner` **默认 10**，按**精确 owner** 统计 `running + stopping`；无主 job 共用一个桶。
  这是**逐会话**的上限，不是全局。
- **拉取节奏** `pumpPollMs` 默认 150ms。
- **结算语义**：first-wins，一个终态记录 → 释放 waiter → 一轮受控事件投递（即使 producer 迟到的 outcome 也不改）。
  `settled` 事件带 `awaited` 标志，完成播报方据此跳过已被 waiter 收集的结算。
- **owner 清理**：owner 会话的 live `Agent` 被 dispose 时，**取消并 await** 该 job；producer 未合规则只 force-fail 记录。
- **`start` 硬校验**：**没有 attached job controller 服务该 owner 时拒绝启动** —— 防止启动一个无人能收集/停止的任务。
- 事件过滤 `{ owner }` / `{ owners: 'scope' }` / `{ owners: 'all' }`：`scope` 那一档保证"一个 preset 挂载下的 job 不会被另一个 preset 的 agent 听到"。

> **对 DASEP 的意义**：`ctx.jobs` 已经是"谁在跑、跑到哪、输出是什么、怎么停"的完整台账，
> 且天然带 owner 围栏和输出环。**自研任务表是重复造轮子** —— 该做的是接它的 `job.list` / `job.follow` Remote 流。

现有 Consumer：`tool-jobs`（模型面）、`api/job-controller`（浏览器面 `ctx.remote.job`）。

#### ⚠️ 1.2.1 **关键纠正：`ctx.remote.job.list` 是「按会话围栏」的，不是全局台账**

> 这是初稿**最容易做错**的一处 —— 初稿把 `job.list` 当成"全局 roster"，据此设计 T3「任务中心聚合所有在跑的会话」。
> **实读源码后必须修正**：**Remote 层的 `job.list` 拿不到全局视图。**

| 层 | 签名 | 能拿到什么 | 源码 |
|---|---|---|---|
| **Remote 面**（`ctx.remote.job.list`） | `list({ sessionId })` | **只** 该会话自己的 job **+ 所有无主 job**（`owner === undefined`） | `api/job-controller/src/rows.ts:36-48` 与 `types.ts:14-27`：*"the jobs one session can see — **its own** plus every unowned job"* |
| **宿主面**（`ctx.jobs.list(caller?)`） | `list()` **不传 caller** | ★ **全量**（所有会话的全部 job） | `jobs-local/src/index.ts:306-310`：`filter(job => job.owner === undefined \|\| job.owner.id === caller)` ⇒ **`caller` 缺席时该谓词恒真** |

**⇒ 结论**：

1. **别指望用 `ctx.remote.job.list` 做「任务中心」**。它一次只能看一个会话（还得逐个会话传 `sessionId`），既低效又有围栏。
   **它适合「会话内的 job 面板」（点进某个对话看它自己的后台任务），不适合全局汇总。**
2. **全局台账要在 host 桥里直读 `ctx.jobs.list()`（不传 caller）** —— 这是**同进程内的合法调用**（我们本来就在 DSH 进程内的桥里，见 `dsh-capability.zh.md` 的宿主插件路线），
   不碰 vendor 代码，只是**正确使用它的公开抽象接口**。
3. **全局台账的取数公式**：

   ```
   全局在飞任务 = ctx.jobs.list()                      // 全量 job（含 owner 信息）
   会话维度聚合 = ctx.sessions.list()                  // 全量会话（session-controller/src/control.ts:56 已在用）
   ```
   job 记录里带 `owner: { id: SessionId }`（见 `JobView`），所以能**按会话分组**得到"哪个对话在跑什么"。
   无主 job（`owner === undefined`）单独归「系统任务」桶 —— 与 DSH 自己的「无主 job 共用一个并发桶」语义一致（§1.2 准入并发那条）。

> **对照 Claude Code**：它的 `claude agents`（agent view）也是**跨会话全局视图**。DSH 的 Remote 面**没有**对应的全局 roster API，
> 但**宿主面有**（`ctx.jobs.list()`）。这是本方案「宿主桥」路线能成立的关键依据 —— **我们在进程内，所以能拿到比 Remote 面更多的东西**。

#### 1.2.2 `job.follow` 的两个实现细节（接流前必知）

- **`follow` 是"非消耗式"的**：它读的是输出环的**绝对偏移**，**不影响模型面的消耗式游标**（`docs/subsystems/jobs.zh.md`）。
  ⇒ **人在前端看 job 输出，不会"吃掉"模型的内容**。这点很关键 —— 否则"人看一眼就把模型的输出吃了"。
- **`follow` 请求里的 `sessionId` 是"围栏读的调用者"**：`sessionId` 缺席时只能观察**无主 job**；有主 job 必须带**拥有它的那个 `sessionId`**。
  ⇒ **全局任务中心要展开某个 job 的输出，必须知道它的 owner 会话**（所以 §1.2.1 的 `ctx.jobs.list()` 取数公式里 `owner` 字段是必需的，不是可选的）。
- **`kill` 同样被围栏**：`sessionId` 必须"看得见"该 job，否则抛 `job/not-found`（`types.ts:41-46`）。
  ⇒ 任务中心点「停止」时要用 **job 的 owner 会话 id** 去调，**不能用"当前正在看的那个会话"**。
  另注意 `kill` 的返回只有 `requested | already-finished`（**不是**"已停止"）—— 前端要等 `job.list`/`follow` 的终态帧才更新 UI，不能乐观标记为已停。

### 1.3 定时/长周期任务：`ctx.schedule`（宿主级，跨会话加载状态）

- **持久化**在 `schedule` storage domain 的 `tasks` 表，与**原始 sessionId** 绑定，`status: active|inactive`。
- 六种规则：`after_seconds` / `at` / `every_seconds`（≥60s，固定速率）/ `daily` / `weekly` / `cron`（严格五字段 Vixie）。
- **投递**：宿主在需要时**恢复原 Session**（`deliveryMode: 'host'`）；列出/删除任务**不激活**会话。
- **错过不累积**：启动时若已逾期，**只发最新一次**到期时点。
- 同一 Session 的到期重复记录**合并为一条 follow-up**（`renderRecurringReminderBatchFraming`）。
- **投递不等待目标 Agent 空闲** —— 直接进 inbox。
- Web 面：`ctx.remote.schedule.catalog()` 返回活动与未运行任务（按 `scheduledAt` 升序）。

> **注意**：`schedule` 是"提醒"语义（投递一条消息），**不是"调度一次任务执行"**。
> 想要"每晚 2 点跑一次数据同步"，正解是 schedule 投递 → 目标会话发起 turn → 用 `ctx.jobs` 承载长执行。

### 1.4 子 agent：7 个 provider，跨进程能力已有

`packages/subagent/*` 的 provider：`in-process` / `spawn-in-process` / `fork-in-process` / `acp` / `claude-code` / `codex` / `dsh-sdk`。

- **前三个是同进程**（`parent.ctx` 造普通单次 agent）；**后三个是真跨进程**（外部 CLI/SDK 传输）。
- 同一 provider 内 **只有 `maxDepth` 限制，没有 maxConcurrency**（对比 Claude Code 有三重闸门，见 §2.1）。
- **可继续（continuable）子 agent**：持久化子 Session + 至多一个进程内 Activation，可执行多个 FIFO 轮次；
  有 activation 准入、父级鉴权、实时所有权图、**冷恢复**、子级优先释放。
- **fork 后端**注入父级日志的**平衡已完成轮次前缀**（到最后一个 `turn/end`），保证 seed 从 0 连续、可回放。
- **权限**：子 agent 的 ask 被钉死 `never`（详见 `business-approval.zh.md`）→ 业务审核必须在**父级闸门**或单据化。

### 1.5 守卫与容错：现有能力 vs 缺口

| 能力 | 现状 | 证据 |
|---|---|---|
| LLM 流空闲超时 | ✅ **默认 300_000ms（5 分钟）**，心跳/注释帧会 pulse 看门狗 | `llm/llm-deepseek/src/defaults.ts:4`、`adapter.ts:54` |
| 模型请求重试 | ✅ `maxRetries` **默认 5**，指数退避 **500ms 起 / 10s 上限 / 抖动 0.1**；`mode: normal\|always` | `llm/llm/src/retry-policy.ts:14-17` |
| 遵守服务端 `Retry-After` | ✅ 超过 `maxDelayMs` 时按策略处理 | `llm-retry/src/index.ts:230` |
| 工具超时 | ⚠️ **需工具自己声明 `timeoutMs`**，未声明=无期限 | `guard/timeout-policy/src/index.ts:57-59` |
| 工具失败自动重试 | ❌ **无**（失败即回模型，由模型决定重试） | — |
| 全局 stall / heartbeat 看门狗 | ❌ **无跨会话、跨 job 的全局心跳监控** | — |
| token 用量计量 | ⚠️ **vendor 无成本闸门**（`outputLimitBytes` 是单 job 输出上限，不是成本闸门）；但有**供应商上报的 usage**（`assistant/message.usage`）与 `ctx.tokenMeter`（请求压力估算）⇒ DASEP 已据此做**用量计量**（T9-lite，`host/task-center/usage.ts`） | `packages/llm/token-meter/` |
| AbortSignal 贯穿 | ✅ 请求/工具/流全程可取消 | `session-checkpoint-policy`、`tool-calls.ts` |
| 重复工具调用提醒 | ✅ `guard/repeat-tool-reminder` | 包存在 |
| 语义持久化检查点 | ✅ 模型请求前 / 工具派发前 / step 完成后 `flush` | `session/session-checkpoint-policy/src/index.ts` |
| 崩溃恢复 | ⚠️ **关闭开放轮次，不续跑**（合成 `turn/end{kind:'interrupted'}`） | `persistence.zh.md`、`session.zh.md:717` |
| 撕裂尾部 | ✅ 写路径在首次新 append 前截断 | `persistence.zh.md` |
| 跨进程写租约 | ✅ 内核级（POSIX `flock` / Win32 命名信号量），**崩溃自动释放、无过期** | `session-persistence-jsonl/src/lease.ts` |
| 冲突错误码 | ✅ `session/writer-held`（RemoteError），前端可直接识别 | `api/session-controller/src/agent.ts:218` |
| 不变式校验 | ✅ `runtime-diagnostics/invariants` 回放校验 | 包存在 |

**三条最容易踩的语义**：

1. **崩溃恢复不续跑 turn**。"executing 到一半崩了 → 重启自动接着跑" **不是** DSH 的行为；
   恢复后是"轮次被标记 interrupted，等你再发一条"。要自动续跑得自己写（见 §4.4）。
2. **工具超时要工具自己声明**。DASEP 自研工具若不写 `timeoutMs`，一个挂死的 HTTP 调用会**永久占住**该 step
   —— 这是比"没有全局看门狗"更现实的风险。
3. **`jobs` 是进程内内存注册表**。DSH 进程重启 ⇒ 后台任务全丢。长任务的**持久化**要自己做（落任务表 + 重启对账）。

### 1.6 宿主单实例约束

- 单 DSH 进程持有单份存储；`session.lock` 保证**一个会话同时只有一个写者**（跨进程）。
- 意味着：**多开 DSH 进程读写同一个 home 是危险的**——不是数据损坏（lease 会挡），而是**同一会话会被一方独占**，
  另一方拿到 `session/writer-held`。当前 DASEP 桌面版的实际形态是**一壳一 DSH**，不涉及。

---

## 二、业界主流方案横评

### 2.1 Claude Code（最贴近的对照物）

| 能力 | Claude Code | DSH 现状 |
|---|---|---|
| 并行会话 | ✅ 多 session，各自独立上下文 | ✅ 同进程多 Agent |
| 子 agent | ✅ 默认**后台执行**（2.1.198+），主循环继续 | ✅ 三 provider 支持后台 |
| **并发闸门** | **三重**：`MAX_CONCURRENT_SUBAGENTS`(默认 **20**) / `MAX_SUBAGENTS_PER_SESSION`(默认 **200**，生命周期兜底) / `MAX_SUBAGENT_SPAWN_DEPTH`(默认 **3**) | 仅 `maxDepth`；jobs 侧有 `maxConcurrentJobsPerOwner`(10) |
| 超额处理 | **排队**，槽位释放即跑 | jobs 侧拒绝启动 |
| 文件隔离 | ⚠️ **worktree 必须显式开**（`isolation: worktree`），否则并行写会互相覆盖 | ✅ **`exclusive` 工具形成屏障**，天然串行化写 |
| 监看 | `claude agents`（agent view）：Space 直接看输出/回答问题、`--json` 供脚本 | ⚠️ `ctx.remote.job.list/follow` 有，但 DASEP 界面未接 |
| 成本现实 | 10 个并行 ≈ 10 倍配额消耗；官方建议 **3~5 个并行** | 无闸门；但**有用量计量**（T9-lite —— BYOM 下只做可见指标，不做自动刹车） |
| 后台存续 | 关终端仍活；**机器关机就停**；`CLAUDE_DISABLE_ADOPT=1` 可禁止接管在飞任务 | 进程退出即全停 |
| 隔离陷阱 | 删 agent view 会话会**连 worktree 和未提交改动一起删** | — |

**照抄点**：三重闸门（并发 / 生命周期总量 / 深度）+ 超额排队 + `--json` 式机器可读状态。
**别照抄点**：worktree 隔离在 DSH 里**不需要**（`exclusive` 屏障已解决），硬套只会增加复杂度。

### 2.2 Temporal / Durable Execution（容错的黄金标准）

核心模型：**Workflow（确定性编排）+ Activity（副作用，可独立重试）**，Event History 落库，崩溃后**replay 到断点**。

四个可直接搬的模式（来自生产案例）：

1. **每个副作用一个 Activity**。反例：一个 Activity 里"解析+抽取+分析"，任一失败全量重试。
   正解：拆细，Temporal 只重试失败那步。
2. **Checkpointer 是及格线，不是满分**。「checkpointing means you can resume. Durability means you don't have to.」
   LangGraph 的 `PostgresSaver` 只保状态，**不给你自动重试/saga** —— 别把"能恢复"当成"不用恢复"。
3. **幂等键**。workflow 级生成 UUID 传给每个工具；工作流级 `runId + caseId` 作幂等键，
   **重复执行不改变已提交状态**（insert-once / 确定性 upsert）。
4. **补偿动作（saga）**。前向有规划，后向要能撤销：建了记录、扣了款、发了邮件，第四步失败要能倒序回滚。
   注意：**LangGraph / CrewAI 原生都没有**。
5. **Continue-As-New**：长生命周期的 Workflow 要定期换新 Event History，避免 replay 越来越慢。
   携带的是**标识符与游标**，不是几万条模型响应（大产物进对象存储，Workflow 只留引用）。
   ⚠️ 这条是踩坑得来的：「第一个编排器从不重置 Event History，处理几百个请求后 replay 就慢了」。

**映射到 DSH/DASEP**：`ctx.jobs` ≈ Activity 面；`session` 的 append-only 事件日志 ≈ Event History；
`session-checkpoint-policy` ≈ 检查点屏障。**缺的是**：自动重试策略、幂等键约定、saga、以及"断点续跑"。

### 2.3 并发谱系的三个现实点（值得作为选型标尺）

| 项目 | 并发原语 | 隔离强度 | 每 agent 开销 | 适配场景 |
|---|---|---|---|---|
| **Pi** | 子进程 + JSONL/IPC | **强**（崩溃不牵连） | 高 | 安全攸关、多租户 |
| **Keen Code** | Goroutine + channel | 协作式（弱） | 极低 | 高吞吐、大量子 agent |
| **OpenHands** | Asyncio + **事件日志** | 同进程（弱） | 低 | 长会话、ML 密集 |

**结论**：三者不是互斥类目，而是**谱系上的点**；生产系统通常**叠加多种原语**。
"goroutine 运行时仍可能需要持久事件日志；进程沙箱仍可能需要异步 I/O。"

DSH 的定位 = **OpenHands 那一档（同进程 + 事件日志）+ 局部进程隔离（subprocess 工具、跨进程 subagent provider）**。
对单机桌面产品这是**正确取舍**：进程隔离的收益（防住自家 agent 崩溃）远小于代价（IPC 序列化、内存翻倍、启动延迟）。

### 2.4 实测并发参数（一手对照实验，12 子任务工作流）

| 并发方式 | 整体耗时 | 失败率 | CPU 峰值 | 备注 |
|---|---|---|---|---|
| 串行 | ~18 min | 2% | 低 | 稳但慢 |
| 线程池 4 | ~6 min | 5% | 中 | 锁竞争明显 |
| 线程池 8 | ~7 min | **10%** | 高 | **线程更多反而更慢**，失败率上升 |
| 异步事件（最大并发 6） | **~5 min** | 3% | 中 | **吞吐与稳定性最平衡** |
| 进程隔离 4 | ~6 min | **1%** | 中 | 稳定性最好，部署复杂 |

**可操作的调参经验**：
- **并发不是越大越好**。起步区间：**同时运行的 agent 数 ≤ CPU 核心数 × 1.5~2**。
- 线程池 8 比 4 更慢，说明**上下文切换 + 锁竞争**已经吃掉收益。
- 每个外部 API 调用**必须设超时 + 重试**（否则一个卡死拖垮整条链）。
- **模型 batch size 要和并发数联动**：并发太高，每个请求分到的吞吐反而下降。
- 共享上下文窗口的并发写会**互相覆盖** → 独立 message buffer 或读写锁。

### 2.5 多进程 / 多线程 / 事件循环：决策树（回答"到底该用哪个"）

> 用户问题原话："多进程（还是多线程）"。**先给结论：对本产品，三个都不是主选项 —— 是"事件循环 + 会话级隔离 + 按需子进程"。**
> 论证如下。

**先看决策变量**（不是"哪个先进"，而是"瓶颈在哪"）：

| 瓶颈类型 | 特征 | 正解 | 多线程/多进程有帮助吗 |
|---|---|---|---|
| **I/O 等待**（LLM 流、HTTP、DB） | CPU 空转等网络 | **异步事件循环** | ❌ 无帮助（线程也会阻塞等，只是换成线程池等待） |
| **CPU 密集**（解析 Excel、向量、加密） | 单核打满、事件循环被占 | **worker_threads / 子进程** | ✅ 唯一正解 |
| **故障隔离**（一个 agent 崩不牵连全局） | 需进程级围栏 | **子进程** | ✅ 进程级才有效 |
| **无状态横向扩展**（多机） | 需分布式 | 多进程 + 共享存储 | ✅ 但需要分布式一致性 |

**DSH/DASEP 的瓶颈分布**：**压倒性是 I/O 等待**（等模型返回、等业务系统 HTTP）。CPU 密集只出现在少数工具内部（Excel 解析已用 worker，见 §1.1 证据）。
⇒ **事件循环是正确的主力**，这与 §2.3 的定位一致（OpenHands 那一档）。

**★ 那什么时候才真的要上多进程？**——**只有三个条件之一成立**，其余都是过度设计：

1. **CPU 密集任务占比高且不可 worker 化**（如本地大模型推理、超大规模向量计算）。
   → 对策：**局部子进程/worker**，不是"把 agent 执行器整体多进程化"。
2. **需要进程级故障隔离**（如跑不可信用户代码、第三方插件）。
   → 对策：**隔离那个工具/那个插件**（DSH 的 subprocess 工具、跨进程 subagent provider 已是此型）。
   → ⚠️ 注意：**隔离的粒度是"危险单元"，不是"每个会话"**。给每个会话开进程，代价（IPC 序列化 + 内存×N + 启动延迟）远大于收益（§2.4 也印证：进程隔离 4 的收益主要是稳定性，不是吞吐）。
3. **要跨宿主横向扩展**（多窗口共用一个会话库 / 云端托管 / 多机）。
   → 这才需要**真·多 DSH 实例**；DSH 已备好接缝（`session.lock` + `session/writer-held`，§1.6），
   但**必须先把 `jobs-local` 换成跨进程后端**（§六 · 7）。

**为什么不用多线程（`worker_threads` 跑 agent）**：

| 理由 | 说明 |
|---|---|
| **共享可变状态会崩** | agent 运行时是**有状态**的（会话游标、工具注册、审批 pending 都在内存）。多线程共享堆 ⇒ 需要给**整个运行时**加锁，等于把单线程排队问题换个地方重演，还引入数据竞争 |
| **收益是负的** | §2.4 实测：线程池 8 比 4 **更慢、失败率翻倍**（上下文切换 + 锁竞争吃掉收益） |
| **Node 的定位** | `worker_threads` 适合**纯 CPU 计算**（无共享状态、输入输出可序列化），不适合**编排型有状态服务** |
| **调试与可观测性变差** | 跨线程 stack/日志/取消信号传播复杂化；DSH 的 `AbortSignal` 贯穿（§1.5）会在跨线程时失效 |

**⇒ 一句话**：**agent 执行器保持单进程事件循环；把"CPU 密集"下沉到 worker，把"危险/不可信"下沉到子进程，把"横向扩展"留给未来的跨进程后端。**

### 2.6 DSH 已有的「进程级隔离」接缝盘点（别重复建设）

DSH 不是"纯单进程" —— 它已经在**三个地方**用了真正的进程/线程隔离。**新增隔离需求先看这四条能不能复用**：

| 接缝 | 隔离类型 | 用途 | 对 DASEP 的可用性 |
|---|---|---|---|
| **subprocess 工具**（bash 等） | 子进程 | 执行用户命令 | ✅ 已用；**顺带说明"跑外部命令"天然不阻塞事件循环** |
| **跨进程 subagent provider** | 子进程 + 传输 | `acp` / `claude-code` / `codex` / `dsh-sdk` | ✅ 已用；**要"隔离的子 agent"直接用这几个 provider** |
| **boot worker** | worker_threads | 启动期一次性重活 | ⚠️ 内部机制，DASEP 不直接用，但可参考其模式 |
| **浏览器自动化 / Excel 解析** | worker_threads | 特定 CPU 密集工具 | ✅ 已用；**新工具的 CPU 密集部分照此下沉** |

> **推论**：DASEP **不需要**新建进程模型。需要隔离时：
> ① 危险命令 → 走 subprocess 工具；② 需隔离的子 agent → 选跨进程 provider；③ 新工具的 CPU 密集段 → 参考 Excel 的 worker 化。
> **这三条都已在 vendor 里，属"正确使用"而非"扩展 vendor"**（符合 `dsh-capability.zh.md` 的复用铁律）。

---

## 三、DASEP 现状盘点

### 3.1 已经有的

| 项 | 位置 | 状态 |
|---|---|---|
| 多会话列表 / 切换 | `src/store/sessionListStore.ts`、`src/pages/Chat.tsx` | ✅ 有 |
| 会话状态（running/working） | `src/services/client.ts`、`useChatSession.ts` | ✅ 有（单会话视角） |
| 停止会话活动 | `src/services/client.ts:585` `archiveSession(id, { stopActivity: true })` | ✅ 有（注释已提 "agent turn / job"） |
| 前端静默卡死兜底 | `useChatSession.ts` 看门狗（90s / 15min 放宽） | ✅ 有 |
| 流重连 | `src/services/stream.ts#reconnectNow` | ✅ 有 |
| host 桥 | `host/dasep-*.ts` 15 个（另有 `host/task-center/` 7 个） | ✅ 有 |
| 插件位 | `dasep-plugins/`（8 大类） | ✅ 有 |

### 3.2 没有的（= 要做的）

| 缺口 | 说明 | 影响 |
|---|---|---|
| **全局任务台账** | 前端只有"当前会话"，看不到"谁在后台跑" | 用户开 5 个对话，不知道哪个在跑、跑到哪 |
| **`job.*` 界面接入** | DSH 有 `ctx.remote.job.list / follow / kill`，DASEP 未接线 | 后台任务的输出/停止能力白白浪费 |
| **多对话并发视图** | 无"运行中会话"聚合面板 | 无法一眼掌握多任务状态 |
| **用量可见性** | 原设计为「无 token 计量上限」 | ★ **已补**（T9-lite：`host/task-center/usage.ts` 按日累计 + 面板用量条）；**不做**自动刹车（见 §4.5） |
| **长任务心跳/停滞检测** | 只有单会话前端看门狗 | 跨会话长任务卡住无人知 |
| **工具超时强制约定** | `timeoutMs` 需工具声明 | 自研工具漏声明 = 永久挂起 |
| **任务持久化** | `jobs-local` 是内存表 | 进程重启 = 后台任务全丢 |
| **自动重试/断点续跑** | DSH 不续跑 turn | 长任务崩溃要手工重启 |
| **并发闸门/排队** | 无"最多同时跑 N 个会话" | 无脑全开会拖垮机器 |

---

## 四、方案设计

### 4.0 总架构

```
┌───────────────────────────── DASEP 桌面壳 ─────────────────────────────┐
│                                                                        │
│  ┌── 任务中心（新） ──────────────────────────────────────────────┐    │
│  │  运行中会话聚合 │ 后台 job 台账 │ 停滞告警 │ 用量条 │ 一键停止  │    │
│  └───────────▲────────────────────────────▲─────────────────────┘    │
│              │ dasep-task/*               │ dsh:remote job.*          │
├──────────────┼────────────────────────────┼───────────────────────────┤
│  host 桥（DASEP 侧，不动 vendor）          │                           │
│  ┌───────────────────────┐  ┌────────────▼────────────────────────┐  │
│  │ host/task-center       │  │ dasep-job-bridge                    │  │
│  │ · 台账(持久)           │  │ · ★ ctx.jobs.list() 直读全局（无 caller）│
│  │ · 并发闸门/排队        │  │ · ctx.sessions.list() 分组            │
│  │ · 三段式 stall 看门狗  │  │ · job.follow/kill（带 owner sessionId）│
│  │ · 重试/幂等策略        │  │ · 转 dasep 流                        │
│  │ · 用量记账             │  └─────────────────────────────────────┘  │
│  └───────────▲───────────┘                                          │
├──────────────┼──────────────────────────────────────────────────────┤
│  DSH 进程（vendor，只读复用）                                        │
│  ctx.jobs(JobRegistry)  ← list(caller?) 不传 caller = 全量 ★        │
│  · maxConcurrentJobsPerOwner=10 · 输出环 256KiB/16KiB · 拉取 150ms   │
│  · Remote 面 job.list 按会话围栏(rows.ts:36-48) ← 别用它做全局台账   │
│  · LLM 空闲超时 300s · 重试 5/500ms/10s/0.1 · session.lock 跨进程锁   │
│  ctx.sessions.list() · ctx.schedule · ctx.subagents · agent-loop     │
└──────────────────────────────────────────────────────────────────────┘
```

**三条设计铁律**：

1. **不碰 vendor**。所有新增能力落在 `host/dasep-*.ts` 桥 + `dasep-plugins/` 插件 + 前端。
2. **不新开第二套任务模型**。台账以 `ctx.jobs` 为**真源**，DASEP 侧只做"投影 + 策略 + 持久化"。
3. **并发单位是「会话」，不是「turn」**。想并行就多开会话/多开子 agent，**永远不要试图并行同一会话的 turn**。

### 4.1 任务模型：三层，各司其职

| 层 | 载体 | 生命周期 | 用途 | DASEP 要做的 |
|---|---|---|---|---|
| **L1 会话回合** | `Session` turn | 秒~分钟 | 一次问答 | 无（DSH 管） |
| **L2 后台 job** | `ctx.jobs` | 分钟~小时 | 长命令、子 agent、批量作业 | **接线 + 可视化 + 持久化对账** |
| **L3 业务任务单** | DASEP 自研表 | 小时~天 | 需人工审核/跨会话编排的业务流 | **新建**（在 `business-approval.zh.md` 的审核单基础上扩展） |

**判定规则（别混用）**：

- 单次工具调用能跑完 ⇒ 什么都不用做。
- 跑得久但不需要人 ⇒ **L2**（`ctx.jobs`）。
- 要人批、要跨会话、要几天 ⇒ **L3**（任务单 + 重放，见 `business-approval.zh.md` §3.3）。

### 4.2 并发闸门：抄 Claude Code 的三重，落在 host 桥

**位置**：`host/task-center/`（新桥目录，入口 `dasep-job-bridge.ts`）。原因：闸门必须**先于**会话创建生效，且要跨会话看到全局。

```
闸门一：全局在飞会话数      maxActiveSessions     默认 = clamp(CPU核数 × 1.5, 2, 8)
闸门二：会话生命周期总量    maxSubagentsPerSession 默认 40（防 runaway 循环）
闸门三：委派深度            maxDepth              沿用 DSH，默认 3
超额行为：排队（不是拒绝）—— 队列 + 槽位释放即跑；队列可见、可取消
```

> **实测支撑**：§2.4 的对照实验显示线程池 8 比 4 更慢、失败率翻倍。
> 默认值取 `CPU × 1.5` 而不是"越大越好"，正是这条经验。
> DSH 的 `maxConcurrentJobsPerOwner=10` 是**逐会话**的，与全局闸门**互补不冲突**。
>
> ★ **实现更正（2026-10-15）**：上面这个「三重闸门」**实际只有闸门一（全局在飞会话数）真实生效**。
> 闸门二（`maxSubagentsPerSession`）/ 闸门三（`maxDepth`）**没有可用接缝** —— 子 agent 的 spawn 在 vendor
> `agent-loop` 内部，DASEP 侧没有 hook 能拒绝它，故两者**只作为配置项记录 + 状态回显，不假装拦得住**。
> 落点：`host/task-center/gate.ts`（闸门一用**租约**：前端 30s 续租、120s 不续自动回收并补位）。
> 「防跑飞」的第三把锁（**用量的可见性**）见 §4.5 的 T9-lite；生命周期总量仍无实现。

**别忘了**：闸门只管"同时跑几个"，不管"跑了多少" —— 「跑了多少」靠的是**看得见**（§4.5 的用量条），
而**不是**自动刹车：BYOM 下 DASEP 不替用户管控配额，只把用量摆到台面上。

### 4.3 守卫监控：补 DSH 缺的全局停顿检测

DSH 的守卫是**纵向**的（一条流内部的空闲超时），DASEP 要补**横向**的（跨会话/跨 job 的全局停滞）。

#### (a) ★ 先分清三级信号 —— 别再拿一个阈值判所有情况

初稿的看门狗用的是「距上次活动 > N 分钟」单阈值。**这不够**，因为"活着"有三种成色完全不同的证据，**代价与误报率也完全不同**：

| 级别 | 信号 | 证据强度 | 举例 | 获取成本 |
|---|---|---|---|---|
| **S1 存活** | 进程/任务**存在**且未结算 | 弱（只说明没死） | `jobs.list()` 里还在、状态 `running` | 极低（本地查表） |
| **S2 进展** | 有**推进语义**的进度变化 | 中 | job 自报 `progress(3/10)`；已写出的字节 `total` 增长 | 低（job 声明） |
| **S3 产出** | **有意义的输出**到达 | 强 | 模型出 token、工具出结果行 | 中（要订阅流） |

**关键洞察**：**S1 长时间真 = 危险信号；S2 停 = 可疑；S3 停但 S2 在动 = 完全正常**（如"下载 500MB，进度条在动但不产生新行"）。
⇒ **判据必须组合**，且**优先信 S2**（有推进就不算卡）：

```
疑似卡死 = (S3 停 > T1) 且 (S2 停 > T2) 且 (S1 仍 running)
其中 T2 > T1（进展比产出稀疏是正常的）
```

#### (b) 心跳协议：让 job 自己声明"我多久没动静算不正常"

比"统一阈值"更准的做法 —— **扩展 `JobSpec`，让 job 自报预期节奏**（这是 DASEP 侧对工具/任务的约定，不改 vendor 类型）：

```ts
// DASEP 侧约定（写在 job label/spec 的插件扩展里，或工具声明的元数据中）
{ expectedCadenceMs?: number }   // 「我预计每 N ms 会有进展」—— 例如轮询外部 API 的任务 = 5000
{ expectedStallToleranceMs?: number }  // 「我允许的静默上限」—— 例如等审批 = 4h（与 business-approval 联动）
```

- **未声明** ⇒ 走全局默认（`T2 = 3min`，`deadline = 30min`）。
- **声明了** ⇒ 用声明值（**长任务不再被误报**：一个"等人工审批 4 小时"的 job 声明了 `expectedStallToleranceMs: 4h`，看门狗就不会在这 4 小时里告警）。
- ⚠️ **这是"分级告警"能落地的前提**：没有声明机制，就只能用粗阈值，误报必然多，用户会学会忽略告警（"狼来了"）。

#### (c) 三段式看门狗（替代初稿的两段）

对每个在飞 job，按时间推进**三段**（而不是"正常 / 告警"两段）：

| 段 | 时长（默认，可被声明覆盖） | 系统动作 | 用户可见 |
|---|---|---|---|
| **① 容忍期** | ≤ `T2`（3min）或声明值 | 无动作 | 无 |
| **② 告警期** | `T2` ~ `3×T2` | 标记 `stale`，**只告警** | 黄点 +「可能卡住」+「查看/停止」按钮 |
| **③ 劝退期** | > `3×T2` 或超 `deadline` | 升级告警 + 提供「放弃此任务」 | 红点 + 明确建议 + 一键停止（**仍需用户点**） |

**为什么是三段而不是"到点就杀"**：

- **①→②**：允许"合法静默"（等外部 API 抖动）自然过去，不打扰。
- **②→③**：**升级但不执行** —— 因为"卡死"在外部不可判定（§五 · 6 的原话）。
- **始终不自动杀**：自动杀的期望损失 = `P(真卡死) × 省下的时间` − `P(正常) × 白白损失的进度`。
  长任务里 `P(正常)` 不低（等审批、等长 HTTP），**而且误杀的代价是不可逆的**（进度没了，可能已产生副作用）—— 所以**人必须在环路里**。
  这与 `dsh-chat-resilience.zh.md`「不无差别静默强断」是同一哲学，也与 `business-approval.zh.md`「审批永远等人」一致。

#### (d) 检测项总表（在三级信号 + 三段式之下）

**新增 `host/task-center/` 的看门狗**（每分钟一拍，`ctx.timer`）：

| 检测项 | 判据（组合，非单一） | 段位与动作 |
|---|---|---|
| **会话 turn 停滞** | 距上次**事件帧** > `TURN_STALE_MS`（建议 3min，比 DSH 空闲超时 300s 短）且会话仍 `working` | ②告警 → 提供"停止/重连"（复用 `client.reviveStreams()`） |
| **job 停滞** | S3 停 > `T1` **且** S2 停 > `T2` **且** 未结算（用声明值覆盖） | ②告警；③升级（**不自动杀**） |
| **job 超期** | 超过 `deadlineMs`（job 声明或默认 30min） | ③ → 建议 kill，**用户点** |
| **输出断流** | 环 `total` 长时间不变但 job `running`（= S3 停，S2 未知） | ②仅告警（可能是合法静默，如"在等一个长 HTTP 响应"） |
| **S1 消失但投影仍在** | 投影里有 `running`、`ctx.jobs.list()` 里没了 | ⇒ **重启/被清**，标 `orphaned`（进 §4.4 层 3） |
| **用量逼近** | 当日 token 用量 ≥ 阈值（`dailyTokenThreshold`，默认 0 = 不判） | **仅面板着色提示**（T9-lite 已落地）；**不收紧闸门、不停任务** |

> ★ **实现更正（2026-10-15）**：表中「**会话 turn 停滞**」一项**只由前端单会话看门狗覆盖**
> （管当前打开的会话，见 `useChatSession.ts` 的 `TURN_IDLE_TIMEOUT_MS` / `MODEL_RESPONSE_TIMEOUT_MS`）；
> 任务中心**未跨会话聚合**「某个后台会话 turn 停滞」，属**部分覆盖**。「**用量逼近**」一行**已落地为提示态**
> （T9-lite，见 §4.5）—— 原文写的"降级：闸门收紧到 1"**不做**（BYOM 下没有理由因用量去收紧并发）。
>
> ⚠️ **看门狗只告警、不自动杀**。原因：长任务合法静默（等外部 API、等人工）与真卡死**在外部不可区分**。
> 自动杀会误杀正常任务。这条与 `dsh-chat-resilience.zh.md` 里"刻意不做无差别静默强断"是同一哲学。

**兜底工具超时（重要且便宜）**：给 DASEP 自研工具**统一补 `timeoutMs`**，没有合理默认值的也要给个上限（如 5min）。
这比"补全局看门狗"优先级更高 —— 一个漏声明的工具就是一次永久挂起。
> ★ **与心跳协议的关系**：`timeoutMs` 是**硬上限**（到这个点工具**必然**返回错误），`expectedCadenceMs` 是**软预期**（用来算"该不该告警"）。
> **两者都要**：前者保底（防永久挂起），后者降噪（防误报）。**别用 `timeoutMs` 代替心跳** —— 长任务需要一个"允许一直跑"的 `timeoutMs` + 一个"多久没动静要提醒"的 `expectedCadenceMs`。

### 4.4 容错处理：四层，从便宜到贵

#### (a) 先给错误分类 —— 不是所有失败都该重试

初稿说了"只对瞬态重试"，但没说**怎么分类**。给出可落地的矩阵：

| 错误类别 | 判据 | 该动作 | 依据 |
|---|---|---|---|
| **瞬态** | `TOOL_TIMEOUT` / `ECONNRESET` / `ETIMEDOUT` / 429 / 5xx | ✅ **自动重试**（≤2 次，退避 + 抖动） | 外部抖动，重试大概率成功 |
| **限流** | 429 / `Retry-After` | ✅ 重试，**按服务端给的时长等**（别用固定退避） | DSH 已有此语义（§1.5） |
| **业务失败** | 4xx（非 429）/ 校验失败 / 断言失败 | ❌ **不重试**，直接回模型 | 参数错，重试还是错（浪费 token） |
| **确定性失败** | 权限拒绝 / 资源不存在 / 审批被拒 | ❌ **不重试**，改策略或改参数 | 重试 = 无意义循环 |
| **不可判定** | 未知异常 / 内存溢出 / 崩溃 | ⚠️ **不自动重试**，标记 `failed` + 归因 | 未知原因重试可能放大故障 |

**实现要点**：错误分类**优先看结构化 `error.code`**（`ToolExecutionResult` 支持），**文本匹配只作兜底**（脆）。
分类逻辑落 `dasep-plugins/connectors/dasep-connector-core/src/resilience/error-classify.ts`，由 `tool-wrapper.ts` 在**工具自己的 `execute`** 内调用（**不是** `tools/execute` 瀑布 —— 原因见 §4.4(b) 实现更正）。

#### (b) 四层容错（保留初稿结论，补充细节）

**层 1 —— 幂等（必做，最便宜）**

- 有副作用的工具调用带**幂等键**。★ **键的构造要与 `business-approval.zh.md` 的 `idempotencyKey` 统一**（别造两套）：
  - 无业务单号：`sessionId + turn + step + toolName + hash(args)`
  - 有业务单号（连接器场景）：直接用业务单号（如 `orderId`）—— **它才是真正的"同一次业务动作"**
- 意义：重试/重连/**审批重放**（`business-approval.zh.md` §3.13）时不会"建两条记录、发两封邮件"。
- ⚠️ **键里要不要含 `turn/step`？** 这是个真问题：
  - 含 ⇒ "同一回合重试" 会**重放**（对 `turn/step` 相同才去重）；换个回合再调**不会**去重 ⇒ **审批重放后重复副作用**。
  - 不含（用业务单号）⇒ **跨回合也能去重** ⇒ 审批重放安全。
  - **⇒ 有业务单号时用业务单号；没有时用 `turn/step` 并在文档里注明"跨回合重放不安全"**。

**层 2 —— 工具级自动重试（★ 落「工具自身 `execute`」，不是 `tools/execute` 瀑布 —— 见下方更正）**

- 只对 (a) 表里的**瞬态/限流**重试：最多 2 次，指数退避（1s / 3s）+ 抖动；429 服从 `Retry-After`。
- **不要**对业务性失败（4xx、校验失败）重试 —— 那是 §2.3 说的"外部故障不该被熔断"的反面：**内部可判定的失败不该被无脑重试**。
- 实现位置：**工具自身的 `execute`**（`dasep-plugins/connectors/dasep-connector-core/src/resilience/tool-wrapper.ts` 的 `withToolResilience`）——**不是** `tools/execute` 瀑布（原因见下）。
- **必须有的护栏**：重试要**幂等**（层 1 没做就别开重试）；重试次数与总时长都要有上限（避免"重试风暴"）。

> ★ **实现更正（2026-10-15）**：本节原写「在 `tools/execute` 包一层」**不成立** —— ① cordis waterfall 的
> `next()` 用 `cbs.shift()` 消耗监听器列表，重调是「往内层跳」而非「重跑工具体」；② 工具超时由**外层**
> `guard/timeout-policy` 替换结果判死，内层重试循环走不完。**⇒ 重试（与错误分类）改落「工具自己的 `execute`」**：
> 分类在 `resilience/error-classify.ts`，包装在 `resilience/tool-wrapper.ts`（`withToolResilience`）；
> 工具 `timeoutMs` 按重试预算放大，否则外层会在重试中途砍掉整轮。详见该文件头。

**层 3 —— 崩溃对账（进程重启后）**

- `jobs-local` 是内存表 ⇒ 重启后全丢。**在 host 桥维护一份持久化任务投影**：
  `{ jobId, sessionId, kind, label, startedAt, status, lastSeenAt, expectedCadenceMs }` 落 `dasep_*` 元数据。
- 启动时：拿磁盘记录 vs `ctx.jobs.list()` 实际 ⇒

  - 磁盘有、运行时无 ⇒ 标记 `orphaned`（进程重启丢了），**提示用户可重跑**，不自动重跑。
  - 运行时还活着 ⇒ 更新 `lastSeenAt`。
- 与 `session-tombstones.json`（会话删除墓碑）同款思路：**落盘在宿主，跨 origin**。

**层 4 —— 断点续跑（贵，谨慎做）**

- DSH **不续跑 turn**（`interrupted` 后等你再发消息）。
- 真要"长任务崩溃自动接着跑"，只有一条路：**把长任务拆成多个可独立重入的小 job**，
  用 DASEP 的 L3 任务单记录"第 N 步已完成"，重启后**从任务单的断点重新发起**（而不是 replay 会话）。
- ⚠️ 别试图 replay 会话日志来续跑 —— 那不是 DSH 支持的语义，且 `interruptedTurnClosers` 会把开放轮次关掉。

### 4.5 用量与配额护栏（★ 原始设计被 BYOM 前提推翻，已按实现更正）

Claude Code 官方直言：**10 个并行 ≈ 10 倍配额**，建议 **3~5 个并行**。

★ **本节的前提变了**：DASEP **不提供模型**，模型由**用户自带**（智谱 / 通义 / 硅基流动 / 火山方舟 /
Ollama / LM Studio / vLLM，见 `src/services/modelProfile.ts`）。这推翻了原始设计的两个要点：

- **❌「按钱的日预算」不做**。单价只有用户自己知道（本地 Ollama 免费、订阅制不算增量、按量计费各不同），
  vendor 侧**全仓无货币定价** —— `packages/llm/token-meter` 里的 "pricing" 是**请求压力 / 表层 token 定价**
  （服务的是上下文压缩），不是账单。硬做只能让用户手填单价：门槛高、易错，且**用户自己就是付款人**，
  DASEP 替他"管钱包"既不准也没立场。
- **✅ 只做「token 数」的用量计量 + 可见指标**（T9-lite）。阈值（`dailyTokenThreshold`，默认 `0` = 不设）
  **仅用于提示**：超了把面板上的数字标成警示色，**不拦任何任务、不中断在飞回合**。

实现（`host/task-center/usage.ts`）：

- **数据源**：`ctx.on('session/event')` 广播的 `assistant/message.usage` —— **供应商上报的精确值**。
  与前端 `chatProjection.usageOf` 同一份数据，区别是**这里收全部会话**（含没被打开过的后台会话）；
  前端只在渲染某个会话时才看得到它的 usage。这正是本模块必须落在 host 侧的原因。
- **累计**：按**本地日**切桶（`YYYY-MM-DD`），幂等键 `<sessionId>#<seq>`（重复投递 / 重放不重复计数）。
- **落盘**：`<dasep home>/dasep-token-usage.json`（**数据**，保留 31 天）；
  `<dasep home>/dasep-task-usage.json`（**配置**，手改即生效）。
- **不回溯**桥启用前的历史：会话日志是**多帧 zstd**（`zstdDecompressSync` 只解得出第一帧），逐帧遍历脆弱 ——
  **宁可少算启动前的量，也不做不可靠的补数**（落盘已保证"桥跑过之后的累计不丢"）。

**仍然保留的原则**：

- **默认并发保守**：宁可让用户显式调高，也不要默认全开（§4.2）。
- **降级路由（T12）另立**：机械性任务（分类、抽取、格式化）走小模型 —— 但理由**不是省钱**，
  而是"别让机械活占用高质量模型"（省延迟 / 保质量 / 省配额）。它**不依赖 T9**，只依赖已有的
  `useModelCatalog` / `dasep-models`。

### 4.6 长任务执行过程监督：可观测面（前端）

**任务中心面板**（新页面，或侧栏浮层）：

```
┌─ 任务中心 ─────────────────────────────────────────────┐
│ ⏱ 运行中 3 / 上限 4       今日 token 62% ▓▓▓▓▓▓░░░░    │
├────────────────────────────────────────────────────────┤
│ ● 会话：季度财报数据整理          04:12  3/10 步骤      │ ← 点进会话
│   └ job: python fetch_financials   01:30  ⟳ 输出 12KB   │ ← 展开看流
│ ● 会话：合同条款审查              12:45  ⚠ 停滞 3min    │ ← 告警着色
│ ● 会话：批量文档摘要              06:20  8/50 文件      │
│   └ job: subagent ×3 并行中        每 3 上限 10          │
├────────────────────────────────────────────────────────┤
│ ○ 排队 2：待跑 ▸ 可调整顺序 / 取消                       │
│ ✔ 已完成 8（今日）   ✖ 失败 1 ▸ 查看原因 / 重跑          │
└────────────────────────────────────────────────────────┘
```

#### ★ 数据来源（承接 §1.2.1 的关键纠正）

**这个面板的数据不能靠 `ctx.remote.job.list`**（它按会话围栏）。正确取数：

| 面板区域 | 数据源 | 说明 |
|---|---|---|
| **运行中会话 + 其 job** | **host 桥直读 `ctx.jobs.list()`（不传 caller）** + `ctx.sessions.list()` 分组 | 全量 job，按 `owner.id` 归到会话 |
| **无主 job** | 同上，`owner === undefined` 的那批 | 归「系统任务」桶 |
| **某 job 的输出流（展开）** | `ctx.remote.job.follow`，**必须带该 job 的 owner `sessionId`** | 非消耗式读，不影响模型（§1.2.2） |
| **停止某 job** | `ctx.remote.job.kill`，**用该 job 的 owner `sessionId`** | 返回只有 `requested`，**等终态帧**再更新 UI |
| **排队队列** | **DASEP 自研**（`host/task-center/` 的持久化队列） | DSH 没有排队概念（它是"拒绝启动"或"超额不启动"） |
| **今日用量条** | host 桥订阅 `session/event` 的 `assistant/message.usage` 按日累计（`usage.ts`，随 `dasep-task/list` 一拍返回） | §4.5；**只提示、不拦任务** |

**关键交互**：

- **不外跳**：点任务行 → 直接切到会话 + 定位到对应 ToolCard（用 `callId` 精确匹配，见 `business-approval.zh.md` §3.6）。
- **job 展开**：接 `job.follow` 流式显示输出环（复用现有流式渲染）。**注意 `lossy` 帧** —— 输出环被裁剪过时要显示"部分输出已丢弃"（§五 · 11）。
- **停滞告警**：三级着色（正常 / 黄=②告警期 / 红=③劝退期），"可能已卡住，是否停止？"，**不自动停**。
- **失败重跑**：走幂等键，安全重放（仅对"无业务副作用"或"幂等键完备"的任务开放；否则提示风险）。
- ★ **闸门的开关 / 上限在「设置 · 通用 · 任务并发阀门」**（2026-10-15 从任务中心面板挪过去）：
  UI 词面统称「任务并发阀门」—— 限的是**任务**数（一个会话同时只跑一个任务，故与"在跑会话数"等价）；
  面板里只留「排队」这一**运行时状态**（T11 排序 / 取消退队），不再放开关与上限控件 ——
  那是**配置**、不是任务视图。
- ★ **闸门配置的落盘位置（2026-10-15 调整，别再退回单文件）**：
  开关 / 上限写 `~/.dasep/dasep-desktop/config.yml` 的 `taskGate` 键（与「工作步骤展示 /
  模型调用链」同文件、**可手改、mtime 热重载**，改完不必重启 DSH）；
  **运行时状态**（在飞票 / 队列 / 统计）仍在 `<dasep home>/dasep-task-gate.json`。
  ★ **设置页的读写走通用 `dasep-config` 桥**（`client.getDesktopConfig` / `setDesktopConfig({ taskGate })`，
  `src/store/gateConfigStore.ts`）—— 与「默认工作空间」同一条路、同一套写法，改动**立刻**进 yml；
  纯规则（解析 / 合并 / clamp）抽在零依赖的 `src/store/gateConfigRules.ts`，其判定与 host
  `gate.ts#parseGateConfig` **逐条对照测试**（前后端不能各说各话）。
  面板的排队桶仍走 `dasep-task/gate/status`；`gate/config` 是同语义的 host 入口，落盘同一个键。
  ⚠️ 别把 `enabled` / `limit` 写回闸门 json：闸门配置**不读**那个文件
  （2026-10-15 踩过 —— 表现是「设置看着保存成功，config.yml 里什么都没有」）。
- ★ **开关打开时「落具体数字」**（2026-10-15 用户口径）：`limit: null`（按 CPU 自动）只是
  **从没配过**时的兜底，不是要长期保留的状态 —— 用户点开关 / 步进器之后，config.yml 里
  必须是看得见的数字（如 `limit: 8`，由 host `defaultLimit` 固化）。host 算不出的情况
  才退回 `null`（宁可留空也不编数字）。见 `gateConfigRules.ts#mergeGateValues`。
- **无侵入**：任务中心是**投影**，不是新状态机 —— 真源始终是 `ctx.jobs` + `Session`。
- ★ **与审批收件箱的关系（重要，别做两个面板）**：
  「等人工审批的单据」在语义上**就是一类"进行中任务"**（只是推进力来自人，不是 CPU）。
  ⇒ 建议**统一在一个「任务中心」里**：
  - 「运行中」= job 在有进展；
  - 「**等待中**」= 有 pending 审批单据（点击直接进审批流，`business-approval.zh.md` 的收件箱）；
  - 「排队」= 闸门外等待槽位。
  这样用户**一个地方**就能回答"我的活都到哪了"。**代价**：两个数据源（`ctx.jobs` + 单据表）要在投影层合并，但它们是**并列的桶**，不是同一个状态机 —— 别硬造统一 task 类型。

### 4.7 落地清单

> 优先级：**P0** = 不做就没法用；**P1** = 显著提升；**P2** = 锦上添花。

| # | 项 | 层 | 优先级 | 依赖 |
|---|---|---|---|---|
| T1 | 给所有 DASEP 自研工具补 `timeoutMs` 约定 | plugins | **P0** | 无 |
| **T2a** | ★ **`dasep-job-bridge` 直读 `ctx.jobs.list()`（不传 caller）** 拿全局台账 + `ctx.sessions.list()` 分组 | host 桥 | **P0** | 无 |
| **T2b** | `ctx.remote.job.follow/kill` 转 DASEP 流（**按 owner sessionId 围栏**） | host 桥 | **P0** | T2a |
| T3 | 任务中心面板（运行中会话 + job 台账，只读；**含「等待中」审批桶**） | 前端 | **P0** | T2a/T2b |
| T4 | 任务投影持久化 + 启动对账（`orphaned` 标记） | host 桥 | **P0** | T2a |
| T5 | 全局并发闸门 + 排队（★ 三重**设计**、实际**仅闸门一**生效，默认 CPU×1.5；见 §4.2） | host 桥 | **P1** | 无 |
| T6 | 三段式 stall 看门狗（容忍/告警/劝退，**不自动杀**）+ 超期建议 kill | host 桥 | **P1** | T2a |
| T7 | 幂等键约定（有副作用工具；★ 与审批 `idempotencyKey` 统一） | plugins | **P1** | 无 |
| T8 | 工具级自动重试（**按 §4.4(a) 错误矩阵**，仅瞬态/限流，2 次） | plugins | **P1** | T1、T7 |
| **T9-lite** | ★ **用量计量**（按日累计 + 面板用量条）；**已落地**。★ **不做**"按钱的日预算"与"超限收紧闸门"（BYOM 前提推翻，见 §4.5） | host 桥 | **P1** | T5 |
| T10 | 失败任务一键重跑（幂等） | 前端 | **P2** | T7 |
| T11 | 队列排序/取消交互 | 前端 | **P2** | T5 |
| T12 | 降级路由（机械任务走小模型）；★ **不依赖 T9**，理由改为省延迟 / 保质量（见 §4.5） | host 桥 | **P2** | 无（只需 `dasep-models`） |
| T13 | L3 业务任务单（跨小时/跨天 + 人工）；★ **轻量版已做**（等待中桶可导航），全字段未做 | plugins + host | **P2** | `business-approval.zh.md` §3.3 |
| **T14** | ★ **心跳协议**：`expectedCadenceMs` / `expectedStallToleranceMs` 声明约定（job/工具元数据） | plugins | **P1** | T6 |
| **T15** | **队列持久化**：排队任务落盘（重启后队列不丢） | host 桥 | **P2** | T4、T5 |
| **T16** | **任务中心 ↔ 审批收件箱 统一视图**（三个桶：运行中/等待中/排队） | 前端 | **P2** | T3、`business-approval.zh.md` B5a |

> ★ **落地状态（2026-10-15 复核）**
>
> - **已落地并验证**：T1 / T2a / T2b / T3 / T4 / T5 / T6 / T7 / T8 / T10 / T11 / T14 / T15 / T16。
> - **已落地（形态更正）**：**T9 → T9-lite**（`host/task-center/usage.ts`：订阅 `session/event` 的
>   `assistant/message.usage`，按本地日累计 + 幂等键 `<sessionId>#<seq>`，落盘 `dasep-token-usage.json`、
>   阈值配置 `dasep-task-usage.json`；面板头部用量条）。**"按钱的日预算"与"超限收紧闸门"刻意不做**（见 §4.5）。
> - **未做**：**T12**（降级路由）—— ★ **不再依赖 T9**，只依赖 `dasep-models`。
> - **部分**：**T13** 仅**轻量版**（等待中桶可导航定位 + `callId` 精确挂卡片）；`BusinessApprovalTask` 全字段扩展
>   （`taskKind` / `business` / `amount` / `risk` / `matchedRule` / …）与跨小时/跨天人工流转**未做**。
> - **降级实现**：T5 的「三重闸门」**只有闸门一真实生效**（见 §4.2 实现更正）；T8 重试**落工具自身 `execute`**
>   而非 `tools/execute`（见 §4.4 实现更正）。
> - **路径同步**：文档旧称 `dasep-task-runtime.ts` → 实际为 **`host/task-center/`**
>   （`dasep-job-bridge.ts` + `gate.ts` / `watchdog.ts` / `heartbeat.ts` / `projection.ts` / `usage.ts` / `http.ts` / `job-source.ts`）。

**建议实施顺序**：
`T1 + T2a + T2b + T3`（看得见）→ `T4 + T6`（管得住）→ `T5 + T7 + T8 + T14`（扛得住）→ `T9-lite + T15 + T16` → 其余。

> ★ **T2a 与 T2b 必须分开**（初稿把它们合成一个 T2，会做错）：**全局台账走宿主面**（`ctx.jobs.list()` 无 caller），
> **单 job 的流/停止走 Remote 面**（需 owner `sessionId` 围栏）。混在一起会得到"要么看不到全部，要么停不了别人的 job"。

---

## 五、风险与坑

> 状态标注按 **2026-10-15** 代码实现逐条复核：✅ 已闭环 / 已遵守 · ⚠️ 部分或待评估 · ❌ 未落地。

1. **同一会话并行 turn 是禁区**。DSH 单写游标 + append-only 日志，硬并行会撕裂日志。
   任何"让一个对话同时跑两件事"的需求，一律转成**两个会话**或**一个会话里两个子 agent**。
   ↳ **状态**：✅ 已遵守（架构约束）—— 闸门按会话串行，DASEP 未开同会话并行口子。
2. **`jobs-local` 是内存表**。进程重启 = 后台任务蒸发。**不做 T4 就会在重启后出现"界面显示在跑、实际早死了"**，
   与 `session/list` 的僵尸坑（见项目 MEMORY）是同款问题。
   ↳ **状态**：✅ 已闭环（T4）—— `projection.ts` 启动对账标**孤儿**；**不自动重跑**。
3. **工具不声明 `timeoutMs` = 永久挂起**。这是最容易漏、后果最严重的一条。**T1 必须是第一件事**。
   ↳ **状态**：⚠️ 机制就位、**覆盖未验证** —— T1 已落 `tool-timeout.ts` + 桥接线（未声明兜底 300s）；但 8 个连接器包仍是空壳 ⇒ **暂无真实工具会声明 `timeoutMs`**。
4. **`maxConcurrentJobsPerOwner` 是逐会话的**，不是全局。误以为它管全局 ⇒ 开 10 个会话就是 100 个 job。
   ↳ **状态**：✅ 已规避 —— 全局台账走 `ctx.jobs.list()`（不传 caller），不依赖逐会话的 `maxConcurrentJobsPerOwner`。
5. **崩溃恢复不续跑**。别把它当 Temporal。要续跑只能靠 L3 任务单 + 重入，**不要试图 replay 会话续跑**。
   ↳ **状态**：❌ **未落地** —— 唯一正确路径是 L3 任务单 + 重入，而 **T13 完整版（`BusinessApprovalTask`）未做** ⇒ 现无续跑路径。**刻意不做** replay 会话续跑。
6. **看门狗自动杀会误杀**。长任务合法静默（等外部 API / 等人工审批）与真卡死在外部不可区分 ⇒ **只告警**。
   ↳ **状态**：✅ 已闭环（T6）—— `watchdog.ts` **只告警、不自动杀**；组合判据优先信 S2 进展。
7. **并发不是越大越好**（§2.4 实测）：8 线程比 4 线程更慢、失败率翻倍。默认值要保守。
   ↳ **状态**：✅ 已定案 —— 闸门默认 `clamp(round(CPU×1.5), 2, 8)`（保守，非固定 4）。
8. **成本线性放大**。10 个并行 ≈ 10 倍消耗。★ DASEP **刻意不做"预算刹车"**（BYOM：配额是用户自己掏的、
   单价不可知）—— 只把用量摆到台面上（T9-lite）。**别把"没有自动刹车"误读成"没做"**：做的是可见性，不是管控。
   ↳ **状态**：✅ 已落地（T9-lite）—— `host/task-center/usage.ts` 按日累计 + 面板用量条；**只做可见性、不做闸门刹车**。
9. **共享上下文并发写会互相覆盖**。若多个子 agent 共享同一上下文窗口，需要独立 buffer 或读写锁。
   ↳ **状态**：⚠️ **待评估** —— DASEP 子 agent 各自独立上下文，暂无"共享同一窗口"场景 ⇒ 无实现物；真有场景再定（独立 buffer / 读写锁）。
10. **子 agent 的审批被钉死 `never`**（见 `business-approval.zh.md`）⇒ 后台子 agent 涉及业务审核时，
    必须在**父级 spawn 处**审，或走单据。**别指望 ask 冒泡**。
   ↳ **状态**：✅ 已规避（认知约束）—— 已在 `business-approval.zh.md` §1.5 限制 D 明文化；DASEP 审批接缝走**父级** `tools/pre-execute`，不指望 ask 冒泡。
11. **`job.follow` 是 Remote 流**，接的时候注意与现有 WS 流复用的背压处理（DSH 侧有 `retainBytes` 裁剪，
    超窗口是 `lossy` 而非报错 ⇒ 前端要能显示"部分输出已丢弃"）。
   ↳ **状态**：✅ 已闭环 —— 面板 job 输出有「⚠ 部分输出已丢弃」提示（`lossy` 帧可见）。
12. **多开 DSH 进程读写同一 home**（用户手工多开、或未来做多进程）⇒ 同一会话会被 `session.lock` 挡成
    `session/writer-held`。要提前在界面上给出可读提示，而不是抛底层错误码。
   ↳ **状态**：✅ **已闭环（2026-10-15 本轮）** —— 新建 `src/services/rpcMessages.ts#describeRpcError`，`session/writer-held` → 可读中文；接入发消息 / 建会话 / 切模型 / 删除 4 处。
13. ★ **`ctx.remote.job.list` 是会话围栏的**（初稿最大的坑）。用它做"全局任务中心"会**看不到别的会话的 job**，
    且要逐个会话传 `sessionId`。**全局台账必须走宿主面 `ctx.jobs.list()`（不传 caller）**。见 §1.2.1。
   ↳ **状态**：✅ 已遵守 —— 全局台账 = 宿主面 `ctx.jobs.list()`（不传 caller），未用会话围栏的 `ctx.remote.job.list`。
14. ★ **`follow` / `kill` 也要正确的 `sessionId`**：必须是**该 job 的 owner**。拿"当前正在看的会话"去停别人的 job
    会抛 `job/not-found`。且 `kill` 只返回 `requested`（**不是**"已停止"）—— 别乐观更新 UI。
   ↳ **状态**：✅ 已遵守 —— `follow` / `kill` 以 **owner 作 caller**；`kill` 只回 `requested`，UI 等终态帧、**不乐观更新**。
15. **误用 `timeoutMs` 当心跳**：长任务需要"允许一直跑"的 `timeoutMs`（否则被硬砍）+ 独立的 `expectedCadenceMs`
    （用来算该不该告警）。**一个阈值管两件事 = 要么误杀长任务，要么漏掉真卡死**。见 §4.3(b)。
   ↳ **状态**：✅ 已闭环（T14）—— `timeoutMs`（保底、允许长跑）与 `expectedCadenceMs`（软预期、算告警）分工明确 + 三段式。
16. **幂等键含 `turn/step` ⇒ 审批重放会重复副作用**。跨回合/跨进程的重放（`business-approval.zh.md` §3.13）
    必须用**业务单号**做幂等键；没有业务单号时要在文档里明说"跨回合重放不安全"。见 §4.4(b) 层 1。
   ↳ **状态**：✅ 已闭环（T7）—— `deriveIdempotencyKey`：**业务单号优先**；无业务单号时标 `crossTurnSafe=false`（明示跨回合重放不安全）。
17. **告警疲劳**："狼来了"效应 —— 阈值太粗 ⇒ 误报多 ⇒ 用户学会忽略告警 ⇒ 真卡死也没人看。
    ⇒ 必须上**心跳声明**（T14）+ **三段式**（容忍/告警/劝退）来压误报。见 §4.3。
   ↳ **状态**：✅ 已闭环（T14）—— 心跳声明 + 三段式（容忍 / 告警 / 劝退）压误报。
18. **把"等待人工审批"和"在跑"混成一种状态**：语义完全不同（一个在等 CPU，一个在等人）。
    混了会导致"等审批的单据被当成卡死"而误报。⇒ 任务中心用**三个桶**区分（运行中/等待中/排队）。见 §4.6。
   ↳ **状态**：✅ 已闭环（T16）—— 任务中心三桶（运行中 / 等待中 / 排队），数据源 `ctx.jobs` + 审批 + 闸门队列。

---

## 六、待决问题

> 状态标注按 **2026-10-15** 代码实现逐条复核：✅ 已定案（实现已选定） · ⚠️ 仍悬 / 部分。

1. **全局闸门的默认并发数**取 `CPU × 1.5` 还是固定 3？后者更稳但浪费；前者要实测。建议先固定 **4**，用埋点调。
   ↳ **状态**：✅ 已定案 —— 取 `clamp(round(CPU×1.5), 2, 8)`（**非**文档建议的固定 4）。落点 `host/task-center/gate.ts`。
2. **任务中心是独立页面还是侧栏浮层**？考虑"多对话并发"是常态还是偶发 —— 偶发则浮层足够。
   ↳ **状态**：✅ 已定案 —— **侧栏浮层**（`AiSidebarTasks` → `TaskCenterPanel`），非独立页。
3. ~~**预算闸门超限时**：降级到 1 还是硬停？~~ ★ **已定案（2026-10-15）**：**两个都不做** —— BYOM 下没有
   "因用量收紧并发"的理由 ⇒ 超阈值**只提示**（T9-lite）。见 §4.5。
   ↳ **状态**：✅ 已定案（原文已划改）—— **两个都不做**，超阈值只提示（T9-lite）。见 §4.5。
4. **是否需要"任务优先级"**？比如用户手动发的对话优先于批量后台任务。
   ↳ **状态**：⚠️ **仍悬** —— 未定义优先级模型；当前所有 job 等权，闸门只看在飞数。
5. **T4 的对账记录放哪**？`dasep_*` 元数据表还是独立 sqlite 域？影响跨 origin 可见性。
   ↳ **状态**：✅ 已定案 —— 不用 sqlite，**落 JSON**：`<dasep home>/dasep-task-projection.json`（与 `session-tombstones.json` 同目录，跨 origin）。见 T4 / `projection.ts`。
6. **子 agent 的并发是否也纳入全局闸门**？Claude Code 是分开算的（subagent cap 独立）。
   ↳ **状态**：✅ 已定案 —— **不纳入**（无 vendor 接缝，spawn 在 vendor `agent-loop` 内），仅作配置项 + 状态回显。见 §4.2 实现更正。
7. **是否上多进程横向扩展**？当前单机单实例**不需要**。若未来做"多窗口共用一个 DSH"或"云端托管"，
   `session.lock` + `session/writer-held` 已经是现成接缝，但**要重做 `jobs-local` 为跨进程后端**。
   ↳ **状态**：⚠️ **仍悬** —— 当前单机单实例不需要。⑫ 的 `session/writer-held` 可读提示**本轮已做**，但 `jobs-local` 改跨进程后端未做。
8. ★ **全局台账要不要"落盘快照"？** host 桥直读 `ctx.jobs.list()` 是内存真源；投影落盘只为"重启对账"。
   若用户频繁重启，是否需要"重启后仍显示上次的任务列表（标 orphaned）"还是"重启后清理干净"？
   ↳ **状态**：✅ 已定案 —— 选「**重启后仍显示上次列表并标 `orphaned`**」（保留 7 天 / 上限 200）；落盘投影 + 启动对账，**不自动重跑**。落点 `projection.ts`。
9. **心跳协议（T14）声明在哪**：job spec 扩展（插件 declaration-merge）还是工具元数据？前者统一但要改声明点，
   后者就近但要每个工具写。建议**先做工具元数据**（改动小），二期提到 job spec。
   ↳ **状态**：✅ 已定案 —— 走**工具元数据**（`byKind` / `byId` 匹配，`byId` 优先），落 `<dasep home>/dasep-task-heartbeats.json`；job spec 扩展留二期。
10. **排队要不要持久化**（T15）？不持久化 ⇒ 重启丢队列（用户以为还在排）。若做，队列与"会话未启动"的关系要想清楚
    （排队中的会话是否已在 `ctx.sessions.list()` 里）。
   ↳ **状态**：✅ 已定案（T15）—— 队列与配置落盘 `<dasep home>/dasep-task-gate.json`，DSH 重启后**队列不丢**。落点 `gate.ts`。
11. **任务中心与审批收件箱合并的粒度**（T16）：合并成一张表（三个桶）还是两个 Tab？合并更"一个地方看全"，
    但把"等人"与"等机器"两类心智混在一屏可能反而乱。
   ↳ **状态**：✅ 已定案（T16）—— **三桶并列一屏**（运行中 / 等待中 / 排队），非两个 Tab。
12. **看门狗阈值是否按任务类型分档**？§4.3(b) 的心跳声明是"每个任务自报"，但是否还要一层"按 kind 的默认档"
    （如 `bash` 3min / `subagent` 10min / `connector` 30min）作为没声明时的兜底？
   ↳ **状态**：⚠️ **部分** —— `byKind` 覆盖**机制已有**，但**无内置 per-kind 默认档**；缺声明时走全局默认（输出停滞 2min / 进展容忍 3min / deadline 30min）。内置档待定。

---

## 附录 A：vendor 源码坐标

| 主题 | 路径 |
|---|---|
| 后台任务语义 | `packages/jobs/jobs/src/{index,types,view,invariant}.ts`、`docs/subsystems/jobs.zh.md` |
| jobs 本地实现（默认值） | `packages/jobs/jobs-local/src/index.ts`（`DEFAULT_MAX_CONCURRENT_JOBS_PER_OWNER=10` @L33、`DEFAULT_RETAIN_BYTES=256*1024` @L36、`DEFAULT_SETTLED_RETAIN_BYTES=16*1024` @L39、`DEFAULT_PUMP_POLL_MS=150` @L42） |
| ★ **`list(caller?)` 的围栏语义** | `packages/jobs/jobs-local/src/index.ts:306-310`（`filter(job => job.owner === undefined \|\| job.owner.id === caller)` ⇒ **不传 caller = 全量**） |
| ★ **Remote 面 `job.list` 是会话围栏的** | `packages/api/job-controller/src/rows.ts:36-48`（`list(request.sessionId)`）；`src/types.ts:14-27`（*"its own plus every unowned job"*） |
| ★ **`job.follow` 非消耗式 + 需 owner sessionId** | `packages/api/job-controller/src/{index.ts:90-96,observe.ts}`、`src/types.ts:48-90`（`sessionId?` 围栏、`lossy` 帧） |
| ★ **`job.kill` 围栏 + 返回 `requested\|already-finished`** | `packages/api/job-controller/src/index.ts:109-127`、`types.ts:29-46`（`job/not-found`） |
| 模型面 job 工具 | `packages/jobs/tool-jobs/src/{index,render}.ts` |
| 全局会话枚举（台账分组用） | `packages/api/session-controller/src/control.ts:56`（`ctx.sessions.list()`）、`packages/core/session` |
| 定时任务 | `packages/schedule/schedule/src/types.ts`、`docs/subsystems/schedule.zh.md` |
| 工具并发调度 | `packages/core/agent-loop/src/tool-calls.ts:122-230`（`runGroup` / `fillPool`；**非并行工具中途成屏障**：`fillPool` L199-206） |
| 工具并发上限 | `packages/core/agent-loop/src/constants.ts:5`（`DEFAULT_MAX_PARALLEL_TOOL_CALLS=10`）、`src/index.ts:297,334-335` |
| 并发安全判据 | `packages/core/tools/src/index.ts:1303-1312`（`executionMode`） |
| token 计量（**请求压力 / 表层定价，非账单**） | `packages/llm/token-meter/src/{index,types,turn-usage,route-pricing}.ts`（★ `TurnTokenUsage` 是**供应商上报的精确值**；`LlmImageRequestPricing` 只出 token 数，**全仓无货币定价**） |
| 工具超时守卫 | `packages/guard/timeout-policy/src/index.ts` |
| 重复调用提醒 | `packages/guard/repeat-tool-reminder/src/index.ts` |
| LLM 空闲超时 | `packages/llm/llm-deepseek/src/defaults.ts:4`（`DEFAULT_STREAM_IDLE_TIMEOUT_MS=300_000`）、`src/adapter.ts:54-63` |
| 重试策略 | `packages/llm/llm/src/retry-policy.ts:14-17`（`5` / `500` / `10_000` / `0.1`）、`packages/llm/llm-retry/src/index.ts` |
| 语义检查点 | `packages/session/session-checkpoint-policy/src/index.ts` |
| 崩溃恢复 | `docs/subsystems/persistence.zh.md`、`docs/subsystems/session.zh.md:717` |
| 跨进程写租约 | `packages/session/session-persistence-jsonl/src/lease.ts` |
| 写冲突错误码 | `packages/api/session-controller/src/agent.ts:218`、`src/commands.ts:546`（`session/writer-held`） |
| 子 agent providers | `packages/subagent/subagent-{in-process,spawn-in-process,fork-in-process,acp,claude-code,codex,dsh-sdk}/` |
| 子 agent 语义 | `docs/subsystems/subagent.zh.md`（进程内后端 §"权限、深度与种子"） |
| Agent Teams | `packages/experimental/agent-team/`、`docs/subsystems/agent-team.zh.md` |
| 会话事件溯源 | `docs/subsystems/session.zh.md` |
| 不变式 | `packages/runtime-diagnostics/invariants/` |

## 附录 B：DASEP 现有实现坐标

| 主题 | 路径 |
|---|---|
| 会话列表 / 状态 | `dasep-desktop/src/store/sessionListStore.ts` |
| 会话页 / 并发补拉 | `dasep-desktop/src/pages/Chat.tsx`、`src/components/chat/useChatSession.ts` |
| 停止会话活动 | `dasep-desktop/src/services/client.ts:585`（`archiveSession(id, { stopActivity: true })` → RPC `workspace/archiveSession`） |
| 流重连 | `dasep-desktop/src/services/stream.ts`（`reconnectNow`） |
| 前端看门狗 | `useChatSession.ts`（`TURN_IDLE_TIMEOUT_MS` / `MODEL_RESPONSE_TIMEOUT_MS`） |
| host 桥样板 | `dasep-desktop/host/dasep-session-delete.ts`（路由 + 墓碑，可作 T2/T4 模板） |
| 会话删除墓碑 | `host/dasep-session-delete.ts` + `<dasep home>/session-tombstones.json` |
| 插件目录 | `dasep-plugins/{ai-capability,asset-authorization,connectors,control-security,execution-collaboration,foundation,observability,persistence}/` |
| 审批链路 | 见 `docs/dasep/business-approval.zh.md` |

> ★ **已核对（2026-10-15）**：上表路径均存在；「停止会话活动」的现行语义是 `archiveSession(id, { stopActivity: true })`
> （`src/services/client.ts:585`，底层 RPC `workspace/archiveSession`）—— 原写的独立 `stopActivity` 方法已不存。
> 插件 8 大目录（`ai-capability` / `asset-authorization` / `connectors` / `control-security` / `execution-collaboration` /
> `foundation` / `observability` / `persistence`）均存在。

## 附录 C：外部来源

- Claude Code 多 agent 与 worktree 隔离：<https://theaiarchitects.com/blog/claude-code-multi-agent>、
  <https://dreaming.press/posts/how-to-run-claude-code-headless-subagent-orchestrator.html>、
  <https://clauderemotecontrol.com/claude-code-background-sessions>、
  <https://clockedcode.com/blog/claude-code-multiple-agents>、<https://clauding.de/en/guides/claude-multiple-chats-at-once>
- Temporal / durable execution / 幂等 / saga：<https://temporal.io/resources/case-studies/strada>、
  <https://dzone.com/articles/temporal-checkpoint-ai-jobs>、<http://turion.ai/blog/agent-durability-gap-infrastructure/>、
  <https://www.ainomam.com/zh/post/temporal-workflow-2026>
- 并发谱系（Pi / Keen Code / OpenHands）：<https://vishalgandhi.in/what-coding-agents-teach-us-about-concurrency-webhooks-architecture/>
- 多 agent 并发实测与隔离权衡：<https://blog.csdn.net/weixin_29053073/article/details/164610599>、
  <https://devpress.csdn.net/v1/article/detail/163175594>、<https://blog.csdn.net/weixin_32175665/article/details/163485928>
