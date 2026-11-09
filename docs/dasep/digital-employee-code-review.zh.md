# 数字员工：用例覆盖评审 + 代码缺陷/优化清单（2026-11-09）

评审对象：

- `docs/dasep/digital-employee.zh.md`（架构/功能总览，112 节，已通读）
- `docs/dasep/digital-employee-test-case.zh.md`（测试用例 TC-101～TC-271，47 章）
- `docs/dasep/digital-employee-test-case-result.zh.md`（自动化执行结果，228 条，13 条失败详情）
- `dasep-modules/dasep-employee`（backend 30 个 TS 源文件 / ~3 万行；frontend 60+ 组件）

评审口径：用例文档负责“测了什么”，代码负责“实际会怎么跑”。凡是本报告里写的缺陷，都给了 `文件:行号`，均已在源码中核对过，不是推测；标注了「已知」的条目是执行结果文档里已经记录、但**代码至今未修**的。

---

## 0. 结论摘要

**做得好的部分（不需要返工）**

- 用例文档的“行为基线”写得很扎实：§42、§47.1 把群聊/单聊一条消息的完整分流画成表，回归时不会被旧预期带偏；已知缺口（凭据范围、记忆范围未接线）也做了显式标注，避免误判。
- 后端关键写路径的幂等与并发防护是真实存在的：任务 `revision` CAS、`(team_id, source_key)` 唯一键去重、mailbox `claimForDelivery` 唯一赢家、`resetStaleClaims`、投喂心跳、outbox 持久化重投，这些都在代码里能对上，不是文档自说自话。
- 执行结果文档把“产品缺陷 / 用例缺陷”分开判定，并留了复跑记录，这个方法论值得保留。

**核心问题（按严重度）**

| 类别 | 结论 |
| --- | --- |
| 缺失用例 | 至少 6 个功能面完全没有用例：员工市场、插件市场、记忆治理面、工单（Ticket）层、审计/任务轴/产物、并发与上限类。另有 12 个 RPC 只有间接覆盖。 |
| 真 Bug | **12 个**可复现缺陷（B1～B12），其中 3 个 P1：系统身份播报在群聊 100% 丢失、消息游标被删后群聊停止更新、团队任务数上限 256 是“终身累计”导致用满即停。**P1 三处及 B4～B12 已于 2026-11-09 全部修复，见 §8**，缺陷清单已清零。 |
| 代码优化 | 8 条，含 1 条并发隐患（共享 SQLite 连接上 `SELECT changes()` + 裸 `BEGIN`）、2 条 N+1 查询、3 处重复实现、多个前端巨型组件。 |

**最需要马上做的一件事（已做）**：`employee-task-settle.ts` 的系统播报用错了发件人，导致「批准派发 / 驳回草案 / 无负责人后继可开工」这三类回执在群里一条都发不出来（执行结果文档失败详情 12 已记录，代码当时未修）。这是流程可见性问题，测试只能写成“双分支”绕过去，属于用测试迁就缺陷。2026-11-09 已修（`say()` 伪身份改走 human + 固定零 UUID），TC-215 的双分支同步收敛为单分支。

---

## 1. 用例覆盖缺口（按功能面）

> 判定方式：把 `employee-rpc.ts` 里 103 个 `employee/*` 方法逐一对照用例章节与断言内容。下面列的“无直接断言”= 用例里没有任何一步要求核对它的返回/落库/副作用；“间接覆盖”= 只在大链路里顺带跑到，失败时不会单独报红。

### G1 员工市场（完全缺失）

- 涉及：`employee/listMarket`、`employee/adoptFromMarket`；前端 `market/EmployeeMarketCard.tsx`、`EmployeeMarketDetail.tsx`。
- 用例文档检索结果：0 处。
- 缺的断言：
  1. 采纳模板建员工 → 员工列表出现、`marketTemplateId` 落库、`capabilityTags` / `capabilityAllowlist` 被复制；
  2. 模板名与现有员工重名 → 自动加序号（`网络推广`、`网络推广 2`），且**永不复用**已删员工的名字；
  3. 模板不存在 / 市场未就绪 → 明确报错、不落库；
  4. 采纳后改名/删除员工，模板不受影响（幂等边界）。
- 建议新增：**TC-272（市场采纳建员工与重名加序号）**、**TC-273（模板能力/标签复制与异常边界）**。

### G2 插件市场（完全缺失）

- 涉及：`plugin/listMarket` / `plugin/inspect` / `plugin/install` / `plugin/setEnabled` / `plugin/remove`（`plugin-market-rpc.ts`），前端 `plugins/*`。
- 用例文档只在 §23 测 Skill/工具加载，没有测“装插件会改变员工能用的工具/Skill”。
- 缺的断言：安装 → 员工装配里的工具表变化、卸载 → 工具消失且不残留审批白名单、装坏包/依赖缺失的失败回执、安装中重复点击不产生两条记录。
- 建议新增：**TC-274（插件安装/卸载对员工装配的可见影响）**。

### G3 记忆治理面（只测了开关和蒸馏）

- 涉及：`employee/memoryList`、`memoryLockStatus`、`memoryAddEntry`、`memoryEditEntry`、`memoryDeleteEntry`、`memoryClearDistill`、`memoryUnlock`；前端设置页记忆面板。
- 现有 TC-126/127 只覆盖「开关关闭不注入」「手动蒸馏写 SELF.md」。
- 缺的主链（也是最容易出 bug 的一条）：**人工编辑/删除一条记忆 → 自动落锁 → 再蒸馏不得覆盖本段 → 解锁后恢复可覆盖**；以及「删条目后不会被蒸馏复活」。
- 该缺失已直接放过一个安全问题（见 B8：记忆 RPC 不校验员工存在、employeeId 直接拼路径）。
- 建议新增：**TC-275（人工编辑→落锁→蒸馏不覆盖→解锁恢复）**、**TC-276（记忆面非法 employeeId / 不存在员工的处理）**。

