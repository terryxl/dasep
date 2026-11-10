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

> **2026-11-09 已落地**：上面 G1–G9 建议的 TC-272～TC-288 已全部写进用例文档新增的 §48（含前置、步骤、关键断言、失败判据）；§9 的 L1–L9 另补 TC-289～TC-297 九条生命周期回归。均**尚未执行**。G10 的「RPC → 用例矩阵」与 CI 检查仍未做。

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
| O1 | `employee-rpc.ts`（`teamChatSend` roster 构建 ≈1900-1928、`teamChatRoute` ≈2618-2626、`index.ts` Lead 意图消费者 ≈775-803） | 同一套「团队成员 ∪ 全库在职 = roster」实现**三份**，且每份都是 `employeeStore.get()` 逐人查（每次 3 条 SQL：主行 + skills + caps）。20 人团队 = 单条群消息 60+ 次查询；三份实现还已漂移（`teamChatRoute` 那份根本没做「∪ 全库」扩展，预演与实际派发口径不一致） | **已完成（2026-11-09）**：抽 `employee-roster.ts#buildTeamRoster({team, employeeStore, mode})` 为唯一实现，内部 `employeeStore.list()` 一次批量取（3 条 SQL，与人数无关），批量失败退回逐成员读；三处 call site 全部替换，`mode` 显式传入以保留各处口径 |
| O2 | `employee-rpc.ts:2457-2504`（`teamChatRunning`） | 一个 **GET** 接口每 3s 被每个打开的客户端调一次，内部做 2 次 `listByTeam(200)` + 对空闲员工执行 `markDeliveredByEmployee` 写操作 | 排空挪到后端 60s tick（与 SLA 同频）；查询接口保持只读，必要时加 3s 结果缓存。多端同时开会放大写放大 |
| O3 | `employee-rpc.ts:1510-1530`（`taskTimeline`） | 先 `auditStore.list({teamId, limit:200})` 再在 JS 里按 `detailJson.taskId` 过滤；200 条之外的事件直接丢失 | **已完成（2026-11-09）**：审计表加 `task_id` 列（`record()` 自动从 detailJson 抽取，历史 call site 无需改）+ `(task_id, created_at)` 索引；`taskTimeline` 改 SQL 过滤 + 游标翻页（上限 10 页），老行 `task_id IS NULL` 用 `detail_json LIKE` 兜底 |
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
- **2026-11-09 生命周期六组修复后的未验证项**：全量 e2e（`e2e/employee-*.e2e.ts`）仍未复跑，本轮只有 `pnpm typecheck` + `tsc` 重编 + 两组临时脚本断言（数据层 20 条、收口/叫停 10 条，跑完已删）；「管家收到 collect 意图后真的回一条总结」「管家按 approval 意图代批」需要真实模型跑群聊才看得出来；`pendingNudgeMinutes` 只验证了 DAO 与设置清洗，未经过一轮真实 tick；截断告警只验证了编译，未造 200+ 积压触发过。
- **e2e 复跑进度（2026-11-09 21:30 前后，环境多次重启干扰）**：`employee-robustness` 4 passed / 9 skipped / exit=0；`employee-task-board` 12 passed / 5 skipped / exit=0（TC-246 已按 L4 新口径改断言：后继被连带叫停 + 群播报，不再是「仍 pending」）。`employee-sla-watchdog` / `employee-pending` 两次跑到一半都遇到 `connect ECONNREFUSED ::1:1420`（用户重启 dev:all，日志里有对应 Ctrl+C 记录），**这两份尚未取得可信结果**，需在环境稳定后重跑。
- **e2e 最终结果（2026-11-09 22:30，环境 22:29 重启、加载 21:50 产物）**：`employee-sla-watchdog` + `employee-pending` 合并跑 **7 passed / 75 skipped / exit=0 / 8.0m**（TC-145a/145b/242/243/244/241/262 全绿）；`employee-task-board` + `employee-robustness` 合并跑 **16 passed / 14 skipped / exit=0 / 3.1m**（含 TC-246、TC-215）。四份 spec 至此全部 exit=0，无红用例。
- **本轮两个失败的真实原因（都不是本轮新引入的功能回归）**：① **TC-242** 挂在建员工那一步——`昵称「E2E昵称-157-60」与员工「E2E 真任务-1108-160157-60」的昵称重复`，是**测试数据污染**：昵称由 `name.slice(-6)` 派生（时间戳尾巴+两位随机），跨轮次会撞上前几次被 Ctrl+C 打断留下的员工；已把 `e2e/support/dasep.ts` 的昵称加独立随机段，复跑变绿。② **TC-241** 报「僵尸任务 activity_at 被动过」——**L11 第一版（连续 3 轮失败按任务处理）的直接后果**（`router.model` 为空 → 每条都失败 → 第 3 轮把 `E2E @小测 在不在` 当任务并进 SLA 评估，刷新了 `activity_at`，差值 ≈31min 恰好等于一次 ageTask 的 30 分钟档）。改口径后仍有一次红，根因是**用例自身不隔离**：僵尸与对照组共用同一个 owner，对照组被催 → 员工在群里回话 → `touchTaskActivity` 会刷新「自己名下所有 in_progress 任务」的 `activity_at`（群聊回复无法归因到具体任务，是既有口径），把僵尸顺带刷新了。已给对照组换独立员工（并 `addTeamMember` 入队），复跑变绿。
- **§8.1 日志的实地验证情况**：`标题判定模型不可用（本轮跳过，不写缓存，稍后重试）` 在 22:2x 的跑次里实时出现 7 条，`where=index.ts#apply().slaNonTask` 与字段正确；其余节点（`task_assign 执行完成` / `后继解锁扫描完成` / `员工交付已播报` / `收尾开始` / `管家收口跳过` / `连带叫停后继`）在这四份 e2e 里**没有被走到**，仍属「静态核对、未实测」。
- **L10/L11 的证据来源**：两条缺陷均由 `~/.dasep/logs/2026-11-09/app.log` 的重复异常定位（`消息所属团队不存在` 每分钟一条、`classifyIntent aborted` 紧跟 `标题不是任务 → 跳过催办`），修复后只做了 typecheck + 重编；**未用自动化用例或真实 tick 复现**，对应手工用例 TC-298 / TC-299 尚未执行。
- **§8.1 日志补全只做到部分实测**：`SLA：标题判定模型不可用…` 已在真实跑次里 grep 到（字段与 `where` 正确），但 `task_assign 执行完成` / `后继解锁扫描完成` / `员工交付已播报` / `收尾开始` / `管家收口跳过` / `连带叫停后继` 这几条对应的业务链（Lead 拆活、交付验收、管家收口）在现有 e2e 里没有被走到，仍是静态核对。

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

