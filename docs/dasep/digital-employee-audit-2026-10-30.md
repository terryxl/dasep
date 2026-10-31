# 数字员工模块能力审计（2026-10-30）

审计对象：`dasep-modules/dasep-employee`（backend 21 个 TS 文件 / frontend 60+ 文件，约 2.27 万行）
审计维度：健壮性 · 性能 · Agent 调度 · token 消耗 · 容错 · 闭环

---

## 0. 能力全景（先对齐「现在有什么」）

| 层 | 能力 |
|---|---|
| 主体 | 员工 CRUD（`kind=lead/worker`、启用停用、能力白名单、skill 引用硬拒）、市场模板采纳、内置 Lead 自装配 |
| 组织 | 团队 CRUD、成员、Lead 指派、工作空间（默认空间 + 会话隔离）、配额校验 |
| 会话 | 每员工一条单聊主线 + **每任务一条独立会话**（S37）、沙箱档取窄、模型装配、叫停/恢复/重开、工作空间漂移检测 |
| 通信 | mailbox 持久队列（员工↔员工）、团队聊天室、会议室多轮、IM 桥接（QQ）+ outbox 回发 |
| 调度 | 群聊 @ 定向派发、无 @ 投 Lead 意图判定、Lead `task_assign`、串行 DAG（blockedBy + 完成钩子解锁） |
| 工具 | 9 个协作工具（task_report/complete/list_mine、teammate_message、team_chat_say/read、team_form、task_assign、team_task_status、task_cancel、team_pending_approvals、approval_decide） |
| 治理 | SLA 看门狗（stale 催办 / overdue 回收）、容错闭环（owner 失效回收 / 瞬态重试 / 死信）、授权聚合（Lead 代批 + 真人）、审计双记、token 用量账本 |

架构底子是对的：**契约在 `domain/`、实现在 `db/`、身份反查不信任入参、CAS 乐观锁、写前落盘**。下面只列真会咬人的问题。

---

## P0 — 会真实咬人，建议优先修

### P0-1 群聊消息前端零轮询：后端所有「同步到聊天室」的投入在 UI 上归零

**证据**
- `frontend/workspaces/employees/team-chat/useTeamChat.ts:102-116` — `load()` 只在首屏和「切团队」时跑一次（`:169-175` 的重置 effect 只认 `teamId`）。
- `frontend/workspaces/employees/team-chat/TeamChat.tsx` — 全文无消息轮询，只有 `chat.refreshRunning()`（5s，只拉「谁在执行」）。
- 后端写入聊天室的路径有 6 条：员工 `team_chat_say`（collab-tools.ts:520）、完成播报（:289）、SLA 催办（index.ts:689/714）、容错闭环播报（:754/784/807）、Lead 意图回发（:531/555）、无 Lead 回执（rpc.ts:1013）。

**影响**：真人在群里发完消息后，**看不到任何 AI 的回应**——除非手动切走再切回来。Lead 判定结果、任务完成播报、SLA 催办、死信告警，用户侧全部「石沉大海」。这不是体验问题，是**闭环断在最后一公里**：后端把状态机跑完了，用户以为系统坏了。

**建议**：`useTeamChat` 加 3-5s 增量轮询（`list(teamId, {after: lastId})`），后端补 `after` 游标（现有 `before` 游标是取更早，加一个正向游标即可）；长线改 SSE/WS 推。

### P0-2 三个后台定时器无防重入 → mailbox 并发重投 → 重复投喂 AI

**证据**
- `backend/src/index.ts:407`（outbox 2s）、`:431`（Lead 意图 2s）、`:624`（巡检 60s）三个 `setInterval` 回调全是 `void (async () => {...})()`，**没有任何 in-flight 锁**。
- `index.ts:424` apply 时起了一次 `mailboxService.recoverPending()`；`index.ts:828` 巡检每 60s 又跑一次。两条链可并发。
- `employee-mailbox-service.ts:108-117` `deliver()`：先 `sendChat`（投喂 AI）→ 再 `markDelivered`。
- `db/mailbox-store.ts:83-90` `markDelivered` 用 `WHERE state='queued' RETURNING` 幂等——**但幂等发生在投喂之后**，挡不住「A 已投喂未标记、B 又投喂一次」。