### G4 工单（Ticket）层（仅 1 条间接用例）

- 涉及：`employee/ticketIngest`、`ticketSurvey`、`ticketAskPending`、`ticketAskAnswer`，以及 `ticket-service.ts` / `ticket-watchdog.ts` / `ticket-ask-*.ts` / `ticket-policy.ts` / `ticket-source-ports.ts`（合计约 3000 行）。
- 用例文档只有 TC-217 顺带提到「工单超时无进展 → 判失败重派」。
- 缺的断言：摄取去重（同 `eventId` 重复推不产生两张单）、策略版本刷新后判定变化、问询答复的 CAS 幂等（重复答复只派一次工）、面板 survey 的“谁在等/等多久”、看门狗 `autoRetry` / `maxAttempts` / `stuckMs` 三个参数的边界。
- 建议新增：**TC-277（工单摄取去重与策略版本）**、**TC-278（问询答复幂等 + 看门狗三参数边界）**。

### G5 审计 / 任务轴 / 产物 / token 四个页面

- 涉及：`employee/auditList`、`employee/taskTimeline`、`employee/taskArtifacts`、`employee/taskTokenUsage`；前端 `TaskAuditPage.tsx`、`TaskArtifactsPage.tsx`、`TaskDetailPage` 的轴。
- 现有用例只在 TC-193/194 里核对审计事件字段与 token 标题，**没有一条用例打开这四个页面核对内容**。
- 特别缺：长任务的时间轴被 `auditStore.list({limit:200})` 截断后是否提示（对应 O3 的隐患）、产物列表为空/文件已删除的降级。
- 建议新增：**TC-279（审计页/任务轴/产物/token 四页逐项核对）**。

### G6 会话管理面

- 涉及：`employee/chatSessions`、`sessionList`、`sessionIds`、`sessionSetTitle`、`sessionRestart`、`effectivePaths`、`conversations`。
- 现有 TC-177/200/201 只覆盖“删除消息后会话还能开”“重建交接摘要”。
- 缺的主链：**改团队工作空间 → 提示 cwd 漂移 → 重开会话 → 新会话 cwd = 新空间、旧上下文清空、任务会话按 taskId 重开**；以及会话标题改名后重启仍保留。
- 建议新增：**TC-280（改工作空间 → 重开会话闭环）**。

### G7 匹配与计划

- 涉及：`employee/match`、`employee/roster`、`employee/taskPlan`。
- 只在 TC-136/160 里间接跑到；没有“匹配打分是否合理（空花名册、同名、停用员工、跨团队）”的断言。
- 建议新增：**TC-281（匹配打分边界）**。

### G8 并发 / 上限 / 崩溃恢复（整类缺失）

用例文档检索“并发”= 0 处；“进程重启”只有 1 处（TC-181 死信）。这一类缺失正是下面 3 个 P1 缺陷能活到现在的原因：

| 缺的用例 | 对应的真实缺陷 |
| --- | --- |
| 团队任务数达到 256 后再派活 | B3（终身累计上限） |
| 删除最新一条群聊消息后继续等新消息 | B2（游标失效后轮询空转） |
| 双端/双开同时改同一任务（revision 冲突提示）、同时点两次“批准派发” | B7（CAS 的 `changes()` 竞争） |
| 进程重启后 mailbox/outbox 续投、running 登记清空 | 部分覆盖，但无“重启后追加消息回落”的断言 |
| 系统时钟回拨/跨时区 | B10 |

建议新增：**TC-282（任务数量上限）**、**TC-283（删除游标与增量轮询）**、**TC-284（并发改任务与重复点击）**、**TC-285（时钟回拨/跨时区）**。

### G9 安全一致性

- 现有 TC-223（团队不存在）、TC-182（代批越权）覆盖了一部分，但 A2/A3（服务端定案发件人、真人必须是团队成员）**没有对应用例**，而 `teamChatFollowup` / `teamChatTransfer` 恰好绕过了 A3（B6），说明测试没把这条线画全。
- 建议新增：**TC-286（伪造 senderId / 非成员发言人被拒）**。

### G10 覆盖矩阵缺失（体系问题）

- 用例文档 §0.2 只有“功能 → 用例”索引，没有“RPC → 用例”矩阵。103 个 RPC 里，以下这些没有直接断言：
  - 市场：`listMarket`、`adoptFromMarket`
  - 记忆：`memoryList`、`memoryLockStatus`、`memoryAddEntry`、`memoryEditEntry`、`memoryDeleteEntry`、`memoryClearDistill`、`memoryUnlock`
  - 工单：`ticketIngest`、`ticketSurvey`、`ticketAskPending`、`ticketAskAnswer`
  - 页面：`auditList`、`taskTimeline`、`taskArtifacts`、`taskTokenUsage`
  - 会话：`chatSessions`、`sessionList`、`sessionIds`、`sessionSetTitle`、`sessionRestart`、`effectivePaths`、`conversations`
  - 其它：`match`、`taskPlan`、`teamChatQueue`、`teamChatRoute`、`teamChatFollowup`、`teamChatTransfer`、`imResolveText`、`skillListInstalled`
- 建议：在 CI 里按 RPC 名单跑一次“是否出现在用例文档/自动化代码里”的检查，新 RPC 上线即报缺。

---

## 2. 缺陷清单（已核对源码）

### B1【P1 · 已知未修】系统身份播报在群聊 100% 丢失