### 8.1 生命周期日志补全（2026-11-09，按 `employee-mailbox-service.ts` 口径）

口径统一为：`log().info/warn('中文结论（括号里写后果）', { where: '<文件>#<函数名>', fields: { 关键 id + 计数/原因 } })`；失败一律带 `error: String(err)`，不吞异常。只补**判断结论**与**静默返回**，不补「函数进来了」这类无信息噪声。

| 节点 | 文件 | 新增日志（grep 关键词） | 要回答的问题 |
| --- | --- | --- | --- |
| 群聊入口 → 派活 | `index.ts#apply().assign` | `群聊任务已认领并投喂`、`群聊任务落板但暂不投喂`、`Lead 意图已落板`（加 `assigned/proposed/gate`） | 这条群消息到底派了几条、哪条立即开工、哪条在等前置 |
| 改派支线（SLA 回收唤醒） | `index.ts#leadIntentTimer.reassign` | `改派回执播报失败` ×2、`改派前拉员工进团队失败`、`改派播报失败` | Lead 说 @ 了但群里没声，是播报挂了还是根本没改派 |
| 待开工老化（L5） | `index.ts#apply().pendingNudge` | `待开工催办失败回退 release 也失败`、`写节流戳失败`，单条 warn 带 `ownerId/dispatchState` | claim 成功但投喂失败时，任务有没有回退到待认领 |
| 交付 / 验收收尾 | `employee-task-settle.ts` | `员工交付已播报`、`验收通过收尾开始`、`人工结案收尾开始` | 交付/结案这条链有没有真的跑完（播报-解锁-收口） |
| 收口（L1） | `employee-task-settle.ts#notifyLeadCollect()` | `管家收口跳过：mailbox.notifyTaskIntent 未注入`、`…不属于群聊来源`、`…团队无 Lead`、`…批次数据不一致`、`管家收口暂缓：同批任务尚未全部结束`（带 `pendingIds`）、`…60s 去重窗口内已投喂过` | 「管家为什么没收到总结」的五种原因，各有一条日志 |
| 后继解锁 / 连带叫停 | `employee-task-settle.ts` | `后继已就绪但停在「待派发确认」`、`后继解锁扫描完成`（`unblocked/manual/proposedSkip/stillBlocked/skipped`）、`终止任务已连带叫停后继`（含 `dependentIds` 与原 `dispatchState`）、`终止任务无需连带叫停` | 串行链断在哪一环、叫停停了哪几条 |
| 派发确认 | `employee-task-settle.ts` | `派发确认已批准并开工`、`派发确认已驳回` | 草案最终是开了还是废了 |
| 工具拆活 | `employee-collab-tools.ts#tool:task_assign()` | `task_assign 执行完成`（`created/failed/pulled/awaitingApproval/deferred/undelivered/gate`） | Lead 自称派了 N 条，其中几条真叫醒了人 |
| 群聊定向派发 | `employee-rpc.ts#teamChatSend.assign` | `群聊定向派发回执播报失败` | 任务已投喂但群里没看到回执 |

> 说明：这些是**可观测性改造**，不改行为；`typecheck` exit=0、`tsc` 已重编 dist（21:39:02），但**没有**逐条在日志里验证过——需要重启后跑一轮真实群聊/任务链才能确认 `where` 与字段正确（已记入 §6）。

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

**仍未做**：只剩 O2、O5、O6、O7 四个优化项（O1/O3 已于 2026-11-09 落地，O4、O8 已随 B7/B10 完成）。B1～B12 十二条缺陷全部落地。

B7～B12 中，**B7、B9、B10、B12 已做运行时验证**（临时 SQLite + 真实 DAO，脚本用完即删，不进仓库）：