**影响**：并发窗口内同一条派工消息被投喂 2 次 → 员工会话收到两条相同任务 → **重复执行 + token 翻倍**，且任务板只会看到一堆重复产物。投递慢（DSH 拥塞）时命中概率显著上升。

**建议**：
1. `recoverPending` 加模块级 `inflight` 布尔锁（最简单，1 行）；
2. 更彻底：`deliver` 改两段式——先 `UPDATE state='delivering' WHERE id=? AND state='queued' RETURNING`（原子占位），投喂成功置 delivered、失败回滚 queued。这样并发第二个人根本拿不到占位。

### P0-3 群聊 `@` 派发无去重：一条真人消息 = 一个新任务 + 一次会话唤醒

**证据**：`backend/src/employee-rpc.ts:967-982` — 每个被 @ 的员工无条件 `taskBoardStore.create({teamId, title: content, ownerId})` + `claim` + `dispatchTask`，**没有 sourceKey**（对比 Lead 意图路径 `index.ts:496` 有 `lead-intent:${intent.id}:${index}` 幂等键，是做对了的）。

**影响**：真人追问「@张三 进度怎么样了」「@张三 改一下」每问一次 → 任务板多一条同名任务 + 唤醒一次会话。三句追问 = 3 个任务 + 3 轮模型推理。任务板迅速被刷屏，token 无谓消耗。

**建议**：@ 派发复用 sourceKey（可用 `chat-@:${messageId}:${employeeId}`）；或按「该员工当前是否有 in_progress 任务」判定为**追加**（走 `promptQueue`）而非新建任务。

### P0-4 员工会话永续不压缩 → 上下文只增不减

**证据**
- `employee-session-service.ts:606-645` `openChatImpl`：只要 `getActive` 命中就**永远复用**同一条 DSH 会话，永不重建。
- 全模块 + host + common grep 无 `compact` / `prune` / 摘要重建逻辑（`quoteCodec.ts` 提到的 compaction 是 DSH 自己的裁剪，模块侧没有主动触发）。

**影响**：单聊主线与每条任务会话都是只增不减的上下文。长跑后 token **线性增长**，逼近窗口上限时 DSH 侧行为不可控（截断/报错/失忆）。这是 token 成本的第一大来源，也是唯一会随时间自然恶化的项。

**建议**：
1. 任务 completed / cancelled 时 `closeTaskChat`（会话已建好的 `closeTaskChat` 现成，只是没人调）；
2. 主线会话按 token 阈值（`task-usage.ts` 已有账本可读）做「摘要 + 重开」——`buildRestartBootstrap`（:195-217）已有现成补课机制可直接复用；
3. 至少加一条：`interrupt`/`restartSession` 之外的自动兜底（如单会话累计 >N token 触发重建）。

---

## P1 — 影响性能与正确性，值得排进迭代

### P1-1 三处高频查询全表扫（索引最左前缀不匹配）

| 查询 | 位置 | 现有索引 | 问题 |
|---|---|---|---|
| `dasep_task WHERE status='in_progress' AND owner_id IS NOT NULL AND dead_letter=0` | `db/task-board-store.ts:338-344`（listInProgressForSla）、`:357-364`（listForFaultLoop） | `idx_dasep_task_team (team_id, status)`、`idx_dasep_task_owner (owner_id)` | 以 `status` 打头，**两个索引都用不上** → 全表扫，每 60s 两次 |
| `dasep_mailbox WHERE state='queued'` | `db/mailbox-store.ts:92-97` | `idx_dasep_mailbox_queue (mailbox, state, created_at)` | 以 `state` 打头 → 全表扫，且**无 LIMIT**，每 60s 一次 |
| `dasep_employee_session WHERE employee_id=? AND chat_kind=? AND session_key=?` | `db/employee-store.ts`（getActive） | `idx_dasep_emp_session_by_session (session_id)`（schema:171） | 按员工维度查**无索引** → 全表扫。这是每次投喂、每次工具调用 `identityOf` 的热路径 |