- 位置：`backend/src/employee-task-settle.ts:56-71`（`say()` 固定 `senderKind: 'employee'`），调用点 `:121`、`:184`、`:263`、`:274`、`:306`。
- 现象：`announceReviewed`（任务无负责人时）、`unblockDependents`（无负责人后继）、`approveAndStart`（无负责人 / 等前置）、`rejectDispatchWithNote` 都传入 `{ id: 'system' }`。而 `chat-store.ts:134-138` 对 employee 通道有双重校验：必须是 UUID，且必须是 `status='active'` 的员工。`'system'` 两条都不满足 → `send` 抛错 → `say()` 的 catch 吞掉，只留一条 warn。
- 影响：真人在任务板点「批准派发」「驳回草案」、或串行链接到无负责人任务时，群里**一条回执都没有**；用户以为没生效，会重复操作。TC-215 因此只能写成“播报在则校验文案、不在则证明发了被拒”的双分支。
- 修法：给 `say()` 加 `senderKind` 参数；系统播报统一用 `{ teamId, senderKind: 'human', senderId: SYSTEM_USER_ID, senderName: '任务看板' }`（`SYSTEM_USER_ID` 已是合法 `user:<uuid>`，见 `employee-rpc.ts:606`）。或给 chat-store 增加 `'system'` 类型并映射到固定零 UUID + 跳过在职校验（更彻底，但要同步改 `ChatMessage.senderKind` 域模型与前端渲染）。
- 回归用例：补 **TC-287（批准派发/驳回草案/无负责人后继：群内必有回执）**，把 TC-215 的双分支收敛成单分支。

### B2【P1】删除游标消息后，群聊增量轮询永久空转

- 位置：`backend/src/db/chat-store.ts:171`（before）、`:185`（after）——游标写法是 `created_at > (SELECT created_at FROM dasep_chat_message WHERE id = ?)`。
- 触发：群聊多选删除时把**最新一条**消息删掉（TC-116 的常规操作），或另一个成员删掉了你本地的最后一条。子查询查不到 → 返回 NULL → 与 NULL 比较恒为 NULL（不是 false 也不是 true，行被过滤）→ `listByTeam` 返回空数组。
- 影响：前端 `useTeamChat.ts:176-195` 每 3s 用 `after = 最后一条 id` 轮询，此后**再也拿不到新消息**，直到切走再回来（会重新 `load()`）。表现为“群聊卡住不刷新”，且无任何报错。`before` 同理会把“加载更早”误判为已到顶。
- 修法（推荐）：游标改成 `(created_at, id)` 复合游标由前端透传时间戳，服务端直接用时间戳比较；或后端在子查询取不到时回退 `COALESCE(..., 0)` 并返回最近一页，前端按 id 去重合并（客户端本来就有按 id 合并的能力）。
- 回归用例：**TC-283**（删最新一条 → 等 3s → 新消息仍能出现；删最早一条 → 仍能翻页）。

### B3【P1】团队任务数上限 256 是“终身累计”，用满后无法再派活

- 位置：`backend/src/db/task-board-store.ts:40`（`TASK_LIMIT = 256`）、`:169-174`（`SELECT COUNT(*) FROM dasep_task WHERE team_id = ?`，不带状态过滤）。
- 触发：一个团队累计创建过 256 条任务（含已完成/已叫停/死信）后，任何 `taskCreate` 都抛 `团队 X 任务数已达上限 256`。
- 影响：长期使用的团队必然撞墙。UI 虽提供“删除任务”（`TaskBoard.tsx:282`），但要求人工逐条删历史，产品上没有归档/清理入口 → 实际表现为“突然不能派活了”。
- 修法：`assertUnderLimit` 只统计活跃态（`status IN ('pending','in_progress')`），或给终态任务提供批量归档/过期清理（例如 30 天前 completed 自动归档到独立表）。
- 回归用例：**TC-282**（造 256 条历史终态任务 → 仍可新建；活跃态满 256 → 明确报错）。

### B4【P2】删除任务不处理依赖，后继任务永久阻塞

- 位置：`employee-rpc.ts:1465-1472`（`taskRemove` 只调 `taskBoardStore.remove`），`employee-task-settle.ts:165-173`（解锁时 `get(depId)` 取不到 → `ready=false`）。
- 影响：删掉一条被 `blockedBy` 引用的任务后，所有依赖它的任务**永远不会被解锁**，任务板上一直 pending，群里也不会提示，等于静默死链。
- 修法：删除前检查是否有任务 `blockedBy.includes(id)`，有则拒绝并提示“请先解除依赖”；或删除时把后继任务的 `blocked_by` 重算（移除该引用，全空则置为可认领并走一次 `unblockDependents`）。
- 回归用例：并入 **TC-288（删除任务与依赖链）**。

### B5【P2 · 已知未修】投喂截断审计的 `mode` 恒为 `none`

- 位置：`employee-rpc.ts:1871-1879`：`feedMode` 初始化为 `'none'`，只有走摘要兜底时才赋 `'summary'`，**截断分支从未赋 `'truncate'`**；`:2301` 把它写进 `chat/long-truncated` 审计。
- 影响：审计/报表读不出“这次是硬截断还是摘要”，执行结果 TC-191 已记录该缺陷。
- 修法：`if (truncated) feedMode = 'truncate'`（在摘要成功时再覆盖为 `'summary'`）。
- 回归用例：TC-191 现有断言补 `mode='truncate'`。

### B6【P2】A3 成员校验在追加/转交路径上被绕过