- `[B7-CAS] create revision=1 → claim 后 status=in_progress、revision=2；用旧 revision 再 claim → TEAM_TASK_STALE_REVISION（expected 1 / actual 2）`
- `[B7-TX] 两个并发事务结果 = A,B，两行都提交；回滚事务 rejected，回滚行消失、并发普通写入落库`
- `[B12] active 会话种类 = chat,task,task,team`、`含任务会话 = true`
- `[B9] 传 3 个 id（本群 team / 本群 task / 外群 task）→ 实际删 2 条`，剩余 `sess-chat`、`sess-foreign-task`
- `[B10] 库内旧消息 created_at = 1794223266502；新消息 = 1794223266503（大于库内最大值）；时间线末条 = 重启后第一条`

B8（`assertMemorySubject`）与 B11（`setStatus` 回执）在 RPC 闭包内，只做了类型检查；要真跑需要 `pnpm dev:all`：前者用不存在的员工 id 调 `memoryAddEntry` 应报「员工不存在」、群外员工 + teamId 应报「不是…成员」；后者给停用员工留一条 `pending` 任务，停用后群里应出现「…名下还有 1 条待认领任务」的系统回执。

### 优化项落地记录（2026-11-09）

**O1 花名册三处重复 + N+1** —— 新增 `backend/src/employee-roster.ts`：`buildTeamRoster({ team, employeeStore, mode })` 是唯一实现，内部先 `employeeStore.list()` 一次批量取（1 条主表 + 2 条关联查询，与人数无关），批量失败才退回逐成员 `get()`；`teamChatSend` / `teamChatRoute` / `index.ts` Lead 意图消费者三处全部改为调用它，`mode` 显式传入以保留各处口径（`teamChatRoute` 此前漏了「∪ 全库」扩展，预演与实际派发因此不一致，现已同口径）。运行时验证（6 名成员含 1 停用 + 5 名外部在职）：

- `[O1] team-only = 5 人`（停用成员被排除、外部员工不在内）`| SQL = 3`
- `[O1] team-and-all = 10 人 | SQL = 3`
- 旧实现 6 名成员 = 18 条 SQL，且人数越多线性增长；现在恒为 3 条。

**O3 `taskTimeline` 200 条截断** —— 审计表加 `task_id` 列（`AUDIT_SCHEMA_SQL` 建表即含；老库在 `ensureDigitalEmployeeSchema` 里照既有 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 先例幂等补列）+ `idx_dasep_audit_task (task_id, created_at)`。索引**不能**写在 `AUDIT_SCHEMA_SQL` 里——老库执行那段 `CREATE INDEX` 时列还不存在，会 `no such column` 把整个 ensure 打断（验证时踩到，已拆到补列之后）。`auditStore.record()` 在调用方不传 `taskId` 时用正则从 `detailJson` 的 `"taskId"` 自动抽取，所以既有上百个 `auditLog({ detailJson: JSON.stringify({ taskId, ... }) })` 调用点一处都不用改；`AuditEntry`/`AuditFilter`/`AuditRecord`/`AUDIT_COLS`/`rowToAudit`/`list()` 六处同步加列。`taskTimeline` 改为 SQL 过滤 + 游标翻页（200/页，上限 10 页），`approval/respond` 这类只带 `sessionId` 的事件仍单独补一页再按会话命中，最后按 id 去重、时间升序。运行时验证：

- `[O3] 升级前有 task_id = false | ensure 返回 changed = true | 补列后 = true | 索引 = true`（模拟老库：先建全表再 `DROP COLUMN`，重跑 ensure）
- `[O3] 自动抽取 task_id = true | record 返回 = true`
- `[O3] 第 1 页 = 200 | 第 2 页 = 52 | 合计 = 252`（1 claim + 250 progress + 1 条 `task_id` 为空的历史行；300 条任务二的审计未混入）
- `[O3] 历史行（task_id 为空）仍命中 = true`（兜底 `detail_json LIKE` 生效）

**用例文档待同步**：TC-215 正文可去掉“缺陷期间双分支”的口径说明；新增 TC-282（任务上限只数在飞）、TC-283（删游标后轮询）、TC-286（伪造 senderId / 非成员发言）、TC-288（删除任务与依赖链）四条回归。

### 生命周期落地记录（2026-11-09，L1–L9）

按用户确认的顺序 **L2 → L7 → L1 → L3 → L5+L8 → L4+L6+L9** 全部改完，`pnpm typecheck` 与 `tsc -p tsconfig.json` 均 exit=0，前端 `vite build` 成功（dev 走 `frontend/dist`，不 build 则改动不生效）。

> **注意（2026-11-09 20:47 复核）**：当时绿过一次；随后**另一个并行进行的功能**（`domain/team-provision/`：`contract.ts` 重写、`templates.ts` 被删）在 20:44–20:47 之间把仓库级 typecheck 打红，报错全部落在 `src/domain/team-provision/*`（`DEFAULT_TEAM_BUILDER_KEYS` / `TeamRoleTemplate` 已不再导出、`./templates.ts` 模块缺失、`draft-generator.ts` 一处 `unknown` 入参）。**本轮生命周期改动涉及的文件零诊断**；`tsc` 仍已把 `dist` 重新产出（`dist/index.js` 含本轮全部文案与回退逻辑）。上述红是那个功能自身的中间态，不在本轮范围内，未改动其代码。