**建议**（一行 DDL 一条）：
```sql
CREATE INDEX IF NOT EXISTS idx_dasep_task_status    ON dasep_task (status, updated_at);
CREATE INDEX IF NOT EXISTS idx_dasep_mailbox_state  ON dasep_mailbox (state, created_at);
CREATE INDEX IF NOT EXISTS idx_dasep_emp_session_key ON dasep_employee_session (employee_id, chat_kind, session_key, status);
```
另：`pendingAfterRestart` 加 `LIMIT`（如 200），避免队列积压时一次捞出全表。

### P1-2 前端轮询按团队数扇出

**证据**
- `TaskBoard.tsx:126-130`：`teamIds.map(id => rpc.approvalPending({teamId:id}))`，每 5s × N 团队。
- `TaskBoardPanel.tsx:78`：`list.map(t => rpc.taskList(t.id))`，每次加载 × N 团队。
- `TaskDetailPage.tsx:123-131`：独立 5s 轮询 `approvalPending`，与 TaskBoard 可同时挂载 → 同一接口双倍请求。

**建议**：后端加批量接口 `approvalPending({ teamIds: [] })` / `taskList({ teamIds: [] })`，前端一次调用。10 个团队直接从 10 次/5s 降到 1 次。

### P1-3 `assignReviewEnabled` 是未接线的配置位（能力幻觉）

**证据**：`domain/employee-settings.ts:31-33` 自述——「审核流程（任务板审核区 + pending_review 状态）落地前本开关只落库不生效」。设置页可改、config.yml 存了、`reviewTimeoutAction`/`reviewTimeoutMinutes` 一应俱全，**全仓零消费者**。

**影响**：用户以为开了「派单前人工审核」，实际直接派发。这是最尴尬的一类缺陷——**配置骗人**。

**建议**：二选一——① 实现（任务板加 pending_review 区块 + 超时动作三分支）；② 设置页隐藏该开关，避免误导。

### P1-4 员工停用/删除后清理链路不完整

**证据**：S35-a（`index.ts:738-771`）只回收 `in_progress` 任务，此外：
1. 该员工的 DSH 会话**没关**（`closeChat`/`interrupt` 无人调）→ 还在跑就继续烧 token；
2. `running-turns` 登记留到 TTL 过期（10min，`employee-running-turns.ts:36`）→ 前端仍显示「执行中」，允许真人「执行中追加」投喂到一个已停用员工的会话；
3. 团队删除（`teamRemove` FK CASCADE）清成员/聊天/任务，但**会话映射与运行登记不在级联范围** → 悬空。

**建议**：`employee/setStatus(disabled)` 与 `employeeRemove` 时级联：`closeChat` + `interrupt` + `runningTurns.clear` + 回收任务。

### P1-5 Lead 意图取单不原子 → attempts 被并发吃掉

**证据**：`db/lead-intent-store.ts:113-122` `takePending` 是 `SELECT ... LIMIT 1` + 独立 `get()`，**没有原子占位**（对比 `markDelivered` 用了 `RETURNING`，是做对了的）。配合 2s 无防重入定时器（P0-2 同一根因）→ 慢处理时两轮取到同一条。

**影响**：目前靠 `sourceKey` 兜住不重复建任务，但 `incAttempt` 会被重复 +1 → `intentMaxAttempts=3` 被并发吃掉 → **正常意图被误判毒丸**转 failed，任务就此消失。

**建议**：`takePending` 改 `UPDATE ... SET status='processing' ... RETURNING`；或先给定时器加 in-flight 锁（与 P0-2 同一处修复）。

---

## P2 — 打磨项