- 位置：`employee-rpc.ts:2565-2575`（`teamChatFollowup` 先 `chatStore.send` 落库，**不校验调用者是否该团队成员**）；`employee-rpc.ts:2673-2699`（`teamChatTransfer` 同样不校验）。
- 影响：`teamChatSend` 已经做了 A3（任何合法 `user:<uuid>` 都能往任意团队伍灌消息的洞已补），但这两个入口没补，同一个洞还能走。`teamChatFollowup` 更严重：即使 `queued=false`，消息也已经落进群时间线，前端若按注释“回落常规发送”，会**再发一遍**（重复消息）。
- 修法：把 `teamChatSend` 里的“真人必须是该团队 human 成员（本机占位身份白名单）”抽成 `ensureHumanMember(team, senderId)` 复用；`teamChatFollowup` 改为先校验再落库，`queued=false` 时不要落库（或返回 `messageId` 并要求前端不要重发）。
- 回归用例：**TC-286**。

### B7【P2】共享 SQLite 连接上的 `SELECT changes()` 与裸 `BEGIN` 有并发窗口

- 位置：`backend/src/db/task-board-store.ts:184-197`（`casUpdate` 先 `UPDATE` 再 `SELECT changes()`）；`dasep-storage/src/db/sqlite-app-db.ts:48-59`（`transaction` 直接 `BEGIN/COMMIT`，没有串行化）。
- 机制：`node:sqlite` 的 `exec/query` 都是 async 函数，`await` 会让出微任务；同一模块连接被两个并发 RPC 共用时，A 的 `UPDATE` 与 A 的 `SELECT changes()` 之间可能插进 B 的语句 → A 读到 B 的影响行数（把 0 行误判为成功 → CAS 失效；或把 1 行误判为 stale → 误报冲突）。两个并发 `transaction` 还会直接抛 `cannot start a transaction within a transaction`，或一方 `COMMIT` 提交了另一方的半成品。
- 修法（已改，2026-11-09）：① `casUpdate` 改用 `UPDATE ... RETURNING revision`，影响行数随语句同步返回，中间没有 `await` 让出点，读到的永远是本次更新自己的行；② `dasep-storage` 的 `transaction` 加 promise 链排队（`txTail`）+ `AsyncLocalStorage` 标记事务上下文——同一连接同时只允许一个事务，事务体内部的 `exec/query` 放行避免自锁，外部普通读写用带二次校验的等待循环排队（防止恢复瞬间有事务接管而插进别人事务里）。改完后这条不再依赖“宿主是否串行处理 RPC”，任何并发调用都安全。
- 验证：临时 SQLite + 真实 `createTaskBoardStore` / `SqliteAppDb`，见 §8。
- 回归用例：**TC-284**（并发批准/并发改进度）。

### B8【P3】记忆治理 RPC 不校验主体真实存在（**修正原判**：路径穿越并不成立）

- 位置：`employee-rpc.ts`（`memoryList/AddEntry/EditEntry/DeleteEntry/ClearDistill/Unlock` 六个入口只做 `requireString(args.employeeId)`）。
- **修正**：初版这里写的是“`employeeId` 直接拼路径 → 可穿越到状态根之外”。复核后不成立——所有 md 路径都经 `employee-state-store.ts#safeId`（只放行 `[A-Za-z0-9_-]`，`..`、斜杠、盘符一律返回 `''`，调用方按“无状态”处理），路径穿越已被挡住。这一点写进 §6 的“静态结论需要复核”清单。
- 真实影响：① 传一个**格式合法但不存在**的 id，`writeMd` 会 `mkdir` 出一套幽灵目录/文件（随使用累积）；② `team-member` 域不校验该员工是否真在这个团队，可写出“群外成员”的幽灵记忆；③ 审计里记的正是这个假 id，事后无法追溯到底是谁的记忆。
- 修法（已改）：RPC 入口统一 `assertMemorySubject(employeeId, teamId)`——员工必须存在（`employeeStore.get`），给了 teamId 还要求团队存在且该员工确为团队成员；路径层保持 `safeId` 不动。
- 回归用例：**TC-276**。

### B9【P2】删除群聊消息只清 `team` 会话，任务会话里的同一句话仍留着

- 位置：`employee-rpc.ts#teamChatDelete`：`sessionIds` 只取 `chatKind === 'team' && sessionKey === teamId`。
- 影响：群聊里 @ 员工派活时，原话被投喂进**该任务的任务会话**（`sessionKey = taskId`）。删除消息后群时间线看不见了，但员工在任务会话里仍能“记得”这句话，下轮继续引用 → 与 TC-116 宣称的“三步清上下文”不符。
- 修法（已改）：按 `sourceKey = chat-@:<消息id>:<员工id>` 反查由这批消息派生的任务，把它们的任务会话一并放进返回的 `sessionIds`（前端已有的 `host.deleteSession` + `teamChatForget` 循环自然覆盖）；`removeTeamSessions` 的 where 扩到「本群 team 会话 ∪ 本团队名下任务的 task 会话」（子查询回 `dasep_task` 校验团队归属，跨团队仍然删不到）。**仍在 `in_progress` 的任务不清**——删掉会把正在跑的那一轮上下文抽走，只记 warn。
- 关联缺陷：**B12**（这条修法原先空跑，根因在会话枚举把 `task` 过滤掉了）。
- 回归用例：并入 **TC-288**（删除消息与任务上下文）。

### B10【P3】时间戳是进程内单调，时钟回拨会让新旧消息倒序