- **数据层**：`dasep_task` 加 `result_summary` / `pending_nudge_at`；`dasep_lead_intent` 加 `intent_kind`（老库均走 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 幂等补列）。运行时验证 20 条断言全绿：两列存在、complete/submit 写入、acceptReview 保留、release 清空、`listStalePending` 命中超期且不误伤新任务、`markPendingNudge` 不碰 revision、三种 `intent_kind` 落库读回、老库删列后重跑 ensure 全部补回且历史意图默认 `task`。
- **收口/叫停逻辑**：另跑 10 条断言全绿——批次未全结束不投喂、全结束投喂一次且 `kind='collect'`、`fromId` 为管家自己、60s 内重复调用被去重、后继被连带叫停且终态 `cancelled`、重复调用不重复叫停。
- **文档同步（同日）**：用例文档新增 §48「覆盖缺口补齐与生命周期回归」——TC-272～TC-281 补 G1–G9 缺口、TC-282～TC-285 补并发/上限/时钟、TC-286～TC-288 补安全与依赖链、TC-289～TC-297 补 L2/L1/L3/L5/L8/L6/L4/L9/L7 九条生命周期回归；同时把 §24 与 TC-144 统一成九态（补「已转死信」、修正「已完整」笔误）、TC-158 拆成 158 / 158b（原来一号两场景）、TC-215 补「collect 意图不得派活」与「派发闸先看 dispatchState」两条判失败前置、附录补 3 条新口径（29–31）。26 条新用例**尚未执行**；`e2e/README.md` 已注明其未自动化。
- **未做/未验证**：全量 e2e 未复跑；`proposed` 串行批次需要真人逐条点头（与 `task_assign` 口径一致，但是产品取舍，已记在 §9 L3）；「管家收到 collect 后真能给出总结」「管家按 approval 意图代批」需要真实模型跑群聊才看得出来。

---

## 9. 任务生命周期专项审计（群聊 → 派活 → 督导 → 审批 → 交付 → 收口）

这一节按「一条任务从群里提出到结案」的实际代码路径走了一遍，只列**在源码里能对上**的问题。已确认健壮的部分先记下来，免得每次评审都重新怀疑：`revision` CAS、`(team_id, source_key)` 幂等、mailbox 唯一赢家投递、SLA 三段式只在评级翻转时动作、验收 72h 超时自动通过、求助 24h 超时恢复、授权 120min fail-closed 并群内回执、死信与 owner 失效回收——这些都已经在代码里成立。

### L1【P1 · 已修 2026-11-09】交付/验收之后，管家根本不会被唤醒——群里那句 `@Lead` 只是文本

- 证据：`employee-task-settle.ts:42-80` 的 `say()` 直接 `chat.send` 写群，不经过 `teamChatSend`，因此**不产生任何路由或投喂**；`leadMention()`（`:83-98`）只负责把 `@管家名` 拼进字符串。全仓 `notifyTaskIntent`（唯一「唤醒 Lead 并登记意图」的入口）只有四处调用：`employee-rpc.ts:2407`（群里无 @ → 投喂）、`employee-rpc.ts:2815`（转移给管家）、`index.ts:1372`（SLA 回收）、`index.ts:1439`（owner 失效）。**交付（`announceSubmitted`）、验收通过（`afterAccept`）、打回、死信、叫停，没有任何一处**投喂管家意图。
- 后果：管家只有在「人再发一条群消息」或「任务被回收」时才会看到这些事。用户要的「员工做完在群里发出来 + 通知管家收集结果 + 管家输出总结」目前只完成了前半句；后半句依赖人再去 @ 它一次。
- 修法：给 `leadIntentStore` 的 `source` 加 `collect` 值（表里已有 `source` 列），在 `announceSubmitted` / `afterAccept` / 死信 / 叫停 后投喂管家：「任务「X」已交付/验收通过，交付小结：…。请汇总该任务结论并在群里给出最终结论」。消费者按 `source='collect'` 走**只讨论不派活**分支（当前 `index.ts:856-924` 的「回复含 @ → 建任务」分支对 collect 意图必须禁用，否则管家一句「@某人 继续」会凭空再派一套活）。
- **落地（2026-11-09）**：`source` 列已有 `CHECK (chat, dm)` 约束不适合塞第三种值，改在 `dasep_lead_intent` 新增 `intent_kind TEXT NOT NULL DEFAULT 'task'`（老库幂等补列）；`lead-intent-store` 的 `LeadIntent.intentKind` 与 `createAwaiting` 入参同步，读回时映射 `task / collect / approval`。
  - 投喂侧 `employee-mailbox-service.ts` 的 `notifyTaskIntent` 加 `kind`；收口意图**不参与合并窗口**（并进派活意图会被当成新需求再拆一遍活），文案改写为「[任务收口·系统] …请给出最终结论…不要 @ 派新活」。
  - 触发点收敛在**服务层** `employee-task-settle.ts::notifyLeadCollect`（DAO 保持零服务依赖，不把 mailbox 拖进 `task-board-store`）：`afterAccept`（验收通过 / 72h 超时自动通过）、`afterComplete`（人工结案）、`employee-collab-tools.ts::announceAndUnblock`（reviewMode=off 的完成钩子）、tick 死信分支。批次按 `source_key` 前缀 `lead-intent:<intentId>:` 分组，**全部终态**才投喂一次；单任务即结算即投；60s 内存节流 + `markPendingNudge` 之外的失败只 warn（不阻断结算）。
  - 消费侧 `index.ts` Lead 意图消费者在解析 `mentions` 之后、改派/派活分支之前插入 `intentKind !== 'task'` 分支：回复清洗后以管家身份回发群聊 + 审计 `task/collect-summary`、`approval/lead-reply`，`markDone`，**绝不因 @ 建任务**。awaiting 超时兜底的回执也按 kind 分文案（收口失败不再引导「@ 指定员工」）。