| # | 问题 | 证据 | 建议 |
|---|---|---|---|
| 2-1 | `@` 解析 roster 未过滤停用员工 → 建任务后投喂必失败，任务挂 in_progress 直到 60s 后 S35 回收 | `employee-rpc.ts:946-951`（只判 `emp !== undefined`） | 加 `emp.status === 'active'` 过滤，并在聊天室回执「该员工已停用」 |
| 2-2 | mailbox 无投递次数上限，毒丸消息永久占着重投循环（每 60s） | `db/mailbox-store.ts:92`、服务侧 `recoverPending` 无 attempts | 对齐 lead_intent 的 attempts 机制，超限转死信 + 告警 |
| 2-3 | 群聊投喂截断 400 字硬编码 | `employee-rpc.ts:943` | 提到 `employeeModule` 设置（其它阈值都已在 `domain/employee-settings.ts`，唯独这个没有） |
| 2-4 | token 账本不回溯、换机器即丢 → 审计页老任务显示「—」 | `task-usage.ts:16-18`（自述边界） | 可接受，但 UI 应在列头明示「启用前的任务无数据」，避免被当成 bug |
| 2-5 | 任务板列表无轮询，AI 改了状态真人不刷新看不到 | `TaskBoardPanel.tsx:78` 仅 `onChanged` 手动触发 | 加 10-15s 轮询或配合 P0-1 的 SSE 一起推 |

---

## 1. 分维度结论

**健壮性 —— 好。** fail-open 哲学贯穿（工作空间解析、沙箱档、审计、摘要、单工具注册失败都不阻断主流程）；`asSandboxMode` 把脏值 `'none'` 正确映射到最窄档而非回落写权限（session-service.ts:41-44，是个修过的坑）；身份反查走 `exec.agent` 不信任入参（collab-tools.ts:134-142）。**缺口在定时器并发（P0-2）与资源清理（P1-4）。**

**性能 —— 中。** 数据层写得很克制：`employeeStore.list` / `teamStore.list` 都用批量 `IN (...)` 加载附件，**没有 N+1**（这块比多数模块强）。问题是三处索引不匹配（P1-1）+ 前端按团队扇出（P1-2）。WAL + `busy_timeout=5000`（`dasep-storage/src/db/sqlite-app-db.ts:31-35`）已开，并发写有兜底。

**Agent 调度 —— 中偏弱。** 串行 DAG（blockedBy + 完成钩子 `announceAndUnblock`）设计正确；叫停做到「三闸门」（投喂闸门 `assertNotInterrupted` + 执行侧 `session/cancel` + 工具侧 `interruptedBlock`）是亮点。**缺口**：@ 派发不去重（P0-3）、停用员工不清理（P1-4）、意图取单不原子（P1-5）、`assignReviewEnabled` 未接线（P1-3）。

**token 消耗 —— 最大的隐性成本。** 三个放大器：① 会话永续不压缩（P0-4，随时间自然恶化）；② 重复投喂（P0-2）；③ @ 派发不去重（P0-3）。此外每次派活都附 8 条 × 200 字的群摘要（`mailbox-service.ts:89-105`，上限 1600 字）随每封派工信进提示词——合理但可按任务复杂度降为 4 条。

**容错 —— 好。** SLA 三段式（ok/stale/overdue）+ 死信分类（`classifyTaskFault` 分瞬态/业务/未知）+ 毒丸上限 + Lead 不回复兜底（U3），层次完整。**唯一缺口**：mailbox 侧没有对应的 attempts 上限（P2-2），是容错体系里唯一一个「无限重试」的口子。

**闭环 —— 断在最后一公里。** 后端状态机、审计、播报都齐了，但**前端群聊不轮询（P0-1）+ 任务板不轮询（P2-5）** → 用户侧看不到结果。这是投入产出比最高的一处修复：后端一行没改，纯前端加轮询就能让整条链路「活过来」。

---

## 2. 建议修复顺序

1. **P0-1 群聊轮询**（半天，纯前端，收益最大——让已有能力可见）
2. **P0-2 定时器防重入 + deliver 原子占位**（半天，止住重复执行与 token 翻倍）
3. **P1-1 三条索引**（1 小时，DDL 一行一条）
4. **P0-3 @ 派发去重**（半天）
5. **P0-4 会话压缩/回收**（1-2 天，长期成本项，可复用 `buildRestartBootstrap`）
6. P1-2 批量接口 / P1-3 审核开关接线 / P1-4 停用清理 / P1-5 取单原子化（各半天到一天）
7. P2 打磨项

---

## 3. 值得保留的好设计（别在重构时弄丢）