- 位置：`chat-store.ts:36-40`、`task-board-store.ts:47-51`：`nextTs()` 只与进程内 `lastTs` 比较，启动时不读库里的最大值。
- 影响：重启后若系统时间被 NTP 往回拨，新消息的 `created_at` 会小于库中旧消息 → 按 `created_at DESC` 取最近一页取不到它，`after` 轮询也永远跨不过去。
- 修法（已改）：两份 `nextTs` 合并到 `db/ts-clock.ts#nextMonotonicTs`（O8 一并完成）。首次取号读一次 `MAX(created_at)` 作种子（chat / task 共用同一计数器），失败（表未建）不落种子、下次再试；此后 `Math.max(Date.now(), lastTs + 1)` 保证严格递增。
- 验证：临时 SQLite 预置一条「比当前时钟晚 10 分钟」的旧消息 → 重启语义下新消息 `created_at = 库内最大值 + 1`，时间线末条为新消息（见 §8）。
- 回归用例：**TC-285**。

### B11【P3】停用员工时 `pending` 任务不拦，也不提示

- 位置：`employee-rpc.ts:903-912` + `task-board-store.ts:338-343`（只统计 `status='in_progress'`）。
- 影响：设计意图是“pending 交给 Lead 改派”，但没有 Lead 的团队里，这些任务既不能派也不能认领，会一直挂在停用员工名下。建议停用时给出“另有 N 条待认领任务将无人接手”的提示。
- 修法（已改）：`setStatus(disabled)` 时不拦停用（保持原设计），但扫一遍该员工所在团队、统计名下 `pending` 任务，**逐群发一条系统回执**（「X 已停用，名下还有 N 条待认领任务（标题…），请 Lead 或管理员改派」），并补一条 `employee/disable-pending-tasks` 审计。回执失败只 warn，不回溯已生效的状态。
- 回归用例：并入 TC-105/106。

### B12【P2】会话枚举把 `task` 过滤掉，导致两处“任务会话”逻辑永远空跑（修 B9 时发现）

- 位置：`db/employee-store.ts#listActiveChatSessions` 的 SQL 写死 `chat_kind IN ('chat','team','test')`，而全库有三处依赖它拿“任务会话”：
  - `teamChatChain`（链路 tab）`active.filter((s) => s.chatKind === 'task' …)` → 恒为空；
  - `teamChatDelete`（B9 修法）`active.filter((s) => s.chatKind === 'task' …)` → 恒为空。
- 影响：链路 tab 缺“任务会话”来源（注释里明确要补的那一类）；删消息时永远拿不到任务会话 id，B9 的联动清理由此变成**看起来改了、实际没生效**——这是最容易骗过 code review 的一种缺陷：过滤条件写对了，数据源根本没有这类行。
- 修法（已改）：SQL 纳入 `'task'`；面向 UI 的 `employee/chatSessions` 在 RPC 层自行 `.filter(s => s.chatKind !== 'task')`，展示口径不变（前端只拿它算员工/群头像状态位）。
- 验证：临时 SQLite + 真实 `createEmployeeSessionStore`，见 §8。
- 回归用例：并入 **TC-288**；建议再补一条“链路 tab 能看到任务会话”。

---

## 3. 代码优化建议

| 编号 | 位置 | 问题 | 建议 |
| --- | --- | --- | --- |
| O1 | `employee-rpc.ts`（`teamChatSend` roster 构建 ≈1900-1928、`teamChatRoute` ≈2618-2626、`index.ts` Lead 意图消费者 ≈775-803） | 同一套「团队成员 ∪ 全库在职 = roster」实现**三份**，且每份都是 `employeeStore.get()` 逐人查（每次 3 条 SQL：主行 + skills + caps）。20 人团队 = 单条群消息 60+ 次查询 | 抽 `buildTeamRoster(teamId, mode)` 到一处；给 store 加 `getMany(ids)` / `listActiveRoster()` 一次批量取。三份实现迟早漂移（注释里已经反复写“与…同口径”） |
| O2 | `employee-rpc.ts:2457-2504`（`teamChatRunning`） | 一个 **GET** 接口每 3s 被每个打开的客户端调一次，内部做 2 次 `listByTeam(200)` + 对空闲员工执行 `markDeliveredByEmployee` 写操作 | 排空挪到后端 60s tick（与 SLA 同频）；查询接口保持只读，必要时加 3s 结果缓存。多端同时开会放大写放大 |
| O3 | `employee-rpc.ts:1510-1530`（`taskTimeline`） | 先 `auditStore.list({teamId, limit:200})` 再在 JS 里按 `detailJson.taskId` 过滤；200 条之外的事件直接丢失 | 审计表加 `task_id` 列（写入时落），SQL 过滤 + 分页；否则长任务的时间轴必然缺前半段 |
| O4 | `db/task-board-store.ts:184-197`、`sqlite-app-db.ts:48-59` | 见 B7 | ~~`UPDATE ... RETURNING` 替代 `changes()`；事务加串行队列~~ **已完成（2026-11-09，随 B7 落地）** |
| O5 | `frontend/.../TeamChat.tsx` 89.9KB、`employee-settings/settings.tsx` 82.6KB、`ChatPanel.tsx` 46.6KB、`TaskDetailPage.tsx` 38.1KB、`employees.module.scss` 116KB | 单文件过大，任何小改动都要全量重建 dist（执行结果里多次踩到“改源码不生效、必须 rebuild”） | 按“消息时间线 / 路由回执 / 队列条 / 任务卡”拆 TeamChat；设置页按 tab 拆；样式按组件拆。收益是可测试性与热更粒度，不是纯洁癖 |
| O6 | 前端轮询 | `TEAM_CHAT_POLL_MS=3s`、`useEmployeeActivity=5s`、`TaskListPanel=5s`、`ChatPanel/TeamPanel=10s`、`useTeamTaskCards=10s`、`TaskBoard=60s` 各自独立计时器；桌面端同时开群聊+任务板+活动面板时每秒数十次本地 RPC | 抽一个共享 tick（例如 3s 基础节拍，各面板按倍数订阅），页面隐藏时统一暂停（目前只有群聊做了 `document.hidden` 判断） |
| O7 | `chat-store.ts:162-200` | 每次轮询都对整页消息重跑 `stripEmptyCodeFences`（最多 100 条 × 每 3s） | 落库时已清洗过（员工消息写入前就清洗），读侧可去掉或用版本号标记 |
| O8 | `chat-store.ts:36` / `task-board-store.ts:47` | 两处各有一份 `nextTs` | ~~抽到 `db/ts-clock.ts`，顺带修 B10~~ **已完成（2026-11-09，随 B10 落地）** |