### L2【P1 · 已修 2026-11-09】任务详情页的「完成」按钮不解锁后继、不播报

- 证据：`employee-rpc.ts:1287-1297` 的 `employee/taskComplete` 只做 `taskBoard.complete` + `bumpTaskCount` + 审计。而「解锁后继 + 播报」的唯一实现 `unblockDependents` 只有两个调用点：员工工具链 `employee-collab-tools.ts:392`（`announceAndUnblock`）和验收通过 `employee-rpc.ts:1330` / 超时自动通过 `index.ts:1114`（`afterAccept`）。前端 `TaskDetailPage.tsx:608` 的「完成」按钮在 `in_progress && reviewState !== 'submitted'` 时可见——也就是说这个按钮**正常可达**。
- 后果：真人替员工点「完成」后，`blockedBy` 引用它的后继任务永远停在 pending（`unblockDependents` 只认 `status='completed'` 的前置，没人再触发一次），群里也没有「已完成」的消息。串行链静默断在这里，且这种断法不报错、不催办。
- 修法：从 `afterAccept` 里拆一个 `afterComplete`（解锁 + 完成播报，不碰 `review_state`），`taskComplete`、`task/cancel` 之外的「人工结案」路径统一调它。回归用例：建 T1→T2 依赖，用 RPC 完成 T1，断言 T2 被 claim + 群里有播报。
- **落地（2026-11-09）**：`employee-task-settle.ts` 末尾新增 `afterComplete(deps, task, by?)`（播报「已完成 + 交付小结 + 结案人」→ `unblockDependents` → `notifyLeadCollect`），`employee-rpc.ts::employee/taskComplete` 调用它并写审计 `byHuman: true`。
  - 顺带修掉一处必踩的坑：`unblockDependents` 的 `actorEmployeeId` 从 `string` 放宽为 `string | null` —— 人工结案的任务可能没有 owner，而 `mailbox.dispatchTask` 内部 `requireActiveEmployee(fromId)` 要求在职员工 UUID；函数内退到 `actorEmployeeId ?? succ.ownerId` 兜底。

### L3【P1 · 已修 2026-11-09】「派发确认」闸只在 Lead 的工具里生效，群聊主路径直接开工

- 证据：`assignReviewEnabled`（默认 `true`）只在 `employee-collab-tools.ts:923`（Lead 的 `task_assign` 工具）里判断。而群聊主路径——管家意图消费者 `index.ts:889-896`——创建任务后**直接 `claim` + 投喂**；人类显式 @ 员工的路径 `employee-rpc.ts:2351-2354` 同样直接 claim。
- 后果：设置页把「派发前需确认」打开后，只有管家主动调工具才会产生「待派发」草案；管家在群里回一句「@小王 做这个」就直接开工了。安全开关的实际效果取决于入口，这比没有开关更危险（人以为自己设了闸）。
- 修法：`index.ts` 的建任务分支按 `assignReviewEnabled` 落 `dispatch_state='proposed'`（不 claim、不投喂），后续由 `taskDispatchReview` 放行；人类显式 @ 建议**不过闸**（人当场点名就是确认），但要在播报里写清「此任务未经派发确认，因由真人直接指派」——口径要显式，不能靠读代码才知道。
- **落地（2026-11-09）**：`index.ts` 群聊主路径建任务时按 `assignReviewEnabled` 落 `dispatch_state='proposed'`，**不 claim、不投喂**，并把草案数上抛：群播报改口为「已创建 N 个子任务，其中 M 条**待真人确认派发**，确认后才会叫醒 @某人」（原口径说「已指派」，而员工其实没收到——这是最容易出的假象）；审计 `detailJson` 补 `proposed`。
  - 人类在群里显式 @ 员工（`employee-rpc.ts::teamChatSend`）仍不过闸（人当场点名即确认），但新增一条回执「已直接派给『X』（真人在群里点名指派，不经过派发确认闸）」——例外必须在播报里写清。
  - 串行子任务同样逐条落 proposed：与 `task_assign` 工具的口径一致（每条都要点头），不会出现「批了第一条、后面偷偷开跑」。
  - **默认值改关（2026-11-09 二次调整，用户口径）**：`assignReviewEnabled` 的代码级默认从 `true` 改为 `false` —— 上一版"默认开 + 覆盖群聊主路径"会让开箱即用的每条群聊任务都停在「待派发」，人不在电脑前等于全员停摆（还会被 L5 每 30 分钟催一次）。现在：**默认不拦**，要人在派活前把关时到设置里显式打开；打开后的行为（群聊主路径也过闸、播报改口、真人 @ 不过闸）完全不变。同步改了 `task_assign` 的工具描述（它原来对 Lead 说"默认开"）、运行配置 `~/.dasep/dasep-desktop/config.yml` 里的既有 `true`（不改进程读到的仍是旧值，改默认等于没改）。

### L4【P2 · 已修 2026-11-09】叫停 / 死信不处理「下游被阻断」，群里也没有一句话

