# dasep-team — 团队运行时能力插件

**文档**：`docs/dasep/digital-employee.zh.md`（S9 / S11 / P2）

## 职责

团队运行时（roster + 持久 mailbox + 共享任务板），照抄 DSH `agent-team` 语义自建（不 import）。

## 已落地

| 阶段 | 能力 | 落点 | 说明 |
|---|---|---|---|
| S9 | roster 投影契约 | `dasep-common/src/digital-employee/roster.ts`（`projectRoster` 纯函数） | Lead / teammate（employee）/ human 投影，无 IO 可单测 |
| S9 | 名字永久不复用 | `dasep_roster_name` 表（`digital-employee-schema.ts`）+ DAO（`employee-store.ts` upsert 校验 / remove 登记） | 删除过的主体名不得重建（未删除同名自身更新允许） |
| S9 | roster IO | `dasep-employee` 模块 RPC `employee/roster` | 读库组装投影，前端 roster 视图消费 |
| S11 | 持久 mailbox 存储层 | `dasep_mailbox` 表 + `dasep-storage/src/db/mailbox-store.ts`（`createMailboxStore`）+ `dasep-common/src/digital-employee/mailbox.ts` 纯函数 | 不丢=queued 先落盘；不重=投递幂等；崩溃恢复=queued 重投、delivered 排除；上限 maxPending=64/maxBytes=65536 |
| S12 | 员工间消息运行时 | `dasep-employee/backend/src/employee-mailbox-service.ts`（send 校验→enqueue→投递进收件会话→markDelivered；失败留 queued）+ RPC `mailboxSend`/`mailboxRecover` + 启动 recoverPending + 前端「发消息」对话框 | 兄弟互发可达（用户代表操作：以员工 A 名义 → 员工 B）；DSH 不可达消息留队、重启恢复重投不丢不重 |
| S9/S11/S12 | 插件骨架 | `src/index.ts` | apply/onStart 预留，运行时随 P2 填充 |
| S13 | 共享任务板存储层 | `dasep_task` 表 + `dasep-storage/src/db/task-board-store.ts`（`createTaskBoardStore`）+ `dasep-common/src/digital-employee/types.ts`（`TeamTask`/`ITaskBoardStore`/`TEAM_TASK_STALE_REVISION`） | DAG（blockedBy 同团队）+ CAS（陈旧 revision 被拒）+ owner claim/释放/complete；上限 256；测试 8/8 |
| S14 | 任务板运行时 RPC + 前端任务卡片 | `dasep-employee` backend（`task*` 方法 + `taskBoardStore` 单例）+ frontend（团队详情面板任务板） | 任务状态/owner 可见；CAS 错误提示刷新 |
| S15 | TaskRouter：目标解析 → 子任务 DAG → 派发 | `dasep-common/task-router.ts`（`planGoalTasks`）+ backend（`taskPlan` 串行 DAG 创建 + `taskDispatch` mailbox kind='task' 派发）+ frontend（规划入口 + 派发控件） | 分解+派发闭环；dasep-workflow 骨架未实现，workflow 定义对接推迟 |
| S16 | 任务执行检查点（断点续跑/重试归因） | `dasep_task` 加 checkpoint/retry_count/last_error + DAO `progress`（CAS）+ RPC `taskProgress` + 前端进度记录/展示 | 中断后从任务单检查点续跑；失败归因/重试计数；复用 concurrency-and-tasks T 系列机制 |
| S17 | 市场团队示例端到端 | `scripts/e2e-market-team.mjs`（内联 seed + 全链路演示 + verdict 断言） | 一条命令跑通 任务→员工执行→汇总交付 |
| S18 | 团队聊天室 | `dasep_chat_message` + `chat-store` DAO + `teamChatList/teamChatSend` RPC + `dasep-component` TeamChat 组件（transport/sender 注入） | 团队群聊落 SQLite；游标分页；员工/真人可发言；组件可复用 |
| S18b | 员工模型选择 | `dasep_employee.model`（空=未设置）+ `setModel`（`provider:modelId` 校验）+ `employee/setModel` RPC + 员工卡片模型下拉（直读 `session/modelCatalog`）+ 会话装配 `session/selectModel`（失败 warn 降级） | 员工可选模型，不选=「模型与智能」默认；⚠️ selectModel 会顺带持久化 DSH 全局默认（DSH 行为） |
| S19 | 会议室 MeetingRoom | `dasep_meeting` + `dasep_meeting_transcript`（UUID）+ `meeting-store` DAO + `meeting-summary` 纯函数（行动项/表决/共识/纪要）+ RPC `meetingCreate/Get/Respond/Round/Close` + mailbox `notifyMeeting`（kind='notice' 投喂） | 多轮 transcript 落库；发言者校验（员工 active 且成员 / 真人 user:uuid 且成员）；轮次上限；收会出纪要+行动项；真实 LLM 纪要归 S23 后 |
| S20 | 会议室 UI | `dasep-component` MeetingRoom 组件 + useMeetingRoom hook + `meetingListByTeam` RPC + 前端团队详情面板内嵌（会议选择/创建/轮次分组 transcript/真人发言/推进轮次/收会纪要） | 多轮讨论可视化；真人发言者占位 user:local（真实 userId 归 S21）；员工发言由执行方回写 |
| S21 | 真人参与四入口 | ① 聊天室真人消息 mailbox `notifyTeamChat` 投喂员工 ② `approvalPending/approvalRespond` 对接 dasep-approval 授权问答 ③ `meetingStore.vote` + UI 投票按钮 ④ `interrupted_at` + `interrupt/resume/interruptState` RPC + 员工卡片叫停/恢复 | ①下达/发言 ②审批拦截 ③投票 ④叫停（只停当前轮，不删 inbox） |
| S22 | 审计双记 + 合规测试 | `dasep_audit` 表 + `audit-store` DAO + 全链路埋点（chat/mailbox/task/teamChat/meeting/interrupt/approval）+ `auditList` RPC；员工动作记 employeeId + 发起人 userId，真人动作记 userId | 只记元信息不落正文；员工/团队删除后审计行保留（不级联）；userId 占位 user:local（真实由壳注入） |
| S23 | 团队构建器 UI | backend `employee/upsert`（二次校验：model 格式/skill 引用硬拒/名字不复用）+ `employee/remove`（级联）+ 前端 5 步新建向导（基本信息/Skill 勾选/能力白名单/运行参数/确认·试聊）+ 卡片编辑/删除 | 前端只收集，判定全在服务端（越权能力被拦） |
| S24 | 团队配额 + 审计报表 | `quota.ts` 纯函数 + DAO 校验（成员/员工成员/task open 数/meeting 数超限拒）+ `teamUpsert` 收 quota + 前端团队对话框配额输入 + 审计报表对话框（员工维度/动作过滤/before 游标） | 超配额被拦；报表按员工可查；全局订阅门归 dasep-entitlement（当前骨架，接点未接） |

## 阶段边界

- spawnTeammate 运行时（具名 continuable 子代理 spawn）→ P2（名字不复用语义已由 DAO 承接）
- roster 挂 DSH 会话投影（SessionProjectionMap 同款）→ P2
- 员工**主动**给同事发消息的工具（员工侧 mailbox 工具，非 UI 代表操作）→ P2（UI 代表操作 S12 已通）

## 纪律

- 插件**不直连 dasep-storage**（context.types 约束：插件禁止自己 new 文件句柄或直连 dasep-storage）；
  读库一律经 `dasep-employee` 模块 RPC / 既有服务。
- 跨插件通信只经服务与事件（模块装配规范），不 import 兄弟插件源码。