---

## 4. 对测试文档本身的改进建议

1. **补 RPC 覆盖矩阵**（见 G10）。用例是按 UI 功能写的，新 RPC 上线不会触发“缺用例”提示；矩阵 + CI 检查能把这类缺口挡在合并前。
2. **把已确认缺陷固化成回归用例**。执行结果文档的失败详情 11/12/13 都是产品缺陷，但用例文档里没有对应的新 TC；B1（系统播报）、B5（`mode` 恒 none）、以及本报告新增的 B2/B3 修完后，都需要一条“修完能红转绿”的用例兜住，否则会再退化。
3. **补齐 TC-144 的口径漂移**。TC-144 标题仍是“八态”，正文靠 TC-245 兜到九态；建议在 TC-144 标注“已由 TC-245 取代”并从执行集里摘掉，避免执行统计里出现一条永远“通过但无意义”的用例。
4. **说明统计口径**。171 个编号 vs 228 条执行用例，建议给一张“一编号多分支”的映射表（例如 TC-158 有两条同名用例分别测“指定员工 / 不属于任何群聊的员工”），否则无法回答“到底覆盖了多少”。
5. **前置夹具契约单独成章**。执行结果里 6 条失败源于夹具（`teamUpsert` 成员缺 `userId`、旧 `frequency` 契约、`routineRow` 选择器），这类知识现在散落在代码注释里；建议在 `e2e/support/dasep.ts` 的契约变更点做交叉引用。
6. **增加非功能测试类别**：并发（双开、重复点击）、上限（任务 256 / 消息 200 删除 / 待办 200 / 审计 200）、时钟（跨时区、回拨）、安全（伪造发件人、路径）。这四类是目前唯一“代码有实现、用例完全没有”的维度。

---

## 5. 建议的修复顺序

| 顺序 | 动作 | 为什么先做 |
| --- | --- | --- |
| 1 | B1（`say()` 发件人） | 一行改动、影响 4 个流程的可见性，且现在测试在为它写双分支 |
| 2 | B2（游标失效） | 用户可感知的“群聊不刷新”，复现路径就是日常删除 |
| 3 | B3（任务上限） | 长期使用必然撞墙，且没有产品级出口 |
| 4 | B4 / B6 / B9 | 数据正确性与安全一致性，改动集中在 RPC 层 |
| 5 | ~~B10~~ / ~~B7~~（已完成，2026-11-09） | B10 抽 `ts-clock.ts`；B7 改 `UPDATE ... RETURNING` + 事务排队（顺带完成 O4） |
| 6 | ~~B5 / B8 / B11~~（已完成）+ O1/O2/O3 | B5/B8/B11 已于 2026-11-09 修完；剩 O1（roster N+1）、O2（GET 带写副作用）、O3（时间轴截断） |
| 7 | O5 / O6 前端拆分与轮询统一 | 纯结构性，建议排在下个迭代，不动行为 |

验收口径：每修一条，先补对应用例（TC-272 起的编号已在上文分配），跑红 → 修 → 跑绿；`backend` 改动必须 `rebuild + pnpm dev:all` 重启，`frontend` 改动必须重建 `dist`（这是执行结果里已经踩过两次的坑，写进验收清单）。

---

## 6. 未验证/无法静态确认的点（如实说明）

- ~~B7 的并发窗口依赖“同一模块连接被并发 RPC 访问”~~ **2026-11-09 已按最坏情况修掉**：`UPDATE ... RETURNING` + 事务排队，不再依赖宿主是否串行处理 RPC。
- `employee-assembly.ts` 的回复聚合（`setTimeout` 500ms 合并 + 60s 清理）我只做了静态阅读，没有运行时观测，未列为缺陷。
- `ticket-*` 组（约 3000 行）本次只抽读了 RPC 入口与看门狗参数，未逐函数评审；G4 建议的用例需要在补测时一并做代码走查。
- 执行结果文档里的 228 条用例我没有逐条复跑（仓库当前未构建、未启动 `pnpm dev:all`），本报告的“通过/失败”引用均来自该文档，代码层面的结论来自源码。

---

## 7. 用例合理性抽检（补充，2026-11-09）

> 抽检对象是那些“判绿之后仍然可疑”的用例。判定标准只有一条：**用例的预期结果，是否还能证明产品符合需求**。凡是把缺陷写进“允许范围”、或断言严于/松于产品真实契约的，都算不合理。