- 证据：`employee-rpc.ts:1240-1278` 的 `taskCancel` 只给负责人发任务会话 + `interruptTaskChat`，**不落群消息**、也不看谁依赖它；`index.ts:1475-1495` 的转死信分支同样只播报自己。`unblockDependents`（`employee-task-settle.ts:165-181`）明确把 cancelled / dead_letter 当作不能放行的前置。
- 后果：前置一叫停，后继就永久 pending——库里没人催（SLA 只管 in_progress），群里没人说，任务板只有一条静止的 pending。这正是「任务生命周期」里最容易烂尾的一种。
- 修法：cancel / dead-letter 后扫一次 `listByTeam` 找 `blockedBy.includes(id)` 的任务，群内点名管家「下游 N 条因前置终止无法开工，请重排或删除」；若 `autoRecycle` 关掉过，这条提示尤其必要。
- **落地（2026-11-09）**：新增 `employee-task-settle.ts::cancelDependentsOf(deps, task, reason)` —— 按 `blockedBy` 做**传递闭包**，把后继（含 proposed 的草案）一并 `cancel`（原因写明「前置任务『X』已终止，无法继续」），群内一条播报列出被连带叫停的标题；单条失败只 warn，重复调用幂等（已终态的不再动）。
  - 接入两处：`employee-rpc.ts::employee/taskCancel`（人工叫停，**同时补一条群播报**——此前只有库变化，真人以为活还在跑）、`index.ts` 死信分支（转死信后连带叫停 + 叫醒管家收口）。
  - 为什么必须连带：`unblockDependents` 明确不认 cancelled / dead_letter 前置，留着后继就是「永久 pending」，而且任何扫描都不会替它收尾。

### L5【P2 · 已修 2026-11-09】pending 任务没有老化提醒——只要没人认领，就永远没人管

- 证据：60s 巡检 tick（`index.ts:1047-1559`）只处理 `listPendingDispatch`（proposed 草案）、`listPendingReview`（待验收）、`listWaitingAsk`（求助）、`listInProgressForSla`（在飞）。**没有「pending 超过 N 分钟无人认领」这一档**。
- 后果：SLA 回收（`index.ts:1338`）与 owner 失效回收（`index.ts:1424`）都把任务退回 pending；`employee/taskRelease` 也是。管家如果没接住（停用、忙、判断失误），任务就静默悬空——不会催办、不会升级、不会进死信。前面那些回收机制等于把任务从「有人盯」变成了「没人盯」。
- 修法：tick 里加一档 `pending 且 (dispatch_state='approved' 或 NULL) 且 created_at/updated_at 超时`（阈值复用 `sla.escalateMinutes`），群内提示管家并写审计，用 `sla_state` 或新增 `nudge_at` 列做节流（评级翻转才动作，与现有 SLA 同款纪律）。
- **落地（2026-11-09）**：`dasep_task` 新增 `pending_nudge_at INTEGER`（老库幂等补列，纯旁路列、不参与 CAS）；DAO 加 `listStalePending(olderThanTs, limit)` 与 `markPendingNudge(id, at)`；设置新增 `task.pendingNudgeMinutes`（默认 30，`0` = 关闭，越界/笔误回默认）。
  - tick 分支：`proposed` → 群内提醒真人「已停在待派发确认超过 N 分钟，请到任务板确认或驳回」；已批准却仍是 `pending` → 说明投喂失败/员工没接到，**重新 claim + 投喂**并播报「已再次叫醒负责人，如持续无响应请在任务板换人」；无 owner 的交给人工。失败也写节流戳（串行链的 pending 会被误命中，claim 必然失败，不写就会每 60s 重试刷日志）。

### L6【P2 · 已修 2026-11-09】授权申请到达时没有任何推送——只有角标

- 证据：`employee-approvals.ts:305-321` 的 `listAll` 是纯读；请求创建侧在 `@dasep-ai/common` 的 approval registry 里，模块没有创建回调。唯一主动出群的是**超时**：`index.ts:422-448` 的 `onExpired`。
- 后果：员工点了需要真人确认的提权工具后，只能在任务板「审批」tab 里等人偶然看到；管家也不会被通知去代批低危项（`leadProxyEnabled` 默认 true，但没人告诉它有请求）。
- 修法：60s tick 里 `approvalService.list()` 与上一轮 id 快照做差集，新增条目按 `teamId` 发一条群播报（员工名/工具/任务/剩余 TTL），同时投喂管家一条 `approval` 意图（低危可代批、高危只提示「请真人在任务板确认」）。节流用内存 Set + 落一条审计即可。
- **落地（2026-11-09）**：tick 里新增「待授权 id 快照差集」——新增请求按 `teamId` 落群播报（员工/工具/原因/「超时未处理按拒绝执行」，带 `taskIds`），并按 `fault.leadProxyEnabled` 投喂管家 `intent_kind='approval'` 意图（文案要求它「符合策略直接代批并说明依据，否则回复请真人处理」，且明确不许 @ 派活）；写审计 `approval/request-announced`。
  - 首轮只建快照不播报（避免重启后历史 pending 一次性刷屏）；单条失败只 warn（面板仍可见）。消费侧与收口共用「只回发结论、绝不建任务」分支，审计单独记 `approval/lead-reply`。

### L7【P2 · 已修 2026-11-09】任务的「最终结论」没有落成字段，时间轴也查不到交付小结