- 叫停三闸门：投喂侧 `assertNotInterrupted`(session-service.ts:591) + 执行侧 `session/cancel`(:512) + 工具侧 `interruptedBlock`(collab-tools.ts:155)，且只拦写类工具、读类放行——是真想明白了的。
- mailbox「先落盘再投递」（mailbox-service.ts:142-148）：返回前已持久，崩溃不丢。
- Lead 意图的 `sourceKey` 幂等（index.ts:496）：消费者重试不重复建任务。
- 无 UI 会话 30 分钟授权窗口（index.ts:306-312）：否则任务板轮询根本来不及。
- `dispatchTask` 附带群摘要（mailbox-service.ts:89）：被 @ 的员工拿到的第一条消息就有前文。
- 写类工具白名单 `WRITE_TOOL_SET`（collab-tools.ts:168）配注释「新增工具必须登记」——防回归的意识很好。

---

## 4. 修复进度（2026-10-31 追加，原文问题叙述不变）

> 状态 legend：✅ 已落地（编译产物已验证）/ 🟡 部分落地 / 🔒 已锁定决策待下一轮 / ⬜ 待排期

| 项 | 状态 | 落地说明 |
|---|---|---|
| P0-1 群聊前端轮询 | ✅ | 前端 `useTeamChat.ts` 已有 3s 增量轮询 + `after` 游标；后端 `chat-store` 支持 `after`。闭环最后一公里已通。 |
| P0-2 定时器防重入 + deliver 原子占位 | ✅ | 三定时器（outbox / leadIntent / supervisor）全加模块级 `in-flight` 锁；mailbox 投递改两阶段原子占位（`claimForDelivery` → `sendChat` → `markDelivered`，失败 `resetClaim`，`recoverPending` 先 `resetStaleClaims(5min)`）。 |
| P1-1 三条索引 | ✅ | `ensure` 末尾补 `idx_dasep_task_status` / `idx_dasep_mailbox_state` / `idx_dasep_emp_session_key`。 |
| P1-5 Lead 意图取单原子化 | ✅ | `lead_intent` 加可空 `claimed_at` 标记列（老库 `ALTER TABLE` 加列，不改 CHECK 约束）；`takePending` 合并「取+计数+占位」为单次 `UPDATE ... RETURNING`；catch 里 attempts<上限 → `releaseClaim` 回退占位。**另修一处 bug**：原 `claimed_at < staleMs(=600000)` 与 epoch 时间戳比较恒 false → 崩溃残留永不回收 → 改 `now - 10min` epoch 阈值。 |
| P2-3 400 截断 | 🟡 | 截断 + 回执已做，但仍硬编码，未参数化。 |
| P0-3 @ 派发去重 | ✅ | 精确去重落地：`employee-rpc.ts#teamChatSend` 对每个被 @ 员工先 `findBySourceKey(teamId, chat-@:${msg.id}:${employeeId})` 查重——命中且 `pending` 补投喂（防半失败漏投），命中且已 `in_progress`/`completed` 幂等跳过；未命中才 `create({...,sourceKey})` + claim + dispatchTask。复用任务唯一索引 `(team_id, source_key)`（2026-10-31 已编译进 `backend/dist`）。 |
| P1-3 审核开关（隐藏） | ✅ | 设置页已撤下「派单前人工审核 / 审核超时动作 / 审核超时（分钟）」三控件（2026-10-31 已编译进 frontend + desktop dist）。该配置位全仓零消费者，撤下避免「配置骗人」；domain 层字段保留向后兼容，派发逻辑仍不读取。 |
| P1-2 批量接口 | ✅ | `taskList` 支持 `teamIds`（后端 `listByTeams` IN 查询）、`approvalPending` 支持 `teamIds`（逐团队取后合并去重）；前端 `TaskBoardPanel.loadTasks` 与 `TaskBoard.loadApprovals` 由「按团队数扇出」改为单次调用（新增 `rpc.taskListByTeams`）。**其它调用点保留 `taskList(teamId)` 单团队语义（向后兼容）**。 |
| P2-2 mailbox 投递上限（毒丸隔离） | ✅ | `dasep_mailbox` 加 `delivery_attempts` / `dead_letter` / `dead_letter_at` 三列（老库 `ALTER TABLE` 加列，不动 CHECK 约束）；投递失败 `recordDeliveryFailure` 累加，达上限（5 次）转死信并停止重投 + 告警。`pendingAfterRestart`/`listPending`/`enqueue` 上限校验/`countPending` 均排除死信（防死信永久占配额）。 |
| P2-5 任务板列表轮询 | ✅ | `TaskBoardPanel` 加 15s 轮询（配合 P1-2 批量接口，每轮仅 1 次调用），AI 改状态真人不用手动刷新也能看到。 |
| P2-1 `@` 过滤停用员工 | ✅ | roster 解析早已按 `emp.status === 'active'` 过滤（`employee-rpc.ts` 团队成员段 + 全库段），停用员工不会被建任务；文档旧行号 `:946-951` 已过期。**可选尾巴**：「@ 到已停用员工→聊天室回执『该员工已停用』」需先解析停用员工，属行为决策，待定。 |
| P0-4 会话压缩/回收 | 🟡 | **原判断有误，已核实（2026-10-31）**：DSH **自带自动压缩且默认开启**，不需要模块侧触发。证据：运行时 `~/.dasep/dsh/profiles/dasep/cordis.patch.yml:132-148` 挂了 `dsh-compaction-basic`（`auto` 默认 true，`thresholdRatio=0.8`、`retainRatio=0.16`）+ `dsh-command-compact` + `dsh-compaction-tool-result-pruner`（>8192 字符裁成头 4096+尾 1024）。触发点三处：`agent/pre-step` 每步请求前测 token 超 80% 即压、`agent/request-error` 的 `CONTEXT_WINDOW_EXCEEDED` 强制压完重试、`/compact` 手动。压缩是"摘要替换旧历史 + 保留最近 16%"，被压内容仍留 session log 可回放。**所以"上下文只增不减"不成立。** ✅ **已补「定期重构会话」**：设置页新增「会话」tab（`session` 分组）——`rebuildEnabled`（默认关）/ `rebuildTrigger: 'turns' \| 'tasks'` / `rebuildAfterTurns` / `rebuildAfterTasks`。消费链路：`dasep_employee_session` 加 `turn_count`/`task_count`（老库 ALTER 补 0）→ 投喂成功 `bumpRebuildCounter(...,'turn')`、任务完成 `bumpTaskCount` → `openChatImpl` 复用前判 `shouldRebuildSession`（只动 `chat` 维度、叫停中的不碰）→ 达阈值 `maybeRebuildSession` 换新会话 + 计数清零 + 投 `buildChatHandover` 交接说明。解决的是"反复压缩 → 摘要的摘要"质量衰减；失败一律回落复用旧会话（优化项不是正确性依赖）。**重构对用户可见（2026-10-31 补）**：`dasep_employee_session` 加 `rebuild_info TEXT`（JSON：`{from,trigger,threshold,turns,tasks,at}`，老库 ALTER；普通新建/手动「新开会话」写 NULL 清标记）——**必须落库**，因为重构实际发生在**后台投喂路径**（mailbox → sendChat → openChat），那一刻用户不在页面、返回值没人接。`EmployeeChatOpenResult.rebuilt` 由 `parseRebuildInfo` 从会话行解析（坏 JSON 当没有），`ChatPanel` 在聊天区顶部渲染 brand 色提示条「会话已归档重开（按任务数 N 个触发）…原会话仍可在左侧『会话』里查看」+「知道了」；已读落 `localStorage`（`dasep.employee-workspace.rebuild-seen`，留最近 30 条）——落库后每次打开都会带 rebuilt，不记住已读就会每次弹。`/compact` 在 `dasep.command.yml` 被排除（用户明确不恢复）。 |
| P1-4 停用清理 | ✅ | **按"禁言"口径实现，不关会话**（2026-10-31 用户拍板）。① `setStatus(disabled)` 前置校验：该员工 `in_progress` 任务 >0 时拒绝停用（`taskBoardStore.countInProgressByOwner`）；② `employeeRemove` 前置校验：必须已停用才能删（内置员工仍不可删）；③ 停用后 `runningTurns.clearByEmployee` 摘登记（前端不再显示"执行中"，堵住"执行中追加"）；④ `teamRemove` 先快照团队任务、删后把对应任务会话映射 `close` 并清运行登记（原悬空点）。**不做**：closeChat / interrupt / 回收任务——任务完成/取消后用户还要在当前窗口派下一个任务，"新窗口中分配任务"是显式入口，不该由停用动作自动关窗。启用后自然复用旧会话（从未关闭）。@/派单/mailbox/建会话的 active 过滤原本就有（P2-1 已确认）。**停用瞬间回复不丢（2026-10-31 补）**：`dasep_employee` 加 `disabled_at`（老库 ALTER；`setStatus` 只在"首次停用"写、回启用清 NULL；`upsert` 同步维护，防"编辑员工顺手改停用"绕过）→ `employee-reply` 拦截改为**停用宽限窗口**判定（`REPLY_DISABLED_GRACE_MS = RUNNING_TURN_TTL_MS` 10 分钟，同源"运行中最长认定时长"）：窗口内回复照常落地，`chat.send` 带 `allowInactiveSender` 放行 `assertSenderActive`。停用后新轮次起不来（mailbox `requireActiveEmployee` + @/派单全过滤），故窗口内不会误放。 |
| 新增：任务列表 MCP UI 卡片（按批次） | ✅ | **用户需求（2026-10-31，当日两版）**：聊天窗口里嵌一张「Lead 这次拆分的任务」卡片，打开就能看到任务 / 负责人 / 状态，不用跳任务板去筛。**v2 改口径（用户澄清）**：不是「团队全部任务」，而是**一次拆分一张卡**——同一窗口里派了三批就三张卡，各显示各批的任务与状态，互不污染。实现：`task_assign` 的返回正文逐条带 `taskId <uuid>`（失败项不带），前端 `extractAssignedTaskIds` 抠出 id → `rpc.taskListByIds(ids)`（新增 `taskBoardStore.listByIds` + `employee/taskList` 支持 `ids`）→ 每批渲染一张卡。**群聊同样支持**：`dasep_chat_message` 加 `task_ids`（JSON，老库 ALTER），`task_assign` 的「已派发 N 个任务」播报消息带上这批 id，`TeamChat` 经 `useTeamTaskCards`（transport 新增可选 `taskStatus`）按消息 id 挂卡。模板 `buildTaskPlanHtml` 不变（复用同一套），标题改「本次 N 个」。三个关键坑（都踩过）：① **数据只能内联进 HTML**——静态模板不发 `ui/notifications/initialized`，AppRenderer 因此永不下发 `toolInput`，且 `sandbox_proxy.html` 只处理 `sandbox-resource-ready`、不转发其它通知；② `McpUiRenderer` 默认吃「聊天页面表单展示模式」（默认折叠），卡片必须 `defaultExpanded`；③ iframe 默认 600px 高，body 透明 + 卡片自带白底圆角并上报 `size-changed`。稳定性：用内容签名判等（`sameHtmlMap` / 群聊 `sig`），任务没实质变化就不换对象，避免 10s 轮询让 iframe 闪。 |

**验证状态**：本次改动 `backend` typecheck 稳定通过（两次 EXIT=0）；`tsc -p tsconfig.json` 已重编 `backend/dist`，宿主加载入口 `backend/dist/index.js` 与 `plugin.manifest.yml` 的 `dist/entryFile=index.js` 一致。**运行时效果需用户本机重启 DSH（`pnpm dev:all`）端到端验证**——定时器与投递逻辑仅在运行时生效。

**2026-10-31 第二批（P1-2 / P2-2 / P2-5 / P2-1 核实）**：`backend` typecheck 两次 EXIT=0 并重编 `backend/dist`；前端按两级重建铁律完成（`dasep-employee/frontend` 出 `TaskBoardPanel`/`TaskBoard`/`employees` 等新 chunk → `dasep-desktop` 壳合入 `dist/modules/dasep-employee/`，`taskListByTeams`/`teamIds`/`15e3` 均已命中产物）。运行时行为仍需重启桌面壳/DSH 验证。