| 编号 | 用例位置 | 问题 | 为什么算不合理 | 建议 |
| --- | --- | --- | --- | --- |
| U1 | TC-215（`test-case.zh.md:2138`），结果文档 `:63`、`:188` | 预期结果被改成双分支：“播报在则校验文案；播报不在则证明发了被拒”，并据此判**通过** | **预期里原本明确写着“群里出现一条系统播报”**。现在把“缺陷存在”当成合法分支，还要求用例去证明“发了但被拒”，等于让测试为缺陷背书。B1 就是这样从“失败”变成“通过”的。 | 缺陷未修期间判 **失败（缺陷 #12 关联）**；修完后收敛成单分支，断言“群里必有回执”。不要允许“不在”分支 |
| U2 | TC-191（`:1727`），结果文档 `:67` | 只断言“三处长度一致”，没有断言审计 `mode` | 于是 `feedMode` 恒为 `none` 只能靠人工翻日志发现（B5），用例本身永远测不出来。 | 预期加一条：截断时 `mode='truncate'`，摘要兜底时 `mode='summary'` |
| U3 | TC-116（`:374`） | 删除断言只覆盖“消息消失 + 员工不记得”，没有覆盖“删除之后增量轮询还能拿到新消息” | 删除的对象是“若干条”，不要求是最新一条。B2（游标失效导致群聊停更）就在这个缝里活着，用例判绿。 | 增加一步：**删掉最新一条** → 3s 内新消息仍出现在时间线；再补“删最早一条 → 仍能加载更早” |
| U4 | TC-102（`:104`），结果文档 `:34` | 断言用严格顺序 `toEqual(['read','grep'])`，产品按 `tool_name` 排序回读 | 产品是有意排序（`employee-store.ts:164` 的 `ORDER BY tool_name`），用例把“写入顺序”当契约，实现一规范就假红。判定“测试代码有误”是对的，但用例文档没把“集合比较”写进口径。 | 在预期里写明“按集合比较，不校验顺序”，并注明排序是实现细节而非契约 |
| U5 | TC-144（`:915`），结果文档 `:330` | 已标“作废”，但仍作为独立 TC 留在执行集里 | 文档第 24 章开头还写着“八态/已叫停 > 待验收”，表格里又出现“已完整”，与九态口径混用；作废用例不 `skip` 就会继续进统计、继续制造口径争议。 | 标 `skip` + 从统计口径剔除；第 24 章整章按九态重写，或直接指向 TC-245 |
| U6 | TC-158 出现两次（结果文档 `:55`、`:56`），内容分别是“发布→指定员工”和“指定不属于任何群聊的员工” | 一个编号对应两个不同场景 | 失败时无法判断是哪条红；统计也会把两条混算。 | 后者另起编号（如 TC-289），并检查自动化函数名是否也重名 |
| U7 | TC-105（`:166`），结果文档 `:37` | 断言“顶部必须有 toast”，据此判产品缺陷并补 toast | 补 toast 这个判断本身合理（成功后零反馈确实是缺陷），但把“反馈形式=顶部 toast”写成硬断言，会把设计绑死；下次改成行内提示就要再改用例。 | 断言改为“任一可见反馈（toast 或行内状态文案）”，把“必须有成功回执”写进产品需求而不是用例 |
| U8 | `test-case.zh.md:1331`（记忆隔离档位） | 写“按现状记录，隔离/裁剪不生效记缺陷（未接线），不判 UI 失败” | 这个处理方向是对的（不阻塞回归），但没有挂缺陷编号，也没有进缺陷台账 → 等于永久“已知但无人修”。 | 给这类条目统一加“缺陷编号 + 负责面（backend/frontend）”两列 |
| U9 | 结果文档整体 | 171 个 TC 编号 vs 228 条执行用例，没有“编号→用例函数”映射表 | 数字对不上时无法回答“到底覆盖了多少”，也无法从失败反查用例。 | 附一张映射表（编号 / 用例函数名 / 分支条件），统计按“执行条数”与“编号数”双列呈现 |

**一句话结论**：用例文档的骨架没问题，问题集中在三类——① 把已知缺陷写成“通过分支”（U1，最严重）；② 断言漏字段（U2）/漏场景（U3），缺陷因此看不见；③ 编号与口径维护滞后（U5、U6、U9）。这三类都不需要重写用例，只需要按上表逐条收紧。

---

## 8. 修复记录（2026-11-09，P1 三处已落地）