- 证据：`employee-collab-tools.ts:553` 把 `summary` 写进 `checkpoint.note`（`stage='done'`）；`employee-rpc.ts` 的 submit/complete 审计只记 `chars`（`employee-collab-tools.ts:565-573`）。前端 `TaskDetailPage.tsx:416-419` 把它显示为「检查点」。
- 后果：交付小结一旦被下一次 `task/progress` 覆盖就没了；验收通过后没有任何地方能列出「这个任务最后交付了什么」。管家要做「任务完结输出总结」，数据源只有 checkpoint 这一处易失点。
- 修法：`dasep_task` 加 `result_summary TEXT`（照 O3 的 `PRAGMA table_info` + `ALTER TABLE ADD COLUMN` 先例），`submit()` / `complete()` 写入；任务详情页显示为「交付小结」，`taskTimeline` 与团队纪要优先读它。改动面比 L1 小，但它是 L1 的前提（管家要汇总，得先有可读的结论）。
- **落地（2026-11-09）**：`dasep_task.result_summary TEXT` + `TeamTask.resultSummary`；`ITaskBoardStore.submit/complete` 加可选 `summary` 参数，DAO 用「传了才拼列」的条件 SQL —— **历史调用点不传 summary 行为零变化**；`release`（退回待认领 = 这一轮交付作废）一并清空，`acceptReview` 保留；`task_complete` 工具把 summary 传进 submit/complete，`taskWire` 与前端 `TeamTaskWire` 增加 `resultSummary`，`TaskDetailPage` 在任务描述之后、最新进度之前显示「交付小结」。
  - 交付小结不再进 `checkpoint.note`（那里下一次 `task_progress` 就覆盖），但历史 `checkpoint` 仍原样展示，不迁移旧数据。
  - 运行时验证：complete / submit 写入、acceptReview 保留、release 清空、老库删列后重跑 ensure 补回，全部通过。

### L8【P2 · 已修 2026-11-09】督导三档都是「固定取 50 条 + 按最旧排序」，积压超过 50 条就出现监督盲区

- 证据：`index.ts:1108`（`listPendingReview(50)` 超时自动通过）、`index.ts:1139`（`listPendingDispatch(50)`）、`index.ts:1189`（`listInProgressForSla(50)`）、`index.ts:1467`（`listForFaultLoop(50)`）。`task-board-store.ts:721-728` 的 SLA 查询按 `activity_at ASC` 排序，而**已经标记过 stale/overdue 的任务仍然占着名额**（它们每轮都被重新评估，只是不动作）。
- 后果：在飞任务 > 50 时，排名 51 之后的任务永远不会被判级 → 不催办、不回收；待验收 > 50 时，靠后的永远不会自动通过。这属于「越忙越看不见」，且没有任何告警。
- 修法：查询改成 `CASE WHEN sla_state IS NULL THEN 0 ELSE 1 END, activity_at ASC`（没评估过的优先），上限提到 200；四类扫描共用同一个「本轮预算」常量，并在日志里记本轮扫描条数，便于判断是否被截断。
- **落地（2026-11-09）**：`listInProgressForSla` 排序改「未评级优先 + 最久未动」；`listInProgressForSla` / `listForFaultLoop` 上限放到 500（默认 100）；tick 里四类扫描 + 待开工老化统一用 `SUPERVISOR_SCAN_LIMIT = 200`（求助超时 `employee-task-ask.ts` 一并从 50 提到 200）。
  - **截断告警（同日补）**：`checkScanSaturation(label, rows)` —— 取满上限时打一次 warn「定时扫描「X」已取满 200 条，可能有未评估的积压（按最旧优先，下轮继续）」，同一档只在首次越界告警、回落即清标记（不每 60s 刷）；覆盖待验收 / 待派发确认 / SLA 在飞 / 失败回收 / 待开工五档。

### L9【P3 · 已修 2026-11-09】小问题两处

- `announceSubmitted`（`employee-task-settle.ts:105-114`）发的群消息**不带 `taskIds`**，前端无法把它渲染成任务卡片内链（同文件的 SLA 播报都带了）；`announceReviewed` 同理。
- 员工交付后验收通过时只有群消息 @ 负责人，没有像打回那样直投任务会话（`employee-rpc.ts:1332-1345` 只有 reject 直投）。群消息在任务会话里不一定会被员工下一轮看到，属于「告知可能丢失」，建议 accept 也发一句任务会话回执。
- **落地（2026-11-09）**：`announceSubmitted` / `announceReviewed` 文末都带上 `任务 <id>`（同名任务/一串子任务时能直接回任务板定位）；`employee/taskReview` 的 accept 分支补 `sendTaskChat`：「[验收通过] 『X』已通过验收（备注）…这条任务到此结束，不用再改」，与 reject 对称，失败只 warn（库里已置 accepted）。

### L10【P1 · 已修 2026-11-09】awaiting 意图超时兜底：团队没了就永远重试，意图永不终态

实证（`~/.dasep/logs/2026-11-09/app.log`，每分钟一条）：

```
[dasep-employee-store] 单条 awaiting 超时兜底失败（下轮重试）：Error: [dasep-storage] 消息所属团队不存在: 3845361a-...
```

`index.ts` 的 stale 分支顺序是 `chatStore.send()` → `incAttempt()` → `markFailed()`。团队被删（或换库、e2e 清理）后 `send` 抛「消息所属团队不存在」，异常在 `markFailed` 之前被 catch，于是 `attempts` 永不增长：

- `listAwaitingOlderThan(..., intentMaxAttempts)` 按 attempts 过滤 → 这条意图每次都命中 stale 列表；
- 每 60s tick 重跑一次 → 日志无限刷、审计里永远有一条「处理中」的意图；
- 叫停/授权超时的语义也失效：员工/真人得不到任何回执，面板上这条永远挂着。

**落地**：catch 里区分两种终态并**强制收口**——① `String(err)` 含「团队不存在/团队已删除」→ 说明回执永远发不出去，直接 `incAttempt + markFailed`，审计 `lead-intent/timeout-orphan`；② 其它错误累计到 `intentMaxAttempts` → 同样置终态，审计 `lead-intent/timeout-unreplied`。两条都带 `attempts / missingTeam / error(前 200 字)`，`markFailed` 自身失败只 warn 下轮再试。改完不再有「无限重试」路径：最多 3 轮必然终态。

### L11【P1 · 已修 2026-11-09】SLA 标题判定把「模型失败」当成「不是任务」并永久缓存 → 一次抖动，这个任务永久无人催

实证（同日志）：`classifyIntent() 失败：模型生成失败（终止原因：aborted）` 紧跟 `SLA：非任务型标题判定 intent=chat source=fallback` 与 `标题不是任务 → 跳过催办`。`router.model` 为空（壳侧回落全局默认，模型不可用时直接 abort）时每条都走这条路径。

原逻辑 `titleIntent = probed ?? 'chat'` + `slaTitleIntent.set(task.id, titleIntent)`：**判不出来被写成结论并缓存**。一次超时/解析失败就把该任务永久归为闲聊，之后再也不会催办、也不 release，SLA 看门狗对它彻底失明——正是「监督链断掉」最隐蔽的一种。

**落地**（2026-11-09 二次修正，见下方「实测回退」）：

- `probed === null` 不再等于 `chat`：**本轮跳过、不写任何结论缓存**，也不改任务任何字段；只用 `slaProbeNextAt` 做 10 分钟任务级节流，避免同一批任务每 60s 重复烧模型；
- 判定成功则清掉节流戳；非空结论照旧缓存（不重复烧模型）；
- 确定性快筛 `looksLikeTask` 仍在模型之前，真任务根本不进模型路径；
- 日志：`SLA：标题判定模型不可用（本轮跳过，不写缓存，稍后重试）`（带 `taskId/title/retryInMs`），成功后 `SLA：非任务型标题判定 source=llm`。

**实测回退（第一版落地被判错）**：第一版写成「连续 3 轮失败 → 按任务处理」，理由是「宁可误催一次，也不静默失守」。跑 `employee-sla-watchdog` 时 TC-241 当场抓到反例——`config.yml` 的 `router.model` 为空，模型**长期**不可用，第 3 轮（21:47:58）把历史僵尸标题 `E2E @小测 在不在` 判成任务并刷新了 `activity_at`（`expected 1794230111728 / received 1794231968000`，差 ≈31min），直接违反用户定的「非任务型历史僵尸任务一字不动」。结论：模型不可用时**必须什么都不做**——宁可不催，也不改历史数据；「静默失守」由日志显式告警兜底，而不是靠猜结论。

**未覆盖**：`router.model` 长期不可用时，标题含派活动词的真任务不受影响（走确定性快筛），但标题隐晦的真任务会在这段时间内不被催办——这是已知取舍，日志里有每 10 分钟一条的告警可查。无单测，靠 TC-241 / TC-299 间接覆盖。

### 建议实施顺序

| 顺序 | 项 | 状态 | 理由 |
| --- | --- | --- | --- |
| 1 | **L2** 人工完成不解锁 | 已完成 | 一行入口级修复，直接堵住「串行链静默断」，不涉及产品取舍 |
| 2 | **L7** 交付小结落列 | 已完成 | 是 L1 的数据前提，且改动面小（一个列 + 两处写入 + 一处展示） |
| 3 | **L1** 交付后唤醒管家收口 | 已完成 | 需要新增意图类型与「只讨论不派活」分支，是用户明确要的能力 |
| 4 | **L3** 派发闸统一入口 | 已完成 | 涉及产品口径（人类 @ 是否过闸），要先定口径 |
| 5 | **L5 + L8** 督导补盲 | 已完成 | 同一 tick 同一类改动，一起做省一次回归 |
| 6 | **L4 + L6 + L9** | 已完成 | 播报类补全，收益可感知但不动主流程 |
| 7 | **L10** awaiting 意图超时兜底 | 已完成 | 日志实证的无限重试，直接让意图永远收不了口 |
| 8 | **L11** SLA 标题判定失败缓存 | 已完成 | 一次模型抖动就永久停催，是「监督静默失守」最隐蔽的一类 |

> 2026-11-09 收尾：六组全部落地并通过 typecheck / 编译 / 两组运行时断言；L8 的截断告警同日补齐；用例文档已新增 §48（TC-272～TC-297，26 条，未执行），并把 TC-144 改成九态、TC-158 拆为 158 / 158b、TC-215 补上「collect 意图」与「派发闸」两条观察项。剩下的只有全量 e2e 复跑与需要真实模型的两条（collect 总结 / approval 代批）。
>
> 同日追加（L10/L11，来自重启后 app.log 的真实异常）：超时回执在团队被删后无限重试、意图永不终态；SLA 标题判定把「模型失败」永久缓存成「不是任务」，一次抖动即永久停止催办。两处已修 + 重编，详见下方 L10/L11。