| 缺陷 | 改动 | 文件 |
| --- | --- | --- |
| B1 系统播报落不了群 | `say()` 识别伪身份 `'system'`，改走 `senderKind:'human'` + 固定零 UUID；发件人常量从 RPC 工厂闭包抽到模块级单点，避免两处各写一份 | 新增 `backend/src/employee-identity.ts`；改 `employee-task-settle.ts`、`employee-rpc.ts`（改成 import 同一份常量） |
| B2 游标行被删后轮询空转 | `after` / `before` 查询返回空后先确认游标是否还存在：不存在则 `after` 退化为「最近一页」、`before` 退化为「最早一页」；前端 `loadMore` 增加按 id 去重（避免退化页与屏上历史重叠撞 React key） | `backend/src/db/chat-store.ts`、`frontend/.../team-chat/useTeamChat.ts` |
| B3 任务上限终身累计 | `assertUnderLimit` 只统计 `pending` / `in_progress`；报错文案改为「进行中的任务数已达上限」 | `backend/src/db/task-board-store.ts` |
| B4 删任务断依赖链 | `taskRemove` 先查同团队有没有任务 `blockedBy` 引用它，有则拒绝并列出依赖方标题，不再硬删 | `employee-rpc.ts#taskRemove` |
| B5 审计 `mode` 恒 `none` | 截断分支置 `feedMode='truncate'`（摘要兜底再覆盖为 `summary`） | `employee-rpc.ts#teamChatSend` |
| B6 追加/转交绕过 A3 | `teamChatSend` 内联的成员校验抽成 `assertHumanMember` + `resolveHumanSenderId`，三个入口共用；`teamChatFollowup` 把校验前置到落库之前 | `employee-rpc.ts` |
| TC-215 双分支 | 收敛为单分支：群播报**必须存在**，并校验文案、「还没有负责人」、@Lead、发件人名；删掉“证明发了被拒”的容忍分支 | `e2e/employee-robustness.e2e.ts:248` |
| B8 记忆面无主体校验 | 六个记忆 RPC 统一 `assertMemorySubject`：员工必须存在；给了 teamId 还要求团队存在 + 该员工是团队成员（**原判的“路径穿越”不成立**，`safeId` 已挡住，见 §2 修正） | `employee-rpc.ts` |
| B9 删消息不清任务会话 | 按 `sourceKey=chat-@:<消息id>:<员工id>` 反查派生任务，把其任务会话加入返回的 `sessionIds`；`removeTeamSessions` 的 where 扩到「本群 team ∪ 本团队名下任务会话」，子查询保证跨团队删不到；`in_progress` 任务跳过并 warn | `employee-rpc.ts#teamChatDelete`、`db/employee-store.ts#removeTeamSessions` |
| B12 会话枚举漏 `task` | `listActiveChatSessions` 的 SQL 纳入 `'task'`；`employee/chatSessions` 在 RPC 层滤掉 task，UI 口径不变（此前 B9 与链路 tab 的 task 过滤都因数据源没这类行而空跑） | `db/employee-store.ts`、`employee-rpc.ts` |
| B10 时钟回拨 | 两份 `nextTs` 合并到 `db/ts-clock.ts`：首次取号读 `MAX(created_at)` 播种，此后 `max(Date.now(), lastTs+1)`；chat/task 共用同一计数器 | 新增 `backend/src/db/ts-clock.ts`；改 `db/chat-store.ts`、`db/task-board-store.ts`（7 处取号） |
| B11 停用静默丢活 | `setStatus(disabled)` 保持「不拦」的设计，但扫所在团队统计名下 `pending` 任务，逐群发系统回执 + 补 `employee/disable-pending-tasks` 审计；回执失败只 warn | `employee-rpc.ts#setStatus` |
| B7 并发窗口 | ① `casUpdate` 改 `UPDATE ... RETURNING revision` 取影响行；② `dasep-storage` 的 `transaction` 加 promise 链排队 + `AsyncLocalStorage` 事务上下文，嵌套事务并入外层、外部读写排队 | `db/task-board-store.ts`、`dasep-storage/src/db/sqlite-app-db.ts` |

**验证方式**（不是“命令跑成功”，是断言行为）：临时 SQLite + 真实 DAO 跑一遍，脚本用完即删，不进仓库。结果：

- `[B1] 系统播报落库条数 1 { kind: 'human', name: '任务看板', content: '任务「演示任务」验收通过（张三）' }`
- `[B2] after=被删消息 → 返回 2 条（第一/第二）；before=被删消息 → 返回 1 条（第二条）；after=存活消息 → 0 条（确无新消息）`
- `[B3] 256 条已完成历史下新建 → 成功；在飞 256 条后新建 → 正确拦截「进行中的任务数已达上限 256」`

构建：`backend tsc --noEmit` 通过、`tsc -p tsconfig.json` 已重编 dist；`frontend vite build` 通过（dev 伺服 dist，不重建等于没改）。**dev 进程需重启**才会加载新后端代码。

B4 / B5 / B6 与 TC-215 的改动同样过了 `tsc --noEmit` 并重编 dist，但**只做了类型与代码路径核对，没有运行时验证**：这三条的入口都在 RPC 层（`taskRemove` / `teamChatSend` / `teamChatFollowup` / `teamChatTransfer`），要真跑需要 `pnpm dev:all` 起来走 e2e。建议的验证顺序：

1. `TC-215` 单分支版（群播报必达）——直接覆盖 B1 回归；
2. 造一条 T1→T2 依赖链，删 T1 → 应报「被 N 个任务依赖」而不是删掉；
3. 用非成员 `user:<uuid>` 调 `teamChatFollowup` / `teamChatTransfer` → 应报「你不是团队…成员」。

**仍未做**：只剩 O1～O7 的优化项（O8 已随 B10 完成）。B1～B12 十二条缺陷全部落地。

B7～B12 中，**B7、B9、B10、B12 已做运行时验证**（临时 SQLite + 真实 DAO，脚本用完即删，不进仓库）：

- `[B7-CAS] create revision=1 → claim 后 status=in_progress、revision=2；用旧 revision 再 claim → TEAM_TASK_STALE_REVISION（expected 1 / actual 2）`
- `[B7-TX] 两个并发事务结果 = A,B，两行都提交；回滚事务 rejected，回滚行消失、并发普通写入落库`
- `[B12] active 会话种类 = chat,task,task,team`、`含任务会话 = true`
- `[B9] 传 3 个 id（本群 team / 本群 task / 外群 task）→ 实际删 2 条`，剩余 `sess-chat`、`sess-foreign-task`
- `[B10] 库内旧消息 created_at = 1794223266502；新消息 = 1794223266503（大于库内最大值）；时间线末条 = 重启后第一条`

B8（`assertMemorySubject`）与 B11（`setStatus` 回执）在 RPC 闭包内，只做了类型检查；要真跑需要 `pnpm dev:all`：前者用不存在的员工 id 调 `memoryAddEntry` 应报「员工不存在」、群外员工 + teamId 应报「不是…成员」；后者给停用员工留一条 `pending` 任务，停用后群里应出现「…名下还有 1 条待认领任务」的系统回执。

**用例文档待同步**：TC-215 正文可去掉“缺陷期间双分支”的口径说明；新增 TC-282（任务上限只数在飞）、TC-283（删游标后轮询）、TC-286（伪造 senderId / 非成员发言）、TC-288（删除任务与依赖链）四条回归。
