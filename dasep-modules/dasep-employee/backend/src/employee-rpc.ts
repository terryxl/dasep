/**
 * 数字员工模块 RPC channel（走 dasepRPC：自定义 channel，非 DSH 官方 @Remote）。
 *
 * channel 名 `dasep-employee` + 方法表 `<namespace>/<method>`（employee/list、get、
 * team/list、get、skill/listInstalled）。经 dasep-core 的 `registerModuleChannel` 挂到
 * `/api/dasep-employee/*`；前端用 dasep-common 的 `createDshRpc().call('dasep-employee/employee/list', …)`。
 *
 * ⚠️ 契约归属：channel/方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），**不放进 dasep-common**——数字员工是完全独立的模块。领域类型（Employee/Team）
 * 在 @dasep-ai/common/digital-employee（共享层）。
 *
 * F1 阶段只暴露**只读**方法（员工/团队列表、已安装 skill 清单）；写方法（upsert/remove/
 * addMember 等）方法常量已预留（前端契约同源），handlers 随对应阶段挂载
 * （S9 团队 CRUD / S23 构建器 upsert），不在本文件实现。
 */
import type { ModuleRpcMethods } from '@dasep-ai/core'
// 任务产物页（2026-10-30）：扫团队工作空间里任务开工后新写出的文件
import { readdir, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join as pathJoin, relative as pathRelative, sep } from 'node:path'
import { projectRoster, planGoalTasks, parseMentions, normalizeCapabilityAllowlist, unknownCapabilities, stripSkillOwnedTools, TEAM_PROMPT_MAX_CHARS, lintTeamPrompt, auditTeamPromptPolicy } from './domain/index.ts'
// 删主任务连带子任务（2026-11-27）：与前端 TaskBoard.groupTasks 同一判据，弹框/真删共用
import { collectTaskSubtree } from './domain/task-subtree.ts'
// 能力白名单「在册」校验真源（与服务端权限矩阵同一份：config/permission-matrix.json，mtime 缓存）
import { loadPermissionMatrix } from '@dasep-ai/common'
import { EMPLOYEE_COLLAB_TOOL_ALL } from './collab-contract.ts'
// 群聊 Router（2026-11-03）：L0 判定链 / 文案 / L1 输出解析（纯函数）+ L1 服务。
// 2026-11-09：无 @ 消息的分流决策与即时回执文案也是纯函数（口径可单测）。
import { resolveL0, unresolvedMentionLabels, isStatusQuery, isDeicticStatusQuery, pickDeicticTask, formatDeicticTaskStatus, type TaskStatusRef, isAcknowledgement, formatMultiTargetHint, formatNoOwnerHint, formatMentionOverQuoteHint, formatUnavailableHint, describeRunningFor, resolveNoMentionDispatch, formatNoMentionReceipt, classifyIntent, MAX_TASK_RETRY, isBareOptionAnswer, shouldContinueReplyToPreviousSpeaker, isNonTaskDirective } from './domain/index.ts'
import type { TeamChatRouterService } from './team-chat-router-service.ts'
import type { IInboxQueueStore } from './domain/index.ts'
import { type IEmployeeStore, type ITeamStore, type ITaskBoardStore, type IChatMessageStore, type IMeetingStore, type IAuditStore, type AuditEntry, type AuditRecord, type MemoryCostRow, type EmployeeInput, type EmployeeDetail, type TeamDetail, type RosterProjection, type RosterNameClaim, type TeamTask, type TeamTaskCheckpoint, type ChatMessage, type Meeting, type MeetingTranscript, type MeetingPolicy, type MeetingSummary, type IEmployeeSessionStore, type EmployeeSession } from './domain/index.ts'
import { type ISkillStore, type ImBindingWire, type ImChannelId, type ImBindingTargetKind, listPendingApprovals, respondApproval, type ApprovalAskView, type ApprovalOutcome, getDefaultLogger, logCatch, splitQuotes, validateFrequency } from '@dasep-ai/common'
import type { IImBridgeStore } from './db/index.ts'
import type { EmployeeSessionService, EmployeeChatOpenResult, EmployeeInterruptResult, EmployeeSessionRestartResult } from './employee-session-service.js'
import { isAbsolutePath } from './collab-contract.js'
import { defaultEmployeeWorkspace, defaultTeamWorkspace, ensureDir, workspacesRoot } from './workspace-defaults.js'
// 2026-12-04：团队工作区的全行业通用骨架 + WORKSPACE.md（幂等 scaffold）。
import { scaffoldTeamWorkspace } from './workspace-layout.js'
import { normalizeAttachments } from './employee-session-service.js'
import type { EmployeeMailboxService, EmployeeMailboxSendResult } from './employee-mailbox-service.js'
import type { EmployeeRunningTurnRegistry } from './employee-running-turns.js'
import { matchTeamMemberForGoal, matchEmployeesForGoal } from './employee-matcher.js'
import type { MatchScore } from './matching.js'
// 2026-12-01：真人 @ 指派「这个人擅不擅长」的是非题（能力域交集，见 domain/capability-domain.ts）。
// 与「没人指定时挑谁」的 scoreEmployee（相对排序、含负载/成功率）是两件事，不要混用。
import { capabilityFit } from './domain/capability-domain.ts'
import { taskRefsOf } from './domain/task-ref-routing.ts'
// 2026-12-07：引用任务 +「重试/继续」空指令 → 复活原任务，不新建（goalFromIntentText 同源词表）。
import { isRetryDirective, isRetryDirectiveWithMention, pickRetryOriginTask } from './lead-intent-assignee-chooser.ts'
// 2026-12-08：引用「已收回任务」+「重试」→ 弹复用原任务的负责人选择框（处置器装配在 index.ts）。
import { getTaskRetryChooserHook } from './employee-task-retry-chooser-hook.ts'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { createDmChatService } from './dm-chat-service.ts'
import { afterAccept, afterComplete, announceReviewed, approveAndStart, cancelDependentsOf, rejectDispatchWithNote, type TaskSettleDeps } from './employee-task-settle.ts'
import { buildTeamRoster } from './employee-roster.ts'
import { answerAsk, type TaskAskDeps } from './employee-task-ask.ts'
import { reassignTask, type ReassignResult, type TaskReassignDeps } from './employee-task-reassign.ts'
// 发件人身份常量（系统回执零 UUID / 本机真人尾号 1）：chatStore 对 human 强制 user:<uuid>，
// 收尾动作与 RPC 必须用同一组值（2026-11-09 单点化，修「系统播报落不了群」）。
import { SYSTEM_USER_ID, LOCAL_HUMAN_USER_ID } from './employee-identity.ts'
// 审计报告页「token消耗」：读 host 的 token 用量账本并按任务聚合
import { aggregateTaskUsage, readSessionUsage, type TaskUsage } from './task-usage.js'
// 删群时清理该群的记忆目录（TEAM.md + 各成员的 <employeeId>.md）；移出成员时**不**清理
import { removeTeamStateDir, removeEmployeeStateDir } from './employee-state-store.ts'
// P1-4 记忆治理（人工编辑优先于蒸馏重写）：列条目 / 编辑 / 删除 / 清空蒸馏段 / 锁定状态 / 解锁
import {
  readDomainMemory,
  readDomainLock,
  appendDomainEntry,
  editDomainEntry,
  deleteDomainEntry,
  clearDomainDistill,
  unlockDomain,
  type MemoryGovernDomain,
} from './employee-state-store.ts'
// 长期记忆·自动蒸馏（2026-11-01）：手动触发蒸馏（群/群员工/员工三作用域）
import { distillScopes, getDistillLlm } from './employee-memory-distill.ts'
// 长消息摘要兜底（P0-3b）：单条超长群聊消息由摘要 LLM 提炼要点替代硬截断投喂
import { summarizeLongMessage } from './team-chat-digest.ts'
// P0-5：记忆面计费归集（复用既有 auditStore 通道落 memory/* 事件）。
import { recordMemoryBilling, MEMORY_BILLING_ACTIONS } from './memory-billing.ts'
// 资源根「资源目录」设置：生效路径回显（设置页）+ 保存后立即失效缓存
import { defaultResourceRoot, employeeStateRoot, employeeWorkspacesRoot, invalidateResourceRootCache, resourceRootDir } from './resource-root.ts'

/** 数字员工 RPC channel（与 plugin.manifest.yml 的 backend.rpc.channel 同源）。 */
/** 运行时日志（module backend 无 ctx logger；进程默认 logger 落 .dasep）。 */
const log = () => getDefaultLogger('dasep-employee.rpc')

/** 空技能工具集（`skillOwnedTools` 未注入时的缺省：不剔除技能工具）。 */
const EMPTY_SKILL_TOOLS: ReadonlySet<string> = new Set<string>()

export const EMPLOYEE_CHANNEL = 'dasep-employee' as const

/** 方法命名空间（信封 method 形如 `<channel>/<namespace>/<method>`）。 */
export const EMPLOYEE_NS = 'employee' as const

/** 方法常量（前端 `createDshRpc().call(\`${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/list\`, …)` 同源）。 */
export const EMPLOYEE_METHODS = {
  // ---------- F1 只读 ----------
  employeeList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/list`,
  employeeGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/get`,
  teamList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamList`,
  teamGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamGet`,
  // 2026-11-25：群设定 ↔ 实际权限漂移审计（只读；P4-a）
  teamPromptAudit: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamPromptAudit`,
  skillListInstalled: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/skillListInstalled`,
  // 2026-11-09：一句话建团队（预览只出草案，提交才在单事务里落库）
  teamDraft: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamDraft`,
  teamProvision: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamProvision`,
  // ---------- S6 员工会话（chat/open 幂等可继续；send 随 S7 注入装配挂载） ----------
  chatOpen: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatOpen`,
  chatGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatGet`,
  chatClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatClose`,
  // P1 会话选择器：某员工全部会话（含已归档），按最近活跃倒序
  sessionList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/sessionList`,
  // ---------- 会话隔离：本库全部「员工↔DSH会话」的 sessionId（新建任务侧栏/浮层据此剔除） ----------
  employeeSessionIds: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/sessionIds`,
  /** 会话标题（隔离落地）：员工会话标题写 dasep.db，host dasep-meta 检出员工会话时也分流到这里 */
  employeeSessionSetTitle: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/sessionSetTitle`,
  chatSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatSend`,
  // ---------- 单聊零模型本地应答（2026-11-12）：问候类不提交 session/prompt，DSH 里没有这一轮，
  //            前端切页/刷新就丢；落一份 dasep_dm_reply 记录，回显时按时间插进消息流。 ----------
  dmReplyAppend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/dmReplyAppend`,
  dmReplyList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/dmReplyList`,
  // ---------- S9 roster 投影 ----------
  roster: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/roster`,
  // ---------- 聊天窗口聚合（左侧「任务」tab：单聊 + 群聊按最近活跃排序） ----------
  conversations: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/conversations`,
  // ---------- S12 员工间消息（mailbox 转发路由） ----------
  mailboxSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxSend`,
  mailboxRecover: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxRecover`,
  // ---------- S14 共享任务板（DAG + CAS + owner；RPC 挂载，前端任务卡片数据源） ----------
  taskCreate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskCreate`,
  taskList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskList`,
  taskUpdate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskUpdate`,
  taskClaim: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskClaim`,
  taskRelease: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRelease`,
  taskComplete: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskComplete`,
  taskRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRemove`,
  // ---------- S16：任务执行检查点（进度/失败记录，CAS 保护；断点续跑/重试载体） ----------
  taskProgress: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskProgress`,
  // ---------- S18 团队聊天室（协作消息落 SQLite dasep_chat_message；单聊仍走 DSH） ----------
  teamChatList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatList`,
  teamChatSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatSend`,
  // 群聊多选删除（2026-11-01）：真人批量删除聊天室消息（硬删行；employee/human 消息都可删）
  teamChatDelete: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatDelete`,
  /** 群聊删除后清会话映射（2026-11-02）：DSH 会话已由宿主桥删掉，这里只清本库 team 维度行。 */
  teamChatForget: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatForget`,
  /** 群聊推理链路（2026-11-04）：按团队拉各成员群会话的镜像消息（投喂/回复），链路 tab 数据源。 */
  teamChatChain: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatChain`,
  // ---------- 执行中追加（2026-10-30）：查运行中员工 / 追加消息排队进运行会话（queue） ----------
  teamChatRunning: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatRunning`,
  teamChatFollowup: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatFollowup`,
  /** 群聊叫停（2026-11-06 方案 A）：打断本团队运行中员工的当前轮（cancelTurn + 摘运行登记）。 */
  teamChatInterrupt: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatInterrupt`,
  // ---------- 群聊 Router（2026-11-03）：路由预演 / 手动转交 / 待办队列视图 ----------
  teamChatRoute: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatRoute`,
  teamChatTransfer: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatTransfer`,
  teamChatQueue: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatQueue`,
  // ---------- S18b 员工模型选择（空串 = 未设置 → 装配用「模型与智能」默认；非空 = <provider>:<modelId>） ----------
  employeeSetModel: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/setModel`,
  // ---------- S19 会议室：多轮 transcript 注入成员会话 → 共识判定 → 纪要 + 行动项 ----------
  meetingCreate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingCreate`,
  meetingGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingGet`,
  meetingListByTeam: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingListByTeam`,
  meetingRespond: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingRespond`,
  meetingRound: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingRound`,
  meetingClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingClose`,
  // ---------- S21 真人参与四入口 ----------
  // ① 叫停/恢复：真人/Lead interrupt 员工当前轮（不删 inbox）；resume 解除
  employeeInterrupt: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/interrupt`,
  employeeResume: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/resume`,
  employeeInterruptState: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/interruptState`,
  // ③ 会议投票（meetingPolicy.allowVote=true 时成员投 同意/反对/弃权，落 transcript 表决行）
  meetingVote: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingVote`,
  // ② 审批拦截（对接 dasep-approval 进程内授权问答：员工会话写操作被 skill-guard 拦下的
  //    pending 授权，真人经此处查看/回应；结果回员工执行 allowed-once/rejected）
  approvalPending: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/approvalPending`,
  approvalRespond: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/approvalRespond`,
  // ---------- S22 审计双记 ----------
  auditList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/auditList`,
  // ---------- S25 IM 桥接绑定（外部会话键 ↔ 员工/团队；映射落 dasep_im_binding） ----------
  imBindings: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imBindings`,
  imBind: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imBind`,
  imUnbind: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imUnbind`,
  /** 默认档（不绑定）时的目标解析：绑定优先 → 名字/昵称匹配员工 → null。 */
  imResolveText: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imResolveText`,
  // ---------- S15 TaskRouter：目标解析 → 子任务 DAG 创建（派发随 S15b mailbox task 落） ----------
  taskPlan: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPlan`,
  taskDispatch: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskDispatch`,
  // ---------- 任务板改版（2026-10-30）：查看页任务轴 + 产物页 ----------
  /** 任务执行轴（查看页）：任务快照 + 相关审计事件（task/* + 该任务会话的 approval/respond） */
  taskTimeline: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskTimeline`,
  /** 任务产物（产物页）：团队工作空间里任务开工（claimedAt，缺省 createdAt）之后新写出的文件 */
  taskArtifacts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskArtifacts`,
  /** 历史产物（任务板「发布任务」左侧）：按筛选目标=群/员工/全部，扫对应工作空间全量文件（mtime 倒序） */
  workspaceArtifacts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/workspaceArtifacts`,
  /** 任务 token 用量（审计报告页「token消耗」列）：taskId → 各会话累计（host 用量账本） */
  taskTokenUsage: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskTokenUsage`,
  /** 任务执行历史（2026-11-26）：每一次执行（第几次/谁跑的/哪条会话/起止/结果/失败原因） */
  taskAttempts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskAttempts`,
  /** 任务执行次数（2026-12-05）：批量统计，任务板列表「执行 N 次」 */
  taskAttemptCounts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskAttemptCounts`,
  // ---------- 交付验收（2026-11-01）：待验收列表 + 通过/打回 ----------
  /** 待验收任务（看板「待验收」区 / 侧栏角标）。 */
  taskPendingReview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingReview`,
  /** 验收：`decision='accept' | 'reject'`（打回必须带 reason —— 员工只看得见这句话）。 */
  taskReview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskReview`,
  // ---------- 派发确认（2026-11-01）：待派发列表 + 批准/驳回 ----------
  /** 待派发任务（Lead 拆出、等真人点头的草案；看板「待派发」区 / 侧栏角标）。 */
  taskPendingDispatch: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingDispatch`,
  /** 派发确认：`decision='approve' | 'reject'`（驳回必须带 reason —— Lead 只看得见这句话）。 */
  taskDispatchReview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskDispatchReview`,
  // ---------- 求助等待（2026-11-01）：员工卡住挂起 + 真人答复 ----------
  /** 等待答复的任务（面板显示「他在等什么」；真人在此直接答）。 */
  taskPendingAsk: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingAsk`,
  /** 答复求助：恢复任务 + 直投员工会话（等待那段从计时里剔除）。 */
  taskAnswerAsk: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskAnswerAsk`,
  /**
   * 四类待办的一次性汇总（2026-11-01）：待派发 / 待答复 / 待授权 / 待验收 + 提醒开关。
   *
   * 为什么要有这条：待办提醒是**全局巡检**（模块 activate 就起，与人在哪个页面无关），
   * 每轮打四个列表接口就是每分钟四次往返；而「要不要提醒」还得再读一次设置。
   * 合成一条之后，一轮只要一个往返，且四个数字**同一次取**——分开取会出现「派发已减、
   * 验收还没加」的中间态，提醒就会凭空多出一条。
   */
  taskPendingSummary: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingSummary`,
  // ---------- 改派（2026-11-01）：真人换负责人（pending 换人 / in_progress 交接） ----------
  /**
   * 改派任务。`pending` 只换人；`in_progress` 是交接（投喂双方 + 打断前负责人）。
   *
   * 与 `taskUpdate` 分开：改内容与换人的代价完全不同（见 `employee-task-reassign.ts` 顶部）。
   */
  taskReassign: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskReassign`,
  // ---------- P4/S32 选型匹配（给目标文本 → 推荐的员工 Top-N） ----------
  match: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/match`,
  // ---------- 预留写方法（随阶段挂载；常量先定，前端契约同源） ----------
  employeeUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/upsert`,
  employeeRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/remove`,
  /** 删除前影响预览（只读；弹框逐项列出会删的会话/目录/文件与保留项）。 */
  employeeRemovePreview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/removePreview`,
  teamRemovePreview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamRemovePreview`,
  taskRemovePreview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRemovePreview`,
  employeeSetStatus: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/setStatus`,
  teamUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamUpsert`,
  teamRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamRemove`,
  teamAddMember: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamAddMember`,
  teamRemoveMember: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamRemoveMember`,
  // ---------- G1（2026-11-01）常驻职责（Routine）：定时 / 事件触发 ----------
  routineList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineList`,
  routineUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineUpsert`,
  routineRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineRemove`,
  routineToggle: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineToggle`,
  // ---------- T10（2026-11-01）事件工单层：摄取 / 问询 / 巡检 ----------
  /** 手动推一条来源事件（面板、测试、内部转发共用；webhook 走同一条 ingest）。 */
  ticketIngest: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/ticketIngest`,
  /** 待答问询（`<ticket-ask>` 按钮的数据源）。 */
  ticketAskPending: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/ticketAskPending`,
  /** 答复问询（幂等：重复答复不会派两次工）。 */
  ticketAskAnswer: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/ticketAskAnswer`,
  /** 工单面板：在办工单 + 谁在等多久 + 策略版本。 */
  ticketSurvey: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/ticketSurvey`,
} as const

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${field} 必须为非空字符串`)
  }
  return value.trim()
}

/** P1-4：记忆治理域校验（self / team / team-member）。 */
function requireDomain(value: unknown): MemoryGovernDomain {
  if (value === 'self' || value === 'team' || value === 'team-member') return value
  throw new Error('domain 必须为 self / team / team-member 之一')
}

/** P1-4：非负整数校验（条目序号）。 */
function requireInt(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} 必须为非负整数`)
  }
  return value
}

function requireRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('expectedRevision 必须为正整数')
  }
  return value
}

function requirePatch(value: unknown): { title?: string; description?: string | null; blockedBy?: string[]; writeScopes?: string[] } {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('patch 必须为对象')
  const p = value as Record<string, unknown>
  const out: { title?: string; description?: string | null; blockedBy?: string[]; writeScopes?: string[] } = {}
  if (p.title !== undefined) out.title = requireString(p.title, 'patch.title')
  if (p.description !== undefined) {
    if (p.description !== null && typeof p.description !== 'string') throw new Error('patch.description 必须为字符串或 null')
    out.description = p.description
  }
  if (p.blockedBy !== undefined) {
    if (!Array.isArray(p.blockedBy) || !p.blockedBy.every((x) => typeof x === 'string' && x.trim() !== '')) {
      throw new Error('patch.blockedBy 必须为非空字符串数组')
    }
    out.blockedBy = p.blockedBy.map((x) => x.trim())
  }
  if (p.writeScopes !== undefined) {
    if (!Array.isArray(p.writeScopes) || !p.writeScopes.every((x) => typeof x === 'string')) {
      throw new Error('patch.writeScopes 必须为字符串数组')
    }
    out.writeScopes = p.writeScopes as string[]
  }
  return out
}

/**
 * 字符串数组校验（undefined = 不传不更新本字段）。
 * `maxItems`/`maxLen` 给出时额外做长度与去重清洗（P4 语义标签用；既有调用点不受影响）。
 */
function requireStringArray(value: unknown, field: string, maxItems?: number, maxLen?: number): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every((x) => typeof x === 'string' && x.trim() !== '')) {
    throw new Error(`${field} 必须为非空字符串数组`)
  }
  const cleaned = value.map((x) => x.trim())
  if (maxLen !== undefined && cleaned.some((x) => x.length > maxLen)) {
    throw new Error(`${field} 单项长度不得超过 ${maxLen} 字`)
  }
  const unique = [...new Set(cleaned)]
  if (maxItems !== undefined && unique.length > maxItems) {
    throw new Error(`${field} 最多 ${maxItems} 项（已去重后 ${unique.length} 项）`)
  }
  return unique
}

/** 已安装 skill 清单的 wire 形状（供前端勾选；不暴露 installPath 等内部字段）。 */
export interface InstalledSkillWire {
  name: string
  description: string
  whenToUse: string | null
  /** 是否允许模型自主派发；false = 仅人工在「/」引用（与聊天弹出层同款「仅人工」标记）。 */
  modelInvocable: boolean
  /** 来源：bundled / official / team / community / user（内置技能标「内置」）。 */
  source: string | null
}

/**
 * 四类「等人点头」待办的汇总（`employee/taskPendingSummary` 的返回）。
 *
 * 这四类合起来就是侧栏角标的数字，也是待办提醒的比较基准：**同一份口径**，
 * 面板、角标、提醒三处才不会各说各的。
 */
export interface PendingSummary {
  /** 待派发：Lead 提了草案等人批准。 */
  dispatch: number
  /** 待答复：只数 `asked_to='human'` 的求助（Lead 自己的由它回）。 */
  ask: number
  /** 待授权：执行期工具授权挂起。 */
  approval: number
  /** 待验收：员工已交付。 */
  review: number
  /** 提醒开关（`employeeModule.task.notifyPending`）：false 时前端不弹，但仍然会拿到数字。 */
  notify: boolean
  /**
   * 降级标记（2026-11-03）：某一类计数查询失败、按 0 兜底时为 true。
   *
   * 前端**必须**据此跳过这一轮的「增量比较」：失败那轮少报 → 下一轮恢复后数字突然变大，
   * 会被当成「新增待办」再弹一次（巡检的纪律是「只在增加时提醒」，抖一下就重复弹 = 逼人关提醒）。
   */
  degraded?: boolean
}

/** 任务一次执行的 wire 形态（前端「任务详情 · 执行历史」区块）。 */
export interface TaskAttemptWire {
  /** 同任务内第几次执行（1 起） */
  attemptNo: number
  employeeId: string | null
  /** 负责人姓名（员工已删则 null；UI 回退显示 id 前缀） */
  employeeName: string | null
  /** 当次执行的 DSH 会话（可据此打开「模型调用过程」） */
  sessionId: string | null
  startedAt: number
  /** null = 还在跑 */
  endedAt: number | null
  /** null = 还在跑 */
  outcome: 'ok' | 'error' | 'stopped' | 'truncated' | null
  error: string | null
  /** claim=认领开工 / retry=自动重试 / redispatch=重派 */
  source: string
}

/** 聊天窗口聚合项（左侧「任务」tab 数据源；kind=chat 单聊 / team 团队聊天室）。 */
export interface EmployeeConversation {
  kind: 'chat' | 'team'
  /** chat = 员工 id；team = 团队 id */
  id: string
  title: string
  lastActiveAt: number
  lastMessage: string | null
  /** chat = 员工启停状态；team = 'group'（群聊无启停） */
  status: 'active' | 'disabled' | 'group'
}

/** 任务产物 wire 单条（相对扫描根的路径 + 大小 + 修改时刻）。 */
export interface TaskArtifactItem {
  /** 相对扫描根的路径（统一 `/` 分隔；扫描根外的绝对路径原样返回） */
  path: string
  /** 字节 */
  size: number
  /** 文件 mtime（epoch ms） */
  mtime: number
}

/**
 * 产物分组（2026-10-30）：一个任务可能有多条会话/多个扫描根。
 * - `session`：该任务 task 会话落库的 cwd。2026-11-27 起 = **群根**（与群聊会话同一根），
 *   所以也按任务开工时间做 mtime 过滤，不把同群其它任务的产物算进来。
 * - `team-fallback`：老会话 cwd 未落库 → 回落团队 workspace_path + 同样的 mtime 过滤。
 */
export interface TaskArtifactGroup {
  root: string
  /** team-history/employee-history = 历史产物：工作空间全量文件（不按任务开工时间过滤）。 */
  source: 'session' | 'team-fallback' | 'team-history' | 'employee-history'
  items: TaskArtifactItem[]
  /** 该根扫描失败时的原因（items 为空）；正常为 null */
  note: string | null
}

/** `employee/taskArtifacts` 返回值：分组列表 + 整页级提示（没有可扫目录时给引导文案）。 */
export interface TaskArtifactsResult {
  groups: TaskArtifactGroup[]
  note: string | null
}

/** 产物扫描时跳过的目录（依赖/版本库/隐藏目录都不是任务产物）。 */
const ARTIFACT_SKIP_DIRS = new Set(['node_modules', '.git', '.svn', 'dist', 'build', '.workbuddy', '.dasep'])

/**
 * 递归扫工作空间，取 mtime ≥ sinceMs 的文件（任务开工后新写出的 = 产物）。
 * 深度限 4 层、总量限 300 个（够看产物清单，不拖垮大工作空间）；单文件 stat 失败跳过。
 */
async function listWorkspaceFiles(root: string, sinceMs: number, limit = 300): Promise<TaskArtifactItem[]> {
  const out: TaskArtifactItem[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (out.length >= limit || depth > 4) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (err) {
      // 目录读不到（权限/已删）→ 当作无产物（最佳努力：该目录产物缺失，不影响其它目录）
      log().warn('工作空间目录读取失败（按无产物处理）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#listWorkspaceFiles.readdir', fields: { dir, error: String(err) } })
      return
    }
    for (const e of entries) {
      if (out.length >= limit) return
      const full = pathJoin(dir, e.name)
      if (e.isDirectory()) {
        if (ARTIFACT_SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue
        await walk(full, depth + 1)
      } else if (e.isFile()) {
        try {
          const st = await stat(full)
          if (st.mtimeMs < sinceMs) continue
          const rel = pathRelative(root, full)
          out.push({
            path: (rel === '' ? e.name : rel).split(sep).join('/'),
            size: st.size,
            mtime: Math.round(st.mtimeMs),
          })
        } catch (err) {
          // 单文件 stat 失败不影响整体（最佳努力：跳过该文件）
          log().warn('工作空间文件 stat 失败（跳过该文件）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#listWorkspaceFiles.stat', fields: { full, error: String(err) } })
        }
      }
    }
  }
  await walk(root, 0)
  out.sort((a, b) => b.mtime - a.mtime)
  return out.slice(0, limit)
}

/**
 * 组装数字员工方法表（注入员工/团队 store、skill store 与员工会话装配服务）。
 * handlers 全部为 RPC 信封里的 handler：入参 `payload.args`，返回任意 JSON 值。
 */
/** 群聊推理链路（2026-11-04）：一条镜像消息（dasep_session_message 行的 wire 形态）。 */
export interface TeamChatChainMessage {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  sender: string | null
  seq: number
  createdAt: number
}

/**
 * 历史轮次准入锚点（2026-11-08）：一条「本群员工消息」。
 * 老版本群里 @ 员工走员工单聊 / 任务会话，这些会话没有 team 隔离标记；
 * 前端用它做「文本指纹 + 时间窗」精确匹配，只回放在本群真实产生过的轮次，
 * 员工私聊 / 别的群的轮次一律不进群链路。
 */
export interface TeamChatChainAnchor {
  /** 群消息落库时间（ms）。 */
  at: number
  /** 消息正文前 240 字（含推理原文标记），前端归一化后取前 40 字比对。 */
  text: string
}

/** 群聊推理链路：一个成员的一条会话镜像链（按会话分组；lastActiveAt 倒序由服务端排好）。 */
export interface TeamChatChainSession {
  employeeId: string
  sessionId: string
  lastActiveAt: number
  messages: TeamChatChainMessage[]
  /**
   * 会话类型（2026-11-04 补）：`team` = 群聊专用会话（chatKind='team'）；
   * `task` = 本团队名下任务的任务会话（chatKind='task'，sessionKey=taskId）。
   * 群里 @ 成员的需求经常被 Lead/Router 转成任务 → 回复经任务会话播报进群
   * （flushEmployeeReplyToChat 闸门只放行 team/task），这类回复在群聊专用会话里查不到 ——
   * 不把任务会话算进来，成员的群内回复就没有链路可拉（实报：小丽答了话、链路 tab 只有管家的）。
   *
   * 2026-11-08 补 `history`：11-03~11-07 群里 @ 员工的回复走的是员工单聊 chat 会话，
   * 或任务已被清库的 task 会话（sessionKey 在任务表里查不到），上面两条过滤都命中不了。
   * 这类会话只按「本群消息锚点」准入，前端严格按锚点挑轮次，不整条会话回放。
   */
  chainKind: 'team' | 'task' | 'history'
  /** `chainKind='task'` 时的任务标题（前端链路条目标注归属用）；team/history 会话为 null。 */
  taskTitle: string | null
  /** `chainKind='history'` 时该员工在本群的消息锚点；其余会话不带。 */
  anchors?: TeamChatChainAnchor[]
}

/**
 * 后台自动注入到员工单聊的消息前缀（不是真人在聊天框里敲的）。
 *
 * 典型来源：Lead 选择框闭环回执（lead-intent-assignee-chooser）、任务收口系统汇总、会议提醒。
 * 这些消息会让员工模型自动回一轮，进而推进会话 updatedAt —— 侧栏把它算成「未读绿点」，
 * 但真人根本没错过任何对话。2026-12-04 实报：管家单聊很久没人说话，却一直亮绿点。
 */
const AUTO_INJECTED_MESSAGE_PREFIXES: readonly string[] = [
  '[团队讨论·',
  '[任务收口·系统]',
  '[会议提醒·',
]

interface ChatSessionMessageLike {
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  createdAt: number
}

/**
 * 取「最新一轮后台自动注入问答」里最后一条消息的 createdAt；没有自动轮次返回 0。
 *
 * 判据：user 消息命中自动前缀 → 开启自动轮；后续所有非 user 消息（assistant / tool / system）
 * 都算这一轮；遇到真人 user 消息立即收口，之后的回复不再算自动。
 */
export function lastAutoReplyAt(messages: readonly ChatSessionMessageLike[]): number {
  let autoRun = false
  let last = 0
  for (const m of messages) {
    if (m.role === 'user') {
      autoRun = AUTO_INJECTED_MESSAGE_PREFIXES.some((p) => m.content.startsWith(p))
      continue
    }
    if (autoRun && m.createdAt > last) last = m.createdAt
  }
  return last
}

export function employeeChannelMethods(
  employeeStore: IEmployeeStore,
  teamStore: ITeamStore,
  skillStore: ISkillStore,
  sessionStore: IEmployeeSessionStore,
  sessionService: EmployeeSessionService,
  rosterLoader: () => Promise<RosterNameClaim[]>,
  mailboxService: EmployeeMailboxService,
  taskBoardStore: ITaskBoardStore,
  chatStore: IChatMessageStore,
  meetingStore: IMeetingStore,
  auditStore: IAuditStore,
  imBridgeStore?: IImBridgeStore,
  leadIntentStore?: import('./db/index.ts').ILeadIntentStore,
  employeeMarketStore?: import('./db/index.ts').IEmployeeMarketStore,
  /** 员工授权聚合（任务板「等待授权」区块 / 归属 enrich；缺省时退回裸 pending 列表）。 */
  approvalService?: import('./employee-approvals.js').EmployeeApprovalService,
  /** 运行中轮次登记（「执行中追加」：teamChatRunning/teamChatFollowup 读；mailbox 写。缺省 = 两接口报空/回落）。 */
  runningTurns?: EmployeeRunningTurnRegistry,
  /** G1（2026-11-01）：常驻职责（Routine）DAO。缺省 = 四个 routine 方法抛「未装配」。 */
  routineStore?: import('./domain/index.ts').IEmployeeRoutineStore,
  /** T10（2026-11-01）：事件工单运行时。缺省 = 四个 ticket 方法抛「未装配」（不影响其它功能）。 */
  ticketService?: import('./ticket-service.ts').TicketService,
  /** P0-2：群聊历史摘要缓存。缺省 = 删消息不主动失效（下次投喂按边界自愈）。 */
  digestStore?: import('./domain/index.ts').ITeamDigestStore,
  /** 群聊 Router L1（2026-11-03 建，2026-11-09 降为兜底）：只在管家不可用 / 投喂失败时判一次归属；缺省 = 兜底不参与。 */
  teamChatRouter?: TeamChatRouterService,
  /** 群聊 FIFO 待办队列（2026-11-03）：员工忙时纯 @ 新需求入队。缺省 = 只做续轮/派发，不出队列视图。 */
  inboxQueue?: IInboxQueueStore,
  /** 群聊推理链路（2026-11-04）：会话维度消息镜像 DAO。缺省 = teamChatChain 返回空链。 */
  sessionMessages?: {
    listBySession(
      sessionId: string,
      options?: { before?: string; after?: string; limit?: number },
    ): Promise<{ id: string; sessionId: string; role: 'user' | 'assistant' | 'system' | 'tool'; content: string; sender: string | null; seq: number; createdAt: number }[]>
  },
  /**
   * 2026-11-12：单聊「零模型本地应答」DAO。缺省 = 两个接口抛「未装配」，
   * 前端问候回执退化为「本次会话内可见」（不崩，但切页会丢 —— 与修复前一致）。
   */
  dmReplyStore?: import('./db/index.ts').IDmReplyStore,
  /**
   * 2026-11-14：删除级联清理（员工/群/任务）。缺省 = 只删业务行（与修复前一致，日志 warn）：
   * 会话 jsonl、投影缓存、workspace 目录都会留下孤儿。
   */
  purge?: import('./employee-purge.ts').EmployeePurge,
  /**
   * 2026-11-26 用户口径：技能包声明的工具并集（host 从 skill-pack.json 算）。
   * 写库链路（员工 upsert / 市场模板采纳）用它把技能工具从能力白名单里剔除 ——
   * 技能工具的唯一来源是「员工选了哪个技能」，装配时动态并入，不进库、不进下拉。
   * 缺省（壳桩未装配）→ 不剔除（历史行为，不阻断保存）。
   */
  skillOwnedTools?: () => ReadonlySet<string>,
): ModuleRpcMethods {
  /** S22 审计落库：写操作成功后记一条员工动作审计（双记 employeeId + 发起人 userId）。
   *  审计失败不阻断业务（附带责任），仅 warn。detailJson 只记非敏感元信息。 */
  const auditLog = (entry: AuditEntry): void => {
    auditStore.record(entry).catch((err) => {
      logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'auditLog' }, err, { action: entry.action })
    })
  }
  /**
   * 单聊分流服务（2026-11-07）：桌面 `employee/chatSend` 与 IM 私聊桥 `ctx.dasepEmployeeApi.chatSend`
   * 共用**同一份**判定链，避免两个入口判出不同的 intent。详见 dm-chat-service.ts 文件头。
   */
  const dmChat = createDmChatService({
    sessionService,
    teamStore,
    taskBoardStore,
    auditStore,
    teamChatRouter,
    leadIntentStore,
  })
  /** S22 发起真人 userId：RPC 显式透传，缺省占位 user:local（真实 userId 由壳装配注入，S22 后）。 */
  const callerUserId = (args: Record<string, unknown>): string =>
    typeof args.userId === 'string' && args.userId.trim() !== '' ? args.userId.trim() : 'user:local'
  /**
   * 交付验收的收尾依赖。
   *
   * 与员工侧的 `task_complete` 共用**同一份实现**（`employee-task-settle.ts`）—— 群聊播报、
   * 依赖解锁、验收通知都只有一份，否则「员工打勾会解锁下游、人点通过不会」这种裂缝迟早出现。
   */
  const settleDeps: TaskSettleDeps = {
    taskBoard: taskBoardStore,
    chat: chatStore,
    teams: teamStore,
    employees: employeeStore,
    mailbox: mailboxService,
  }
  /**
   * 求助/答复的窄依赖（与员工工具、tick 共用 `employee-task-ask.ts`）。
   *
   * 比工具侧多一个 `sendToTaskChat`：**真人不是员工**，走 mailbox 会被
   * `requireActiveEmployee` 当成「发件人不存在」拒掉，真人答复必须直投会话。
   */
  const askDeps: TaskAskDeps = {
    taskBoard: taskBoardStore,
    chat: chatStore,
    teams: teamStore,
    employees: employeeStore,
    mailbox: mailboxService,
    sendToTaskChat: (employeeId, taskId, text) => sessionService.sendTaskChat(employeeId, taskId, text),
  }
  /**
   * 改派依赖（与工具侧无共享：改派只有真人入口）。
   *
   * 两个可选能力都来自会话服务：`sendTaskChat` 通知双方、`interruptTaskChat` 停住前负责人。
   * 打断是这套动作里唯一有「破坏性」的一步 —— 它会取消他正在跑的那一轮，
   * 所以只在 `in_progress` 交接时调用（pending 换人不涉及）。
   */
  const reassignDeps: TaskReassignDeps = {
    taskBoard: taskBoardStore,
    teams: teamStore,
    employees: employeeStore,
    chat: chatStore,
    sendToTaskChat: (employeeId, taskId, text) => sessionService.sendTaskChat(employeeId, taskId, text),
    interruptTaskChat: (employeeId, taskId) => sessionService.interruptTaskChat(employeeId, taskId),
  }
  /**
   * A4（2026-10-31）会议发言人姓名服务端定案。
   *
   * 成员/在职校验其实已在数据层（`dasep-storage` 的 assertTeamSpeaker：员工存在+在职+团队成员，
   * 真人必须是 `user:<uuid>` 且为该团队成员）——**这里补的是展示名**：此前 `speakerName` 完全由
   * 客户端自报，任何调用者都能用别人的名字写进会议纪要（纪要可信度归零）。
   * 员工路径一律取库里的 name；真人路径保留客户端值（真人姓名没有权威来源，仅作展示）。
   */
  const resolveSpeakerName = async (
    speakerKind: 'employee' | 'human',
    speakerId: string,
    declared: string,
  ): Promise<string> => {
    if (speakerKind !== 'employee') return declared
    try {
      const emp = await employeeStore.get(speakerId)
      return emp?.name ?? declared
    } catch (err) {
      // 取库失败不阻断发言（数据层已校验过存在性），退回客户端值。
      log().warn('发言人姓名解析失败（退回客户端值）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#resolveSpeakerName', fields: { speakerId, error: String(err) } })
      return declared
    }
  }
  /**
   * 系统回执 / 本机真人两个发件人常量 2026-11-09 抽到 `employee-identity.ts`：
   * 收尾动作（employee-task-settle）也要用同一组值，留在工厂闭包里它够不到，只能复制。
   */

  /** 调用者真人身份归一（与群聊发言同口径）：合法 `user:<uuid>` 且非系统零 UUID 才认，
   *  否则落到本机占位身份。追加 / 转交 / 发言三个入口必须用同一套判定，否则会出现
   *  「发言被拒、追问却能进群」的口径裂缝（2026-11-09 修）。 */
  const resolveHumanSenderId = (callerId: string): string =>
    /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(callerId) && callerId !== SYSTEM_USER_ID
      ? callerId
      : LOCAL_HUMAN_USER_ID

  /**
   * 记忆治理面的主体校验（2026-11-09）：employeeId 必须是真实员工；给了 teamId 还要求
   * 团队存在、且该员工确实在这个团队里。
   *
   * 为什么需要：路径穿越已由 `employee-state-store.ts#safeId`（只放行 `[A-Za-z0-9_-]`）挡住，
   * 但 RPC 之前只做 `requireString` —— 传一个不存在的（格式合法的）id 也会在状态根下
   * `mkdir` 出一套幽灵目录/文件，审计记录还挂着这个假身份，事后无法追溯到底是谁的记忆。
   */
  const assertMemorySubject = async (employeeId: string, teamId: string): Promise<void> => {
    const emp = await employeeStore.get(employeeId)
    if (emp === undefined) throw new Error(`员工不存在：${employeeId}`)
    if (teamId === '') return
    const team = await teamStore.get(teamId)
    if (team === undefined) throw new Error(`团队不存在：${teamId}`)
    const isMember = team.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId)
    if (!isMember) throw new Error(`「${emp.name}」不是团队「${team.name}」的成员，无法读写该群的成员记忆`)
  }

  const assertHumanMember = (team: TeamDetail, senderId: string): void => {
    if (senderId === LOCAL_HUMAN_USER_ID) return
    if (team.members.some((m) => m.memberType === 'human' && m.userId === senderId)) return
    log().warn('群聊发言被拒：真人不是该团队成员（A3）', {
      where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#assertHumanMember',
      fields: { teamId: team.id, senderId },
    })
    throw new Error(`你不是团队「${team.name}」的成员，无法在该团队聊天室发言`)
  }

  /** G1：routine DAO 取用（未装配 → 明确报错，不静默返回空列表骗前端「一条都没有」）。 */
  const requireRoutineStore = (): import('./domain/index.ts').IEmployeeRoutineStore => {
    if (routineStore === undefined) throw new Error('常驻职责 DAO 未装配（模块尚未初始化完成）')
    return routineStore
  }
  /** T10：工单运行时取用（未装配 → 明确报错；工单层挂了不能伪装成「零工单」）。 */
  const requireTicketService = (): import('./ticket-service.ts').TicketService => {
    if (ticketService === undefined) throw new Error('工单运行时未装配（模块尚未初始化完成，或装配失败）')
    return ticketService
  }
  return {
    'employee/list': async (): Promise<EmployeeDetail[]> => employeeStore.list(),
    // S27 数字员工市场：listMarket（模板商品 + 采纳态）；adoptFromMarket（采纳=复制模板建员工）
    'employee/listMarket': async (): Promise<import('@dasep-ai/common').MarketItemRecord[]> => {
      if (employeeMarketStore === undefined) throw new Error('数字员工市场未就绪')
      return employeeMarketStore.listMarket()
    },
    'employee/adoptFromMarket': async (args): Promise<{ ok: true; employeeId: string; name: string }> => {
      if (employeeMarketStore === undefined) throw new Error('数字员工市场未就绪')
      const id = requireString(args.id, 'id')
      const template = await employeeMarketStore.getMarket(id)
      if (template === undefined) throw new Error(`市场模板不存在：${id}`)
      // 员工名永久不复用：模板名冲突 → 自动加序号（网络推广 → 网络推广 2/3…）
      const existing = await employeeStore.list()
      const taken = new Set(existing.map((e) => e.name))
      let name = template.name
      let suffix = 2
      while (taken.has(name)) {
        name = `${template.name} ${suffix}`
        suffix += 1
      }
      const created = await employeeStore.upsert({
        name,
        role: template.role,
        persona: template.persona,
        model: template.model === '' ? undefined : template.model,
        capabilityAllowlist: stripSkillOwnedTools(
          template.capabilityAllowlist,
          skillOwnedTools === undefined ? EMPTY_SKILL_TOOLS : skillOwnedTools(),
        ),
        // P4(S32)：模板语义标签复制到员工 —— 否则市场采纳的员工没有标签，选人只能靠关键词兜底。
        capabilityTags: template.capabilityTags ?? [],
        marketTemplateId: template.id,
      })
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'employee/market-adopt', target: created.name, detailJson: JSON.stringify({ marketId: template.id, marketName: template.name }) })
      log().info('员工已从市场采纳创建', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#adoptFromMarket', fields: { employeeId: created.id, name: created.name, marketId: template.id } })
      return { ok: true, employeeId: created.id, name: created.name }
    },
    'employee/get': async (args): Promise<EmployeeDetail> => {
      const id = requireString(args.id, 'id')
      const item = await employeeStore.get(id)
      if (!item) throw new Error(`员工不存在：${id}`)
      return item
    },
    /**
     * 长期记忆·手动蒸馏（2026-11-01，测试 / 按需触发）。
     * 把一段对话文本蒸馏进状态 md 的 `## 自动蒸馏` 段——员工 SELF.md 必蒸馏；
     * 给了 teamId 额外蒸馏群 TEAM.md 与该员工在群里的 `<employeeId>.md`。
     * 受长期记忆开关门控（关闭 → 抛错）。返回实际写入了的作用域列表。
     */
    'employee/distillMemory': async (args): Promise<{ scopes: string[] }> => {
      const llm = getDistillLlm()
      if (llm === null) throw new Error('LLM 服务未就绪，无法蒸馏（请确认模型已配置）')
      const employeeId = requireString(args.employeeId, 'employeeId')
      const text = requireString(args.text, 'text')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const scopes = await distillScopes({
        distillLlm: llm,
        employees: employeeStore,
        sessionStore,
        teams: teamStore,
        taskBoard: taskBoardStore,
        employeeId,
        teamId: teamId === '' ? undefined : teamId,
        text,
        // P0-5：手动蒸馏 LLM 成本落 memory/distill（估算口径）。
        onBilling: (b) =>
          recordMemoryBilling(auditStore, {
            action: MEMORY_BILLING_ACTIONS.distill,
            actorKind: 'employee',
            employeeId: b.employeeId,
            userId: callerUserId(args),
            teamId: b.teamId,
            kind: b.kind,
            inputChars: b.inputChars,
            outputChars: b.outputChars,
          }),
      })
      log().info('长期记忆蒸馏已完成（手动触发）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#distillMemory', fields: { employeeId, teamId: teamId || null, scopes: scopes.length } })
      return { scopes }
    },
    'employee/teamList': async (): Promise<TeamDetail[]> => teamStore.list(),
    'employee/teamGet': async (args): Promise<TeamDetail> => {
      const id = requireString(args.id, 'id')
      const item = await teamStore.get(id)
      if (!item) throw new Error(`团队不存在：${id}`)
      return item
    },
    /**
     * 2026-11-25（P4-a）：群设定与实际权限的漂移审计。
     *
     * 只读、不改任何东西：把群设定里「只读 / 不许发布」这类**明确否定式声明**
     * 与群 sandboxMode、成员 sandboxMode、成员能力白名单对一遍，冲突就回告警。
     * 不做硬拦截——设定是人写的中文，硬解析会误杀；让老板在设置页看见"说的和给的不一致"就够了。
     */
    'employee/teamPromptAudit': async (args): Promise<{ issues: import('./domain/team-prompt.ts').TeamPromptPolicyIssue[] }> => {
      const id = requireString(args.id, 'id')
      const team = await teamStore.get(id)
      if (!team) throw new Error(`团队不存在：${id}`)
      const memberNames: import('./domain/team-prompt.ts').TeamPromptAuditMember[] = []
      for (const m of team.members) {
        if (m.memberType !== 'employee' || !m.employeeId) continue
        const emp = await employeeStore.get(m.employeeId)
        if (!emp) continue
        memberNames.push({
          name: emp.name,
          sandboxMode: emp.sandboxMode,
          capabilities: emp.capabilityAllowlist,
        })
      }
      return { issues: auditTeamPromptPolicy(team.teamPrompt, { teamSandboxMode: team.sandboxMode, members: memberNames }) }
    },
    'employee/skillListInstalled': async (): Promise<InstalledSkillWire[]> => {
      const skills = await skillStore.list()
      // 返回全部已登记技能（不再按 enabled 过滤），与聊天输入框「/」弹出层口径对齐：
      // 员工向导里应能看到并可勾选所有技能；引用时的硬拒（enabled=0 视为缺失）由装配层负责。
      return skills.map((s) => ({
        name: s.name,
        description: s.description,
        whenToUse: s.whenToUse ?? null,
        modelInvocable: s.invocation?.modelInvocable !== false,
        source: s.source,
      }))
    },
    // ---------- S9 roster 投影（Lead/teammate/human + 名字占用；roster 视图数据源） ----------
    'employee/roster': async (): Promise<RosterProjection> => {
      const [teams, employees, nameClaims] = await Promise.all([
        teamStore.list(),
        employeeStore.list(),
        rosterLoader(),
      ])
      return projectRoster(teams, employees, nameClaims)
    },
    // ---------- 聊天窗口聚合（左侧「任务」tab：单聊 + 群聊，按最近活跃倒序） ----------
    // 单聊窗口 = 该员工存在 chat 维度会话（active 或 closed 都算，最近一条定时间）；
    // 群聊窗口 = 团队聊天室至少有一条消息（最后一条消息时间定排序）。无会话/无消息的不展示。
    'employee/conversations': async (): Promise<EmployeeConversation[]> => {
      const [employees, teams] = await Promise.all([employeeStore.list(), teamStore.list()])
      const out: EmployeeConversation[] = []
      for (const emp of employees) {
        // 停用员工不在会话列表里出现（侧栏仍由管理接口灰显，可重新启用/删除）。
        if (emp.status !== 'active') continue
        const sessions = await sessionStore.listByEmployee(emp.id)
        const chat = sessions.find((s) => s.chatKind === 'chat')
        if (chat === undefined) continue
        out.push({ kind: 'chat', id: emp.id, title: emp.name, lastActiveAt: chat.lastActiveAt, lastMessage: null, status: emp.status })
      }
      for (const team of teams) {
        const msgs = await chatStore.listByTeam(team.id, { limit: 1 })
        if (msgs.length === 0) continue
        const last = msgs[msgs.length - 1]!
        out.push({ kind: 'team', id: team.id, title: team.name, lastActiveAt: last.createdAt, lastMessage: last.content, status: 'group' })
      }
      return out.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
    },
    // ---------- S12 员工间消息（mailbox 转发路由；兄弟间须经 mailbox，不直接 subagent 直连） ----------
    'employee/mailboxSend': async (args): Promise<EmployeeMailboxSendResult> => {
      const from = requireString(args.from, 'from')
      const to = requireString(args.to, 'to')
      const message = requireString(args.message, 'message')
      const result = await mailboxService.send(from, to, message)
      auditLog({ actorKind: 'employee', employeeId: from, userId: callerUserId(args), action: 'mailbox/send', target: to, detailJson: JSON.stringify({ accepted: result.accepted, chars: message.length }) })
      log().info('mailbox 消息已发送', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#mailboxSend', fields: { from, to, accepted: result.accepted } })
      return result
    },
    'employee/mailboxRecover': async (): Promise<{ recovered: number }> => {
      const recovered = await mailboxService.recoverPending()
      log().info('死信已回收', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#mailboxRecover', fields: { recovered } })
      return { recovered }
    },
    // ---------- F2（2026-10-31）死信管理面 ----------
    // 背景：重试耗尽的消息此前只「停止重投 + warn 日志」，消息静默消失 —— 丢了什么、为什么丢、
    // 能不能救，全靠翻日志。这三个方法把死信变成一个可看、可救、可归档的对象。
    'employee/mailboxDeadLetters': async (args): Promise<import('./domain/index.ts').MailboxMessage[]> => {
      const mailbox = typeof args.mailbox === 'string' && args.mailbox.trim() !== '' ? args.mailbox.trim() : undefined
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
      return mailboxService.listDeadLetters({ mailbox, limit })
    },
    /**
     * 死信重投（2026-12-10 修）：此前只清死信标记等下一轮 tick（最长 ~60s 没动静），
     * 而且**不校验指向的任务是否还在**——任务已删/已叫停时只是往空任务会话发一条员工执行不了的消息。
     * 现在：先校验任务仍可投，再清标记并**立即触发一轮投递**；无效重投直接拒绝并给原因。
     */
    'employee/mailboxRevive': async (args): Promise<{ revived: boolean; reason?: string }> => {
      const id = requireString(args.id, 'id')
      const dead = await mailboxService.getDeadLetter(id)
      if (dead === undefined) {
        return { revived: false, reason: '这条消息已不在死信列表（可能已被重投或归档），刷新后确认。' }
      }
      if (dead.kind === 'task') {
        let taskId: string | undefined
        try {
          const payload = JSON.parse(dead.payload) as { taskId?: unknown }
          taskId = typeof payload.taskId === 'string' && payload.taskId.trim() !== '' ? payload.taskId : undefined
        } catch {
          /* payload 坏掉 → 无法预判任务状态，交给投递侧兜底 */
        }
        if (taskId !== undefined) {
          const task = await taskBoardStore.get(taskId)
          if (task === undefined) {
            return { revived: false, reason: '这条消息指向的任务已被删除，重投不会恢复任务；请删除这条死信。' }
          }
          if (task.status === 'cancelled' || task.status === 'completed' || task.status === 'dead_letter') {
            const label = task.status === 'cancelled' ? '已叫停' : task.status === 'completed' ? '已完成' : '已转死信'
            return { revived: false, reason: `任务「${task.title}」${label}，重投不会恢复任务；请重新派发，或删除这条死信。` }
          }
        }
      }
      const revived = await mailboxService.reviveDeadLetter(id)
      if (revived) {
        // 立即跑一轮投递，不等 60s tick；recoverPending 幂等（已 delivered 的不会重投）。
        try {
          await mailboxService.recoverPending()
        } catch (err) {
          log().warn('重投后立即投递失败（消息已入队，下一轮继续）', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#mailboxRevive',
            error: String(err),
          })
        }
      }
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'mailbox/dlq-revive', target: id, detailJson: JSON.stringify({ revived }) })
      log().info('死信已复活', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#mailboxRevive', fields: { deadLetterId: id, revived } })
      return { revived, ...(revived ? {} : { reason: '这条消息状态已变，刷新后重试。' }) }
    },
    'employee/mailboxPurgeDead': async (args): Promise<{ purged: number }> => {
      const mailbox = typeof args.mailbox === 'string' && args.mailbox.trim() !== '' ? args.mailbox.trim() : undefined
      const purged = await mailboxService.purgeDeadLetters({ mailbox })
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'mailbox/dlq-purge', target: mailbox ?? 'all', detailJson: JSON.stringify({ purged }) })
      log().info('死信已清理', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#mailboxPurgeDead', fields: { mailbox: mailbox ?? 'all', purged } })
      return { purged }
    },
    /** 2026-12-09：列表逐条删除死信（真删，只对 dead_letter=1 生效）。 */
    'employee/mailboxDeleteDead': async (args): Promise<{ deleted: boolean }> => {
      const id = requireString(args.id, 'id')
      const deleted = await mailboxService.deleteDeadLetter(id)
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'mailbox/dlq-delete', target: id, detailJson: JSON.stringify({ deleted }) })
      log().info('死信已单条删除', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#mailboxDeleteDead', fields: { deadLetterId: id, deleted } })
      return { deleted }
    },
    // ---------- S6 员工会话 ----------
    'employee/chatOpen': async (args): Promise<EmployeeChatOpenResult> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const opened = await sessionService.openChat(employeeId)
      log().info('员工单聊会话已打开', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#chatOpen', fields: { employeeId, sessionId: opened.sessionId } })
      return opened
    },
    'employee/chatGet': async (args): Promise<EmployeeChatOpenResult | null> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const s = await sessionService.getChat(employeeId)
      return s ?? null
    },
    'employee/chatClose': async (args): Promise<EmployeeChatOpenResult | null> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const s = await sessionService.closeChat(employeeId)
      return s ?? null
    },
    /**
     * 单聊零模型本地应答落库（2026-11-12）。
     *
     * 为什么放在 RPC 而不是前端 localStorage：这是「对话记录」的一部分，切页/刷新/换设备都要在，
     * 且与真走模型的轮次同库同口径（员工归属 + 档位），不该散落在浏览器存储里。
     * 调用点：ChatPanel 判到 greeting 等零模型意图、拿到本地应答文本之后（写模型轮次不调）。
     */
    'employee/dmReplyAppend': async (args): Promise<import('./db/index.ts').DmReply> => {
      if (dmReplyStore === undefined) throw new Error('零模型应答存储未装配（dasep_dm_reply）')
      const employeeId = requireString(args.employeeId, 'employeeId')
      const intent = typeof args.intent === 'string' ? args.intent : ''
      const userText = requireString(args.userText, 'userText')
      const replyText = requireString(args.replyText, 'replyText')
      const chatKind = args.chatKind === 'task' ? 'task' : 'dm'
      const taskId = typeof args.taskId === 'string' ? args.taskId : ''
      const row = await dmReplyStore.append({ employeeId, chatKind, taskId, intent, userText, replyText })
      log().info('单聊零模型应答已落库', {
        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#dmReplyAppend',
        fields: { employeeId, chatKind, intent, id: row.id },
      })
      return row
    },
    /** 单聊零模型本地应答读回（打开会话时按员工 + 档位取，前端按 created_at 与 DSH 消息交错）。 */
    'employee/dmReplyList': async (args): Promise<import('./db/index.ts').DmReply[]> => {
      if (dmReplyStore === undefined) return []
      const employeeId = requireString(args.employeeId, 'employeeId')
      const chatKind = args.chatKind === 'task' ? 'task' : 'dm'
      const taskId = typeof args.taskId === 'string' ? args.taskId : ''
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : undefined
      return dmReplyStore.list(employeeId, { chatKind, taskId, limit })
    },
    /**
     * P1：某员工的**全部**会话（含已归档 closed），按最近活跃倒序 —— 会话选择器数据源。
     *
     * 直读 store 而不经 sessionService：后者是「open/get/close」的**单条 active 会话**语义，
     * 拿不到归档历史；选择器需要的是全量列表。`EmployeeSession` 已含 status/interruptedAt/
     * createdAt/lastActiveAt，前端据此区分「进行中 / 已归档」。
     */
    'employee/sessionList': async (args): Promise<EmployeeSession[]> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      return sessionStore.listByEmployee(employeeId)
    },
    /**
     * 会话隔离数据源：返回本库 `dasep_employee_session` 中**全部去重**的 DSH 会话 id
     * （active + closed、所有维度/子键）。「新建任务」侧栏与工作空间浮层据此把数字员工会话
     * 从 DSH 会话列表里剔除，避免与首页左侧新建任务的历史混在一起。无参、只读、幂等。
     */
    'employee/sessionIds': async (): Promise<string[]> => {
      return sessionStore.listAllSessionIds()
    },
    /**
     * 侧栏活动标志（「正在回复中 / 未查看消息」）：active 单聊 / 群聊 → DSH sessionId 映射。
     *
     * 前端拿它 + 共享 `sessionActivityStore`（按 sessionId 记水位与 running）就能给员工 / 群聊
     * 头像行算出与主程序会话行同款的状态位。只读、无参、幂等。
     */
    'employee/chatSessions': async (): Promise<Array<{
      employeeId: string
      chatKind: string
      sessionKey: string
      sessionId: string
      lastActiveAt: number
      /**
       * 会话里**真实对话内容**的条数（user + assistant；system/tool 是链路底座镜像，不算）。
       *
       * 2026-11-27 用户实报：第一次点开员工单聊，左栏显示绿点（未读），点进去却一个字都没有。
       * 根因是前端「未读」= `无已读水位 ? true : updatedAt > 水位` —— 而员工会话里有**空会话**
       * （chatOpen 刚建出来、一条消息都没有），它的 updatedAt 是创建时刻，于是永远「未读」。
       * 空会话不该提示未读，所以由后端给出「有没有内容」这个事实，前端据此收敛。
       */
      messageCount: number
      /**
       * 最新一轮「后台自动注入 → 模型自动回复」的结束时间（ms；没有则 0）。
       *
       * 2026-12-04：Lead 选择框回执被投喂进单聊后，模型自动回了一轮，会话 updatedAt 前进，
       * 侧栏便一直显示未读绿点，但真人并没有错过任何对话。前端据此抑制这类假未读。
       */
      lastAutoAt: number
    }>> => {
      const rows = (await sessionStore.listActiveChatSessions()).filter((s) => s.chatKind !== 'task')
      const out: Array<{
        employeeId: string
        chatKind: string
        sessionKey: string
        sessionId: string
        lastActiveAt: number
        messageCount: number
        lastAutoAt: number
      }> = []
      for (const r of rows) {
        let messageCount = 0
        let lastAutoAt = 0
        if (sessionMessages !== undefined) {
          try {
            // 只取一小段判断「非空」即可（limit=20 够用，不为一枚状态点扫全表）。
            const msgs = await sessionMessages.listBySession(r.sessionId, { limit: 20 })
            messageCount = msgs.filter((m) => m.role === 'user' || m.role === 'assistant').length
            lastAutoAt = lastAutoReplyAt(msgs)
          } catch {
            // 镜像表未就绪 → 记 0（前端按「无内容」处理，不显示假绿点）
          }
        }
        out.push({
          employeeId: r.employeeId,
          chatKind: r.chatKind,
          sessionKey: r.sessionKey,
          sessionId: r.sessionId,
          lastActiveAt: r.lastActiveAt,
          messageCount,
          lastAutoAt,
        })
      }
      // 调用频率是可观测契约：前端的 5s 轮询已于 2026-11-14 撤除，正常只应在
      // 「页面挂载 / 窗口重新可见 / 首次点开某员工」出现，稳态下不再周期性增长。
      log().info('员工会话映射表被读取', {
        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#chatSessions',
        fields: { rows: out.length },
      })
      return out
    },
    /**
     * 会话标题（隔离落地）：把员工会话标题写进本库 dasep_employee_session.user_title。
     * 直接入口（员工前端改名）+ host dasep-meta 的 setTitle/autoTitle 分流共用。
     * @returns false = 该 sessionId 不是员工会话（调用方自行回落 main.db 路径）。
     */
    'employee/sessionSetTitle': async (args): Promise<boolean> => {
      const sessionId = requireString(args.sessionId, 'sessionId')
      const title = requireString(args.title, 'title')
      return sessionStore.setTitleBySession(sessionId, title)
    },
    /**
     * S37 任务会话：**每个任务一条独立会话**（子键 = taskId），与单聊主线隔离。
     * 幂等：同 (employeeId, taskId) 已有 active 就复用（刷新页面/重开窗口不会丢上下文）。
     */
    'employee/taskChatOpen': async (args): Promise<EmployeeChatOpenResult> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const taskId = requireString(args.taskId, 'taskId')
      return sessionService.openTaskChat(employeeId, taskId)
    },
    'employee/taskChatGet': async (args): Promise<EmployeeChatOpenResult | null> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const taskId = requireString(args.taskId, 'taskId')
      const s = await sessionService.getTaskChat(employeeId, taskId)
      return s ?? null
    },
    /** 关闭（归档）某条任务会话；任务本身不受影响，下次 open 会新建一条。 */
    'employee/taskChatClose': async (args): Promise<EmployeeChatOpenResult | null> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const taskId = requireString(args.taskId, 'taskId')
      const s = await sessionService.closeTaskChat(employeeId, taskId)
      return s ?? null
    },
    /**
     * 真人单聊投喂（S7）+ 意图分流（2026-11-07）。
     *
     * 与群聊 `teamChatSend.routeToEmployee` 同口径：**单聊窗口只是寻址，不等于建工单**。
     * 判定链已抽到 `dm-chat-service.ts`（桌面 RPC 与 IM 私聊共用同一份实现）：
     * chat（打招呼 / 在不在 / 问进度 / 简单问答）→ 只把原文投喂给员工回一句话，
     * 不登记 Lead 意图、不建任何任务；task（有交付物、要执行）→ 才落共享任务板
     * `dasep_task`（挂靠员工所属团队 + originKind='chat' / originKey=员工 id），
     * 复用 SLA / 终态分离 / 交付物校验 / 单聊任务列表，且**只投喂一次**。
     * 拿不准一律 chat，宁可不建任务，也不要再产「在不在」这类永不结算的僵尸任务。
     * 旧的 `dasep_personal_task` 已停止写入（旧表与历史数据保留）。
     */
    'employee/chatSend': async (args): Promise<{ accepted: true; employeeId: string; sessionId: string; replyText?: string }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      // 正文改成**非必填**：只带附件不打字也放行（「把这个文件给他」）。
      // 空判定下沉到 sendChat（正文与附件全空才报「消息不能为空」）。
      const message = typeof args.message === 'string' ? args.message : ''
      // 附件片在边界就清洗干净（只收 file/receiptId，上限截断），脏数据不进服务层。
      const attachments = normalizeAttachments(args.attachments)
      const result = await dmChat.send({
        employeeId,
        message,
        attachments,
        source: 'desktop',
        userId: callerUserId(args),
      })
      return { accepted: true, employeeId, sessionId: result.sessionId, replyText: result.replyText }
    },
    // ---------- S9 团队 CRUD + 员工启停（DAO 已就绪，此处挂 handler） ----------
    'employee/setStatus': async (args): Promise<EmployeeDetail> => {
      const id = requireString(args.id, 'id')
      const status = args.status
      if (status !== 'active' && status !== 'disabled') throw new Error('status 必须为 active 或 disabled')
      // P1-4：停用前置校验 —— 有活在飞时不许停用。
      // 停了之后 mailbox 投递会被 requireActiveEmployee 拒、回复回写也会被拦，
      // 结果就是任务永远停在 in_progress，SLA 每轮巡检都告警却没人能推进。宁可让人先处理完。
      //
      // B11（2026-11-09）：**pending 的任务不拦停用**（设计上交由 Lead 改派），但必须让人看见——
      // 没有 Lead 的团队里，这些任务会一直挂在停用员工名下、谁也认领不了。停用成功后逐群发
      // 一条系统回执（与 B1 同款系统身份），让「谁该改派」有据可查。
      const collectPendingByTeam = async (employeeId: string): Promise<Array<{ teamId: string; teamName: string; titles: string[] }>> => {
        const out: Array<{ teamId: string; teamName: string; titles: string[] }> = []
        for (const t of await teamStore.list()) {
          if (!t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId)) continue
          const pending = (await taskBoardStore.listByTeam(t.id)).filter(
            (x) => x.ownerId === employeeId && x.status === 'pending',
          )
          if (pending.length > 0) out.push({ teamId: t.id, teamName: t.name, titles: pending.map((x) => x.title) })
        }
        return out
      }
      let pendingByTeam: Array<{ teamId: string; teamName: string; titles: string[] }> = []
      if (status === 'disabled') {
        const before = await employeeStore.get(id)
        if (before === undefined) throw new Error(`员工不存在：${id}`)
        if (before.status !== 'disabled') {
          const busy = await taskBoardStore.countInProgressByOwner(id)
          if (busy > 0) {
            throw new Error(`「${before.name}」还有 ${busy} 个进行中的任务，跑完再停用；急停请先让 Lead 叫停该任务。`)
          }
          pendingByTeam = await collectPendingByTeam(id)
        }
      }
      const item = await employeeStore.setStatus(id, status)
      if (!item) throw new Error(`员工不存在：${id}`)
      log().info('员工状态已切换', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#setStatus', fields: { employeeId: id, status, name: item.name } })
      // P1-4：停用后摘掉运行登记 —— 前端不再显示「执行中」，也堵住「执行中追加」往停用员工会话里投话。
      // 不打断正在跑的那一轮（graceful：让它自然收尾），只摘登记。
      if (status === 'disabled') runningTurns?.clearByEmployee(id)
      // U6 管理审计：启停是管理动作（内置 Lead 可停用——dispatch/指派路径经 requireActiveEmployee 拒单）。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'employee/admin-setStatus', target: item.name, detailJson: JSON.stringify({ employeeId: id, status, isBuiltin: item.isBuiltin }) })
      // B11：停用后逐个受影响的群发回执（最佳努力——状态已生效，回执失败不回溯）。
      if (status === 'disabled' && pendingByTeam.length > 0) {
        for (const g of pendingByTeam) {
          const head = g.titles.slice(0, 3).map((t) => `「${t}」`).join('、')
          const more = g.titles.length > 3 ? ` 等 ${g.titles.length} 条` : ''
          try {
            await chatStore.send({
              teamId: g.teamId,
              senderKind: 'human',
              senderId: SYSTEM_USER_ID,
              senderName: '任务看板',
              content: `「${item.name}」已停用，名下还有 ${g.titles.length} 条待认领任务（${head}${more}），请 Lead 或管理员改派。`,
            })
          } catch (err) {
            log().warn('停用回执落群失败（状态已生效，最佳努力）', {
              where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#setStatus',
              fields: { employeeId: id, teamId: g.teamId },
              error: String(err),
            })
          }
        }
        auditLog({
          actorKind: 'human',
          employeeId: null,
          userId: callerUserId(args),
          action: 'employee/disable-pending-tasks',
          target: item.name,
          detailJson: JSON.stringify({
            employeeId: id,
            teams: pendingByTeam.map((g) => ({ teamId: g.teamId, count: g.titles.length })),
          }),
        })
      }
      return item
    },
    /**
     * 资源目录（2026-11-01）：把「生效的路径」回显给设置页 / 壳，**不写配置**。
     *
     * 为什么需要：路径是后端算的（`resource-root.ts`，含默认值 / 相对路径回落 / 缓存），
     * 前端自己拼不出一份可信的值（它不知道用户主目录，也不知道配的值是否被判非法回落了）。
     * 这里现读一次配置并**主动失效缓存**，保证「刚保存的目录」立刻可见。
     */
    'employee/effectivePaths': async (): Promise<{
      defaultRoot: string
      root: string
      isCustom: boolean
      stateRoot: string
      workspacesRoot: string
    }> => {
      invalidateResourceRootCache()
      const def = defaultResourceRoot()
      const root = resourceRootDir()
      return {
        defaultRoot: def,
        root,
        isCustom: root !== def,
        stateRoot: employeeStateRoot(),
        workspacesRoot: employeeWorkspacesRoot(),
      }
    },
    'employee/teamUpsert': async (args): Promise<TeamDetail> => {      const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined
      // 群名称可空（2026-11-02）：不填落库保持空串，展示层用成员昵称拼名（前端 teamDisplayName）。
      const name = typeof args.name === 'string' ? args.name.trim() : ''
      const leadEmployeeId = args.leadEmployeeId === null || args.leadEmployeeId === undefined ? null : requireString(args.leadEmployeeId, 'leadEmployeeId')
      const members = Array.isArray(args.members) ? args.members : undefined
      // S24 团队配额：quota JSON 服务端二次校验（只收数值上限字段，脏字段静默丢弃）
      let quota: Record<string, unknown> | undefined
      if (args.quota !== undefined && args.quota !== null) {
        if (typeof args.quota !== 'object') throw new Error('quota 必须为 JSON 对象')
        const raw = args.quota as Record<string, unknown>
        const clean: Record<string, unknown> = {}
        for (const key of ['maxEmployees', 'maxMembers', 'maxTasks', 'maxMeetings'] as const) {
          const v = raw[key]
          if (typeof v === 'number' && Number.isInteger(v) && v >= 0) clean[key] = v
        }
        quota = clean
      }
      // 工作空间（2026-10-29）：显式传才改（''/null = 清除）；须绝对路径（相对路径随进程 cwd 漂移 = 没配）。
      // 2026-10-30 起**新建团队**未填 → 自动落默认 `~/.dasep/workspaces/team-<名slug>/`（用户口径：
      // 没有就取默认位置）；编辑时未传仍保留旧值，显式 ''/null 仍是清除。
      let workspacePath: string | null | undefined
      if (args.workspacePath !== undefined) {
        if (args.workspacePath === null || args.workspacePath === '') workspacePath = null
        else {
          const ws = requireString(args.workspacePath, 'workspacePath').trim()
          if (!isAbsolutePath(ws)) throw new Error('workspacePath 必须是绝对路径')
          if (ws.length > 512) throw new Error('workspacePath 过长（>512 字）')
          workspacePath = ws
        }
      } else if (id === undefined) {
        // 未命名群：默认空间不能用「团队名 slug」（空名全部撞 `team-untitled`）→ 用 uuid 保证互不覆盖。
        const dir = name === '' ? pathJoin(workspacesRoot(), `team-${randomUUID()}`) : defaultTeamWorkspace(name)
        if (ensureDir(dir)) workspacePath = dir
      }
      // 团队头像 id（前端头像目录稳定键）：null=清除回默认群头像；字符串 ≤32 字；未传=保留旧值。
      const avatar = args.avatar === null
        ? null
        : typeof args.avatar === 'string' && args.avatar.trim() !== '' && args.avatar.trim().length <= 32
          ? args.avatar.trim()
          : undefined
      // 群级提示词（2026-11-25）：显式传才改（''/null = 清除；未传保留旧值）。
      // 服务端二次校验长度 —— 前端可绕，这里不动手就等于把「超长静默丢半段」留给了业务侧。
      let teamPrompt: string | null | undefined
      if (args.teamPrompt !== undefined) {
        if (args.teamPrompt === null) {
          teamPrompt = null
        } else if (typeof args.teamPrompt !== 'string') {
          // 2026-11-25 修：这里**不能**用 requireString —— 它拒空串，而「清空本群设定」正是传空串。
          // 之前的写法让用户永远删不掉已填的设定（截图报错：teamPrompt 必须为非空字符串）。
          throw new Error('teamPrompt 必须是字符串')
        } else {
          const trimmed = args.teamPrompt.trim()
          if (trimmed.length > TEAM_PROMPT_MAX_CHARS) {
            throw new Error(`teamPrompt 过长（${trimmed.length} 字，上限 ${TEAM_PROMPT_MAX_CHARS} 字）`)
          }
          // P3（2026-11-25）：与技能建团队同一条 lint，别让「管理页能存、技能存不进」两套口径。
          if (trimmed === '') {
            teamPrompt = null
          } else {
            const lint = lintTeamPrompt(trimmed)
            if (!lint.ok) throw new Error(lint.reason ?? '群设定内容不合法')
            const cleaned = lint.cleaned.trim()
            teamPrompt = cleaned === '' ? null : cleaned
          }
        }
      }
      const detail = await teamStore.upsert({
        id,
        name,
        leadEmployeeId,
        members,
        quota,
        ...(workspacePath === undefined ? {} : { workspacePath }),
        ...(avatar === undefined ? {} : { avatar }),
        ...(teamPrompt === undefined ? {} : { teamPrompt }),
      })
      // 2026-12-04：新建团队时立刻铺好全行业通用骨架 + WORKSPACE.md（幂等、fail-open）。
      // 编辑已有团队不重复动文件系统——存量团队由装配侧的 scaffoldTeamWorkspaceOnce 在下一轮补。
      if (id === undefined && typeof detail.workspacePath === 'string' && detail.workspacePath !== '') {
        scaffoldTeamWorkspace(detail.workspacePath)
      }
      // U6 管理审计。群设定只记字数与版本，**不落正文**：这是内部分工口径，审计表不该成为第二份副本。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId: detail.id, action: 'team/admin-upsert', target: detail.name, detailJson: JSON.stringify({ teamId: detail.id, members: detail.members.length, lead: detail.leadName, workspacePath: detail.workspacePath, teamPromptChars: detail.teamPrompt.length, teamPromptVersion: detail.teamPromptVersion }) })
      log().info('团队已保存（创建或更新）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamUpsert', fields: { teamId: detail.id, name: detail.name, members: detail.members.length, isNew: id === undefined } })
      return detail
    },
    // 2026-11-14：删群前的影响预览（只读；与 teamRemove 共用同一套 purge 判定）。
    'employee/teamRemovePreview': async (args): Promise<import('./domain/types.ts').PurgePreview> => {
      const id = requireString(args.id, 'id')
      if (purge === undefined) throw new Error('删除预览不可用：模块未装配清理器（重启 DSH 后重试）')
      return await purge.previewTeam(id)
    },
    'employee/taskRemovePreview': async (args): Promise<import('./domain/types.ts').PurgePreview> => {
      const id = requireString(args.id, 'id')
      if (purge === undefined) throw new Error('删除预览不可用：模块未装配清理器（重启 DSH 后重试）')
      return await purge.previewTask(id)
    },
    'employee/teamRemove': async (args): Promise<{ removed: boolean }> => {
      const id = requireString(args.id, 'id')
      // P1-4：CASCADE 删任务之后查不到了，先把「这个团队里有哪些任务、谁的会话」快照下来。
      // 否则 dasep_employee_session 里 chat_kind='task' 且 session_key=<taskId> 的行会永久悬空——
      // 指向一个已不存在的任务，任务板/会话选择器会读到幽灵条目。
      let orphan: { ownerId: string; taskId: string }[] = []
      try {
        const tasks = await taskBoardStore.listByTeam(id)
        orphan = tasks
          .filter((t) => t.ownerId !== null)
          .map((t) => ({ ownerId: t.ownerId as string, taskId: t.id }))
      } catch (err) {
        // 团队查不到/ID 非法 → 照常删，清理是尽力而为
        log().warn('删团队前快照任务失败（尽力而为，照常删）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamRemove.snapshot', fields: { teamId: id, error: String(err) } })
      }
      // 释放内存里的运行登记（必须在删库/删会话**之前**：映射行删了就取不到 sessionId）。
      // 会话本身随后被真删，不再走「关闭保留取证」的老口径。
      for (const o of orphan) {
        try {
          const s = await sessionStore.getActive(o.ownerId, 'task', o.taskId)
          if (s !== undefined) runningTurns?.clear(o.ownerId, s.sessionId)
        } catch (err) {
          // 单条清理失败不阻断删团队（下轮巡检/重建时自然收敛）
          log().warn('删团队时单条会话清理失败（不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamRemove.cleanup', fields: { ownerId: o.ownerId, taskId: o.taskId, error: String(err) } })
        }
      }
      // 2026-11-14：真删除前的第二次快照 —— 会话 id + 团队工作空间目录。
      // 必须在 `teamStore.remove` 之前：删库后 dasep_employee_session 映射行与 workspace_path 都没了，
      // DSH 会话与 `team-<名>/{shared,tasks}` 再也无从查找（用户口径：删群要把群的工作空间一起删）。
      const purgeSnapshot = purge === undefined ? undefined : await purge.snapshotTeam(id)
      const removed = await teamStore.remove(id)
      // P2-2：删群 = 该群全部「群维度子会话」（chat_kind='team', session_key=teamId）作废。
      // 这些行没有 team_id FK（employee_session 只按 employee_id 级联），FK 删群不会带走它们；
      // 这里硬删映射 + 镜像消息 + FTS 索引（removeAllTeamSessions 内部连带），否则留下指向
      // 已删群的幽灵映射，下次喂消息会复活一条空会话。
      let teamSessionsRemoved = 0
      try {
        teamSessionsRemoved = await sessionStore.removeAllTeamSessions(id)
      } catch (err) {
        log().warn('删群时清理 team 维度会话失败（不阻断删群）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamRemove.teamSessions', fields: { teamId: id, error: String(err) } })
      }
      // 2026-11-01 用户口径（记忆归属）：
      //  - **删群**才清记忆：`~/.dasep/employee/teams/<teamId>/` 里 TEAM.md（群的长期记忆）
      //    与 <employeeId>.md（每个成员在本群的记忆）一起作废，否则就是永久孤儿文件；
      //  - **移出成员**（teamRemoveMember）什么都不清 —— 见该方法的注释。
      // 员工个人 SELF.md 跨团队，不在此列（删一个群不该抹掉他的个人长期状态）。
      const stateCleared = removeTeamStateDir(id)
      // 2026-11-14：级联清落盘数据（用户口径「群的工作空间、群里的对话全部删掉」）——
      //  - DSH 会话：群共享会话 + 该群**全部任务会话**（chat_kind='task'）。历史实现只把任务会话
      //    置 closed，jsonl 与投影缓存永久留在磁盘；
      //  - 团队工作空间 `team-<名>/`（shared/ 群聊产物 + tasks/<任务> 产物）整棵删除；
      //  - 悬浮表（lead_intent / inbox_queue / im_* / 任务会话映射）。
      // 快照在 delete 之前取（删库后映射行与 workspace_path 都读不到了），见上方 purgeSnapshot。
      const report = purge !== undefined && purgeSnapshot !== undefined ? await purge.purgeTeam(purgeSnapshot) : undefined
      // U6 管理审计。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'team/admin-remove', target: id, detailJson: JSON.stringify({ removed, cleanedSessions: orphan.length, teamSessionsRemoved, memoryCleared: stateCleared, ...(report === undefined ? {} : { purge: report }) }) })
      log().info('群已删除', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamRemove', fields: { teamId: id, removed, teamSessionsRemoved, tasks: purgeSnapshot?.taskIds.length ?? 0, sessions: report?.sessionsDeleted ?? 0, dirs: report?.dirsRemoved.length ?? 0 } })
      return { removed }
    },
    'employee/teamAddMember': async (args): Promise<TeamDetail> => {
      const teamId = requireString(args.teamId, 'teamId')
      const member = args.member
      if (member === null || typeof member !== 'object') throw new Error('member 必须为对象')
      const m = member as { memberType?: unknown; employeeId?: unknown; userId?: unknown; teamRole?: unknown }
      if (m.memberType !== 'employee' && m.memberType !== 'human') throw new Error('memberType 必须为 employee 或 human')
      if (m.memberType === 'employee') {
        const employeeId = requireString(m.employeeId, 'member.employeeId')
        const detail = await teamStore.addMember(teamId, { memberType: 'employee', employeeId, teamRole: typeof m.teamRole === 'string' ? m.teamRole : null })
        // U6 管理审计。
        auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'team/admin-addMember', target: employeeId, detailJson: JSON.stringify({ memberType: 'employee' }) })
        log().info('团队成员已添加（员工）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamAddMember', fields: { teamId, employeeId } })
        return detail
      }
      const userId = requireString(m.userId, 'member.userId')
      const detail = await teamStore.addMember(teamId, { memberType: 'human', userId, teamRole: typeof m.teamRole === 'string' ? m.teamRole : null })
      // U6 管理审计。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'team/admin-addMember', target: userId, detailJson: JSON.stringify({ memberType: 'human' }) })
      log().info('团队成员已添加（真人）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamAddMember', fields: { teamId, userId } })
      return detail
    },
    'employee/teamRemoveMember': async (args): Promise<TeamDetail> => {
      const teamId = requireString(args.teamId, 'teamId')
      const memberType = args.memberType
      if (memberType !== 'employee' && memberType !== 'human') throw new Error('memberType 必须为 employee 或 human')
      const refId = requireString(args.refId, 'refId')
      // ⚠️ 只删成员关系，**不动任何记忆**（2026-11-01 用户口径）：
      // `~/.dasep/employee/teams/<teamId>/<employeeId>.md` 是这个人在这个群的历史上下文，
      // 拉回来还得能接上；要作废请删整个群（只有那儿才清记忆，见 teamRemove）。
      // 群聊会话映射也保留：重新入群时 chatOpen 幂等复用，等于「回到原来的对话」。
      const detail = await teamStore.removeMember(teamId, memberType, refId)
      // U6 管理审计。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'team/admin-removeMember', target: refId, detailJson: JSON.stringify({ memberType }) })
      return detail
    },
    // ---------- S14 共享任务板（DAG + CAS + owner；前端任务卡片） ----------
    'employee/taskCreate': async (args): Promise<TeamTask> => {
      const teamId = requireString(args.teamId, 'teamId')
      const title = requireString(args.title, 'title')
      const description = args.description === null || args.description === undefined ? undefined : requireString(args.description, 'description')
      const ownerId = args.ownerId === null || args.ownerId === undefined ? undefined : requireString(args.ownerId, 'ownerId')
      const task = await taskBoardStore.create({
        teamId,
        title,
        description,
        ownerId,
        blockedBy: requireStringArray(args.blockedBy, 'blockedBy'),
        writeScopes: requireStringArray(args.writeScopes, 'writeScopes'),
      })
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/create', target: title, detailJson: JSON.stringify({ taskId: task.id, ownerId: task.ownerId ?? null }) })
      log().info('任务已创建', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskCreate', fields: { taskId: task.id, teamId, ownerId: task.ownerId ?? null, title: title.slice(0, 200) } })
      return task
    },
    /** 输入框 # 历史任务：主任务优先、按创建时间倒序，并补真实分配者。 */
    'employee/taskRefs': async (args) => {
      const teamId = typeof args.teamId === 'string' && args.teamId !== '' ? args.teamId : null
      const employeeId = typeof args.employeeId === 'string' && args.employeeId !== '' ? args.employeeId : null
      // 2026-12-03：query 下推——先按标题过滤再逐任务补审计/员工详情，避免每敲一个字全量 N+1。
      const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
      if (teamId === null && employeeId === null) throw new Error('teamId / employeeId 至少传一个')
      let tasks = teamId !== null
        ? await taskBoardStore.listByTeam(teamId)
        : (await taskBoardStore.listByTeams((await teamStore.list()).map((t) => t.id))).filter((t) => t.ownerId === employeeId)
      if (query !== '') {
        // 标题 / 执行者名可无成本预筛；两者都没命中时保留全量，让前端继续按审计里的分配者名过滤。
        const allEmployees = await employeeStore.list().catch(() => [] as EmployeeDetail[])
        const nameById = new Map(allEmployees.map((e) => [e.id, e.name.toLowerCase()]))
        const cheapHits = tasks.filter(
          (t) => t.title.toLowerCase().includes(query) || (t.ownerId !== null && (nameById.get(t.ownerId) ?? '').includes(query)),
        )
        if (cheapHits.length > 0) tasks = cheapHits
      }
      // 主/子任务都回（前端按 parentTaskId 归主子组）；主任务口径 = 无父任务。
      // 不再在后端按主任务截断：子任务要挂到对应主任务名下，丢了就成了孤立行。
      const out = []
      for (const task of tasks) {
        // 2026-12-07：# 历史任务弹层按「全状态 + 最新优先」展示——已叫停 / 已转死信也进候选，
        // 方便在群里回溯引用；引用 token 只携带任务上下文，选终态任务不会重新派活。状态标签由
        // 前端 taskRefPhase 统一渲染（待认领 / 进行中 / 已完成 / 已叫停 / 已转死信…）。
        const owner = task.ownerId === null ? undefined : await employeeStore.get(task.ownerId)
        let assignerId: string | null = null
        let assignerKind: 'human' | 'employee' | 'unknown' = 'unknown'
        let assignerName = '分配者未知'
        const events = await auditStore.list({ taskId: task.id, limit: 200 }).catch((): AuditRecord[] => [])
        const assignEvent = events.find((e) => /^task\/(create|assign|plan|reassign)/.test(e.action))
        if (assignEvent !== undefined) {
          if (assignEvent.actorKind === 'employee' && assignEvent.employeeId !== null) {
            const actor = await employeeStore.get(assignEvent.employeeId)
            assignerId = assignEvent.employeeId
            assignerKind = 'employee'
            assignerName = actor?.name ?? '员工（已删除）'
          } else if (assignEvent.actorKind === 'human') {
            assignerKind = 'human'
            assignerName = '真人'
          }
        }
        out.push({
          id: task.id, title: task.title,
          parentTaskId: task.parentTaskId,
          assignerId, assignerName, assignerKind,
          assigneeId: task.ownerId, assigneeName: owner?.name ?? (task.ownerId === null ? '待认领' : '员工（已删除）'),
          createdAt: task.createdAt,
          // 2026-12-05：# 历史任务弹层要显示状态标签。这里只回传**判定用的原始字段**，
          // 文案与配色统一由前端 task-status.ts 的 taskPhase/TASK_PHASE_LABEL 决定，
          // 避免后端再造一套状态说法与任务板漂移。
          status: task.status,
          reviewState: task.reviewState,
          dispatchState: task.dispatchState,
          cancelledAt: task.cancelledAt,
          askState: task.askState,
          blockedBy: task.blockedBy,
          ownerId: task.ownerId,
        })
      }
      // 主任务按最新时间优先（组内子任务顺序由前端排）；总量兜底，避免超大群一次灌爆。
      out.sort((a, b) => b.createdAt - a.createdAt)
      return out.slice(0, 300)
    },
    'employee/taskList': async (args): Promise<TeamTask[]> => {
      // P1-2：支持 teamIds 批量拉取（IN 查询），把「按团队数扇出」收敛为单次调用；空则回落单团队（保持旧语义）。
      const teamIds = Array.isArray(args.teamIds) ? args.teamIds.filter((x) => typeof x === 'string') : []
      if (teamIds.length > 0) return taskBoardStore.listByTeams(teamIds)
      // 按 id 批量（聊天窗口「本次拆分」卡片用）：批次里那几条任务的最新状态。
      const ids = Array.isArray(args.ids) ? args.ids.filter((x) => typeof x === 'string') : []
      if (ids.length > 0) return taskBoardStore.listByIds(ids)
      // 按负责人查（2026-10-31 聊天窗口「任务列表」浮动面板：单聊 = 该员工在各团队的全部当前任务）。
      // ITaskBoardStore 无按 owner 查接口（与 matcher 同口径遍历团队汇总）；团队量小，一次 IN 查询后内存过滤。
      // 任务↔会话隔离（2026-11-04）：传 `originChatEmployeeId` 时**严格按来源会话过滤** ——
      // 只回「在这个员工的单聊里派出来的任务」（originKind='chat' && originKey=员工 id）。
      // 群里派的/任务会话里派的/旧数据一律不进单聊列表；群聊列表靠任务板团队过滤，互不串。
      const ownerId = typeof args.ownerId === 'string' && args.ownerId !== '' ? args.ownerId : ''
      if (ownerId !== '') {
        const teams = await teamStore.list()
        const all = teams.length > 0 ? await taskBoardStore.listByTeams(teams.map((t) => t.id)) : []
        let owned = all.filter((t) => t.ownerId === ownerId)
        if (typeof args.originChatEmployeeId === 'string' && args.originChatEmployeeId !== '') {
          owned = owned.filter((t) => t.originKind === 'chat' && t.originKey === args.originChatEmployeeId)
        }
        return owned
      }
      const teamId = requireString(args.teamId, 'teamId')
      return taskBoardStore.listByTeam(teamId)
    },
    'employee/taskUpdate': async (args): Promise<TeamTask> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const task = await taskBoardStore.update(id, expectedRevision, requirePatch(args.patch))
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId: task.teamId, action: 'task/update', target: id, detailJson: JSON.stringify({ taskId: id, revision: task.revision, title: task.title }) })
      log().info('任务已更新', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskUpdate', fields: { taskId: id, teamId: task.teamId, revision: task.revision } })
      return task
    },
    'employee/taskClaim': async (args): Promise<TeamTask> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const employeeId = requireString(args.employeeId, 'employeeId')
      const task = await taskBoardStore.claim(id, expectedRevision, employeeId)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), teamId: task.teamId, action: 'task/claim', target: id, detailJson: JSON.stringify({ taskId: id, title: task.title }) })
      log().info('任务已认领', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskClaim', fields: { taskId: id, employeeId, teamId: task.teamId } })
      return task
    },
    // ---------- 真人叫停任务（任务板按钮；2026-10-29） ----------
    /**
     * 叫停任务：CAS 置终态（completed + cancelled_at）→ 给负责人投喂「为什么停」→ **真的打断**
     * 他正在跑的那一轮。
     *
     * 与 Lead 的 `task_cancel` 工具同一套语义，差别只在发起方（真人没有 from 员工身份，
     * 所以不走 mailbox 而直接投喂任务会话）。顺序不可倒：先投喂再打断，否则投喂会被
     * 叫停闸门拦成 queued，负责人永远不知道原因。
     */
    'employee/taskCancel': async (args): Promise<{ task: TeamTask; notified: boolean; cancelledTurn: boolean }> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const reason = typeof args.reason === 'string' && args.reason.trim() !== '' ? args.reason.trim() : undefined
      const task = await taskBoardStore.cancel(id, expectedRevision, reason)
      let notified = false
      let cancelledTurn = false
      if (task.ownerId !== null) {
        try {
          await sessionService.sendTaskChat(
            task.ownerId,
            task.id,
            `[任务叫停·真人] 「${task.title}」已叫停。${reason === undefined ? '' : `原因：${reason}。`}请立即停止执行；已完成的部分在任务板上补一句说明即可。`,
          )
          notified = true
        } catch (err) {
          /* 负责人可能已停用 / 会话服务未就绪 → 不阻断叫停（终态已落） */
          log().warn('任务叫停投喂失败（终态已落，不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskCancel.notify', fields: { taskId: id, ownerId: task.ownerId, error: String(err) } })
        }
        try {
          const r = await sessionService.interruptTaskChat(task.ownerId, task.id)
          cancelledTurn = r?.cancelledTurn === true
        } catch (err) {
          /* 打断失败不阻断叫停（投喂闸门仍在，后续消息会被拒） */
          log().warn('任务叫停打断轮次失败（不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskCancel.interrupt', fields: { taskId: id, ownerId: task.ownerId, error: String(err) } })
        }
      }
      auditLog({
        actorKind: 'human',
        employeeId: task.ownerId,
        userId: callerUserId(args),
        teamId: task.teamId,
        action: 'task/cancel',
        target: id,
        detailJson: JSON.stringify({ taskId: id, title: task.title, reason: reason ?? null, notified, cancelledTurn }),
      })
      // L4（2026-11-09）：叫停此前**只有库变化**，群里没有任何痕迹 —— 真人以为活还在跑，
      // 员工下次讨论时也在按旧目标说话。落一条群播报（系统身份），并连带终止后继：
      // 前置一旦是 cancelled，unblockDependents 永远不会再放它下去，留着就是永久 pending。
      const cancelReason = reason ?? '已叫停'
      const cascaded = await cancelDependentsOf(settleDeps, task, cancelReason)
      if (task.originKind === null || task.originKind === 'team') {
        try {
          await chatStore.send({
            teamId: task.teamId,
            senderKind: 'human',
            senderId: SYSTEM_USER_ID,
            senderName: '任务看板',
            content: `任务「${task.title}」已被叫停：${cancelReason}（任务 ${task.id}）`,
          })
        } catch (err) {
          log().warn('任务叫停群播报失败（终态已落，不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskCancel.announce', fields: { taskId: id, error: String(err) } })
        }
      }
      log().info('任务已叫停', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskCancel', fields: { taskId: id, teamId: task.teamId, ownerId: task.ownerId, notified, cancelledTurn, cascaded: cascaded.length } })
      return { task, notified, cancelledTurn }
    },
    'employee/taskRelease': async (args): Promise<TeamTask> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const task = await taskBoardStore.release(id, expectedRevision)
      auditLog({ actorKind: 'human', employeeId: task.ownerId ?? null, userId: callerUserId(args), teamId: task.teamId, action: 'task/release', target: id, detailJson: JSON.stringify({ taskId: id, title: task.title }) })
      log().info('任务已释放（取消认领）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskRelease', fields: { taskId: id, teamId: task.teamId, previousOwner: task.ownerId ?? null } })
      return task
    },
    'employee/taskComplete': async (args): Promise<TeamTask> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const task = await taskBoardStore.complete(id, expectedRevision)
      // P0-4：主线会话的「完成任务」计数 +1（按任务数重构会话的触发依据；旁路失败不阻断）。
      if (task.ownerId !== null) void sessionService.bumpTaskCount(task.ownerId)
      // L2（2026-11-09）：人工结案必须与员工侧/验收侧**同一套收尾** —— 群内播报 + 解锁后继。
      // 此前这里只落库，串行链在「人替员工点完成」这一环静默断掉（不报错、不催办、没人知道）。
      await afterComplete(settleDeps, task, callerUserId(args))
      // 员工动作：任务由 owner 员工执行完成（双记 owner 员工 + 发起真人）
      auditLog({ actorKind: 'employee', employeeId: task.ownerId ?? null, userId: callerUserId(args), teamId: task.teamId, action: 'task/complete', target: id, detailJson: JSON.stringify({ taskId: id, title: task.title, revision: task.revision, byHuman: true }) })
      log().info('任务已完成（人工结案，已播报并解锁后继）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskComplete', fields: { taskId: id, teamId: task.teamId, ownerId: task.ownerId ?? null } })
      return task
    },
    // ---------- 交付验收（2026-11-01）：待验收列表 + 通过/打回 ----------
    'employee/taskPendingReview': async (args): Promise<TeamTask[]> =>
      taskBoardStore.listPendingReview(typeof args.limit === 'number' ? args.limit : undefined),
    /**
     * 验收：通过 → 结算（并解锁后继任务）；打回 → 退回执行 + 原因**必须**送到员工手里。
     *
     * 为什么打回非要求理由：员工下一轮只看得见这句话。一句「没通过」等于让他猜，
     * 猜错一轮就是一次白跑 —— 相比起来，要求验收人多写十个字是划算的。
     *
     * 为什么先 `get` 再判 `reviewState`：CAS 只能告诉你「更新失败」，说不清是「别人刚验过」
     * 还是「这条根本不在待验收」。前者该提示刷新，后者是误点，两种提示完全不同。
     */
    'employee/taskReview': async (args): Promise<{ task: TeamTask; decision: 'accept' | 'reject'; notified: boolean }> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const decision = args.decision === 'accept' ? 'accept' : args.decision === 'reject' ? 'reject' : null
      if (decision === null) throw new Error('decision 必须为 accept 或 reject')
      const note = typeof args.note === 'string' && args.note.trim() !== '' ? args.note.trim() : undefined
      if (decision === 'reject' && note === undefined) throw new Error('打回必须说明原因（员工只看得见这句话）')
      const by = callerUserId(args)
      const before = await taskBoardStore.get(id)
      if (before === undefined) throw new Error(`任务不存在：${id}`)
      if (before.reviewState !== 'submitted') {
        throw new Error(`任务「${before.title}」不在待验收（当前 ${before.reviewState ?? '未交付'}），可能已被他人处理，请刷新。`)
      }
      const task =
        decision === 'accept'
          ? await taskBoardStore.acceptReview(id, expectedRevision, by, note)
          : await taskBoardStore.rejectReview(id, expectedRevision, by, note ?? '')
      let notified = false
      if (decision === 'accept') {
        // 解锁后继 + 群聊播报（与员工侧完成钩子同一份实现）
        await afterAccept(settleDeps, task, task.ownerId ?? by, by, note)
        // L9（2026-11-09）：通过也要**直投任务会话**。此前只有打回直投 —— 员工交完活就
        // 看不到结论了，只能回群里翻（或被刷走）。他下一轮在任务会话里干活，这句「通过」得在那儿。
        if (task.ownerId !== null) {
          try {
            await sessionService.sendTaskChat(
              task.ownerId,
              task.id,
              `[验收通过] 「${task.title}」已通过验收${note === undefined ? '' : `。备注：${note}`}。这条任务到此结束，不用再改。`,
            )
            notified = true
          } catch (err) {
            /* 负责人可能已停用/会话未就绪 → 不阻断验收（库里已置 accepted，面板可见） */
            log().warn('验收通过投喂员工失败（库已置 accepted，不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskReview.acceptNotify', fields: { taskId: id, ownerId: task.ownerId, error: String(err) } })
          }
        }
      } else {
        // 打回要**直投任务会话**：群聊那句 @ 可能被刷走，而员工是在任务会话里干活的。
        if (task.ownerId !== null) {
          try {
            await sessionService.sendTaskChat(
              task.ownerId,
              task.id,
              `[验收打回] 「${task.title}」没有通过验收。原因：${note}。请按这个原因返工，改完再用 task_complete 重新交付。`,
            )
            notified = true
          } catch (err) {
            /* 负责人可能已停用/会话未就绪 → 不阻断打回（库里已置 rejected，面板可见） */
            log().warn('验收打回投喂员工失败（库已置 rejected，不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskReview.rejectNotify', fields: { taskId: id, ownerId: task.ownerId, error: String(err) } })
          }
        }
        await announceReviewed(settleDeps, task, 'rejected', by, note)
      }
      auditLog({
        actorKind: 'human',
        employeeId: task.ownerId,
        userId: by,
        teamId: task.teamId,
        action: decision === 'accept' ? 'task/review-accept' : 'task/review-reject',
        target: id,
        detailJson: JSON.stringify({ title: task.title, note: note ?? null, notified }),
      })
      log().info(decision === 'accept' ? '任务验收通过' : '任务被打回', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskReview', fields: { taskId: id, teamId: task.teamId, decision, notified } })
      return { task, decision, notified }
    },
    // ---------- 派发确认（2026-11-01）：待派发列表 + 批准/驳回 ----------
    // 「派发前」这道闸：`assignReviewEnabled` **默认关**（2026-11-09 改，开箱即用不拦）；
    // 打开后 Lead 的 task_assign 与群聊主路径都只建草案，真人在此点头才认领并叫醒员工。
    // 与下面的 taskReview（交付后验收）是一前一后两道闸。
    'employee/taskPendingDispatch': async (args): Promise<TeamTask[]> =>
      taskBoardStore.listPendingDispatch(
        typeof args.limit === 'number' ? args.limit : undefined,
        // 2026-12-01：群聊侧待确认条按当前团队拉（任务板不传 = 全库，口径不变）。
        typeof args.teamId === 'string' && args.teamId.trim() !== '' ? args.teamId.trim() : undefined,
      ),
    /**
     * 批准 / 驳回草案。
     *
     * 驳回**必须写原因**（同验收打回的理由）：Lead 下一轮只会看到这条播报，
     * 一句「不批」等于让它原样再提一遍 —— 这一来一回烧的是真人的时间。
     *
     * 批准后若前置任务没完成，会停在 `approved` 等解锁（不认领、不投喂）：
     * 那时候抢跑就等于把串行链变成并行。
     */
    'employee/taskDispatchReview': async (
      args,
    ): Promise<{ task: TeamTask; decision: 'approve' | 'reject'; started: boolean; notified: boolean }> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const decision = args.decision === 'approve' ? 'approve' : args.decision === 'reject' ? 'reject' : null
      if (decision === null) throw new Error('decision 必须为 approve 或 reject')
      const note = typeof args.note === 'string' && args.note.trim() !== '' ? args.note.trim() : undefined
      if (decision === 'reject' && note === undefined) throw new Error('驳回必须说明原因（Lead 只看得见这句话）')
      const by = callerUserId(args)
      const before = await taskBoardStore.get(id)
      if (before === undefined) throw new Error(`任务不存在：${id}`)
      if (before.dispatchState !== 'proposed') {
        throw new Error(`任务「${before.title}」不在待派发（当前 ${before.dispatchState ?? '已放行'}），可能已被处理，请刷新。`)
      }
      if (decision === 'reject') {
        const task = await rejectDispatchWithNote(settleDeps, before, by, note)
        auditLog({
          actorKind: 'human',
          employeeId: task.ownerId,
          userId: by,
          teamId: task.teamId,
          action: 'task/dispatch-reject',
          target: id,
          detailJson: JSON.stringify({ taskId: id, title: task.title, note: note ?? null }),
        })
        return { task, decision, started: false, notified: true }
      }
      // 投喂发起方：优先该团队 Lead（语义与「谁派的活」一致），退负责人，再退操作人。
      const team = await teamStore.get(before.teamId)
      const actorEmployeeId = team?.leadEmployeeId ?? before.ownerId ?? by
      const outcome = await approveAndStart(settleDeps, before, actorEmployeeId, by)
      const task = (await taskBoardStore.get(id)) ?? before
      // 直投任务会话：群聊那句 @ 会被刷走，而员工是在自己的任务会话里干活的。
      let notified = false
      if (outcome === 'started' && task.ownerId !== null) {
        notified = true
      }
      auditLog({
        actorKind: 'human',
        employeeId: task.ownerId,
        userId: by,
        teamId: task.teamId,
        action: 'task/dispatch-approve',
        target: id,
        detailJson: JSON.stringify({ taskId: id, title: task.title, started: outcome === 'started', note: note ?? null }),
      })
      log().info(decision === 'approve' ? '派发已批准' : '派发已驳回', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskDispatchReview', fields: { taskId: id, teamId: task.teamId, decision, started: outcome === 'started' } })
      return { task, decision, started: outcome === 'started', notified }
    },
    // ---------- 求助等待（2026-11-01）：员工卡住挂起 + 真人答复 ----------
    // 「执行期」这道等待：员工用 `task_ask` 把任务挂起（SLA 暂停），问题投给 Lead；
    // 真人在任务板上看到问题也能直接答 —— 答案对员工是一条可执行的指令，不是"建议"。
    'employee/taskPendingAsk': async (args): Promise<TeamTask[]> =>
      taskBoardStore.listWaitingAsk(typeof args.limit === 'number' ? args.limit : undefined),
    /**
     * 四类待办汇总（待办提醒 / 角标同口径）。
     *
     * 计数口径刻意与四个列表接口保持一致（`list.length`，各自上限 100）：
     * 提醒说「新增 1 个待派发」而角标显示的是同一批数据，两处数字对不上是最容易失去信任的错。
     *
     * 只有「等真人」的求助才计入：`asked_to='lead'` 的那些由 Lead 自己回，
     * 真人被提醒了也没有义务去抢 —— 角标从做等待态起就是这个口径。
     *
     * 任一接口失败按 0 计（与前端 `.catch(() => 0)` 同款）：提醒坏掉不该让轮询抛出，
     * 否则一轮失败就再也不会提醒了。
     */
    'employee/taskPendingSummary': async (): Promise<PendingSummary> => {
      // 任一类查询失败 → degraded=true：前端据此**跳过这一轮的增量比较**
      // （失败轮少报 0、恢复轮突然变大，会被当成「新增待办」重复弹提醒）。
      let degraded = false
      const fail = (label: string, err: unknown): number => {
        degraded = true
        log().error('待办计数查询失败，按 0 计（角标少报；前端本轮不做增量比较）', {
          where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskPendingSummary',
          fields: { bucket: label, error: err instanceof Error ? err.message : String(err) },
        })
        return 0
      }
      const count = (label: string, p: Promise<readonly unknown[]>): Promise<number> =>
        p.then((list) => list.length).catch((err: unknown) => fail(label, err))
      const [dispatch, ask, approval, review] = await Promise.all([
        count('dispatch', taskBoardStore.listPendingDispatch()),
        taskBoardStore
          .listWaitingAsk()
          .then((list) => list.filter((t) => t.askedTo === 'human').length)
          .catch((err: unknown) => fail('ask', err)),
        approvalService === undefined ? Promise.resolve(0) : count('approval', approvalService.list()),
        count('review', taskBoardStore.listPendingReview()),
      ])
      if (degraded) {
        log().warn('待办汇总降级返回（部分计数不可信）', {
          where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskPendingSummary',
          fields: { dispatch, ask, approval, review },
        })
      }
      return { dispatch, ask, approval, review, notify: getEmployeeModuleSettings().task.notifyPending, ...(degraded ? { degraded: true } : {}) }
    },
    /**
     * 改派：真人换负责人。
     *
     * 语义分两档（详见 `employee-task-reassign.ts` 顶部）：`pending` 只换人（草案还不投喂），
     * `in_progress` 是**交接** —— 通知双方 + 打断前负责人 + 计时从接手那刻重算。
     *
     * 为什么必须先 `get`：store 的 CAS 只会说「更新失败」，分不清「别人刚改过」和
     * 「这条已经交付/叫停了」—— 前者该提示刷新，后者是状态不允许，两种提示完全不同。
     */
    'employee/taskReassign': async (args): Promise<ReassignResult> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const toEmployeeId = requireString(args.toEmployeeId, 'toEmployeeId')
      const by = typeof args.by === 'string' && args.by.trim() !== '' ? args.by.trim() : '真人'
      const task = await taskBoardStore.get(id)
      if (task === undefined) throw new Error(`任务不存在：${id}`)
      const result = await reassignTask(reassignDeps, task, toEmployeeId, by, 'human-board')
      auditLog({
        actorKind: 'human',
        employeeId: result.toOwnerId,
        userId: callerUserId(args),
        teamId: task.teamId,
        action: 'task/reassign',
        target: task.title,
        detailJson: JSON.stringify({
          taskId: task.id,
          from: result.fromOwnerId,
          to: result.toOwnerId,
          handoff: task.status === 'in_progress',
          notified: result.notified,
          interrupted: result.interrupted,
          // expectedRevision 一并记：改派错人的事后复盘，第一句总是「我点的时候看到的是几版」。
          revision: expectedRevision,
        }),
      })
      log().info('任务已改派', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskReassign', fields: { taskId: task.id, teamId: task.teamId, from: result.fromOwnerId, to: result.toOwnerId, handoff: task.status === 'in_progress' } })
      return result
    },
    /**
     * 真人答复求助。
     *
     * 为什么必须先 `get` 再判 `askState`（同 taskReview 的理由）：CAS 只会说「更新失败」，
     * 分不清「别人刚答过」和「这条根本不在等答复」—— 前者该提示刷新，后者是误点。
     */
    'employee/taskAnswerAsk': async (args): Promise<{ task: TeamTask; notified: boolean; revised: boolean }> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const answer = requireString(args.answer, 'answer')
      // 「答复即改任务」（2026-11-01）：真人答复时也能顺带把要求改掉，语义同 Lead 的 task_answer。
      // 空串=没给（不把「清空说明」藏在答复里）；超长按 8000 字上限挡住，避免把整个文档塞进任务行。
      const revisedDescription =
        typeof args.revisedDescription === 'string' && args.revisedDescription.trim() !== ''
          ? args.revisedDescription.trim()
          : undefined
      if (revisedDescription !== undefined && revisedDescription.length > 8000) {
        throw new Error('revisedDescription 过长（>8000 字），请精简后重发（保留可验收的关键要求即可）。')
      }
      const by = callerUserId(args)
      const before = await taskBoardStore.get(id)
      if (before === undefined) throw new Error(`任务不存在：${id}`)
      if (before.askState !== 'waiting') {
        throw new Error(`任务「${before.title}」不在等待答复（可能已被答复或已恢复），请刷新任务板。`)
      }
      const result = await answerAsk(askDeps, before, answer, { kind: 'human', employeeId: null, name: '真人' }, revisedDescription)
      auditLog({
        actorKind: 'human',
        employeeId: before.ownerId,
        userId: by,
        teamId: before.teamId,
        action: 'task/ask-answer',
        target: id,
        detailJson: JSON.stringify({ taskId: id, title: before.title, notified: result.notified, revised: result.revised, chars: answer.length }),
      })
      log().info('求助已答复', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskAnswerAsk', fields: { taskId: id, teamId: before.teamId, notified: result.notified, revised: result.revised } })
      const task = (await taskBoardStore.get(id)) ?? before
      return { task, notified: result.notified, revised: result.revised }
    },
    'employee/taskRemove': async (args): Promise<{ removed: boolean }> => {
      const id = requireString(args.id, 'id')
      const root = await taskBoardStore.get(id)
      // 2026-11-27（用户口径「删主任务同时删子任务」）：任务板按 parentTaskId 优先、
      // 其次 blockedBy 串行链把任务折叠成「主任务 + 子任务」。以前只删主任务这一行：
      // ① 子任务的 parent_task_id 悬空；② blockedBy 指向父任务的子任务永远卡 pending；
      // ③ 反过来这些子任务还会命中下面的依赖阻断，导致父任务根本删不掉。
      // 这里用与 TaskBoard.groupTasks 相同的判据取整棵子树，整棵一起删。
      const teamTasks = root === undefined ? [] : await taskBoardStore.listByTeam(root.teamId)
      const { descendants } = collectTaskSubtree(teamTasks, id)
      const removing = root === undefined ? [] : [root, ...descendants]
      const removingIds = new Set(removing.map((t) => t.id))

      // 依赖阻断（2026-11-09 修）：子树**内部**的 blockedBy 随子树一起删，不算阻断；
      // 只看集合外的任务，避免硬删后后继 unblockDependents 取不到前置而永远挂 pending。
      const dependents = teamTasks.filter(
        (t) => !removingIds.has(t.id) && t.blockedBy.some((dep) => removingIds.has(dep)),
      )
      if (dependents.length > 0) {
        throw new Error(
          `任务「${root?.title ?? id}」及其 ${String(descendants.length)} 个子任务被集合外 ${dependents.length} 个任务依赖（${dependents.map((t) => `「${t.title}」`).join('、')}），请先解除依赖或删除后继任务`,
        )
      }

      // 2026-11-14（用户口径「任务板的数据删了要同步清理」）：删库前快照会话 id + 任务工作目录
      // `team-*/tasks/<taskId8>-<标题>/`。删库后 session_key=taskId 的映射行与 title 都读不到，
      // 会话正文（jsonl）与任务产物目录就成了永久孤儿。
      // 顺序与 teamRemove 一致：先清运行登记（映射行删了就取不到 sessionId），再取快照。
      const snapshots: { task: TeamTask; snapshot: import('./employee-purge.ts').TaskPurgeSnapshot | undefined }[] = []
      for (const t of removing) {
        if (t.ownerId !== null) {
          try {
            const s = await sessionStore.getActive(t.ownerId, 'task', t.id)
            if (s !== undefined) runningTurns?.clear(t.ownerId, s.sessionId)
          } catch (err) {
            log().warn('删任务时单条会话清理失败（不阻断）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskRemove.cleanup', fields: { taskId: t.id, error: String(err) } })
          }
        }
        snapshots.push({ task: t, snapshot: purge === undefined ? undefined : await purge.snapshotTask(t.id) })
      }
      let removed = false
      const reports: import('./employee-purge.ts').PurgeReport[] = []
      for (const item of snapshots) {
        const ok = await taskBoardStore.remove(item.task.id)
        removed = removed || ok
        if (purge !== undefined && item.snapshot !== undefined) {
          reports.push(await purge.purgeTask(item.snapshot))
        }
      }
      const sessionsDeleted = reports.reduce((n, r) => n + r.sessionsDeleted, 0)
      const dirsRemoved = reports.flatMap((r) => [...r.dirsRemoved])
      const purgeSummary = reports.length === 0 ? undefined : { sessionsDeleted, dirsRemoved }
      // 2026-12-10：任务删了，指向它的死信就再也重投不了（只会往空任务会话发一条谁也执行不了的消息）。
      // 随任务一起清掉；清理失败不回滚已删任务（死信仍留在列表里，可手动删除）。
      let deadLettersRemoved = 0
      if (removed) {
        try {
          deadLettersRemoved = await mailboxService.deleteDeadLettersByTaskIds([...removingIds])
        } catch (err) {
          log().warn('删任务后清理关联死信失败（不阻断删任务）', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskRemove.cleanupDeadLetters',
            fields: { taskIds: [...removingIds], error: String(err) },
          })
        }
      }
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId: root?.teamId ?? null, action: 'task/remove', target: id, detailJson: JSON.stringify({ taskId: id, taskIds: [...removingIds], childCount: descendants.length, removed, title: root?.title ?? null, titles: removing.map((t) => t.title), deadLettersRemoved, ...(purgeSummary === undefined ? {} : { purge: purgeSummary }) }) })
      log().info('任务已删除（含子任务）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskRemove', fields: { taskId: id, taskIds: [...removingIds], children: descendants.length, teamId: root?.teamId ?? null, removed, sessions: sessionsDeleted, dirs: dirsRemoved.length, deadLettersRemoved } })
      return { removed }
    },
    // ---------- S16：任务执行进度/失败记录（CAS 保护；前端/执行方回写检查点） ----------
    'employee/taskProgress': async (args): Promise<TeamTask> => {
      const id = requireString(args.id, 'id')
      const expectedRevision = requireRevision(args.expectedRevision)
      const patch: { checkpoint?: TeamTaskCheckpoint | null; failed?: { reason: string } } = {}
      if (args.checkpoint !== undefined && args.checkpoint !== null) {
        const c = args.checkpoint as { note?: unknown; stage?: unknown; at?: unknown }
        if (typeof c.note !== 'string' || c.note.trim() === '') throw new Error('checkpoint.note 不能为空')
        if (typeof c.at !== 'number') throw new Error('checkpoint.at 必须为时间戳')
        patch.checkpoint = {
          note: c.note.trim(),
          stage: typeof c.stage === 'string' && c.stage.trim() !== '' ? c.stage.trim() : undefined,
          at: c.at,
        }
      } else if (args.checkpoint === null) {
        patch.checkpoint = null // 显式清空检查点
      }
      if (args.failed !== undefined && args.failed !== null) {
        const f = args.failed as { reason?: unknown }
        if (typeof f.reason !== 'string' || f.reason.trim() === '') throw new Error('failed.reason 不能为空')
        patch.failed = { reason: f.reason.trim() }
      }
      const task = await taskBoardStore.progress(id, expectedRevision, patch)
      // 员工动作：执行方（owner 员工）回写进度/失败归因（双记 owner 员工 + 发起真人）
      auditLog({ actorKind: 'employee', employeeId: task.ownerId ?? null, userId: callerUserId(args), teamId: task.teamId, action: 'task/progress', target: id, detailJson: JSON.stringify({ checkpoint: patch.checkpoint?.stage ?? null, failed: patch.failed?.reason ?? null }) })
      log().info('任务进度已回写', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskProgress', fields: { taskId: id, teamId: task.teamId, hasCheckpoint: patch.checkpoint !== undefined, hasFailed: patch.failed !== undefined } })
      return task
    },
    // ---------- 任务板改版（2026-10-30）：查看页任务轴 ----------
    /**
     * 任务执行轴（查看页）：任务快照 + 与该任务相关的审计事件（时间升序）。
     *
     * 事件两类来源：
     *   ① task/* 生命周期审计 —— detailJson 里带 taskId（create/claim/dispatch/progress/complete/cancel…）；
     *   ② approval/respond（谁审批的）—— detailJson 里只有 sessionId，用「该任务的任务会话 id」反查匹配。
     * 任务会话取当前负责人的（owner 换人会话重建；历史 owner 的会话不在本快照，可接受的降级）。
     */
    'employee/taskTimeline': async (args): Promise<{ task: TeamTask; events: AuditRecord[] }> => {
      const id = requireString(args.taskId, 'taskId')
      const task = await taskBoardStore.get(id)
      if (task === undefined) throw new Error(`任务不存在: ${id}`)
      // O3（2026-11-09）：原来先取团队最近 200 条审计、再在 JS 里按 detailJson 过滤 ——
      // 200 条之外的本任务事件直接丢失，长任务的时间轴必然缺前半段。
      // 现在按 task_id 列在 SQL 里过滤 + 游标翻页（上限 10 页 / 2000 条兜底，
      // 防止异常数据把一次 RPC 拖成几十秒）。
      const auditEvents: AuditRecord[] = []
      let before: number | undefined
      for (let page = 0; page < 10; page++) {
        const batch = await auditStore.list({
          teamId: task.teamId,
          taskId: id,
          limit: 200,
          ...(before === undefined ? {} : { before }),
        })
        auditEvents.push(...batch)
        if (batch.length < 200) break
        before = batch[batch.length - 1]!.created_at
      }
      const sessionIds = new Set<string>()
      if (task.ownerId !== null) {
        try {
          const s = await sessionStore.getActive(task.ownerId, 'task', id)
          if (s !== undefined) sessionIds.add(s.sessionId)
        } catch (err) {
          /* 会话映射读不到 → 只展示生命周期事件 */
          log().warn('任务时间线读取会话映射失败（仅展示生命周期事件）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskTimeline.session', fields: { taskId: id, error: String(err) } })
        }
      }
      // 会话侧补充：`approval/respond` 的 detailJson 只带 sessionId、不带 taskId，
      // 按 action 单独捞一页再用 sessionId 命中（这类事件量小，200 条足够）。
      if (sessionIds.size > 0) {
        const approvals = await auditStore.list({ teamId: task.teamId, action: 'approval/respond', limit: 200 })
        for (const a of approvals) {
          if (a.detailJson === null || a.detailJson === undefined) continue
          try {
            const d = JSON.parse(a.detailJson) as { sessionId?: unknown }
            if (typeof d.sessionId === 'string' && sessionIds.has(d.sessionId)) auditEvents.push(a)
          } catch (err) {
            log().warn('任务时间线审计 detailJson 解析失败（忽略该条）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskTimeline.parse', fields: { auditId: a.id, error: String(err) } })
          }
        }
      }
      // 去重（同一行可能既按 task_id 命中、又按 sessionId 命中）+ 时间升序。
      const seenEvent = new Set<string>()
      const events = auditEvents
        .filter((a) => {
          if (seenEvent.has(a.id)) return false
          seenEvent.add(a.id)
          return true
        })
        .sort((a, b) => a.created_at - b.created_at)
      return { task, events }
    },
    // ---------- 任务板改版（2026-10-30）：产物页 ----------
    /**
     * 任务产物：团队工作空间里任务开工（claimedAt，缺省 createdAt）之后新写出的文件。
     * 团队未配置工作空间 → root=null + note 提示（前端据此显示空态说明）。
     */
    'employee/taskArtifacts': async (args): Promise<TaskArtifactsResult> => {
      const id = requireString(args.taskId, 'taskId')
      const task = await taskBoardStore.get(id)
      if (task === undefined) throw new Error(`任务不存在: ${id}`)
      // ① 首选：该任务 task 会话落库的 cwd。2026-11-27 起任务 cwd = **群根**（不再是每任务独立
      //    子目录），所以必须按任务开工时间（claimedAt，缺省 createdAt）过滤，否则会把群里所有
      //    任务/群聊产物都算到当前任务名下。
      const since = task.claimedAt ?? task.createdAt
      const groups: TaskArtifactGroup[] = []
      try {
        const sessions = await sessionStore.listTaskSessions()
        const cwds: string[] = []
        for (const s of sessions) {
          if (s.taskId !== id) continue
          const cwd = typeof s.cwd === 'string' ? s.cwd.trim() : ''
          if (cwd !== '' && !cwds.includes(cwd)) cwds.push(cwd)
        }
        for (const root of cwds) {
          try {
            groups.push({ root, source: 'session', items: await listWorkspaceFiles(root, since), note: null })
          } catch (err) {
            logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'taskArtifacts.scanSession' }, err, { root })
            groups.push({ root, source: 'session', items: [], note: `扫描失败：${err instanceof Error ? err.message : String(err)}` })
          }
        }
      } catch (err) {
        /* 会话表读不到 → 走回落 */
        log().warn('任务产物会话表读取失败（走团队工作空间回落）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskArtifacts.sessions', fields: { taskId: id, error: String(err) } })
      }
      // ② 回落：老会话 cwd 未落库 → 团队 workspace_path + 「开工后新写出」mtime 过滤。
      if (groups.length === 0) {
        const team = await teamStore.get(task.teamId).catch((err) => {
          log().warn('任务产物回落在读团队失败（视为未配置工作空间）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskArtifacts.fallbackTeam', fields: { teamId: task.teamId, error: String(err) } })
          return undefined
        })
        const root = typeof team?.workspacePath === 'string' ? team.workspacePath.trim() : ''
        if (root === '') {
          return {
            groups: [],
            note: '该任务还没有会话工作目录，团队也未配置工作空间。重开一次任务会话（或等下一次派发）后会自动建出默认目录。',
          }
        }
        try {
          groups.push({ root, source: 'team-fallback', items: await listWorkspaceFiles(root, since), note: null })
        } catch (err) {
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'taskArtifacts.scanFallback' }, err, { root, taskId: id })
          groups.push({ root, source: 'team-fallback', items: [], note: `扫描工作空间失败：${err instanceof Error ? err.message : String(err)}` })
        }
      }
      return { groups, note: null }
    },
    /**
     * 历史产物（2026-11-30）：任务板头部「发布任务」左侧入口，按当前筛选目标扫对应工作空间。
     *
     * target：`team:<id>` = 该群工作空间；`emp:<id>` = 该员工单聊工作空间；
     * 空串 = 全部（群根 + 员工根都扫，每组仍各自按 mtime 倒序）。
     *
     * 与 `taskArtifacts` 的区别：**不按任务开工时间过滤** —— 任务删库后留在工作空间根目录的
     * .md 产物仍要能翻出来（用户明确「产物是故意没删的」）。`listWorkspaceFiles(root, 0)`
     * 已按 mtime 倒序。读不到目标（已删）→ 明确报错，不静默扫别处。
     */
    'employee/workspaceArtifacts': async (args): Promise<TaskArtifactsResult> => {
      const target = typeof args.target === 'string' ? args.target.trim() : ''
      interface ScanSpec { root: string; source: 'team-history' | 'employee-history' }
      const specs: ScanSpec[] = []
      const pushTeam = async (id: string): Promise<void> => {
        const team = await teamStore.get(id).catch((err) => {
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'workspaceArtifacts.teamGet' }, err, { teamId: id })
          return undefined
        })
        if (team === undefined) throw new Error(`群聊不存在: ${id}`)
        const configured = typeof team.workspacePath === 'string' ? team.workspacePath.trim() : ''
        specs.push({ root: configured !== '' ? configured : defaultTeamWorkspace(team.name), source: 'team-history' })
      }
      const pushEmployee = async (id: string): Promise<void> => {
        const emp = await employeeStore.get(id).catch((err) => {
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'workspaceArtifacts.employeeGet' }, err, { employeeId: id })
          return undefined
        })
        if (emp === undefined) throw new Error(`数字员工不存在: ${id}`)
        specs.push({ root: defaultEmployeeWorkspace(id), source: 'employee-history' })
      }
      if (target.startsWith('team:')) await pushTeam(target.slice(5))
      else if (target.startsWith('emp:')) await pushEmployee(target.slice(4))
      else if (target === '') {
        const [teams, employees] = await Promise.all([teamStore.list(), employeeStore.list()])
        for (const t of teams) {
          const configured = typeof t.workspacePath === 'string' ? t.workspacePath.trim() : ''
          specs.push({ root: configured !== '' ? configured : defaultTeamWorkspace(t.name), source: 'team-history' })
        }
        for (const e of employees) specs.push({ root: defaultEmployeeWorkspace(e.id), source: 'employee-history' })
      } else throw new Error(`未知的筛选目标: ${target}`)

      const groups: TaskArtifactGroup[] = []
      for (const spec of specs) {
        try {
          groups.push({ root: spec.root, source: spec.source, items: await listWorkspaceFiles(spec.root, 0), note: null })
        } catch (err) {
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'workspaceArtifacts.scan' }, err, { root: spec.root, target })
          groups.push({ root: spec.root, source: spec.source, items: [], note: `扫描工作空间失败：${err instanceof Error ? err.message : String(err)}` })
        }
      }
      if (groups.length === 0) {
        return { groups: [], note: '当前没有群聊或数字员工，工作空间里自然也没有产物。' }
      }
      return { groups, note: null }
    },
    // ---------- 任务执行历史（2026-11-26；用户口径「认领后应该有每次的执行历史」） ----------
    /**
     * 某个任务的全部执行历史（按开始时间升序）。
     *
     * 一行 = 一次执行：第几次、谁跑的、哪条会话、起止时间、结果（跑通/失败/叫停/截断）、
     * 失败原因、来源（认领开工/自动重试/重派）。前端「任务详情 · 执行历史」区块直接渲染，
     * 点会话可跳「模型调用过程」。
     */
    'employee/taskAttempts': async (args): Promise<TaskAttemptWire[]> => {
      const taskId = requireString(args.taskId, 'taskId')
      const rows = await taskBoardStore.listAttempts(taskId)
      const out: TaskAttemptWire[] = []
      for (const a of rows) {
        let employeeName: string | null = null
        if (a.employeeId !== null) {
          const emp = await employeeStore.get(a.employeeId).catch(() => undefined)
          employeeName = emp?.name ?? null
        }
        out.push({
          attemptNo: a.attemptNo,
          employeeId: a.employeeId,
          employeeName,
          sessionId: a.sessionId,
          startedAt: a.startedAt,
          endedAt: a.endedAt,
          outcome: a.outcome,
          error: a.error,
          source: a.source,
        })
      }
      return out
    },
    /**
     * 批量执行次数（2026-12-05）：任务板列表每行「执行 N 次」。
     * 单次 IN 查询拿全页，不为每行发一条 taskAttempts RPC。
     */
    'employee/taskAttemptCounts': async (args): Promise<Record<string, number>> => {
      let taskIds: string[] = []
      if (Array.isArray(args.taskIds)) {
        taskIds = args.taskIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      } else if (args.taskIds !== undefined && args.taskIds !== null) {
        throw new Error('taskIds 必须为字符串数组')
      }
      return taskBoardStore.countAttempts(taskIds)
    },
    // ---------- 审计报告（2026-10-30）：任务 token 用量 ----------
    /**
     * 任务 token 用量：任务 → 该任务的 DSH 会话（`dasep_employee_session.chat_kind='task'`）
     * → host 用量账本（`~/.dasep/dasep-token-usage.json`，供应商上报的精确值）累计。
     *
     * 入参 `taskIds`（可选）：只看这些任务；省略 = 全部任务（调用方应尽量传，省得算全表）。
     * 返回值里的 `sessions` 供查看页逐会话拉「模型调用过程」。
     * 账本不回溯计量桥启用前的会话 → 未命中时 `available=false`（UI 显示「—」，不是 0）。
     */
    'employee/taskTokenUsage': async (args): Promise<Record<string, TaskUsage>> => {
      let wanted: string[] | undefined
      if (Array.isArray(args.taskIds)) {
        wanted = args.taskIds.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
      } else if (args.taskIds !== undefined && args.taskIds !== null) {
        throw new Error('taskIds 必须为字符串数组')
      }
      const bindings = await sessionStore.listTaskSessions()
      const ledger = await readSessionUsage()
      return aggregateTaskUsage(bindings, ledger, wanted)
    },
    // ---------- P0-5 记忆面成本月度聚合（审计页/成本页可调用；复用 dasep_audit 通道） ----------
    /**
     * 记忆面月度成本：`dasep_audit` 里 memory/* 事件按月 × 员工 × 团队 × action 汇总。
     * 入参全可选：employeeId / teamId / action（如 'memory/retrieve'）/ month（'YYYY-MM'）。
     * 返回 MemoryCostRow[]（含 inputTokens/outputTokens/calls；token 为 ≈3.6 字/token 估算值）。
     */
    'employee/memoryCost': async (args): Promise<MemoryCostRow[]> => {
      const filter: Parameters<IAuditStore['memoryCostMonthly']>[0] = {}
      if (typeof args.employeeId === 'string' && args.employeeId.trim() !== '') filter.employeeId = args.employeeId.trim()
      if (typeof args.teamId === 'string' && args.teamId.trim() !== '') filter.teamId = args.teamId.trim()
      if (typeof args.action === 'string' && args.action.trim() !== '') filter.action = args.action.trim()
      if (typeof args.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(args.month.trim())) filter.month = args.month.trim()
      else if (args.month !== undefined && args.month !== null) throw new Error('month 必须为 YYYY-MM 形式')
      return auditStore.memoryCostMonthly(filter)
    },
    // ---------- S18 团队聊天室 ----------
    'employee/teamChatList': async (args): Promise<ChatMessage[]> => {
      const teamId = requireString(args.teamId, 'teamId')
      let limit: number | undefined
      if (args.limit !== undefined && args.limit !== null) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) {
          throw new Error('limit 必须为 1–200 的整数')
        }
        limit = args.limit
      }
      return chatStore.listByTeam(teamId, {
        before: args.before === null || args.before === undefined ? undefined : requireString(args.before, 'before'),
        after: args.after === null || args.after === undefined ? undefined : requireString(args.after, 'after'),
        limit,
      })
    },
    'employee/teamChatDelete': async (args): Promise<{ removed: number; sessionIds: string[] }> => {
      const teamId = requireString(args.teamId, 'teamId')
      if (!Array.isArray(args.ids) || args.ids.some((x) => typeof x !== 'string')) {
        throw new Error('ids 必须为字符串数组')
      }
      if (args.ids.length > 200) throw new Error('单次最多删除 200 条消息')
      const team = await teamStore.get(teamId)
      if (team === undefined) throw new Error(`团队不存在：${teamId}`)
      const removed = await chatStore.removeMany(teamId, args.ids as string[])
      // 删完还要**清模型上下文**（2026-11-02）：群聊消息本体只落 SQLite，但每条 human 消息
      // 都被投喂进了员工的群聊会话（`session/prompt` → DSH 追加式 jsonl），只删行不删上下文
      // = 群里看不见了、员工却还"记得"。这里把该群所有群聊会话 id 交回前端，由前端走宿主
      // 桥 `dasep-session/delete`（归档 + 删 jsonl + 清投影缓存 + 清 meta）真正清掉，
      // 随后前端调 `teamChatForget` 清掉本模块的会话映射 —— 下次唤醒自动建干净会话。
      // ⚠️ 为什么不在后端直接删文件：删 DSH 会话要「先 stopActivity 再删」，那是宿主桥的
      // 编排（模块里裸删会被 DSH 内存里的活会话写回，且投影缓存不收敛）。
      //
      // 2026-11-09 补漏（B9）：群里 @ 派活时，原话被投喂进的是**该任务的任务会话**
      // （chatKind='task'，sessionKey=taskId），只清 team 会话 = 群里看不到了、员工在任务里
      // 还继续"记得"。这里按 sourceKey（`chat-@:<消息id>:<员工id>`）反查由这批消息派生的任务，
      // 把它们的任务会话一并交回；仍在执行中的任务不清（会抽走正在跑的那一轮上下文），只 warn。
      const deletedIds = args.ids as string[]
      const affectedTaskIds: string[] = []
      if (removed > 0) {
        try {
          for (const t of await taskBoardStore.listByTeam(teamId)) {
            const m = /^chat-@:([0-9a-fA-F-]{36}):/.exec(t.sourceKey ?? '')
            if (m === null || !deletedIds.includes(m[1]!)) continue
            if (t.status === 'in_progress') {
              log().warn('消息已删除但任务仍在进行中，未清其任务会话（避免抽走正在跑的上下文）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatDelete',
                fields: { teamId, taskId: t.id, sourceKey: t.sourceKey },
              })
              continue
            }
            affectedTaskIds.push(t.id)
          }
        } catch (err) {
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatDelete.affectedTasks' }, err, { teamId })
        }
      }
      const sessionIds = removed > 0
        ? (await sessionStore.listActiveChatSessions())
            .filter(
              (s) =>
                (s.chatKind === 'team' && s.sessionKey === teamId) ||
                (s.chatKind === 'task' && affectedTaskIds.includes(s.sessionKey)),
            )
            .map((s) => s.sessionId)
        : []
      // 关键节点：群聊消息已被真人批量删除（审计双记发起人，留痕可追责）。
      if (removed > 0) {
        // P0-2：删消息后历史摘要缓存置失效 —— 摘要里若残留已删内容，下次投喂按边界检测
        // 整体重建（fail-open：失效失败只延迟重建，不阻断删除）。
        if (digestStore !== undefined) {
          await digestStore.invalidate(teamId).catch((err) => {
            log().warn('群聊摘要缓存失效失败（下次投喂按边界自愈）', {
              where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatDelete.digest',
              fields: { teamId, error: String(err) },
            })
          })
        }
        const userId = callerUserId(args)
        auditLog({
          actorKind: 'human',
          employeeId: null,
          userId,
          teamId,
          action: 'chat/message-delete',
          target: `团队「${team.name}」聊天室`,
          detailJson: JSON.stringify({ teamId, requested: args.ids.length, removed, clearedSessions: sessionIds.length }),
        })
        log().info('群聊消息已批量删除（含清上下文会话）', {
          where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatDelete',
          fields: { teamId, requested: args.ids.length, removed, sessionIds: sessionIds.length },
        })
      }
      return { removed, sessionIds }
    },
    /**
     * 群聊删除后的会话映射清理（2026-11-02）：DSH 侧会话已由前端经宿主桥删除，
     * 这里把 `dasep_employee_session` 里对应的 team 会话行清掉（否则下一次 `chatOpen`
     * 会复用一条磁盘上已不存在的 sessionId，表现为「打开就报 SESSION_NOT_FOUND」）。
     * 只允许删「本团队 + chat_kind='team'」的行，防越权删别人的会话。
     */
    'employee/teamChatForget': async (args): Promise<{ forgot: number }> => {
      const teamId = requireString(args.teamId, 'teamId')
      if (!Array.isArray(args.ids) || args.ids.some((x) => typeof x !== 'string')) {
        throw new Error('ids 必须为字符串数组')
      }
      if (args.ids.length === 0) return { forgot: 0 }
      const forgot = await sessionStore.removeTeamSessions(teamId, args.ids as string[])
      log().info('群聊清上下文：会话映射已清', {
        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatForget',
        fields: { teamId, requested: args.ids.length, forgot },
      })
      return { forgot }
    },
    /**
     * 群聊推理链路（2026-11-04）：群聊聊天室消息落 SQLite、没有私聊那条 DSH follow 流，
     * 但每个成员的群会话（chatKind='team'，sessionKey=teamId）是真 DSH 会话，投喂/回复
     * 都有镜像（dasep_session_message）。这里按团队把它们按会话分组返回，链路 tab 据此
     * 渲染「谁收到了什么投喂、回了什么」—— 与单聊「推理链路」tab 对齐的最小实现。
     * 只读、只回 active 会话（删除后重建的旧会话不在映射里，自然不出现）。
     *
     * 2026-11-04 补来源：**本团队名下任务的任务会话**（chatKind='task' 且 sessionKey ∈
     * 本团队任务 id）也算群聊链路 —— 群里 @ 的需求常被转成任务、回复经任务会话播报进群，
     * 只查 team 会话会出现「小丽在群里答了话、链路 tab 里却没有她」的缺口。
     */
    'employee/teamChatChain': async (args): Promise<TeamChatChainSession[]> => {
      const teamId = requireString(args.teamId, 'teamId')
      const active = await sessionStore.listActiveChatSessions()
      // ① 群聊专用会话
      const teamSessions = active.filter((s) => s.chatKind === 'team' && s.sessionKey === teamId)
      // ② 本团队名下任务的任务会话（任务查询失败不阻断：链路少一类来源，不是全坏）
      const taskTitleById = new Map<string, string>()
      try {
        for (const t of await taskBoardStore.listByTeam(teamId)) taskTitleById.set(t.id, t.title)
      } catch (err) {
        logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatChain' }, err, { teamId })
      }
      const taskSessions = active.filter((s) => s.chatKind === 'task' && taskTitleById.has(s.sessionKey))

      // ③ 历史轮次会话（2026-11-08）：11-03~11-07 群里 @ 员工的回复走员工单聊 chat 会话，
      //    或任务已被清库的 task 会话（sessionKey 在任务表里查不到），①② 都命中不了，
      //    但群消息行和 DSH 会话日志都还在。唯一准入凭据是「本群员工消息行」：
      //    先按消息里的 senderId 圈定候选会话，再把该员工在本群的消息作为锚点交给前端，
      //    由前端做「文本指纹 + 时间窗 + 轮次区间」三重匹配。后端不整条会话回放，
      //    因此员工私聊 / 别的群的轮次不会混进群链路。
      const anchorsByEmployee = new Map<string, TeamChatChainAnchor[]>()
      try {
        const rows = await chatStore.listByTeam(teamId, { limit: 200 })
        for (const m of rows) {
          if (m.senderKind !== 'employee' || m.content === '') continue
          const list = anchorsByEmployee.get(m.senderId) ?? []
          list.push({ at: m.createdAt, text: m.content.slice(0, 240) })
          anchorsByEmployee.set(m.senderId, list)
        }
      } catch (err) {
        logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatChain.anchors' }, err, { teamId })
      }
      const claimed = new Set([...teamSessions, ...taskSessions].map((s) => s.sessionId))
      const historySessions = active.filter(
        (s) =>
          (s.chatKind === 'chat' || s.chatKind === 'task') &&
          !claimed.has(s.sessionId) &&
          anchorsByEmployee.has(s.employeeId),
      )

      const out: TeamChatChainSession[] = []
      for (const s of [...teamSessions, ...taskSessions]) {
        const isTask = s.chatKind === 'task'
        const messages = sessionMessages !== undefined
          ? await sessionMessages.listBySession(s.sessionId, { limit: 200 })
          : []
        out.push({
          employeeId: s.employeeId,
          sessionId: s.sessionId,
          lastActiveAt: s.lastActiveAt,
          messages,
          chainKind: isTask ? 'task' : 'team',
          taskTitle: isTask ? (taskTitleById.get(s.sessionKey) ?? null) : null,
        })
      }
      for (const s of historySessions) {
        out.push({
          employeeId: s.employeeId,
          sessionId: s.sessionId,
          lastActiveAt: s.lastActiveAt,
          // 不给镜像链：history 会话里混着员工私聊轮次，快照拉取失败时回退镜像会把私话显示出来。
          // 准入判断全在前端按锚点完成，失败 = 这个会话不贡献任何条目。
          messages: [],
          chainKind: 'history',
          taskTitle: null,
          anchors: anchorsByEmployee.get(s.employeeId) ?? [],
        })
      }
      // 最近活跃的成员排前面（与侧栏口径一致）。
      out.sort((a, b) => b.lastActiveAt - a.lastActiveAt)
      return out
    },
    'employee/teamChatSend': async (args): Promise<ChatMessage> => {
      const teamId = requireString(args.teamId, 'teamId')
      const content = requireString(args.content, 'content')
      const senderKind = args.senderKind === 'employee' ? 'employee' : args.senderKind === 'human' ? 'human' : null
      if (senderKind === null) throw new Error('senderKind 必须为 employee/human')
      // 发件人服务端定案（A2，2026-10-31）：不信任客户端自报身份，与协作工具 team_chat_say 同口径。
      //  - 员工路径：senderId/senderName 全由服务端解析 —— 员工必须存在、在职、且是目标团队成员；
      //    已停用员工借 RPC 通道发言 = 绕过停用禁言语义，直接拒绝（与回复回写「停用宽限」不同：
      //    宽限只放行停用前已跑轮次的自然语言回写，不放行主动发言）。
      //  - 真人路径：优先取壳注入的真实 callerUserId（合法 user:<uuid> 才认），否则落本机占位身份。
      const callerId = callerUserId(args)
      const team = await teamStore.get(teamId)
      // 团队不存在 → 两条路径都直接拒（2026-11-03）：真人路径此前只在 team 存在时做 A3 成员校验，
      // team 为 undefined 就**跳过校验并继续落库**（一条指向不存在团队的孤儿消息，还会触发
      // Lead 意图投喂/回执逻辑）。团队是我们自己的真源，查不到就是非法请求，没什么可容忍的。
      if (team === undefined) throw new Error(`团队不存在：${teamId}`)
      let senderId: string
      let senderName: string
      if (senderKind === 'employee') {
        const employeeId = requireString(args.senderId, 'senderId')
        const emp = await employeeStore.get(employeeId)
        if (emp === undefined) throw new Error(`员工不存在：${employeeId}`)
        if (emp.status !== 'active') throw new Error(`「${emp.name}」已停用，无法在团队聊天室发言（停用 = 禁言）`)
        const isMember = team.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId)
        if (!isMember) throw new Error(`「${emp.name}」不是团队「${team.name}」的成员，无法在该团队聊天室发言`)
        senderId = emp.id
        senderName = emp.name
      } else {
        senderId = resolveHumanSenderId(callerId)
        senderName = args.senderName === null || args.senderName === undefined ? '' : requireString(args.senderName, 'senderName')
        // A3（2026-10-31）：真人也要是**该团队的 human 成员**才能在本群发言。
        // 此前只校验 user:<uuid> 格式 —— 任何合法身份都能往任意团队灌消息（内容进聊天室，
        // 还会触发 Lead 意图投喂），等于跨团队信息注入。判定已抽到 assertHumanMember，
        // 与 teamChatFollowup / teamChatTransfer 共用一份（2026-11-09 补漏）。
        assertHumanMember(team, senderId)
      }
      // 历史任务引用随消息落 taskIds：quote 卡与「本次任务」元数据口径一致（不是派发播报，
      // useTeamTaskCards 按其文案白名单不会误挂拆分卡）。解析必须早于落库，后端路由也复用它。
      const quotedEarly = splitQuotes(content)
      const refTaskIds = taskRefsOf(quotedEarly.quotes)
      // # 历史任务引用：卡片只带标题/id 不够用。按 id 回查任务板的真实交付小结，
      // 拼成显式材料块随投喂一起给管家，避免它拿工作区里同名/相近文件猜来源。
      const refDetails: string[] = []
      /**
       * 2026-12-07 用户拍板：引用的历史任务**已分配** → 优先由该任务执行者回复；
       * 任务未分配 / 执行者已删 → 不注入，L0 自然落管家接手。
       * 与材料块同一次回查收集，不额外查库；只取本团队任务。
       * 执行者不在本团队也能命中（routeToEmployee 开头会 ensureTeamMember 自动拉入）；
       * 已删除 / 停用则 employeeStore.get 失败 / routeToEmployee 回执拦截，不会误派。
       */
      const taskAssigneeTargets: Array<{ employeeId: string; name: string }> = []
      for (const taskId of refTaskIds) {
        const task = await taskBoardStore.get(taskId).catch(() => undefined)
        if (task === undefined || task.teamId !== teamId) continue
        const ownerEmployee = task.ownerId === null ? undefined : await employeeStore.get(task.ownerId).catch(() => undefined)
        const ownerName = task.ownerId === null ? '未指派' : ownerEmployee?.name ?? '未知员工'
        if (ownerEmployee !== undefined && !taskAssigneeTargets.some((t) => t.employeeId === ownerEmployee.id)) {
          taskAssigneeTargets.push({ employeeId: ownerEmployee.id, name: ownerEmployee.name })
        }
        // resultSummary 可为 null（死信 / 被叫停 / 未交付的任务都没有小结）：先兜底成空串再 trim，
        // 不能用 `?.trim() !== '' ? x!.trim()` —— null 时可选链返回 undefined 会进真分支，再对 null 调 trim 抛空指针。
        const summaryRaw = task.resultSummary ?? ''
        const summary = summaryRaw.trim() !== '' ? summaryRaw.trim() : '（无交付小结）'
        refDetails.push(
            `- 任务「${task.title}」（id ${task.id}，状态 ${task.status}，负责人 ${ownerName}）\n` +
            `  交付小结：${summary.length > 1500 ? `${summary.slice(0, 1500)}…` : summary}`,
        )
      }
      const taskRefMaterial = refDetails.length === 0
        ? ''
        : [
            '【引用材料（系统按任务 id 从任务板取；这是本次提问的真实依据，优先于工作区里同名/相近文件）】',
            ...refDetails,
          ].join('\n')
      const taskRefContext = taskRefMaterial === ''
        ? ''
        : `\n${taskRefMaterial}\n拆任务时把上述任务 id 原样填进 task_assign 的 sourceTaskIds，并在 description 里写明依据哪几份材料。`
      const msg = await chatStore.send({ teamId, senderKind, senderId, senderName, content, taskIds: refTaskIds })
      // 关键节点：群聊消息已落库（真人/员工发言入口）。
      log().info('群聊消息已落库', {
        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend',
        fields: { teamId, senderKind, senderId, senderName, chars: content.length, messageId: msg.id },
      })
      // S26 聊天室协作任务（用户拍板规则）：
      //   真人消息含 @员工名 → 定向指派：每个被@员工落板 1 任务（owner=被@）+ claim + 定向投喂
      //   真人消息不含 @ → 投喂团队 Lead（mailbox kind='task'，Lead 分析判定任务/讨论；回复 @ 则指派）
      //   员工发言 → 只落库不触发分派（防循环）。
      // ⚠️ P3/U4：>feedTruncateChars 字**不再静默丢弃**——截断前 N 投喂 + 聊天室回执；@ 解析仍用原文
      //   （防 @ 落在被截断的后半段而丢失）。N = 员工配置 longConversation.dialog.feedTruncateChars
      //   （P0-3 参数化，默认 400 = 现状硬截断行为；settings 页「长会话 · 群聊投喂」可调）。
      //   P0-3b：summary.longMessageFallback 开启时，超长消息先由摘要 LLM 提炼要点替代硬截断
      //   （同一摘要通道 summarizeLongMessage）；LLM 失败回落硬截断，不阻断投喂（fail-open）。
      //   P3/U5：团队无 Lead → 回执提示，不再无声。
      if (senderKind === 'human') {
        // 团队在上面已判非空（`团队不存在` 抛错），这里保留可选类型只为不动下面整块缩进。
        const lead: TeamDetail | undefined = team
        if (lead !== undefined) {
          const empCfg = getEmployeeModuleSettings().longConversation
          const feedMaxChars = empCfg.dialog.feedTruncateChars
          // 截断额度只按真人敲的正文计；引用块（回复摘录 / # 历史任务）是结构化上下文，
          // 不计入「消息过长」，否则引用一条长任务就会误触发截断回执。
          const bodyChars = quotedEarly.body.trim().length
          const truncated = bodyChars > feedMaxChars
          let feedText = truncated ? content.slice(0, feedMaxChars) : content
          // 2026-11-09 修：截断分支此前从不置 mode，审计里恒为 'none'（摘要兜底才写 'summary'），
          // 于是「这次到底是硬截断还是摘要」在审计上不可分辨。
          let feedMode: 'truncate' | 'summary' | 'none' = truncated ? 'truncate' : 'none'
          if (truncated && empCfg.summary.longMessageFallback) {
            try {
              const digested = await summarizeLongMessage(content, empCfg)
              if (digested !== '') {
                feedText = digested
                feedMode = 'summary'
                // P0-5：长消息兜底 LLM 成本落 memory/summarize（真人触发，归属 caller + team；估算口径）。
                recordMemoryBilling(auditStore, {
                  action: MEMORY_BILLING_ACTIONS.summarize,
                  actorKind: 'human',
                  employeeId: null,
                  userId: callerId,
                  teamId,
                  kind: 'long-message',
                  inputChars: content.length,
                  outputChars: digested.length,
                })
              }
            } catch (err) {
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.longMessageFallback' }, err, { teamId, chars: content.length })
            }
          }
          // 材料块独立于截断/摘要逻辑：用户正文再长，引用的任务 id 与交付小结也必须完整到管家。
          if (taskRefContext !== '') feedText = `${feedText}${taskRefContext}`
          // 花名册：团队成员 ∪ 全库在职员工（与 IM 入口 / Lead 意图消费者口径一致）。
          // 此前只含团队成员 → 群聊里叫一个「不在本团队」的员工（如人事助理小丽）永远匹配不到，
          // 消息被错投给 Lead（表现为「叫小丽没反应」）。扩池后任何在职员工都能被昵称/@ 直达；
          // 命中非成员在下方自动拉入本团队（否则 flushEmployeeReplyToChat 按 teamsOf 取不到团队
          // → 员工回复静默不进群）。
          // O1（2026-11-09）：构建逻辑收敛到 employee-roster.ts（唯一实现），
          // 且内部一次 employeeStore.list() 批量取，不再逐成员 get()（20 人团队 60+ 次查询）。
          const roster = await buildTeamRoster({
            team: lead,
            employeeStore,
            mode: getEmployeeModuleSettings().assign.intentRosterMode,
          })
          // Router 配置只看模块级「助理」tab（2026-11-03 用户口径：Router 是看门狗/助理的配置，
          // 不落到员工身上）。每次现读 config.yml（settings-store 无缓存，改设置即时生效）。
          const moduleRouterCfg = getEmployeeModuleSettings().router
          const strictMode = moduleRouterCfg.strictMode
          const routerModel = moduleRouterCfg.model

          // 引用回复隔离（2026-10-31 用户口径「引用谁就只回谁」）：
          //   ① @ 解析只认用户敲的正文 —— 前端 encodeQuotes 把 <quote src="小丽">摘录</quote>
          //     拼在正文最前，若拿原始全文解析，src 里的发送者名与摘录里出现的员工名都会被
          //     裸称呼规则误命中（引用小丽的消息说「收到」也会唤醒小丽，甚至误醒摘录里的别人）。
          //   ② **裸称呼（句首喊名字/昵称）优先于引用**（2026-11-08 用户口径）：
          //     引用 A 的消息、但句首喊的是 B → 派 B，引用只当上下文；
          //   ③ 引用块的发送者命中花名册 → 按引用对象路由（对那条回答的追问，仅在无任何点名时生效）；
          //     显式 @ 与句首称呼都是人当场敲的指派，引用让位；引用对象没参与路由时补透明回执
          //     （见 formatMentionOverQuoteHint，仅显式 @ 场景）。
          //   ④ Lead 兜底投喂仍用含引用块的原始全文（Lead 需要引用上下文做分析）。
          const quoted = quotedEarly
          const mentionBody = quoted.body
          const bodyMentions = parseMentions(mentionBody, roster)
          // # 历史任务是**上下文材料**，不再等价 @ 执行者：没显式 @ 就照常走管家主路径。
          // 多 owner 引用因此不会触发多目标拦截，也不抢真人当场点名的优先级。
          const mentions = bodyMentions
          // 关键节点：@ 解析结果（谁被点名 → 谁接收）。
          log().info('群聊 @ 解析结果', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.mentions',
            fields: {
              teamId,
              chars: content.length,
              truncated,
              rosterSize: roster.length,
              mentions: mentions.map((m) => ({ id: m.employeeId, name: m.name })),
              quotes: quoted.quotes.map((q) => q.sourceLabel ?? ''),
              strictMode,
              routerModel,
              leadEmployeeId: lead.leadEmployeeId,
            },
          })

          /** 系统回执（助理口吻）：把路由结果写回群，真人能看见「这句话去哪了 / 为什么没派」。 */
          const say = async (text: string): Promise<void> => {
            try {
              await chatStore.send({ teamId, senderKind: 'human', senderId: SYSTEM_USER_ID, senderName: '助理', content: text })
            } catch (err) {
              // 回执失败属可见性降级：路由动作本身已生效，不能因回执失败回滚。
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.say' }, err, { teamId })
            }
          }

          // 2026-12-08（用户口径）：引用历史任务 +「重试/继续」空指令，且原任务已被**收回**
          // （pending 待认领）→ 弹「负责人选择框」：选中谁就把这条原任务直接派给谁（复用、不新建）；
          // 超时未选自动退回原负责人（lastReclaimOwnerId）。
          // 只接管「已收回」这一种；终态复活 / 在飞追加仍走原链路（下方 routeToEmployee）。
          // 2026-12-08 补：真人已显式 @ 具体员工时，**不许被重试选择框抢走** ——
          // 用户口径「已经 @ 了就不该管家来接收」；带 @ 的重试一律走下方 mention 直投链。
          if (refTaskIds.length > 0 && isRetryDirective(content) && bodyMentions.length === 0 && unresolvedMentionLabels(mentionBody, roster).length === 0) {
            const retryChooser = getTaskRetryChooserHook()
            if (retryChooser !== undefined) {
              for (const taskId of refTaskIds) {
                const origin = await taskBoardStore.get(taskId).catch(() => undefined)
                if (origin === undefined || origin.teamId !== teamId) continue
                if (origin.status !== 'pending' || origin.cancelledAt !== null) continue
                // 累计执行次数（含初次、跨收回累计）：达上限 → 终止，不再弹框（用户口径：重试失败即终止）。
                let execCount = origin.retryCount
                try {
                  const n = (await taskBoardStore.countAttempts([origin.id]))[origin.id]
                  if (typeof n === 'number' && n > 0) execCount = n
                } catch {
                  /* 统计失败退回 retry_count 口径，不阻断 */
                }
                if (execCount >= MAX_TASK_RETRY) {
                  await taskBoardStore.markDeadLetter(origin.id, origin.lastError ?? `累计执行 ${execCount} 次均失败`).catch(() => undefined)
                  await say(`任务「${origin.title}」累计执行 ${execCount} 次仍失败，已达上限 ${MAX_TASK_RETRY} 次，任务已终止、不再重试。请人工处理或重新派发。`)
                  auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/retry-exhausted', target: origin.title, detailJson: JSON.stringify({ taskId: origin.id, execCount }) })
                  log().info('引用已收回任务重试 → 已达执行上限，终止不再弹框', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.retryExhausted',
                    fields: { teamId, taskId: origin.id, execCount },
                  })
                  return msg
                }
                await say(`任务「${origin.title}」已收回、待认领，正在等你选择负责人重试（超时未选会自动退回原负责人）。`)
                void Promise.resolve(
                  retryChooser({
                    teamId,
                    taskId: origin.id,
                    taskTitle: origin.title,
                    previousOwnerId: origin.lastReclaimOwnerId,
                    senderName,
                    leadEmployeeId: lead.leadEmployeeId ?? '',
                  }),
                ).catch((err) => {
                  logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.retryChooser' }, err, { teamId, taskId: origin.id })
                })
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/retry-chooser', target: origin.title, detailJson: JSON.stringify({ taskId: origin.id, execCount, previousOwnerId: origin.lastReclaimOwnerId }) })
                log().info('引用已收回任务重试 → 弹负责人选择框（复用原任务，不新建）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.retryChooser',
                  fields: { teamId, taskId: origin.id, execCount, previousOwnerId: origin.lastReclaimOwnerId },
                })
                return msg
              }
            }
          }

          /**
           * 执行错误回执（员工本人发声，2026-11-27 用户口径）：
           * 「助理」只接管**员工忙 / 通用信息回复**（排队第 N 位、状态查询、无 Lead 等）；
           * 派发/投喂失败是员工自己的执行结果，必须由它本人在群里说明，不再借助理的嘴。
           * 附带好处：前端 optimisticRun 的撤除判据是「该员工发了一条消息」，员工本人回执
           * 会顺手撤掉「准备中」占位，不会出现「助理报错、管家还在准备中」的两张皮。
           */
          const sayAsEmployee = async (employee: { id: string; name: string }, text: string): Promise<void> => {
            try {
              await chatStore.send({ teamId, senderKind: 'employee', senderId: employee.id, senderName: employee.name, content: text })
            } catch (err) {
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.sayAsEmployee' }, err, { teamId, employeeId: employee.id })
            }
          }

          /**
           * 点名（@ / 路由判定）到「群外」员工 → 先把他拉进本群。
           *
           * 为什么单独抽出来、且必须放在所有派发 return 之前：旧实现只在 routeToEmployee
           * 最末尾的「常规派活」分支 addMember，而「运行中追加成功」「去重命中」都会提前
           * return —— 这几条路径下员工照样能回复，却永远不进成员表（UI 上一直挂着
           * 「群外（自动加入本群）」）。状态查询分支更是一步都不经过 routeToEmployee。
           * 入群是 UI 已承诺的动作，与这一条消息最后走哪条路由分支无关。
           */
          const autoJoined = new Set<string>()
          const joinWarned = new Set<string>()
          const ensureTeamMember = async (employeeId: string, name: string): Promise<void> => {
            if (autoJoined.has(employeeId) || lead.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId)) return
            try {
              const detail = await teamStore.addMember(teamId, { memberType: 'employee', employeeId })
              // 刷新本轮团队快照：后续分支（L1 判定 / routeToEmployee）都用最新成员，
              // 同一条消息里也不会重复 INSERT。
              lead.members = detail.members
              autoJoined.add(employeeId)
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'team/auto-addMember', target: name, detailJson: JSON.stringify({ employeeId, trigger: 'mention' }) })
              log().info('群聊自动拉入成员', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.ensureTeamMember',
                fields: { teamId, employeeId, employeeName: name, members: detail.members.length },
              })
            } catch (addErr) {
              // 团队配额上限 / 引用异常：不阻断后续派活，但必须让真人看见「为什么没加进来」，
              // 否则弹层还写着「自动加入本群」，实际静默失败。
              log().warn('群聊自动拉入成员失败（继续派活）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.ensureTeamMember',
                fields: { teamId, employeeId, employeeName: name, error: String(addErr) },
              })
              if (!joinWarned.has(employeeId)) {
                joinWarned.add(employeeId)
                await say(`「${name}」未能自动加入本群（${addErr instanceof Error ? addErr.message : String(addErr)}）。这次仍会尝试派活，但他不会出现在成员列表里，请到群管理手动添加或检查团队配额。`)
              }
            }
          }

          /**
           * 状态应答（L0 状态类 / L1 status 判定共用）：**助理直接答**，不惊动任何员工。
           *
           * 2026-11-09：
           *   · 任务板**提前查**，主体 = 运行登记 ∪ 任务板 in_progress 的负责人，不再只靠
           *     `runningTurns` 那份 10 分钟 TTL 的进程内近似值；
           *   · 指代式追问（「上面那个任务怎么样了」）由 `isDeicticStatusQuery` 命中后
           *     报那条具体任务的状态，而不是笼统「当前谁在跑」；
           *   · 空态真查待投喂队列，不再空口说「也没有排队中的活儿」。
           */
          const answerStatus = async (target?: { employeeId: string; name: string }, queryText?: string): Promise<void> => {
            const now = Date.now()
            const running = runningTurns?.listByTeam(teamId) ?? []
            const nameOf = (id: string): string => roster.find((r) => r.id === id)?.name ?? '员工'
            const tasks = await taskBoardStore.listByTeam(teamId).catch((err: unknown) => {
              log().warn('状态应答读取任务板失败（只报运行态）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.answerStatus',
                fields: { teamId, error: String(err) },
              })
              return [] as TeamTask[]
            })

            // ① 指代式追问：报那条具体任务（零模型，不唤醒任何人）。
            //    有 @ / 引用的 target 时按「问这个人」答状态，指代分支不抢。
            if (target === undefined && queryText !== undefined && isDeicticStatusQuery(queryText)) {
              const refs: TaskStatusRef[] = tasks.map((t) => ({
                id: t.id,
                title: t.title,
                status: t.status,
                ownerId: t.ownerId,
                updatedAt: t.updatedAt,
                checkpointNote: t.checkpoint?.note ?? null,
              }))
              const picked = pickDeicticTask(refs)
              if (picked !== null) {
                await say(formatDeicticTaskStatus(picked, picked.ownerId === null ? null : nameOf(picked.ownerId)))
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/status-answer', target: senderName, detailJson: JSON.stringify({ mode: 'deictic', taskId: picked.id, status: picked.status }) })
                return
              }
            }

            // ② 常规状态：运行登记 ∪ 任务板进行中任务的负责人（合并去重）
            const subjectIds = new Set<string>(running.map((r) => r.employeeId))
            for (const t of tasks) {
              if (t.status === 'in_progress' && t.cancelledAt === null && t.ownerId !== null) subjectIds.add(t.ownerId)
            }
            const subjects = target !== undefined
              ? [target]
              : [...subjectIds].map((id) => ({ employeeId: id, name: nameOf(id) }))
            if (subjects.length === 0) {
              const queued = inboxQueue === undefined
                ? []
                : await inboxQueue.listByTeam(teamId, { state: 'pending', limit: 200 }).catch(() => [])
              const pending = queued.length
              await say(pending > 0
                ? `当前没有员工在执行任务，任务板里也没有进行中的活儿；队列里还有 ${pending} 条待投喂。`
                : '当前没有员工在执行任务，任务板里也没有进行中的活儿。')
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/status-answer', target: senderName, detailJson: JSON.stringify({ subjects: 0, pending }) })
              return
            }
            const lines: string[] = []
            for (const s of subjects) {
              const rt = running.find((r) => r.employeeId === s.employeeId)
              const runningText = rt === undefined ? null : describeRunningFor(rt.startedAt, now)
              const live = tasks.filter((t) => t.ownerId === s.employeeId && t.status === 'in_progress' && t.cancelledAt === null)
              const top = live[0]
              const note = top?.checkpoint?.note?.trim() ?? ''
              if (runningText === null && live.length === 0) {
                lines.push(`「${s.name}」当前空闲，没有在执行的任务。`)
              } else if (top !== undefined) {
                lines.push(`「${s.name}」${runningText === null ? '有进行中的任务' : `正在执行（${runningText}）`}：「${top.title}」${note === '' ? '' : `；最近进展：${note}`}`)
              } else {
                lines.push(`「${s.name}」${runningText === null ? '当前空闲' : `正在执行（${runningText}）`}，暂无任务记录。`)
              }
            }
            await say(lines.join('\n'))
            auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/status-answer', target: target?.name ?? senderName, detailJson: JSON.stringify({ subjects: subjects.length, target: target?.employeeId ?? null, mode: 'current' }) })
          }

          /**
           * 单目标路由（L0 命中 / L1 判定共用）：
           *   在跑 → 引用 = 续轮 A（并入当前轮）；纯 @ = FIFO 排队 B（落队列 + 追加进会话，不抢跑）
           *   空闲 → 建任务 + claim + 派发（旧行为，sourceKey 幂等去重）
           *   不可用（停用/不存在）→ 回执 + 「转交」原文（前端渲染转交按钮）
           */
          const routeToEmployee = async (
            target: { employeeId: string; name: string },
            opts: { viaQuote: boolean; asReplyToPrevious?: boolean },
          ): Promise<void> => {
            const emp = await employeeStore.get(target.employeeId)
            if (emp === undefined) {
              await say(formatUnavailableHint(target.name, '员工不存在或已删除', content))
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/target-unavailable', target: target.name, detailJson: JSON.stringify({ reason: 'missing', employeeId: target.employeeId }) })
              return
            }
            if (emp.status !== 'active') {
              await say(formatUnavailableHint(emp.name, '已停用', content))
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/target-unavailable', target: emp.name, detailJson: JSON.stringify({ reason: 'disabled', employeeId: emp.id }) })
              return
            }
            // 必须早于下面所有 return：运行中追加成功 / 去重命中都会提前返回，
            // 旧逻辑只在最后的常规派活分支加人，这两种情况就漏了成员关系。
            await ensureTeamMember(emp.id, emp.name)
            // 2026-11-07：@ 只决定「谁来答」，是不是任务交给模型判（对齐 grokbot 显式寻址）。
            // chat = 打招呼 / 闲聊 / 简单问答 → 只让被点名员工回一句话，不建任务、不 claim、
            // 不 dispatch、不进 SLA —— 从根上消除「@X 在不在」这类僵尸任务被反复催办。
            // 必须在 running 检查之前：闲聊不该被塞进人家正在执行的任务会话。
            //
            // 2026-11-25 口径纠正（模型判定失败时的兜底方向）：
            //   **只有严格命中的日常用语**（isAcknowledgement 词表，如「在不在 / 收到 / 谢谢」）
            //   才回落 chat；其余一切（提问 / 观点 / 派活 / 模棱两可）一律回落 task 交给模型，
            //   绝不让规则层替模型把活吞成闲聊。旧版 `looksLikeTask ? task : chat` 方向相反：
            //   「把五项拆成任务派给同事」被 aborted 后按「不像派活」当闲聊，管家收到的是
            //   「不要开工」的提示 —— 任务就这么无声丢了。
            //
            // 2026-11-25 用户口径（本轮定版）：
            //   ① 严格模式关 → **能整串切完的寒暄**（isAcknowledgement：你好/在不在/收到/谢谢）
            //      走规则直答，**不进模型**（省一次路由调用）；
            //   ② 其余一切（含长句、提问、派活、模棱两可）→ 一律走 Router 模型判 task/chat；
            //   ③ 严格模式开（设置 · 数字员工 · 助理）→ 连寒暄也走模型，规则短路整体关闭；
            //   ④ 模型不可用 → 回落 task（交目标员工/管家自己判），绝不回落 chat。
            const strictOn = strictMode === true
            const pureGreeting = !strictOn && isAcknowledgement(mentionBody)
            // 纯对话（选项号 / 寒暄 / 单个字）连 Router 都不用跑：判成 task 只会多建一条空壳。
            const nonTaskBody = isNonTaskDirective(mentionBody)
            let intentRaw: 'task' | 'chat' | null = null
            if (!pureGreeting && !nonTaskBody) {
                intentRaw = teamChatRouter === undefined
                    ? null
                    : await teamChatRouter.classifyIntent({ teamId, text: mentionBody, routerModel })
                if (intentRaw === null) {
                    log().warn('群聊意图判定不可用（回落确定性规则）', {
                        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.intentFallback',
                        fields: { teamId, employeeId: emp.id, fallback: 'task', chars: mentionBody.length },
                    })
                }
            }
            // 2026-12-08（用户口径「这样的就不要创建任务」）：
            // 「1 / 第2 / ① / 收到 / 嗯」这类**对话**哪怕模型判成 task，也绝不建任务。
            // 模型看到 @ 和一句孤零零的「1」时经常直接当成任务标题（实证：标题为 `1` 的任务）。
            // 判据收敛到 domain/task-worthiness（只拦确定不是任务的文本，真活一律放行）。
            const intent: 'task' | 'chat' = pureGreeting || nonTaskBody ? 'chat' : intentRaw ?? (isAcknowledgement(mentionBody) ? 'chat' : 'task')
            const intentSource: 'greeting-rule' | 'non-task-rule' | 'llm' | 'fallback' = pureGreeting
                ? 'greeting-rule'
                : nonTaskBody
                  ? 'non-task-rule'
                  : intentRaw === null
                    ? 'fallback'
                    : 'llm'
            if (intent === 'chat') {
                // 2026-11-25：不再断言「这不是任务」。那句硬话会把一次误判直接变成任务的死因
                // （模型严格照做：不建任务、不调工具、只回一句「收到」）。改成软约束：模型若看出
                // 这其实是活，可以在同一轮里按任务处理（派活工具本来就在它的 wire 里）。
                // 2026-12-08：续轮（真人在回答上面那条追问）必须显式说明。否则模型只看到一句
                // 「1」或「确认」，容易又回一句「收到」——真人明明已经选了，却还是没人推进。
                const chatHint = opts.asReplyToPrevious === true
                    ? '（这是真人对你上一条追问的回答，按这个回答继续推进刚才那件事；不要当新任务，也不要再把问题问一遍。）'
                    : '（若这句其实是要派的活，按任务处理：先建任务/派任务再回话；若只是寒暄或闲聊，用一两句话自然回应即可。不要输出分析过程或 Markdown 代码块围栏。）'
                const chatBody = `[群聊·${senderName}] ${content}${taskRefMaterial === '' ? '' : `\n${taskRefMaterial}`}\n${chatHint}`
                try {
                    await sessionService.sendTeamChat(emp.id, teamId, chatBody)
                    auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/direct-reply', target: emp.name, detailJson: JSON.stringify({ employeeId: emp.id, chars: content.length, intent, source: intentSource }) })
                    log().info('群聊闲聊 → 直接回话（未建任务）', {
                        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.chatOnly',
                        fields: { teamId, employeeId: emp.id, employeeName: emp.name, chars: content.length },
                    })
                } catch (err) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.chatOnly' }, err, { teamId, employeeId: emp.id, employeeName: emp.name })
                    await sayAsEmployee(emp, `我没能接上这句话（${err instanceof Error ? err.message : String(err)}），消息已保留在群里，可稍后重试。`)
                }
                return
            }
            const running = runningTurns?.find(teamId, emp.id)
            if (running !== undefined) {
              // 执行中追加消息模式（2026-11-04 配置化）：真源 = config.yml employeeModule
              // 键的 chat.followupMode（默认 steer=打断）。两者都**不拦消息**（群聊红线：
              // 永不因「有人在跑」拦截普通消息）——差异只在后台投喂给运行中员工的方式：
              //   - steer：进 DSH next-step，在当前步骤边界立即插入（打断当前工作先处理这条）；
              //   - queue：进 DSH next-turn 排队（现状），当前轮结束后按序接续。
              // 续轮（引用了它的消息）与纯 @（新需求）共用同一 mode，措辞随 mode 区分。
              const followupMode = getEmployeeModuleSettings().chat.followupMode
              const steering = followupMode === 'steer'
              // 续轮（引用这条 / 回答它上面的追问）走「补充说明」措辞：都是同一件事的延续，
              // 不该让员工以为来了个新需求。
              const continuation = opts.viaQuote || opts.asReplyToPrevious === true
              const body = continuation
                ? steering
                  ? `[真人打断·${senderName}] ${content}\n（这是真人对你正在执行的事的补充说明，会打断当前工作先处理这条，请结合当前任务继续，不要当作新任务。）`
                  : `[真人补充·${senderName}] ${content}\n（这是真人对你正在执行的事的补充说明，请结合当前任务继续，不要当作新任务。）`
                : steering
                  ? `[打断需求·${senderName}] ${content}\n（你正在执行上一件事；这条需求会打断当前工作立即处理。）`
                  : `[排队需求·${senderName}] ${content}\n（你正在执行上一件事；这条需求排在后面，完成当前工作后按此继续处理。）`
              let queued = false
              const feeder = steering ? sessionService.promptSteer : sessionService.promptQueue
              if (feeder !== undefined) {
                try {
                  queued = await feeder(running.sessionId, body)
                } catch (err) {
                  logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.queue' }, err, { teamId, employeeId: emp.id, sessionId: running.sessionId, mode: followupMode })
                }
              }
              if (queued) {
                // 2026-11-26 用户口径（16:40 实录）：steer（打断）路径**不再发助理回执**。
                // 三条理由：① 「已打断…这条需求立即处理」是假话——投喂受理 ≠ 真取消了某一轮
                //   （promptSteer 只返回是否受理），上一轮若已 429 失败，这句话完全无中生有；
                // ② 与「助理接手后不再回执」的总口径冲突，群里两份声音只是噪音；
                // ③ 反馈已由 Lead 自己的「已接手 · 处理中」状态行承担。
                // queue（排队）仍回「第 N 位」：那是真人确实需要知道的信息。
                if (!steering) {
                  let pos = 1
                  try {
                    if (inboxQueue !== undefined) {
                      await inboxQueue.enqueue({ teamId, employeeId: emp.id, content, senderName })
                      pos = await inboxQueue.countPending(teamId, emp.id)
                    }
                  } catch (err) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.enqueue' }, err, { teamId, employeeId: emp.id })
                  }
                  await say(`「${emp.name}」正在执行当前任务，这条需求已加入其待办队列（第 ${pos} 位），当前轮结束后按序处理。`)
                }
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: opts.viaQuote ? 'chat/continue-run' : steering ? 'chat/interrupt-run' : 'chat/queue', target: emp.name, detailJson: JSON.stringify({ employeeId: emp.id, sessionId: running.sessionId, chars: content.length, mode: followupMode }) })
                log().info(steering ? '群聊打断：已打断运行中会话（mode=steer）' : '群聊排队：已入待办队列并追加进运行会话（mode=queue）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.queue',
                  fields: { teamId, employeeId: emp.id, sessionId: running.sessionId, chars: content.length, mode: followupMode },
                })
                return
              }
              // 追加失败（会话已失效 / 未装配）→ 回落常规派发：消息绝不能丢。
              log().warn('运行中追加失败（回落常规派发，不丢消息）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.queueFallback',
                fields: { teamId, employeeId: emp.id, sessionId: running.sessionId },
              })
            }
            // 2026-11-25 用户口径（B）：目标是**团队管家（Lead）**且判定为任务时——**不建任务**。
            // 管家是协调者，任务板上不该出现「管家」名下的条目（会进 SLA / 统计 / 验收口径，
            // 而它真正的产出是「把活拆给具体的人」）。直接投进它的群会话，由它自己 task_assign 拆解；
            // 投喂后登记运行轮次，下一条消息才能落到上面的「执行中追加」而不是再起一轮。
            // 放在 running 检查之后：管家正在跑时先走上方的追加语义（steer/queue），不抢跑。
            // 模型降级（intentSource='fallback'）也走这里 —— 正好把「拿不准」交给管家自己判。
            if (emp.kind === 'lead') {
                const leadBody = `[群聊·${senderName}] ${content}${taskRefContext}\n（这是交给团队管家的活：先 team_task_status 看板上已有什么、避免重复派，再 task_assign 拆给具体的人并写清可验收的标题；派完用 team_chat_say 在群里播报分工。你自己不用背任务，不要给自己建任务。团队缺人时只在群里说明并等真人补人，禁止新建团队另起炉灶。）`
                try {
                    const fed = await sessionService.sendTeamChat(emp.id, teamId, leadBody)
                    runningTurns?.markRunning({ teamId, employeeId: emp.id, sessionId: fed.sessionId })
                    // 2026-11-26 展示口径：不再由「助理」发「已交给团队管家拆活分派」回执。
                    // 它和 Lead 自己的「分析分派中」占位行是同一件事，群里两份声音只制造噪音；
                    // 进度统一由 Lead 状态行的阶段推进承担，最终结果由 Lead 用 team_chat_say 播报。
                    auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/lead-direct', target: emp.name, detailJson: JSON.stringify({ employeeId: emp.id, chars: content.length, intentSource, taskCreated: false }) })
                    log().info('群聊任务 → 直投团队管家（不建任务）', {
                        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.leadDirect',
                        fields: { teamId, employeeId: emp.id, employeeName: emp.name, chars: content.length, intentSource, sessionId: fed.sessionId },
                    })
                } catch (err) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.leadDirect' }, err, { teamId, employeeId: emp.id })
                    await sayAsEmployee(emp, `这条活我没接住（${err instanceof Error ? err.message : String(err)}），消息已保留在群里，可稍后再发一次或 @ 指定同事。`)
                }
                return
            }
            // 2026-12-07 用户拍板：引用历史任务 +「重试/继续」空指令 = **复活原任务**，
            // 不是新建一条标题叫「重试」的活。原任务（死信/已叫停/已完成）状态直接改回 in_progress，
            // 重试次数与执行历史由 dasep_task_attempt 累加（原任务上继续计数，不另起新任务从 1 开始）。
            // 只认「引用了任务 id」且正文是空指令；带新指令的引用仍按新任务派活（真人新需求优先）。
            // 必须在 lead 直投之后（管家不承接任务）、常规新建之前。
            if (opts.viaQuote && isRetryDirective(content) && refTaskIds.length > 0) {
              let revived = false
              for (const taskId of refTaskIds) {
                const origin = await taskBoardStore.get(taskId).catch(() => undefined)
                if (origin === undefined || origin.teamId !== teamId) continue
                // 只复活指派给该员工的任务（L0 已把执行者路由到他）；未分配 / 别人的任务不碰。
                if (origin.ownerId !== emp.id) continue
                try {
                  const task = await taskBoardStore.reviveForRetry(origin.id, origin.revision, emp.id)
                  const fromId = lead.leadEmployeeId ?? emp.id
                  await mailboxService.dispatchTask(emp.id, fromId, { id: task.id, title: task.title, teamId })
                  await chatStore.send({
                    teamId,
                    senderKind: 'human',
                    senderId: SYSTEM_USER_ID,
                    senderName: '助理',
                    content: `任务「${task.title}」已恢复为进行中，由 ${emp.name} 继续执行；执行次数与历史在原任务上累计。`,
                  })
                  auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/revive-retry', target: task.title, detailJson: JSON.stringify({ taskId: task.id, ownerId: emp.id, fromStatus: origin.status }) })
                  log().info('引用任务重试 → 原任务复活并投喂（未新建任务）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.reviveRetry',
                    fields: { teamId, taskId: task.id, ownerId: emp.id, fromStatus: origin.status, refCount: refTaskIds.length },
                  })
                  revived = true
                  break
                } catch (err) {
                  // 复活失败（并发已改状态 / 投喂失败）→ 不 silently 丢消息，落到下面的常规新建兜底。
                  log().warn('引用任务复活失败（回落常规派发）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.reviveRetryFallback',
                    fields: { taskId: origin.id, ownerId: emp.id, error: String(err) },
                  })
                }
              }
              if (revived) return
            }
            // 2026-12-08（用户口径收紧）：**重试不允许再创建新任务，必须在原始任务打开（执行中）**。
            // 上一段只覆盖「引用了任务」的重试；真人手打「重试 @前端开发工程师」（无引用块）
            // 之前会掉到这里新建一条标题就叫「重试 @xx」的空壳任务 —— 任务板上堆出重复活。
            // 这里补上第二类：@ 直投 + 重试空指令（带不带引用块都认）→ 在该员工名下挑最近一条
            // 可重试原任务（pending 待认领 / 死信 / 已叫停 / 已完成）直接复活并投喂；找不到就
            // 如实回执、绝不新建。"
            if (isRetryDirectiveWithMention(content) && mentions.some((m) => m.employeeId === emp.id)) {
              const all = await taskBoardStore.listByTeam(teamId).catch((): TeamTask[] => [])
              const origin = pickRetryOriginTask(all, emp.id)
              if (origin === undefined) {
                await say(`没找到「${emp.name}」名下可重试的原任务，本次没有新建任务。请到任务板把要重试的任务指派给 ${emp.name}，或引用那条任务后再发「重试」。`) 
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/retry-no-origin', target: emp.name, detailJson: JSON.stringify({ chars: content.length }) })
                log().warn('@ 重试未找到可复用原任务（不新建）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.mentionRetryNoOrigin',
                  fields: { teamId, employeeId: emp.id, employeeName: emp.name },
                })
                return
              }
              // 累计执行次数（含初次、跨收回累计）：达上限 → 终止，不复活。
              let execCount = origin.retryCount
              try {
                const n = (await taskBoardStore.countAttempts([origin.id]))[origin.id]
                if (typeof n === 'number' && n > 0) execCount = n
              } catch {
                /* 统计失败退回 retry_count 口径，不阻断 */
              }
              if (execCount >= MAX_TASK_RETRY) {
                await taskBoardStore.markDeadLetter(origin.id, origin.lastError ?? `累计执行 ${execCount} 次均失败`).catch(() => undefined)
                await say(`任务「${origin.title}」累计执行 ${execCount} 次仍失败，已达上限 ${MAX_TASK_RETRY} 次，任务已终止、不再重试（本次没有新建任务）。`)
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/retry-exhausted', target: origin.title, detailJson: JSON.stringify({ taskId: origin.id, execCount }) })
                log().info('@ 重试命中执行上限，终止不再复活', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.mentionRetryExhausted',
                  fields: { teamId, taskId: origin.id, execCount },
                })
                return
              }
              try {
                const task = origin.status === 'pending'
                  // 待认领（被收回）：直接认领；真人显式重试豁免回收冷却。
                  ? await taskBoardStore.claim(origin.id, origin.revision, emp.id, { bypassReclaimCooldown: true })
                  // 终态（死信 / 已叫停 / 已完成）：走复活（清交付/等待态、留 retry_count、记 retry attempt）。
                  : await taskBoardStore.reviveForRetry(origin.id, origin.revision, emp.id)
                const fromId = lead.leadEmployeeId ?? emp.id
                await mailboxService.dispatchTask(emp.id, fromId, { id: task.id, title: task.title, teamId })
                await say(`任务「${task.title}」已在原任务上恢复为进行中，由 ${emp.name} 继续执行；执行次数与历史在原任务上累计（本次没有新建任务）。`)
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/mention-retry-reuse', target: task.title, detailJson: JSON.stringify({ taskId: task.id, ownerId: emp.id, fromStatus: origin.status, execCount }) })
                log().info('@ 重试 → 原任务复活并投喂（未新建任务）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.mentionRetryReuse',
                  fields: { teamId, taskId: task.id, ownerId: emp.id, fromStatus: origin.status, execCount },
                })
                return
              } catch (err) {
                // 复活失败（并发已改状态 / 投喂失败）→ **不回落新建**，如实回执让真人去任务板处理。
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.mentionRetryReuse' }, err, { teamId, taskId: origin.id })
                await say(`任务「${origin.title}」重开失败（${err instanceof Error ? err.message : String(err)}），本次没有新建任务，请到任务板手动处理。`)
                return
              }
            }
            try {
              // P0-3 精确去重（2026-10-31）：同一条群聊消息派给同一员工，无论因重试/重启恢复/并发被处理几次，
              // 都只落板一次、只投喂一次。sourceKey = 消息 id × 员工 id，复用任务唯一索引 (team_id, source_key)；
              // 既有任务存在即视为「已派发」，按状态分流：pending 补投喂（防半失败漏投），其余幂等跳过。
              const sourceKey = `chat-@:${msg.id}:${emp.id}`
              const existing = await taskBoardStore.findBySourceKey(teamId, sourceKey)
              if (existing !== undefined) {
                // 2026-12-01：去重命中一条**待确认派发**的任务 → 绝不能顺手 claim 投喂。
                // 否则同一条消息重发一次就绕过了能力闸门（真人没点头，员工却被叫起来了）。
                if (existing.dispatchState === 'proposed') {
                  log().warn('群聊定向派发去重命中（任务在待真人确认派发，不认领）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.assignDedupeProposed',
                    fields: { teamId, employeeId: emp.id, employeeName: emp.name, taskId: existing.id },
                  })
                  return
                }
                if (existing.status === 'pending') {
                  // 上次建了却没走完 claim/dispatch（半失败）→ 补一次投喂，避免漏投。
                  try {
                    const claimed = await taskBoardStore.claim(existing.id, existing.revision, emp.id)
                    const fromId = lead.leadEmployeeId ?? emp.id
                    // ⚠️ 带 teamId：投喂成功即登记运行轮次 → 后续 @ 会走「排队」而不是再建并行任务。
                    await mailboxService.dispatchTask(emp.id, fromId, { id: claimed.id, title: claimed.title, teamId })
                    auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/assign-chat', target: emp.name, detailJson: JSON.stringify({ taskId: claimed.id, title: claimed.title, mention: emp.name, dedupe: 'recover' }) })
                    log().info('群聊定向派发（去重补投喂）', {
                      where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.assignRecover',
                      fields: { teamId, taskId: claimed.id, ownerId: emp.id, ownerName: emp.name, fromId },
                    })
                  } catch (recErr) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.assignRecover' }, recErr, { teamId, employeeId: emp.id, employeeName: emp.name })
                  }
                } else {
                  log().warn('群聊定向派发去重命中（已派发，本次丢弃）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.assignDedupe',
                    fields: { teamId, employeeId: emp.id, employeeName: emp.name, status: existing.status, taskId: existing.id },
                  })
                }
                return
              }
              // 自动入群已上提到 routeToEmployee 开头（幂等），覆盖运行中追加 / 去重命中 / 常规派活。
              // 任务标题取「剥掉引用块后的正文」：引用回复派活时，旧实现的标题会把
              // `<quote …>` 标签整段塞进任务板（任务名变成一串 HTML）。
              const taskTitle = mentionBody.trim() !== '' ? mentionBody.trim() : content
              // 2026-12-01 能力闸门（A 类：真人 @ 直接指派）——
              //   @ 是明确授权，但把活硬塞给一个明显干不了的人，员工只能回一句「我接不了」
              //   把任务挂死（用户 15:49 实录：H5 实现派给只读的代码合入核查员）。
              //   所以先按**员工能力描述**判一次对不口：
              //     对口   → 老行为（建了即认领 + 投喂）；
              //     不对口 → 落 `proposed` 待真人确认，不 claim 不投喂。
              //   为什么复用 proposed 而不是另挂问询弹层：任务板本来就有「待确认派发」的
              //   批准/驳回（taskDispatchReview + revision CAS），群聊侧读写同一行 ——
              //   两处同源，状态天然同步，不用再造一套同步机制。
              const fit = capabilityFit(taskTitle, emp)
              if (!fit.fit) {
                // 2026-12-01：真人嫌「没反应」会重发一遍 —— 重发的 msg.id 变了 → sourceKey 也变了，
                // 下面的去重完全挡不住，任务板上会堆出一串一模一样的「待确认派发」。
                // 所以先按「同团队 + 同负责人 + 同标题」找已有草案：命中就只提一句，不重复建。
                const pendingNow = await taskBoardStore
                  .listPendingDispatch(200, teamId)
                  .catch((): TeamTask[] => [])
                const sameProposed = pendingNow.find(
                  (t) => t.ownerId === emp.id && t.title.trim() === taskTitle.trim(),
                )
                if (sameProposed !== undefined) {
                  await say(
                    `这条活已经在**待确认派发**里等真人点头了（任务「${sameProposed.title}」），不用重复发。` +
                      `确认入口：本群顶部「待确认派发」或任务板。`,
                  ).catch((err) => {
                    log().warn('重复待确认提示播报失败（已有草案仍有效）', {
                      where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.capabilityGate',
                      fields: { teamId, taskId: sameProposed.id, ownerId: emp.id, error: String(err) },
                    })
                  })
                  log().info('@ 指派命中能力闸门且已有同名草案（复用，不重复建）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.capabilityGate',
                    fields: { teamId, taskId: sameProposed.id, ownerId: emp.id, ownerName: emp.name },
                  })
                  return
                }
                const proposed = await taskBoardStore.create({
                  teamId,
                  title: taskTitle,
                  description: taskRefMaterial === '' ? undefined : taskRefMaterial,
                  ownerId: emp.id,
                  sourceKey,
                  originKind: 'team',
                  originKey: teamId,
                  dispatchState: 'proposed',
                  assignSource: 'human-direct',
                  sourceRefTaskIds: refTaskIds,
                })
                await say(
                  `「${emp.name}」和这活不对口：${fit.reasons[0] ?? ''}。已先建成**待确认派发**，还没叫醒他。` +
                    `请到本群顶部（或任务板）确认：仍派给他，或驳回后改派别人。`,
                ).catch((err) => {
                  log().warn('能力闸门回执播报失败（任务已落待确认，不阻断）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.capabilityGate',
                    fields: { teamId, taskId: proposed.id, ownerId: emp.id, error: String(err) },
                  })
                })
                auditLog({ actorKind: 'human', employeeId: emp.id, userId: callerUserId(args), teamId, action: 'task/assign-unfit-proposed', target: emp.name, detailJson: JSON.stringify({ taskId: proposed.id, title: taskTitle, mention: emp.name, required: fit.required, owned: fit.owned, reasons: fit.reasons }) })
                log().info('@ 指派命中能力闸门（任务落待确认派发，未认领未投喂）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.capabilityGate',
                  fields: { teamId, taskId: proposed.id, ownerId: emp.id, ownerName: emp.name, required: fit.required, owned: fit.owned },
                })
                return
              }
              const task = await taskBoardStore.create({ teamId, title: taskTitle, description: taskRefMaterial === '' ? undefined : taskRefMaterial, ownerId: emp.id, sourceKey, originKind: 'team', originKey: teamId, assignSource: 'human-direct', sourceRefTaskIds: refTaskIds })
              const claimed = await taskBoardStore.claim(task.id, task.revision, emp.id)
              const fromId = lead.leadEmployeeId ?? emp.id
              await mailboxService.dispatchTask(emp.id, fromId, { id: claimed.id, title: claimed.title, teamId })
              // 2026-12-08：真人 @ 指派成功后不再由助理补「已派给 XX，完成后回报」这类回执——
              // 被 @ 的员工已经 claim 且收到投喂（群里能看到他开始执行），助理再说一句等于替
              // 员工回话，属冗余。派发事实仍由下面的 auditLog + 日志留痕；失败路径由 catch 里的
              // sayAsEmployee 告知，那条必须保留。
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/assign-chat', target: emp.name, detailJson: JSON.stringify({ taskId: claimed.id, title: claimed.title, mention: emp.name }) })
              log().info('群聊定向派发已落板投喂', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.assign',
                fields: { teamId, taskId: claimed.id, ownerId: emp.id, ownerName: emp.name, fromId },
              })
            } catch (err) {
              // 落板/投喂失败不回滚聊天消息（消息已落 SQLite），回执告知避免「以为派下去了」。
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.assignOne' }, err, { teamId, employeeId: emp.id, employeeName: emp.name })
              await sayAsEmployee(emp, `派给我的这条活失败了（${err instanceof Error ? err.message : String(err)}），消息已保留在群里，可稍后重试。`)
            }
          }

          /**
           * 无 @ 时投喂团队管家（Lead）—— 2026-11-09 定版：业务执行链的**主路径**。
           * 管家职责 = 拆活 / 分配 / 监督 / 审批 / 授权 / 与员工讨论；忙时由 mailbox
           * 的 steer/queue 追加 + 意图合并窗口保证「消息永不因有人在跑被拦」。
           *
           * 返回 true  = 已成功投喂 → 调用方**不要**再跑 Router（一次消息只走一条派发链）；
           * 返回 false = 管家不可用 / 投喂失败 → 调用方降级 Router 兜底判归属。
           * `quiet=true` 时失败不自发回执（由兜底分支统一回执，避免两条互相矛盾的提示）。
           */
          const fallbackToLead = async (opts: { quiet?: boolean; note?: string } = {}): Promise<boolean> => {
            const quiet = opts.quiet === true
            const leadId = lead.leadEmployeeId
            if (leadId === null) {
              // P3/U5：团队无 Lead → 回执（此前真人发言完全无声，无法判断消息是否被处理）。
              log().warn('群聊无 @ 且团队未设置管家（降级 Router 兜底）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.noLead',
                fields: { teamId, chars: content.length },
              })
              if (!quiet) await say('团队未设置 Lead，请先在团队设置中指定一名员工作为 Lead（管家），之后团队消息会由它判定分派。')
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/no-lead-receipt', target: senderName, detailJson: JSON.stringify({ chars: content.length }) })
              return false
            }
            // 2026-11-09：管家被停用 / 已删除也算「不可用」，不能只判 id 非空，
            // 否则 notifyTaskIntent 内部 requireActiveEmployee 抛错 → 消息静默丢失。
            try {
              const leadEmp = await employeeStore.get(leadId)
              if (leadEmp === undefined || leadEmp.status !== 'active') {
                log().warn('群聊管家不可用（降级 Router 兜底）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.leadUnavailable',
                  fields: { teamId, leadEmployeeId: leadId, status: leadEmp?.status ?? 'missing' },
                })
                if (!quiet) await say(`团队管家「${lead.leadName ?? '管家'}」当前不可用（${leadEmp === undefined ? '不存在或已删除' : '已停用'}），消息未派发。`)
                return false
              }
            } catch (err) {
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.leadStatus' }, err, { teamId, leadEmployeeId: leadId })
              if (!quiet) await say('团队管家状态读取失败，消息未派发，请重新发送或直接 @ 指定员工。')
              return false
            }
            // 2026-12-01：即时回执必须在 notifyTaskIntent 之前 —— 后者要读群历史摘要，
            // LLM 卡住时实测整条消息 50s 才进管家会话，真人这边就是「发了没反应」。
            // 这是一条零模型确定性回执，只表示「已受理」，不承诺结果。
            if (!quiet) await say(`已收到，正在交给「${lead.leadName ?? '管家'}」处理…`)
            try {
              // note = 系统说明（不是真人原话）：续轮时告诉管家「这句是在回答你列的选项」，
              // 否则它会把「1」当成任务标题、再派给一个选项之外的员工（2026-12-08 实录）。
              const fedText = opts.note === undefined ? feedText : `${opts.note}\n\n${feedText}`
              await mailboxService.notifyTaskIntent({ toLeadId: leadId, fromId: leadId, teamId, originalText: fedText, senderName })
              log().info('群聊无 @ → 投喂团队管家（主路径）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.toLead',
                fields: { teamId, leadEmployeeId: leadId, chars: feedText.length, truncated },
              })
              // P3/U4：截断/摘要投喂后回执，让真人知道「消息较长、转交形态」，不再静默。
              if (truncated) {
                const notice =
                  feedMode === 'summary'
                    ? `消息较长（${bodyChars} 字），已提炼要点转交管家，如需完整上下文请分段发送或直接 @ 指定员工。`
                    : `消息较长（${bodyChars} 字），已转交管家处理前 ${feedMaxChars} 字，如需完整上下文请分段发送或直接 @ 指定员工。`
                await say(notice)
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/long-truncated', target: senderName, detailJson: JSON.stringify({ chars: bodyChars, fed: feedMode === 'summary' ? feedText.length : feedMaxChars, mode: feedMode }) })
              }
              return true
            } catch (err) {
              // 投喂失败不阻断聊天室发送（消息已落 SQLite）
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.toLead' }, err, { teamId, leadEmployeeId: leadId })
              if (!quiet) await say('消息已发送，但转交团队管家失败（后台异常），请重新发送或直接 @ 指定员工。')
              return false
            }
          }

          // ── L0 判定链（2026-11-08 定版）：显式 @ > 句首裸称呼 > 引用 > 状态 ──
          //    2026-11-09：全未命中后不再直接进 Router，改走「助理即时回执 + 投喂管家」；
          //    Router 只在管家不可用 / 投喂失败时兜底（见下方 L0 全未命中分支）。
          //    · 显式 @ 最高：引用 A 又 @B = 派给 B，引用不参与路由；不同人时补一句透明回执；
          //    · 句首裸称呼次之（2026-11-08 升级）：引用 A 的消息但句首喊 B → 派 B（昵称/名字只认句首，句中提及忽略）；
          //    · 引用再次之：无任何点名时，引用谁就回谁（对那条回答的追问）；
          //    · 句中提及不算点名（不再误触多目标拦截）；多目标（多个显式 @）= 拦截提示，不拆分（漏洞4）。
          const l0 = resolveL0({ text: mentionBody, mentions, quotes: quoted.quotes, roster, strict: strictMode, taskAssigneeTargets })
          // 2026-12-08 用户口径「已经 @ 了，就不该管家来接收」：
          // 正文里确实有 @、但花名册解析不出人（漏字截断 / 岗位尚未入职）时，**绝不静默
          // 投喂管家** —— 管家会自己建任务、再自己播「派工给 @某人」，正是用户反对的行为。
          // 改由助理即时回执提示补全名字 / 到任务板手动指派；消息不进 Lead 意图队列。
          // 注意只拦 L0 全未命中：若同时引用了某人的发言（quote）仍按引用对象走，不误伤。
          if (l0.kind === 'router') {
            const unresolved = unresolvedMentionLabels(mentionBody, roster)
            if (unresolved.length > 0) {
              const wanted = unresolved[0] as string
              await say(`群里 @ 的「${wanted}」没在花名册里找到，这条没有投给管家。请补全名字后重新 @，或到任务板手动指派负责人。`)
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/unresolved-mention-blocked', target: wanted, detailJson: JSON.stringify({ text: mentionBody.slice(0, 200), rosterSize: roster.length }) })
              log().warn('群聊未解析 @ 拦截（不投喂管家）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.unresolvedMention',
                fields: { teamId, wanted, rosterSize: roster.length },
              })
              return msg
            }
          }
          if ((l0.kind === 'mention' || l0.kind === 'task-assignee') && l0.targets.length > 1) {
            // 多目标拦截：一次只能指派一个人（猜错的代价是两个人各做一半）。
            // 2026-12-07：引用了多条**不同执行者**的任务也按多目标拦，不擅自挑一个。
            await say(formatMultiTargetHint(l0.targets.map((t) => t.name)))
            auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/multi-target-blocked', target: senderName, detailJson: JSON.stringify({ targets: l0.targets.map((t) => t.employeeId) }) })
            log().warn('群聊多 @ 拦截（不派发）', {
              where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.multiTarget',
              fields: { teamId, count: l0.targets.length, targets: l0.targets.map((t) => t.name) },
            })
          } else if (l0.kind === 'mention' || l0.kind === 'quote' || l0.kind === 'task-assignee') {
            const target = l0.targets[0]
            // 状态查询（isStatusQuery）由助理直接答、不经过 routeToEmployee，
            // 但「@ 群外的人会自动入群」是弹层已承诺的行为，这里先补上。
            await ensureTeamMember(target.employeeId, target.name)
            // 混合场景透明化：引用 A 又 @B → 按 @ 的 B 处理（@ 优先），但要把引用没参与
            // 路由这件事说清楚，否则用户以为引用对象被无声吞掉。不改变路由结果，只补回执。
            const mixed = l0.kind === 'mention' ? l0.mixedWithQuote === true : false
            if (mixed) {
              const quotedName = quoted.quotes[0]?.sourceLabel ?? ''
              if (quotedName !== '') await say(formatMentionOverQuoteHint(target.name, quotedName))
            }
            // 状态类优先于派活：@小丽 进度怎么样了 → 助理答状态，不建任务。
            // 状态类一律由助理直答（2026-11-09）：严格模式也不把「@小丽 进度怎么样了」变成派活。
            if (isStatusQuery(mentionBody)) await answerStatus(target, mentionBody)
            else await routeToEmployee(target, { viaQuote: l0.kind === 'quote' || l0.kind === 'task-assignee' })
          } else if (l0.kind === 'status') {
            // 无目标的「做到哪了」：有在跑的 → 逐个报；没有 → 明确说没有。
            await answerStatus(undefined, mentionBody)
          } else {
            // ── L0 全未命中（无 @ / 引用 / 句首昵称）：2026-11-09 用户定版「反馈与派发解耦」──
            // 角色边界：管家 = 业务执行链管理者（拆活/分配/监督/审批/授权/与员工讨论）；
            //           助理 = 零模型确定性层（即时反馈/任务提醒/当前任务状态/系统回执）；
            //           Router = 只在管家不可用时借用的一次归属判定，不是角色。
            // ① 即时反馈：助理回执零模型、毫秒级，不等投喂、不等模型；
            // ② 派发：非严格模式只有纯问候零唤醒，其余交管家；
            //    严格模式（2026-11-25 定版）**没有闲聊过滤** —— 含纯问候在内一律投喂管家走模型。
            // ③ 兜底：管家不可用 / 投喂失败才跑 Router L1（fail-fast），判不出提示显式 @。
            // ⚠️ 一次消息只走一条派发链：主路径成功绝不重复跑 Router。
            // ── 续轮判据（2026-12-08 用户口径）──
            // 真人回「1」「确认创建…」这类**选项答复**时，上面那位发言者（员工 / 管家）必须
            // 收到；否则助理一句「已收到，有事直接说」就把上面那轮追问吞掉了（本轮实录事故：
            // 管家里列了 1/2/3，真人回「1」被判寒暄，任务一直停在「待派发」）。
            // 只在上一条是团队发言、且这条很短时才多查一次历史（派活长句零额外开销）。
            let replyContinuation: { employeeId: string; name: string; isLead: boolean } | null = null
            const replyBody = mentionBody.trim()
            if (replyBody !== '' && replyBody.length <= 40) {
              try {
                const recent = await chatStore.listByTeam(teamId, { limit: 8 })
                const prev = [...recent].reverse().find((m) => m.id !== msg.id && m.senderKind !== 'human')
                if (prev !== undefined && shouldContinueReplyToPreviousSpeaker({
                  pendingText: splitQuotes(prev.content).body,
                  pendingAgeMs: Date.now() - prev.createdAt,
                  reply: mentionBody,
                })) {
                  replyContinuation = {
                    employeeId: prev.senderId,
                    name: prev.senderName,
                    isLead: prev.senderId === lead.leadEmployeeId,
                  }
                }
              } catch (err) {
                // 读历史失败不该挡住这条消息：回落原链路（管家）即可。
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatSend.replyContinuation' }, err, { teamId })
              }
            }
            // 共享意图分类（greeting / task / unknown）：与单聊同一处口径，单一真源。
            const intent = classifyIntent(mentionBody).intent
            // 严格模式下不看规则层的闲聊判定：一切消息都按「要处理」对待，不再静默。
            const isTask = strictMode || intent === 'task'
            // ⚠️ isCasual 只能是「纯问候」：unknown 不是寒暄，不能让助理用
            //    「没检测到要派的活儿」把它挡在管家之外（旧口径会把群聊模型链整个掐掉，
            //    也就永远跑不到 ask_user_question 这类交互工具）。
            // 单个数字（「1」「2」）在寒暄词表里是为了口语附和（「1」「666」这类），
            // 但真人回答选项时它就是**回答**：没有追问上下文也不能零唤醒，交管家问清楚。
            const isCasual = intent === 'greeting' && !isBareOptionAnswer(mentionBody)
            const dispatch = resolveNoMentionDispatch({ isTask, isCasual, strictMode })

            /** Router L1 兜底：只在管家不可用 / 投喂失败时调用。 */
            const routeByL1 = async (reason: string): Promise<void> => {
              const busyIds = new Set((runningTurns?.listByTeam(teamId) ?? []).map((r) => r.employeeId))
              const verdict = teamChatRouter === undefined
                ? null
                : await teamChatRouter.route({
                    teamId,
                    text: mentionBody,
                    roster,
                    routerModel,
                    leadName: lead.leadName ?? null,
                    busyIds,
                  })
              if (verdict === null || verdict.verdict.kind === 'none') {
                // 严格模式下「本来也不像派活」的消息（闲聊/附和）判不出负责人 = 正常情况，
                // **静默**（否则群里每句「收到」都被催一次 @）；派活类仍然必须提示，不能吞。
                if (strictMode && !isTask) {
                  auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/router-none', target: senderName, detailJson: JSON.stringify({ reason, verdict: verdict === null ? 'llm-unavailable' : 'none', silent: true, members: roster.length }) })
                  log().info('群聊 Router 兜底判无负责人（闲聊，静默）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.routerNoneSilent',
                    fields: { teamId, reason, rosterSize: roster.length, llm: verdict === null ? 'null' : 'none' },
                  })
                } else {
                  // 管家此刻已确认不可用 / 投喂失败，**不重复投喂管家**，明确提示显式 @。
                  await say(formatNoOwnerHint(roster.map((r) => r.name)))
                  auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/router-none', target: senderName, detailJson: JSON.stringify({ reason, verdict: verdict === null ? 'llm-unavailable' : 'none', members: roster.length }) })
                  log().warn('群聊 Router 兜底未判出负责人（提示用户 @，不重复转管家）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.routerNone',
                    fields: { teamId, reason, rosterSize: roster.length, llm: verdict === null ? 'null' : 'none' },
                  })
                }
              } else if (verdict.verdict.kind === 'status') {
                await answerStatus(undefined, mentionBody)
              } else {
                await say(`这条消息判给「${verdict.verdict.name}」处理。`)
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/router-assign', target: verdict.verdict.name, detailJson: JSON.stringify({ employeeId: verdict.verdict.employeeId, model: verdict.model, reason }) })
                await routeToEmployee({ employeeId: verdict.verdict.employeeId, name: verdict.verdict.name }, { viaQuote: false })
              }
            }

            /** 主路径：投喂管家（忙时 mailbox steer/queue 追加，任务不丢）；失败才降级 Router。 */
            const dispatchToLeadMain = async (note?: string): Promise<void> => {
              // quiet=true：失败回执交给兜底分支统一发，避免两条互相矛盾的提示。
              const fed = await fallbackToLead({ quiet: true, ...(note === undefined ? {} : { note }) })
              if (fed) {
                auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/lead-dispatch', target: senderName, detailJson: JSON.stringify({ chars: content.length, casual: isCasual, strictMode }) })
                log().info('群聊无 @ → 管家主路径完成（不跑 Router）', {
                  where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.leadMain',
                  fields: { teamId, leadEmployeeId: lead.leadEmployeeId, casual: isCasual, strictMode },
                })
              } else {
                await routeByL1('lead-unavailable')
              }
            }

            if (replyContinuation !== null && replyContinuation.isLead) {
              // 上一条是管家在问 → 续给管家：同一会话接着这轮，不再发助理回执（用户嫌噪音）。
              // 必须附一句系统说明，否则管家只看到孤零零一个「1」，会把它当任务标题建任务、
              // 再派给选项之外的员工（2026-12-08 16:44 实录：建出任务「1」派给「任务执行专员」）。
              const optionHint = isBareOptionAnswer(mentionBody)
                ? `【系统说明（非真人原话）】真人这句「${replyBody}」是在回答你上一条列出的选项。` +
                  '请按对应的那一项**直接执行**（要补建岗位就调 employee_create 并等真人确认；' +
                  '要指派现有成员就直接派给那个人），不要把选项号当成任务标题，也不要派给选项之外的人。'
                : `【系统说明（非真人原话）】真人这句「${replyBody}」是对你上一条追问的回答，` +
                  '请结合你上一条问的问题理解并直接执行，不要当成新任务。'
              await dispatchToLeadMain(optionHint)
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/reply-continuation', target: replyContinuation.name, detailJson: JSON.stringify({ employeeId: replyContinuation.employeeId, viaLead: true, chars: content.length }) })
              log().info('群聊选项答复 → 续给管家（不新建任务）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.replyContinuation',
                fields: { teamId, leadEmployeeId: replyContinuation.employeeId, chars: content.length },
              })
            } else if (replyContinuation !== null) {
              // 上一条是员工在问 → 续给这位员工（它在跑就按「补充说明」追加，没在跑就直接回话，都不建任务）。
              await routeToEmployee({ employeeId: replyContinuation.employeeId, name: replyContinuation.name }, { viaQuote: false, asReplyToPrevious: true })
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/reply-continuation', target: replyContinuation.name, detailJson: JSON.stringify({ employeeId: replyContinuation.employeeId, viaLead: false, chars: content.length }) })
              log().info('群聊选项答复 → 续给上一位发言员工（不新建任务）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.replyContinuation',
                fields: { teamId, employeeId: replyContinuation.employeeId, employeeName: replyContinuation.name, chars: content.length },
              })
            } else if (dispatch.kind === 'casual' && !dispatch.wakeLead) {
              // ②a 非任务类 + 非严格模式：助理回执即终点 —— 零唤醒、零 Router、零建任务。
              await say(formatNoMentionReceipt(dispatch))
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/casual-no-dispatch', target: senderName, detailJson: JSON.stringify({ chars: content.length, isTask, strictMode }) })
              log().info('群聊非任务类 → 助理即时回执，零唤醒', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatSend.casualSilent',
                fields: { teamId, chars: content.length, isTask },
              })
            } else if (roster.length === 0) {
              // 群里没有在职成员 → 没有人能接，明确说清楚（这条本身即即时回执）。
              await say('群里还没有可接活的员工，请先在团队里加入成员。')
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/no-member', target: senderName, detailJson: JSON.stringify({ chars: content.length }) })
            } else if (dispatch.kind === 'casual') {
              // ②b 严格模式下的非任务类：助理回执已发，立即唤醒管家参与讨论（管家职责）。
              await say(formatNoMentionReceipt(dispatch))
              await dispatchToLeadMain()
            } else if (roster.length === 1) {
              // 唯一成员：不用问模型（成员==1 时 Router 没有选择空间），直接判给他也零延迟。
              const only = roster[0]
              await say(`这条消息判给「${only.name}」处理（群里只有这一位员工）。`)
              auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/router-assign', target: only.name, detailJson: JSON.stringify({ employeeId: only.id, source: 'single-member' }) })
              await routeToEmployee({ employeeId: only.id, name: only.name }, { viaQuote: false })
            } else {
              // ②c 像派活：不再发助理即时回执（与 Lead 状态行语义重复）。
              // 投喂成功后由 Lead 占位行显示阶段推进，最终结果由 Lead 自己播报。
              await dispatchToLeadMain()
            }
          }
        }
      }
      // S22 审计：聊天室发言留痕（员工 = employeeId 双记；真人 = userId，employeeId 空）
      auditLog({ actorKind: senderKind === 'employee' ? 'employee' : 'human', employeeId: senderKind === 'employee' ? senderId : null, userId: callerUserId(args), teamId, action: 'teamChat/send', target: senderName, detailJson: JSON.stringify({ chars: content.length }) })
      return msg
    },
    // ---------- 执行中追加（2026-10-30）：主程序「模型执行时用户追加问题」的群聊对齐 ----------
    /**
     * 查询团队当前运行中的员工（前端拦截输入框、挂追加草稿条的依据）。
     * 运行轮次登记由 mailbox 投喂成功时写入（TTL 10min）；isLead 供前端区分默认目标
     * （无 @ → Lead 在跑就投 Lead；@ 谁且谁在跑 → 投谁）。
     */
    'employee/teamChatRunning': async (args): Promise<Array<import('./employee-running-turns.js').EmployeeRunningTurn & { isLead: boolean; queued: number; employeeName: string }>> => {
      const teamId = requireString(args.teamId, 'teamId')
      const running = runningTurns?.listByTeam(teamId) ?? []
      // 待办队列条数（2026-11-03）：与运行态同一次轮询返回，前端唤醒行上直接显示
      // 「还有 N 条排队」，不再单开一路请求（群里「谁名下排了几条」一眼可见）。
      const queuedByEmployee = new Map<string, number>()
      if (inboxQueue !== undefined) {
        try {
          const pending = await inboxQueue.listByTeam(teamId, { state: 'pending', limit: 200 })
          for (const item of pending) {
            queuedByEmployee.set(item.employeeId, (queuedByEmployee.get(item.employeeId) ?? 0) + 1)
          }
        } catch (err) {
          // 队列读不到 → 按 0 显示，不影响运行态。
          log().warn('待办队列计数读取失败（按 0 显示）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatRunning.count', fields: { teamId, error: String(err) } })
        }
      }
      let leadId: string | null = null
      try {
        leadId = (await teamStore.get(teamId))?.leadEmployeeId ?? null
      } catch (err) {
        log().warn('团队 Lead 读取失败（isLead 判定降级为 false）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatRunning.lead', fields: { teamId, error: String(err) } })
        leadId = null
      }
      // 机会式排空（2026-11-03 FIFO 队列）：前端每 3s 轮询本接口，顺手把「员工已经不在跑」
      // 的 pending 项收敛为 delivered —— 不新起 timer（多 timer 竞态是这个模块踩过的坑），
      // 投喂本身在入队时已由 DSH inbox 接续，这里只做可见性对齐。
      if (inboxQueue !== undefined) {
        try {
          const pending = await inboxQueue.listByTeam(teamId, { state: 'pending', limit: 200 })
          const runningIds = new Set(running.map((t) => t.employeeId))
          const idle = new Set(pending.filter((p) => !runningIds.has(p.employeeId)).map((p) => p.employeeId))
          for (const employeeId of idle) {
            const n = await inboxQueue.markDeliveredByEmployee(teamId, employeeId)
            if (n > 0) {
              log().info('待办队列机会式排空（员工已空闲 → 标记已投喂）', {
                where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatRunning.drain',
                fields: { teamId, employeeId, delivered: n },
              })
            }
          }
        } catch (err) {
          // 排空是可见性收敛，失败不影响运行态返回。
          log().warn('待办队列机会式排空失败（下轮重试）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatRunning.drain', fields: { teamId, error: String(err) } })
        }
      }
      // 员工名随 running 一起返回（2026-12-02）：新建员工被即时派活时，前端 members 快照
      // 还没刷新，占位行查不到名字只会显示「成员」。后端这里直接按 employeeId 查权威名，
      // 前端占位行优先用它，不必等左侧列表刷新。查不到回落空串（前端再回落成员表）。
      const runningWithName = await Promise.all(running.map(async (t) => {
        let employeeName = ''
        try {
          employeeName = (await employeeStore.get(t.employeeId))?.name ?? ''
        } catch {
          employeeName = ''
        }
        return { ...t, isLead: leadId !== null && t.employeeId === leadId, queued: queuedByEmployee.get(t.employeeId) ?? 0, employeeName }
      }))
      return runningWithName
    },
    /**
     * 群聊叫停（2026-11-06 方案 A · 群聊③停止处理）：打断本团队运行中员工的当前轮。
     *
     * 语义与单聊 chat.cancel 对齐 —— 只 cancelTurn，**不设 interruptedAt**：
     * - 不吃 flushEmployeeReplyToChat 的「叫停闸门」→ 中断前已聚合的部分回复照常进群
     *   （与单聊「停止后已产出的部分文本保留显示」同口径）；
     * - turn/end reason=aborted 由 employee-assembly 的 session/event 捕获器落
     *   「回复中断」状态行，群里可见「这一轮是被停的」；
     * - 不级联单聊/任务叫停标记（那是 employee/interrupt 的语义），这里只按运行登记
     *   精确打断 teamId 下正在跑的 DSH 会话（含群聊会话与任务会话——运行登记不区分）。
     */
    'employee/teamChatInterrupt': async (args): Promise<{ stopped: Array<{ employeeId: string; cancelledTurn: boolean }> }> => {
      const teamId = requireString(args.teamId, 'teamId')
      const target = typeof args.employeeId === 'string' && args.employeeId !== '' ? args.employeeId : null
      const running = (runningTurns?.listByTeam(teamId) ?? []).filter((r) => target === null || r.employeeId === target)
      const stopped: Array<{ employeeId: string; cancelledTurn: boolean }> = []
      for (const r of running) {
        let cancelledTurn = false
        try {
          cancelledTurn = sessionService.cancelTurn(r.sessionId)
        } catch (err) {
          // 单个打断失败不阻断其余人（continue 语义）。
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatInterrupt.cancel' }, err, { teamId, employeeId: r.employeeId, sessionId: r.sessionId })
          // 叫停没成功 = 用户以为停了、实际还在跑，必须在群里回一句（异常以回复展示）。
          try {
            await chatStore.send({ teamId, senderKind: 'human', senderId: SYSTEM_USER_ID, senderName: '助理', content: `叫停失败（员工 ${r.employeeId}），本轮可能仍在运行，请重试。` })
          } catch (sayErr) {
            logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts', fn: 'teamChatInterrupt.notice' }, sayErr, { teamId, employeeId: r.employeeId })
          }
        }
        // 摘运行登记（sessionId 匹配才摘，防误摘下一轮）：唤醒占位行随即消失。
        runningTurns?.clear(r.employeeId, r.sessionId)
        stopped.push({ employeeId: r.employeeId, cancelledTurn })
        auditLog({
          actorKind: 'human',
          employeeId: r.employeeId,
          userId: callerUserId(args),
          teamId,
          action: 'chat/team-interrupt',
          target: r.sessionId,
          detailJson: JSON.stringify({ cancelledTurn, via: target === null ? 'stop-all' : 'targeted' }),
        })
      }
      log().info('群聊叫停运行中员工', {
        where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatInterrupt',
        fields: { teamId, target, stopped: stopped.length, cancelled: stopped.filter((s) => s.cancelledTurn).length },
      })
      return { stopped }
    },
    /**
     * 真人追加消息 → 正在执行的员工会话（`session/prompt mode:'queue'`）。
     *
     * 流程：
     *  1. 追加消息**先落群聊时间线**（真人可见，与普通消息同款 sender 语义）；
     *  2. 按 (teamId, targetEmployeeId) 查运行中会话 → 命中则把
     *     `[真人补充·senderName] content` 以 queue 模式追加进该会话 inbox
     *     （当前轮结束后自动接续；会话其实已空闲则等同普通下一条）；
     *  3. 未命中（登记过期 / 已跑完）→ `queued:false` 返回，前端回落常规
     *     `teamChatSend` 路径（新建任务分派），消息不丢、语义不破。
     */
    'employee/teamChatFollowup': async (args): Promise<{ accepted: true; queued: boolean; sessionId: string | null; messageId: string }> => {
      const teamId = requireString(args.teamId, 'teamId')
      const content = requireString(args.content, 'content')
      const targetEmployeeId = requireString(args.targetEmployeeId, 'targetEmployeeId')
      const senderName = typeof args.senderName === 'string' && args.senderName.trim() !== '' ? args.senderName.trim() : '真人'
      // ① 先做 A3 成员校验再落库（2026-11-09 修漏）：此前这条路径不校验调用者身份，
      //    任何合法 user:<uuid> 都能把消息写进任意团队的时间线；而且它是「先落库再判断
      //    是否有运行中会话」，即使 queued=false 消息也已经可见 —— 前端按注释回落常规
      //    teamChatSend 时会再发一遍，产生重复消息。校验前置后，越权者一条也写不进来。
      const callerId = callerUserId(args)
      const senderId = resolveHumanSenderId(callerId)
      const team = await teamStore.get(teamId)
      if (team === undefined) throw new Error(`团队不存在：${teamId}`)
      assertHumanMember(team, senderId)
      // ② 落群聊时间线（真人可见；发送者语义与 teamChatSend 同款服务端定案）。
      const msg = await chatStore.send({ teamId, senderKind: 'human', senderId, senderName, content })
      // ③ 查运行中会话 → queue 追加。
      const running = runningTurns?.find(teamId, targetEmployeeId)
      let queued = false
      let sessionId: string | null = null
      if (running !== undefined) {
        sessionId = running.sessionId
        // 员工在任务会话里收到的是纯文本提示词：补一句来源与身份，它才知道这是真人补充、
        // 该顺着当前任务继续而不是当新任务。queued 失败不回滚时间线（消息已可见），
        // 前端按 error 呈现，可重试或改走常规发送。
        if (sessionService.promptQueue !== undefined) {
          queued = await sessionService.promptQueue(
            running.sessionId,
            `[真人补充·${senderName}] ${content}\n（这是真人对你正在执行的事的补充说明，请结合当前任务继续，不要当作新任务。）`,
          )
        }
      }
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'teamChat/followup', target: targetEmployeeId, detailJson: JSON.stringify({ chars: content.length, queued, sessionId }) })
      if (running !== undefined && !queued) {
        log().warn('真人追问投喂运行中会话失败（时间线已可见，可重试或改常规发送）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatFollowup', fields: { teamId, targetEmployeeId, sessionId } })
      }
      log().info('群聊真人追问已投递', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#teamChatFollowup', fields: { teamId, targetEmployeeId, queued, chars: content.length } })
      return { accepted: true, queued, sessionId, messageId: msg.id }
    },
    // ---------- 群聊 Router（2026-11-03）：L0 已由 teamChatSend 内部执行；这里给前端/调试提供 ----------
    // ---------- 「这句话会判给谁」的无副作用预演 + 「不可用目标」的手动转交 + 待办队列视图 ----------
    /**
     * 路由预演（无副作用）：跑一遍 L0 判定链 + 与 `teamChatSend` 同源的无 @ 分流决策。
     * 供前端在发送前展示「将交给 X」/ 供排查「为什么没派下去」；**不落消息、不派任务、
     * 不调 L1 模型**（2026-11-09：Router 降为管家不可用时的兜底，预演不再烧模型）。
     */
    'employee/teamChatRoute': async (args): Promise<{
      kind: 'mention' | 'quote' | 'status' | 'employee' | 'lead' | 'none'
      explicit: boolean
      targets: Array<{ employeeId: string; name: string }>
      strictMode: boolean
      routerModel: string
      model: string | null
    }> => {
      const teamId = requireString(args.teamId, 'teamId')
      const content = requireString(args.content, 'content')
      const team = await teamStore.get(teamId)
      if (team === undefined) throw new Error(`团队不存在：${teamId}`)
      // O1（2026-11-09）：预演与实发共用同一个花名册实现（employee-roster.ts）。
      // 此前这里漏了「∪ 全库在职」扩展 → 预演说「没人」而实际派发给了员工，用户看到的是
      // 「提示说没匹配到，但消息确实被员工接了」。现在两边口径由同一个 mode 决定。
      const roster = await buildTeamRoster({
        team,
        employeeStore,
        mode: getEmployeeModuleSettings().assign.intentRosterMode,
      })
      // Router 配置只看模块级「助理」tab（与 teamChatSend 同口径，2026-11-03）。
      const moduleRouterCfg = getEmployeeModuleSettings().router
      const strictMode = moduleRouterCfg.strictMode
      const routerModel = moduleRouterCfg.model
      const quoted = splitQuotes(content)
      const bodyMentions = parseMentions(quoted.body, roster)
      // 与 teamChatSend 同口径：历史任务引用只作上下文，不参与 @ 判定。
      const mentions = bodyMentions
      const l0 = resolveL0({ text: quoted.body, mentions, quotes: quoted.quotes, roster, strict: strictMode })
      if (l0.kind === 'mention' || l0.kind === 'quote') {
        return { kind: l0.kind, explicit: l0.kind === 'mention' ? l0.explicit : false, targets: l0.targets, strictMode, routerModel, model: null }
      }
      if (l0.kind === 'status') {
        return { kind: 'status', explicit: false, targets: [], strictMode, routerModel, model: null }
      }
      // 与 teamChatSend 的「反馈与派发解耦」保持同一套判据（2026-11-12）：
      //   **纯问候**非严格 → 助理回执即终点（none）；其余非问候 → 交管家（lead）。
      //   ⚠️ 预演**不调 L1 模型**：Router 只在管家不可用 / 投喂失败时兜底，预演阶段
      //      无法预知这个结果，也不该为了一句提示烧一次模型调用。
      const intent = classifyIntent(quoted.body).intent
      const isTask = intent === 'task'
      const dispatch = resolveNoMentionDispatch({
        isTask,
        isCasual: intent === 'greeting',
        strictMode,
      })
      if (dispatch.kind === 'casual' && !dispatch.wakeLead) {
        return { kind: 'none', explicit: false, targets: [], strictMode, routerModel, model: null }
      }
      if (roster.length === 0) {
        return { kind: 'none', explicit: false, targets: [], strictMode, routerModel, model: null }
      }
      if (roster.length === 1 && dispatch.kind === 'task') {
        return {
          kind: 'employee',
          explicit: false,
          targets: [{ employeeId: roster[0].id, name: roster[0].name }],
          strictMode,
          routerModel,
          model: null,
        }
      }
      return { kind: team.leadEmployeeId === null ? 'none' : 'lead', explicit: false, targets: [], strictMode, routerModel, model: null }
    },
    /**
     * 手动转交（「目标不可用」回执上的按钮）：把那条消息按「无 @」路径交给团队 Lead 判定。
     * 前端从回执正文里取回原文（`extractUnavailableOriginal` 同口径）后调用。
     */
    'employee/teamChatTransfer': async (args): Promise<{ transferred: boolean; toLead: string | null }> => {
      const teamId = requireString(args.teamId, 'teamId')
      const content = requireString(args.content, 'content')
      const team = await teamStore.get(teamId)
      if (team === undefined) throw new Error(`团队不存在：${teamId}`)
      // A3 成员校验（2026-11-09 修漏）：转交同样会触发 Lead 意图投喂，属于「往群里投放内容」，
      // 必须与 teamChatSend / teamChatFollowup 同口径。
      assertHumanMember(team, resolveHumanSenderId(callerUserId(args)))
      if (team.leadEmployeeId === null) {
        await chatStore.send({
          teamId,
          senderKind: 'human',
          senderId: SYSTEM_USER_ID,
          senderName: '助理',
          content: '团队未设置 Lead（管家），无法转交。请先在团队设置中指定 Lead。',
        })
        auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/transfer', target: 'lead', detailJson: JSON.stringify({ ok: false, chars: content.length }) })
        return { transferred: false, toLead: null }
      }
      const senderName = typeof args.senderName === 'string' && args.senderName.trim() !== '' ? args.senderName.trim() : '真人'
      await mailboxService.notifyTaskIntent({ toLeadId: team.leadEmployeeId, fromId: team.leadEmployeeId, teamId, originalText: content, senderName })
      await chatStore.send({
        teamId,
        senderKind: 'human',
        senderId: SYSTEM_USER_ID,
        senderName: '助理',
        content: `已转交给管家「${team.leadName ?? 'Lead'}」判定。`,
      })
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'chat/transfer', target: team.leadName ?? team.leadEmployeeId, detailJson: JSON.stringify({ ok: true, chars: content.length }) })
      return { transferred: true, toLead: team.leadEmployeeId }
    },
    /** 待办队列视图（「X 名下排了几条」）：grouped = 按员工聚合的 pending 数 + 明细。 */
    'employee/teamChatQueue': async (args): Promise<{
      groups: Array<{ employeeId: string; employeeName: string; pending: number; items: Array<{ id: string; content: string; senderName: string; createdAt: number }> }>
    }> => {
      const teamId = requireString(args.teamId, 'teamId')
      if (inboxQueue === undefined) return { groups: [] }
      const pending = await inboxQueue.listByTeam(teamId, { state: 'pending', limit: 200 })
      const byEmp = new Map<string, Array<{ id: string; content: string; senderName: string; createdAt: number }>>()
      for (const item of pending) {
        const list = byEmp.get(item.employeeId) ?? []
        list.push({ id: item.id, content: item.content, senderName: item.senderName, createdAt: item.createdAt })
        byEmp.set(item.employeeId, list)
      }
      const groups: Array<{ employeeId: string; employeeName: string; pending: number; items: Array<{ id: string; content: string; senderName: string; createdAt: number }> }> = []
      for (const [employeeId, items] of byEmp) {
        const emp = await employeeStore.get(employeeId)
        groups.push({ employeeId, employeeName: emp?.name ?? '员工', pending: items.length, items })
      }
      return { groups }
    },
    // S18b 员工模型选择：空串 = 清空（未设置 → 装配用「模型与智能」默认模型）
    'employee/setModel': async (args): Promise<EmployeeDetail> => {
      const id = requireString(args.employeeId, 'employeeId')
      const model = typeof args.model === 'string' ? args.model : ''
      const updated = await employeeStore.setModel(id, model)
      if (updated === undefined) throw new Error(`员工不存在: ${id}`)
      // U6 管理审计。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'employee/admin-setModel', target: updated.name, detailJson: JSON.stringify({ employeeId: id, model: updated.model }) })
      return updated
    },
    // ---------- S15 TaskRouter：目标解析 → 子任务 DAG 创建 ----------
    'employee/taskPlan': async (args): Promise<{ goal: string; created: TeamTask[]; planCount: number }> => {
      const teamId = requireString(args.teamId, 'teamId')
      const goal = requireString(args.goal, 'goal')
      let assignTo = args.assignTo === null || args.assignTo === undefined ? undefined : requireString(args.assignTo, 'assignTo')
      const { tasks } = planGoalTasks(goal, getEmployeeModuleSettings().assign.goalSplitMaxChars)
      if (tasks.length === 0) throw new Error('目标未解析出任何子任务（检查分隔符）')
      // P4/M3 消费点②：未指定负责人 → 按 routingPolicy + 匹配打分挑最合适的团队成员
      // （团队无在职成员时降级全库）。挑不到人 → 保持未分配（不阻断规划）。
      let assignedBy: 'explicit' | 'match' | 'none' = assignTo === undefined ? 'none' : 'explicit'
      if (assignTo === undefined) {
        try {
          const teamForPolicy = await teamStore.get(teamId)
          const pick = await matchTeamMemberForGoal(
            { employees: employeeStore, teams: teamStore, taskBoard: taskBoardStore },
            goal,
            teamId,
            teamForPolicy?.routingPolicy,
          )
          if (pick !== undefined) {
            assignTo = pick.id
            assignedBy = 'match'
          }
        } catch (err) {
          // 匹配失败（库不可读等）→ 按原行为留未分配，由真人在任务板上认领。
          log().warn('任务规划成员匹配失败（留未分配）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskPlan.match', fields: { teamId, error: String(err) } })
        }
      }
      const created: TeamTask[] = []
      let prevId: string | null = null
      for (const item of tasks) {
        // 串行 DAG：后一个任务 blockedBy 前一个（顺序即建议执行序）
        const task = await taskBoardStore.create({
          teamId,
          title: item.title,
          description: item.description ?? undefined,
          ownerId: assignTo,
          blockedBy: prevId !== null ? [prevId] : undefined,
          // 2026-12-01：任务计划是真人从任务板发起的 → 真人的活，不接受「接不了」拒接改派。
          ...(assignTo === undefined ? {} : { assignSource: 'human-board' as const }),
        })
        created.push(task)
        prevId = task.id
      }
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'task/plan', target: goal, detailJson: JSON.stringify({ created: created.map((t) => t.id), assignedBy, assignTo: assignTo ?? null }) })
      log().info('目标已规划拆分子任务', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskPlan', fields: { teamId, planCount: created.length, assignedBy, assignTo: assignTo ?? null } })
      return { goal, created, planCount: created.length }
    },
    // ---------- P4/S32：选型匹配（目标文本 → Top-N 员工；routingPolicy 生效） ----------
    'employee/match': async (args): Promise<{ goal: string; picks: MatchScore[] }> => {
      const goal = requireString(args.goal, 'goal')
      const teamId = typeof args.teamId === 'string' && args.teamId.trim() !== '' ? args.teamId.trim() : undefined
      const maxRaw = args.maxMembers
      let maxMembers: number | undefined
      if (maxRaw !== undefined && maxRaw !== null && maxRaw !== '') {
        const n = typeof maxRaw === 'number' ? maxRaw : Number(maxRaw)
        if (!Number.isInteger(n) || n < 1 || n > 32) throw new Error('maxMembers 必须为 1-32 的整数')
        maxMembers = n
      }
      const excludeIds = Array.isArray(args.excludeIds)
        ? args.excludeIds.filter((x): x is string => typeof x === 'string' && x !== '')
        : undefined
      // 传 teamId → 该团队的 routingPolicy 生效（M3 死字段消费点）；否则用默认策略。
      const team = teamId === undefined ? undefined : await teamStore.get(teamId)
      const picks = await matchEmployeesForGoal(
        { employees: employeeStore, teams: teamStore, taskBoard: taskBoardStore },
        goal,
        { maxMembers, excludeIds },
        team?.routingPolicy,
      )
      if (teamId !== undefined) {
        auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'employee/match', target: goal, detailJson: JSON.stringify({ count: picks.length, top: picks[0]?.name ?? null }) })
      }
      return { goal, picks }
    },
    // ---------- S15b：任务派发 → 员工会话（mailbox kind='task'；from 默认团队 Lead） ----------
    'employee/taskDispatch': async (args): Promise<EmployeeMailboxSendResult> => {
      const taskId = requireString(args.taskId, 'taskId')
      const toEmployeeId = requireString(args.toEmployeeId, 'toEmployeeId')
      const task = await taskBoardStore.get(taskId)
      if (!task) throw new Error(`任务不存在: ${taskId}`)
      let fromId = args.fromEmployeeId === null || args.fromEmployeeId === undefined ? null : requireString(args.fromEmployeeId, 'fromEmployeeId')
      if (fromId === null) {
        const team = await teamStore.get(task.teamId)
        fromId = team?.leadEmployeeId ?? null
        if (fromId === null) throw new Error('团队未设置 Lead，请显式指定派发发起方 fromEmployeeId')
      }
      const result = await mailboxService.dispatchTask(toEmployeeId, fromId, { id: task.id, title: task.title })
      // 派发 = Lead/员工向目标员工投递任务（员工动作：发起方 fromId + 目标员工，双记发起真人）
      auditLog({ actorKind: 'employee', employeeId: fromId, userId: callerUserId(args), teamId: task.teamId, action: 'task/dispatch', target: toEmployeeId, detailJson: JSON.stringify({ taskId: task.id, title: task.title, accepted: result.accepted }) })
      log().info('任务已派发', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#taskDispatch', fields: { taskId: task.id, teamId: task.teamId, toEmployeeId, fromId, accepted: result.accepted } })
      return result
    },
    // F1 不实现写方法：员工创建/编辑（S23 构建器）挂载前调用即明确报错。
    'employee/upsert': async (args): Promise<EmployeeDetail> => {
      // S23 团队构建器：可视化配置 → upsert RPC；服务端二次校验（判定全在服务端）：
      //   name 必填 / model 格式（provider:modelId）/ skill 引用硬拒（DAO）/ 名字永久不复用（DAO）。
      const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined
      const input: EmployeeInput = {
        id,
        name: requireString(args.name, 'name'),
        // 昵称（2026-10-30）：null = 清空；字符串 ≤32 字；未传 = 保留旧值。
        nickname: args.nickname === null
            ? null
            : typeof args.nickname === 'string' && args.nickname.trim() !== '' && args.nickname.trim().length <= 32
                ? args.nickname.trim()
                : args.nickname === '' ? null : undefined,
        role: args.role === null || args.role === undefined ? undefined : requireString(args.role, 'role'),
        persona: args.persona === null || args.persona === undefined ? undefined : requireString(args.persona, 'persona'),
        model: typeof args.model === 'string' ? args.model : undefined,
        credentialScope: args.credentialScope === null || args.credentialScope === undefined ? undefined : requireString(args.credentialScope, 'credentialScope'),
        sandboxMode: typeof args.sandboxMode === 'string' ? args.sandboxMode : undefined,
        memoryScope: args.memoryScope === null || args.memoryScope === undefined ? undefined : requireString(args.memoryScope, 'memoryScope'),
        contextMode: typeof args.contextMode === 'string' ? args.contextMode : undefined,
        // 长期记忆开关（2026-11-01）：布尔透传；未传保留旧值（新员工默认开，DAO 兜底）。
        longTermMemory: typeof args.longTermMemory === 'boolean' ? args.longTermMemory : undefined,
        status: args.status === 'active' || args.status === 'disabled' ? args.status : undefined,
        skills: requireStringArray(args.skills, 'skills'),
        capabilityAllowlist: requireStringArray(args.capabilityAllowlist, 'capabilityAllowlist'),
        // P4(S32)：语义技能标签（选人匹配的第一信号）。服务端清洗：非空 ≤16 个、单个 ≤24 字、去重。
        capabilityTags: requireStringArray(args.capabilityTags, 'capabilityTags', 16, 24),
        // 头像 id（前端头像目录稳定键）：null=清除回默认；字符串 ≤32 字；未传=保留旧值。
        avatar: args.avatar === null
            ? null
            : typeof args.avatar === 'string' && args.avatar.trim() !== '' && args.avatar.trim().length <= 32
                ? args.avatar.trim()
                : undefined,
    }
      if (input.model !== undefined && input.model !== '') {
        // 模型格式服务端二次校验（对齐 S18b setModel 的 MODEL_REF_RE）。
        // ⚠️ modelId 可含冒号（如 ollama `qwen3:14b` → `ollama:qwen3:14b`）：
        //    只有第一段 provider 按严格字符集校验，与装配侧「按第一个冒号切分」同口径。
        if (!/^[A-Za-z0-9_.-]+:[A-Za-z0-9_.:-]+$/.test(input.model)) {
          throw new Error('model 必须为 <provider>:<modelId> 格式（空串 = 未设置，跟随全局默认）')
        }
      }
      // 能力白名单·服务端二次校验（2026-11-03）。文档 §5/§230 写的是「能力白名单 ∩ permission-matrix
      // 在册（越权硬拒）」，但这里此前**只校验了数组形状** —— 后果有两类：
      //   ① 拼错的名字（`reed` / `wirte`）能存进库，运行时被 `employeeDenyTools` 静默丢弃：
      //      UI 上勾着、模型拿不到，用户以为配好了（正是 2026-11-01「配了 5 个只生效 3 个」那类事故）；
      //   ② 任何字符串都能塞进白名单，「在册」这条约束形同不存在。
      // 现在：先归一（组名 `fsRead` / 旧 id `webFetch` 展开成真实工具名），再把**不在册的条目硬拒**。
      // 在册口径 = 矩阵 toolGroups 展开名 ∪ 协作工具（员工专属面，不进矩阵）∪ `mcp__*`（外部服务端工具）。
      if (input.capabilityAllowlist !== undefined) {
        const matrix = loadPermissionMatrix()
        const normalizedCaps = normalizeCapabilityAllowlist(input.capabilityAllowlist, matrix.toolGroups)
        // 2026-11-26 用户口径：技能声明的工具**不进库**。
        // 唯一真源是员工选的技能（装配时 effectiveEmployeeTools 动态并入）；存进白名单会让
        // 「取消技能 → 工具仍在」，也让 skill-pack 与矩阵变成两套真源。这里只剔除、不报错。
        // 顺序讲究：必须先剔除再校验「在册」—— 技能工具里有一部分（`ppt_outline` / `summarize_documents`
        // 等）根本不在矩阵 toolGroups 里，若先校验会把它当成「拼错的名字」直接拒绝保存，用户只是选了技能
        // 却被报错，体验与口径都错。
        const owned = skillOwnedTools === undefined ? EMPTY_SKILL_TOOLS : skillOwnedTools()
        const kept = stripSkillOwnedTools(normalizedCaps, owned)
        if (kept.length !== normalizedCaps.length) {
          log().info('能力白名单已剔除技能工具（技能工具不落库）', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#upsert',
            fields: {
              employeeId: id ?? null,
              removed: normalizedCaps.length - kept.length,
              tools: normalizedCaps.filter((n) => !kept.includes(n)),
            },
          })
        }
        const inCatalog = new Set<string>()
        for (const names of Object.values(matrix.toolGroups)) for (const n of names) inCatalog.add(n)
        // 2026-11-26：在册口径含 Lead 专属派活工具（设置页已可勾选，保存不能反被拒）。
        const unknownCaps = unknownCapabilities(kept, inCatalog, EMPLOYEE_COLLAB_TOOL_ALL)
        if (unknownCaps.length > 0) {
          log().warn('能力白名单含不在册工具，已拒绝保存', {
            where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#upsert',
            fields: { employeeId: id ?? null, unknown: unknownCaps, requested: input.capabilityAllowlist.length },
          })
          throw new Error(
            `能力白名单含未在册的工具：${unknownCaps.join('、')}。` +
              '请在员工编辑页的工具目录里勾选（拼写错误 / 已下线的工具即使存进库也不会生效）。',
          )
        }
        input.capabilityAllowlist = kept
      }
      // P1(S29)：管理 RPC 不透传 kind/isBuiltin —— 普通链路不可伪造内置员工（capabilityTags 预留 P4 配置面）。
      input.kind = undefined
      input.isBuiltin = undefined
      const detail = await employeeStore.upsert(input)
      // U6 管理审计。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'employee/admin-upsert', target: detail.name, detailJson: JSON.stringify({ employeeId: detail.id, created: id === undefined, skills: detail.skills.length, caps: detail.capabilityAllowlist.length }) })
      log().info(id === undefined ? '员工已创建' : '员工已更新', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#upsert', fields: { employeeId: detail.id, name: detail.name, created: id === undefined } })
      return detail
    },
    // 2026-11-14：删除前的影响预览（只读）。弹框据此逐项列出「会删哪些会话/目录/文件、什么会保留」，
    // 判定与 remove 走同一套 purge 逻辑，避免「弹框说保留、实际删了」。
    'employee/removePreview': async (args): Promise<import('./domain/types.ts').PurgePreview> => {
      const id = requireString(args.id, 'id')
      if (purge === undefined) throw new Error('删除预览不可用：模块未装配清理器（重启 DSH 后重试）')
      return await purge.previewEmployee(id)
    },
    'employee/remove': async (args): Promise<{ removed: boolean }> => {
      const id = requireString(args.id, 'id')
      // P1(S29)：内置员工不可删除（可停用）——防 ensureBuiltinLead 与「删了重建」漂移。
      const target = await employeeStore.get(id)
      if (target !== undefined && target.isBuiltin) {
        throw new Error(`「${target.name}」是系统内置员工，不可删除；如需下线请改用停用（setStatus disabled）。`)
      }
      // P1-4：只有已停用的员工才能删除 —— 删除会连带 CASCADE 掉会话映射、把任务 owner 置空，
      // 在岗时删等于绕过「停用前置校验」的活体检查。强制先停用，让「有活在飞」拦一道。
      if (target !== undefined && target.status !== 'disabled') {
        throw new Error(`「${target.name}」还在职，请先停用再删除（停用会校验有无进行中的任务）。`)
      }
      // S23：删除员工（DAO 级联删 skill/capability/成员行；lead 引用 SET NULL；名字登记永久不复用）。
      // P2-4：DAO 内已连带清会话镜像 + FTS；这里再清个人状态目录（SELF.md），否则留下孤儿文件。
      // 2026-11-14（用户口径「落盘数据全部删掉」）：删库**之前**先快照会话 id 与工作空间目录 ——
      // 删库后 dasep_employee_session 行就没了，再也找不到该员工名下的 DSH 会话与
      // `~/.dasep/workspaces/employee-<id>/`（单聊产物、聊天正文 jsonl 都在里面）。
      const snapshot = purge === undefined ? undefined : await purge.snapshotEmployee(id)
      const removed = await employeeStore.remove(id)
      const stateCleared = removeEmployeeStateDir(id)
      const report = purge !== undefined && snapshot !== undefined ? await purge.purgeEmployee(snapshot) : undefined
      // U6 管理审计。
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'employee/admin-remove', target: target?.name ?? id, detailJson: JSON.stringify({ employeeId: id, removed, stateCleared, ...(report === undefined ? {} : { purge: report }) }) })
      log().info('员工已删除', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#remove', fields: { employeeId: id, name: target?.name ?? null, removed, sessions: report?.sessionsDeleted ?? 0, dirs: report?.dirsRemoved.length ?? 0 } })
      return { removed }
    },
    // ---------- S19 会议室 ----------
    'employee/meetingCreate': async (args): Promise<Meeting> => {
      const teamId = requireString(args.teamId, 'teamId')
      const title = requireString(args.title, 'title')
      const agenda = requireString(args.agenda, 'agenda')
      const policyRaw = args.meetingPolicy === null || args.meetingPolicy === undefined ? undefined : args.meetingPolicy
      let meetingPolicy: MeetingPolicy | undefined
      if (policyRaw !== undefined) {
        const p = policyRaw as Record<string, unknown>
        if (p.maxRounds !== undefined && (typeof p.maxRounds !== 'number' || !Number.isInteger(p.maxRounds) || p.maxRounds < 1)) {
          throw new Error('meetingPolicy.maxRounds 必须为 ≥1 的整数')
        }
        if (p.minAgree !== undefined && (typeof p.minAgree !== 'number' || !Number.isInteger(p.minAgree) || p.minAgree < 1)) {
          throw new Error('meetingPolicy.minAgree 必须为 ≥1 的整数')
        }
        meetingPolicy = {
          maxRounds: p.maxRounds as number | undefined,
          minAgree: p.minAgree as number | undefined,
          allowVote: p.allowVote === true,
        }
      }
      const meeting = await meetingStore.create({ teamId, title, agenda, meetingPolicy })
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId, action: 'meeting/create', target: title, detailJson: JSON.stringify({ meetingId: meeting.id, allowVote: meeting.meetingPolicy.allowVote }) })
      log().info('会议已创建', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#meetingCreate', fields: { meetingId: meeting.id, teamId, title: title.slice(0, 60), allowVote: meeting.meetingPolicy.allowVote } })
      return meeting
    },
    'employee/meetingGet': async (args): Promise<{ meeting: Meeting; transcript: MeetingTranscript[] }> => {
      const meetingId = requireString(args.meetingId, 'meetingId')
      const got = await meetingStore.get(meetingId)
      if (!got) throw new Error(`会议不存在: ${meetingId}`)
      return got
    },
    'employee/meetingListByTeam': async (args): Promise<Meeting[]> => {
      const teamId = requireString(args.teamId, 'teamId')
      return meetingStore.listByTeam(teamId)
    },
    'employee/meetingRespond': async (args): Promise<MeetingTranscript> => {
      const meetingId = requireString(args.meetingId, 'meetingId')
      const content = requireString(args.content, 'content')
      const speakerKind = args.speakerKind === 'employee' ? 'employee' : args.speakerKind === 'human' ? 'human' : null
      if (speakerKind === null) throw new Error('speakerKind 必须为 employee/human')
      const speakerId = requireString(args.speakerId, 'speakerId')
      const declaredName = args.speakerName === null || args.speakerName === undefined ? '' : requireString(args.speakerName, 'speakerName')
      // A4：员工路径姓名取库（防冒名写进纪要）。
      const speakerName = await resolveSpeakerName(speakerKind, speakerId, declaredName)
      const row = await meetingStore.respond({
        meetingId,
        speakerKind,
        speakerId,
        speakerName,
        content,
      })
      auditLog({ actorKind: speakerKind === 'employee' ? 'employee' : 'human', employeeId: speakerKind === 'employee' ? speakerId : null, userId: callerUserId(args), action: 'meeting/respond', target: meetingId, detailJson: JSON.stringify({ speaker: speakerName, chars: content.length }) })
      log().info('会议发言已记录', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#meetingRespond', fields: { meetingId, speakerKind, speakerId, chars: content.length } })
      return row
    },
    // S19 轮次推进 + 向团队 active 员工成员投喂会议提醒（mailbox kind='notice'，from=团队 Lead）。
    'employee/meetingRound': async (args): Promise<{ meeting: Meeting; notified: number }> => {
      const meetingId = requireString(args.meetingId, 'meetingId')
      const got = await meetingStore.get(meetingId)
      if (!got) throw new Error(`会议不存在: ${meetingId}`)
      // A4（2026-10-31）：轮次推进限权。
      // 调用方若显式声明「以某员工身份推进」，则要求它就是该团队 Lead（普通员工不得掌握会议节奏）；
      // 真人推进在服务端身份落地前（A1）无法与匿名调用区分，暂按放行（会议面板本就是人工操作）。
      if (args.operatorKind === 'employee') {
        const operatorId = requireString(args.operatorId, 'operatorId')
        const meetingTeam = await teamStore.get(got.meeting.teamId)
        if (meetingTeam?.leadEmployeeId !== operatorId) {
          throw new Error('只有团队 Lead 或真人可以推进会议轮次')
        }
      }
      const meeting = await meetingStore.advanceRound(meetingId)
      const team = await teamStore.get(got.meeting.teamId)
      if (!team) throw new Error(`会议所属团队不存在: ${got.meeting.teamId}`)
      const fromId = team.leadEmployeeId
      if (fromId === null) throw new Error('团队未设置 Lead，无法投喂会议提醒')
      let notified = 0
      for (const member of team.members) {
        if (member.memberType !== 'employee') continue
        const toId = member.employeeId
        if (toId === null) continue
        const result = await mailboxService.notifyMeeting(toId, fromId, {
          id: got.meeting.id,
          title: got.meeting.title,
          agenda: got.meeting.agenda,
          round: meeting.round,
        })
        if (result.accepted) notified += 1
      }
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), teamId: got.meeting.teamId, action: 'meeting/round', target: meetingId, detailJson: JSON.stringify({ round: meeting.round, notified }) })
      log().info('会议轮次已推进（提醒已投喂员工成员）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#meetingRound', fields: { meetingId, round: meeting.round, notified } })
      return { meeting, notified }
    },
    'employee/meetingClose': async (args): Promise<Meeting> => {
      const meetingId = requireString(args.meetingId, 'meetingId')
      let summary: MeetingSummary | null | undefined
      if (args.summary !== undefined && args.summary !== null) {
        const s = args.summary as Record<string, unknown>
        if (typeof s.agenda !== 'string') throw new Error('summary.agenda 必须为字符串')
        summary = {
          agenda: s.agenda,
          conclusion: typeof s.conclusion === 'string' ? s.conclusion : null,
          actionItems: Array.isArray(s.actionItems)
            ? s.actionItems
                .filter((a): a is { owner?: unknown; task?: unknown } => typeof a === 'object' && a !== null)
                .map((a) => ({ owner: typeof a.owner === 'string' ? a.owner : null, task: String(a.task ?? '') }))
            : [],
        }
      }
      const meeting = await meetingStore.close(meetingId, summary)
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'meeting/close', target: meetingId, detailJson: JSON.stringify({ title: meeting.title, hasSummary: summary !== undefined && summary !== null }) })
      log().info('会议已收会', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#meetingClose', fields: { meetingId, title: meeting.title.slice(0, 60), hasSummary: summary !== undefined && summary !== null } })
      return meeting
    },
    // ---------- S21 真人参与四入口 ----------
    'employee/interrupt': async (args): Promise<EmployeeInterruptResult> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const result = await sessionService.interrupt(employeeId)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'interrupt', target: result.sessionId, detailJson: JSON.stringify({ cancelledTurn: result.cancelledTurn }) })
      log().info('真人已叫停员工会话', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#interrupt', fields: { employeeId, sessionId: result.sessionId, cancelledTurn: result.cancelledTurn } })
      return result
    },
    'employee/resume': async (args): Promise<EmployeeChatOpenResult | null> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const out = await sessionService.resume(employeeId)
      if (out !== undefined && out !== null) {
        auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'resume', target: out.sessionId })
        log().info('员工会话已恢复（真人接管后续聊）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#resume', fields: { employeeId, sessionId: out.sessionId } })
        return out
      }
      return null
    },
    'employee/interruptState': async (args): Promise<{ employeeId: string; interrupted: boolean; interruptedAt: number | null } | null> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const out = await sessionService.interruptState(employeeId)
      return out ?? null
    },
    // ---------- 重开会话（工作空间变更生效 / 人工清空上下文；2026-10-29） ----------
    /**
     * 重开会话：关旧建新，新会话按**当前**团队工作空间建 cwd。
     *
     * 为什么需要入口：`workspace_path` 只影响新建会话 —— 团队改了空间/换人接手/上下文跑偏，
     * 老会话仍钉在旧目录（越界写判定基准因此是错的）。这里让「改空间 → 生效」闭环。
     * **代价是上下文丢失**，故只由人显式触发（UI 在检测到 cwd 漂移时才提示）。
     */
    'employee/sessionRestart': async (args): Promise<EmployeeSessionRestartResult> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const chatKind = args.chatKind === 'task' || args.chatKind === 'team' || args.chatKind === 'test' ? args.chatKind : 'chat'
      const sessionKey = typeof args.sessionKey === 'string' ? args.sessionKey : ''
      if (chatKind === 'task' && sessionKey.trim() === '') {
        throw new Error('重开任务会话需要 sessionKey（= taskId）')
      }
      const result = await sessionService.restartSession(employeeId, chatKind, sessionKey)
      auditLog({
        actorKind: 'human',
        employeeId,
        userId: callerUserId(args),
        action: 'session/restart',
        target: result.session.sessionId,
        detailJson: JSON.stringify({
          chatKind,
          sessionKey: result.sessionKey,
          previousSessionId: result.previousSessionId,
          cwd: result.session.cwd,
          expectedCwd: result.session.expectedCwd,
          cancelledTurn: result.cancelledTurn,
          bootstrapped: result.bootstrapped,
        }),
      })
      log().info('员工会话已重开（关旧建新，上下文清零）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#sessionRestart', fields: { employeeId, chatKind, previousSessionId: result.previousSessionId, sessionId: result.session.sessionId } })
      return result
    },
    'employee/meetingVote': async (args): Promise<MeetingTranscript> => {
      const meetingId = requireString(args.meetingId, 'meetingId')
      const speakerKind = args.speakerKind === 'employee' ? 'employee' : args.speakerKind === 'human' ? 'human' : null
      if (speakerKind === null) throw new Error('speakerKind 必须为 employee/human')
      const vote = args.vote === 'agree' ? 'agree' : args.vote === 'disagree' ? 'disagree' : args.vote === 'abstain' ? 'abstain' : null
      if (vote === null) throw new Error('vote 必须为 agree/disagree/abstain')
      const speakerId = requireString(args.speakerId, 'speakerId')
      const declaredName = args.speakerName === null || args.speakerName === undefined ? '' : requireString(args.speakerName, 'speakerName')
      // A4：员工路径姓名取库（防冒名投票写进纪要）。
      const speakerName = await resolveSpeakerName(speakerKind, speakerId, declaredName)
      const row = await meetingStore.vote({
        meetingId,
        speakerKind,
        speakerId,
        speakerName,
        vote,
      })
      auditLog({ actorKind: speakerKind === 'employee' ? 'employee' : 'human', employeeId: speakerKind === 'employee' ? speakerId : null, userId: callerUserId(args), action: 'meeting/vote', target: meetingId, detailJson: JSON.stringify({ vote, speaker: speakerName }) })
      log().info('会议投票已记录', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#meetingVote', fields: { meetingId, speakerKind, speakerId, vote } })
      return row
    },
    'employee/approvalPending': async (
      args,
    ): Promise<readonly (ApprovalAskView | import('./employee-approvals.js').EmployeeApprovalItem)[]> => {
      // 过滤维度（2026-10-29）：
      //  - sessionId：某条会话自己的授权条（单聊窗口）；
      //  - teamId：任务板「等待授权」区块（**员工跑在无 UI 会话里，人只能从这里看到并处理**）；
      //  - employeeId：某员工全部挂起。
      // 三者都可用；都不传 = 全量（管理台汇总视图）。
      const sessionId = typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
      const teamId = typeof args.teamId === 'string' && args.teamId !== '' ? args.teamId : undefined
      const employeeId = typeof args.employeeId === 'string' && args.employeeId !== '' ? args.employeeId : undefined
      const teamIds = Array.isArray(args.teamIds) ? args.teamIds.filter((x) => typeof x === 'string' && x !== '') : []
      // P1-2：批量按团队拉取（任务板按团队数扇出收敛为单次调用）；逐团队取后合并去重（同一 ask 不会重复出现）。
      if (approvalService !== undefined && teamIds.length > 0) {
        const batches = await Promise.all(
          teamIds.map((id) => approvalService.list({ teamId: id }).catch((err: unknown) => { log().warn('按团队拉取审批单失败，该团队单据本轮缺报', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#approvalPending.batch', fields: { teamId: id, error: String(err) } }); return [] as import('./employee-approvals.js').EmployeeApprovalItem[] })),
        )
        const seen = new Set<string>()
        const merged: import('./employee-approvals.js').EmployeeApprovalItem[] = []
        for (const batch of batches) for (const item of batch) {
          if (!seen.has(item.id)) { seen.add(item.id); merged.push(item) }
        }
        return merged
      }
      if (approvalService !== undefined && (teamId !== undefined || employeeId !== undefined)) {
        return approvalService.list({ teamId, employeeId })
      }
      if (approvalService !== undefined && sessionId === undefined) {
        // 无过滤 → 全量（带归属，任务中心/汇总视图也能看出是谁）。
        return approvalService.list()
      }
      return listPendingApprovals(sessionId)
    },
    'employee/approvalRespond': async (
      args,
    ): Promise<{ consumed: boolean; outcome: ApprovalOutcome | null; reason?: 'not-found' | 'session-mismatch' | 'forbidden'; employeeId?: string | null; taskId?: string | null }> => {
      const id = requireString(args.id, 'id')
      const allow = args.allow === true
      const userId = callerUserId(args)
      // 归属校验：带 sessionId 时必须是该 ask 的会话（不带 = 管理台/任务板代批，保持旧语义）。
      const sessionId = typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined
      if (approvalService !== undefined) {
        const decided = await approvalService.decide({ askId: id, allow, by: { kind: 'human', userId } })
        if (!decided.ok) {
          return { consumed: false, outcome: null, reason: decided.reason === 'forbidden' ? 'not-found' : decided.reason }
        }
        // 员工归属写进审计：这条决定影响了谁、为哪个任务放行 —— 事后追责的唯一线索。
        auditLog({
          actorKind: 'human',
          employeeId: decided.item.employeeId,
          userId,
          teamId: decided.item.teamId,
          action: 'approval/respond',
          target: id,
          detailJson: JSON.stringify({
            allow,
            outcome: decided.outcome,
            toolName: decided.item.toolName,
            taskId: decided.item.taskId,
            sessionId: decided.item.sessionId,
            autoDecidable: decided.item.autoDecidable,
          }),
        })
        log().info(allow ? '授权已批准' : '授权已拒绝', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#approvalRespond', fields: { askId: id, allow, outcome: decided.outcome, employeeId: decided.item.employeeId, taskId: decided.item.taskId } })
        return { consumed: true, outcome: decided.outcome, employeeId: decided.item.employeeId, taskId: decided.item.taskId }
      }
      const res = respondApproval(id, allow, sessionId)
      if (res.ok) {
        auditLog({ actorKind: 'human', employeeId: null, userId, action: 'approval/respond', target: id, detailJson: JSON.stringify({ allow, outcome: allow ? 'allowed-once' : 'rejected', sessionId: sessionId ?? null }) })
        log().info(allow ? '授权已批准（旧通道）' : '授权已拒绝（旧通道）', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#approvalRespond.legacy', fields: { askId: id, allow, sessionId: sessionId ?? null } })
        return { consumed: true, outcome: allow ? 'allowed-once' : 'rejected' }
      }
      return { consumed: false, outcome: null, reason: res.reason }
    },
    // ---------- S22 审计查询（S24 审计报表复用；employeeId/userId 双记维度可过滤） ----------
    'employee/auditList': async (args): Promise<AuditRecord[]> => {
      const filter: { employeeId?: string; userId?: string; teamId?: string; action?: string; limit?: number; before?: number } = {}
      if (typeof args.employeeId === 'string' && args.employeeId.trim() !== '') filter.employeeId = args.employeeId.trim()
      if (typeof args.userId === 'string' && args.userId.trim() !== '') filter.userId = args.userId.trim()
      if (typeof args.teamId === 'string' && args.teamId.trim() !== '') filter.teamId = args.teamId.trim()
      if (typeof args.action === 'string' && args.action.trim() !== '') filter.action = args.action.trim()
      if (args.limit !== undefined && args.limit !== null) {
        if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200) {
          throw new Error('limit 必须为 1–200 的整数')
        }
        filter.limit = args.limit
      }
      if (args.before !== undefined && args.before !== null) {
        if (typeof args.before !== 'number') throw new Error('before 必须为时间戳')
        filter.before = args.before
      }
      return auditStore.list(filter)
    },
    // ---------- S25 IM 桥接绑定管理（外部会话键 ↔ 员工/团队；无桥接 DAO → 明确报错） ----------
    'employee/imBindings': async (): Promise<ImBindingWire[]> => {
      if (imBridgeStore === undefined) throw new Error('IM 桥接未装配（dasep-im 模块未启用）')
      return imBridgeStore.listBindings()
    },
    'employee/imBind': async (args): Promise<ImBindingWire> => {
      if (imBridgeStore === undefined) throw new Error('IM 桥接未装配（dasep-im 模块未启用）')
      const channel = requireString(args.channel, 'channel') as ImChannelId
      if (channel !== 'wechat' && channel !== 'qq') throw new Error('channel 必须为 wechat 或 qq')
      const externalKey = requireString(args.externalKey, 'externalKey')
      const targetKind = requireString(args.targetKind, 'targetKind') as ImBindingTargetKind
      if (targetKind !== 'employee' && targetKind !== 'team') throw new Error('targetKind 必须为 employee 或 team')
      const targetId = requireString(args.targetId, 'targetId')
      const chatType = args.chatType === 'group' ? 'group' : 'dm'
      // 目标存在性校验：员工/团队必须真实存在（防绑定悬空目标）。
      if (targetKind === 'employee') {
        const emp = await employeeStore.get(targetId)
        if (emp === undefined) throw new Error(`绑定目标员工不存在：${targetId}`)
      } else {
        const team = await teamStore.get(targetId)
        if (team === undefined) throw new Error(`绑定目标团队不存在：${targetId}`)
      }
      // A5（2026-10-31）：同 key 不再静默改指 —— 一个外部会话键只能属于一个绑定。
      // 此前 upsert 直接 ON CONFLICT 覆盖：任何调用者都能把「发给 A 的微信消息」悄悄改绑到 B，
      // 等于零成本劫持。改绑必须显式确认（takeover=true），且留痕。
      const existingBinding = await imBridgeStore.getBinding(channel, externalKey)
      const takeover = args.takeover === true
      if (
        existingBinding !== undefined &&
        (existingBinding.targetKind !== targetKind || existingBinding.targetId !== targetId) &&
        !takeover
      ) {
        const what = existingBinding.targetKind === 'employee' ? '员工' : '团队'
        const when = new Date(existingBinding.createdAt).toLocaleString()
        throw new Error(
          `该外部会话已绑定到${what} ${existingBinding.targetId}（绑于 ${when}）。改绑会把消息转给新的目标，请显式确认接管后再操作。`,
        )
      }
      const wire = await imBridgeStore.upsertBinding({
        channel,
        externalKey,
        chatType,
        targetKind,
        targetId,
        userId: callerUserId(args),
      })
      auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'im/bind', target: `${channel}:${externalKey}→${targetKind}:${targetId}`, detailJson: JSON.stringify({ takeover, replaced: existingBinding !== undefined && (existingBinding.targetKind !== targetKind || existingBinding.targetId !== targetId) }) })
      log().info('IM 绑定已保存', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#imBind', fields: { channel, targetKind, targetId, takeover } })
      return wire
    },
    'employee/imUnbind': async (args): Promise<{ removed: boolean }> => {
      if (imBridgeStore === undefined) throw new Error('IM 桥接未装配（dasep-im 模块未启用）')
      const id = requireString(args.id, 'id')
      // A5：解绑限本人 —— 绑定记录记了建立者（binder），别人的绑定不能由你静默解掉
      // （否则可让某员工/团队静默失联）。本机占位身份放行：单机桌面只有一个人。
      const caller = callerUserId(args)
      if (caller !== LOCAL_HUMAN_USER_ID) {
        const found = (await imBridgeStore.listBindings()).find((b) => b.id === id)
        if (found !== undefined && found.userId !== null && found.userId !== caller) {
          throw new Error(`该绑定由 ${found.userId} 建立，你不能解绑；如需强制解绑请联系建立者。`)
        }
      }
      const removed = await imBridgeStore.removeBinding(id)
      if (removed) {
        auditLog({ actorKind: 'human', employeeId: null, userId: callerUserId(args), action: 'im/unbind', target: id, detailJson: JSON.stringify({}) })
        log().info('IM 绑定已解绑', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#imUnbind', fields: { bindingId: id } })
      }
      return { removed }
    },
    /**
     * S25e 默认档目标解析（2026-10-30）：「不绑定」时外部消息该落到谁。
     *
     * 顺序（与用户口径「输入名字，匹配小丽，直接连接到小丽」一致）：
     *   ① 该 (channel, externalKey) 有绑定 → 绑定目标（员工/团队）；
     *   ② 无绑定 → 用群聊同一套 `parseMentions` 在**全库在职员工**里认名字/昵称（裸称呼即可）；
     *   ③ 都没有 → null（调用方回引导文案）。
     *
     * 说明：入站传输（微信 iLink / QQ 群事件）由 dasep-im 模块负责；本方法只做**纯解析**，
     * 无副作用，供 im 模块入站时调用，也供前端「试一句话」预演。
     */
    'employee/imResolveText': async (args): Promise<{
      kind: ImBindingTargetKind
      id: string
      name: string
      matchedBy: 'binding' | 'name'
    } | null> => {
      const channel = requireString(args.channel, 'channel') as ImChannelId
      if (channel !== 'wechat' && channel !== 'qq') throw new Error('channel 必须为 wechat 或 qq')
      const externalKey = typeof args.externalKey === 'string' ? args.externalKey.trim() : ''
      const text = typeof args.text === 'string' ? args.text : ''
      // ① 绑定优先（绑定表残留指向已删目标 → 视为未绑定，继续走名字匹配）
      if (imBridgeStore !== undefined && externalKey !== '') {
        const binding = await imBridgeStore.getBinding(channel, externalKey)
        if (binding !== undefined) {
          if (binding.targetKind === 'employee') {
            const emp = await employeeStore.get(binding.targetId)
            if (emp !== undefined) {
              return { kind: 'employee', id: emp.id, name: emp.name, matchedBy: 'binding' }
            }
          } else {
            const team = await teamStore.get(binding.targetId)
            if (team !== undefined) {
              return { kind: 'team', id: team.id, name: team.name, matchedBy: 'binding' }
            }
          }
        }
      }
      // ② 名字 / 昵称匹配（parseMentions：@名字、@昵称、裸称呼都算）
      if (text.trim() === '') return null
      const roster = (await employeeStore.list())
        .filter((e) => e.status === 'active')
        .map((e) => ({ id: e.id, name: e.name, nickname: e.nickname }))
      const hit = parseMentions(text, roster)[0]
      if (hit === undefined) return null
      const emp = await employeeStore.get(hit.employeeId)
      return emp === undefined ? null : { kind: 'employee', id: emp.id, name: emp.name, matchedBy: 'name' }
    },

    // ---------- G1（2026-11-01）常驻职责（Routine） ----------
    /**
     * 职责列表。不传 employeeId = 全库（前端「全部职责」视图 / 排查用）。
     *
     * 返回里带 `nextRunAt` 与 `lastError`，前端据此显示「下次几点」「上次为什么没跑成」——
     * 缺了这两个，用户只能看到一堆绿点却不知道到底会不会触发。
     */
    'employee/routineList': async (args): Promise<import('./domain/index.ts').EmployeeRoutine[]> => {
      const store = requireRoutineStore()
      const employeeId = typeof args.employeeId === 'string' && args.employeeId.trim() !== '' ? args.employeeId.trim() : undefined
      return store.list(employeeId === undefined ? {} : { employeeId })
    },

    /**
     * 新建 / 更新职责（同一入口：带 id 即更新）。
     *
     * 频率校验放在这里而不是 store：store 面对的是历史/外部写入（只做容错解析），
     * 人经 UI 写入的这条路径才是「应该拒绝脏值」的地方。
     */
    'employee/routineUpsert': async (args): Promise<import('./domain/index.ts').EmployeeRoutine> => {
      const store = requireRoutineStore()
      const id = typeof args.id === 'string' && args.id.trim() !== '' ? args.id.trim() : undefined
      const name = typeof args.name === 'string' ? args.name : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt : ''
      const triggerType = args.triggerType === 'event' ? 'event' : 'schedule'
      const teamId = typeof args.teamId === 'string' && args.teamId.trim() !== '' ? args.teamId.trim() : null
      const enabled = typeof args.enabled === 'boolean' ? args.enabled : undefined
      /**
       * 频率入参归一（2026-11-09）：
       * 早期调用方（含旧版 e2e 夹具）会传 `{ kind, hour, minute }` 这种旧契约，或省略字段。
       * 直接 cast 成 Frequency 再交给 `validateFrequency` / `missingFrequencyFields`，
       * 会在 `f.time.trim()` 上抛 `Cannot read properties of undefined (reading 'trim')`
       * —— 一个 JS 内部异常，用户既看不懂也没法修。这里统一补齐标准字段并兼容旧契约，
       * 使非法载荷落到明确的「执行频率不合法」业务错误，合法旧载荷则照常落库。
       */
      const rawFrequency = args.frequency !== null && typeof args.frequency === 'object'
        ? (args.frequency as Record<string, unknown>)
        : null
      let frequency: import('@dasep-ai/common').Frequency | null = null
      if (rawFrequency !== null) {
        const o = rawFrequency
        const legacyHour = typeof o.hour === 'number' ? o.hour : undefined
        const legacyMinute = typeof o.minute === 'number' ? o.minute : undefined
        const legacyTime = legacyHour === undefined
          ? undefined
          : `${String(legacyHour).padStart(2, '0')}:${String(legacyMinute ?? 0).padStart(2, '0')}`
        const cycleKinds = ['once', 'daily', 'weekly', 'biweekly', 'monthly', 'yearly'] as const
        frequency = {
          mode: o.mode === 'interval' ? ('interval' as const) : ('cycle' as const),
          kind: cycleKinds.find((k) => k === o.kind) ?? 'daily',
          time: typeof o.time === 'string' ? o.time : (legacyTime ?? '09:00'),
          weekdays: Array.isArray(o.weekdays)
            ? o.weekdays.map(Number).filter((w): w is 0 | 1 | 2 | 3 | 4 | 5 | 6 => Number.isInteger(w) && w >= 0 && w <= 6)
            : [],
          monthlyDay: typeof o.monthlyDay === 'string' ? o.monthlyDay : '1',
          month: typeof o.month === 'string' ? o.month : '1',
          day: typeof o.day === 'string' ? o.day : '1',
          onceAt: typeof o.onceAt === 'string' ? o.onceAt : '',
          intervalHours: typeof o.intervalHours === 'string' ? o.intervalHours : '1',
        }
      }
      const validity = args.validity !== null && typeof args.validity === 'object'
        ? (args.validity as import('@dasep-ai/common').Validity)
        : undefined
      const eventKind = triggerType === 'event' ? args.eventKind : null

      if (triggerType === 'schedule') {
        if (frequency === null) throw new Error('定时职责必须提供执行频率')
        const errs = validateFrequency(frequency)
        if (errs.length > 0) throw new Error(`执行频率不合法：${errs.join('；')}`)
      } else if (eventKind !== 'task.completed' && eventKind !== 'task.cancelled' && eventKind !== 'meeting.closed') {
        throw new Error('事件职责必须指定订阅的事件类型（任务完成 / 任务叫停 / 会议收会）')
      }

      if (id !== undefined) {
        const updated = await store.update(id, {
          name: name === '' ? undefined : name,
          prompt: prompt === '' ? undefined : prompt,
          teamId,
          triggerType,
          frequency: triggerType === 'schedule' ? frequency : null,
          validity,
          eventKind: triggerType === 'event' ? (eventKind as import('./domain/index.ts').RoutineEventKind) : null,
          enabled,
        })
        auditLog({ actorKind: 'human', employeeId: updated.employeeId, userId: callerUserId(args), action: 'routine/update', target: updated.name, detailJson: JSON.stringify({ routineId: updated.id, triggerType: updated.triggerType }) })
        log().info('常驻职责已更新', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#routineUpsert', fields: { routineId: updated.id, employeeId: updated.employeeId, triggerType: updated.triggerType } })
        return updated
      }
      const employeeId = requireString(args.employeeId, 'employeeId')
      const created = await store.create({
        employeeId,
        teamId,
        name,
        prompt,
        triggerType,
        frequency: triggerType === 'schedule' ? frequency : null,
        validity,
        eventKind: triggerType === 'event' ? (eventKind as import('./domain/index.ts').RoutineEventKind) : null,
        enabled,
      })
      auditLog({ actorKind: 'human', employeeId: created.employeeId, userId: callerUserId(args), action: 'routine/create', target: created.name, detailJson: JSON.stringify({ routineId: created.id, triggerType: created.triggerType, eventKind: created.eventKind }) })
      log().info('常驻职责已创建', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#routineUpsert', fields: { routineId: created.id, employeeId: created.employeeId, triggerType: created.triggerType, eventKind: created.eventKind } })
      return created
    },

    /** 删除职责（只删定义；已发出的唤醒消息留在员工会话里，不可撤回）。 */
    'employee/routineRemove': async (args): Promise<boolean> => {
      const store = requireRoutineStore()
      const id = requireString(args.id, 'id')
      const before = await store.get(id)
      const removed = await store.remove(id)
      if (removed) {
        auditLog({ actorKind: 'human', employeeId: before?.employeeId ?? null, userId: callerUserId(args), action: 'routine/remove', target: before?.name ?? id, detailJson: JSON.stringify({ routineId: id }) })
        log().info('常驻职责已删除', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#routineRemove', fields: { routineId: id, employeeId: before?.employeeId ?? null } })
      }
      return removed
    },

    /** 启用 / 暂停单条职责（不删定义；重新启用会重算排期，不补跑停用期间错过的班次）。 */
    'employee/routineToggle': async (args): Promise<import('./domain/index.ts').EmployeeRoutine> => {
      const store = requireRoutineStore()
      const id = requireString(args.id, 'id')
      if (typeof args.enabled !== 'boolean') throw new Error('enabled 必须为布尔值')
      const updated = await store.update(id, { enabled: args.enabled })
      auditLog({ actorKind: 'human', employeeId: updated.employeeId, userId: callerUserId(args), action: args.enabled ? 'routine/enable' : 'routine/pause', target: updated.name, detailJson: JSON.stringify({ routineId: id }) })
      log().info(args.enabled ? '常驻职责已启用' : '常驻职责已暂停', { where: 'dasep-modules/dasep-employee/backend/src/employee-rpc.ts#routineToggle', fields: { routineId: id, employeeId: updated.employeeId, enabled: args.enabled } })
      return updated
    },

    // ---------- T10（2026-11-01）事件工单层：摄取 / 问询 / 面板 ----------
    /**
     * 手动推一条来源事件（工单层的唯一外部入口，默认不接「@员工」流量）。
     *
     * 顺序有讲究：**先刷策略再摄取**。策略快照是同步判定用的，启动时是「暂停」的保守策略；
     * 不刷新就摄取，事件会被判成 `paused` 直接忽略，而且表面上看不出任何异常
     * （面板里只会「什么都没发生」）。
     *
     * `threadId` 由调用方给（群聊 = teamId；webhook = 设备/产线 id；IM = 外部会话键），
     * 与来源适配器的约定一致 —— 这里不猜，也不从文本里解析。
     */
    'employee/ticketIngest': async (args): Promise<import('./ticket-source-ports.ts').IngestResult> => {
      const service = requireTicketService()
      await service.refreshPolicy()
      const source = requireString(args.source, 'source')
      const threadId = requireString(args.threadId, 'threadId')
      const at = typeof args.at === 'string' && args.at.trim() !== '' ? args.at.trim() : new Date().toISOString()
      const text = typeof args.text === 'string' ? args.text : ''
      const actorId = requireString(args.actorId, 'actorId')
      const teamId = typeof args.teamId === 'string' && args.teamId.trim() !== '' ? args.teamId.trim() : undefined
      const employeeId = typeof args.employeeId === 'string' && args.employeeId.trim() !== '' ? args.employeeId.trim() : undefined
      const result = service.ingest({
        source,
        eventId: requireString(args.eventId, 'eventId'),
        at,
        text,
        actorId,
        human: args.human === true,
        thread: { source, id: threadId },
        ...(teamId === undefined
          ? {}
          : { channel: { source, thread: threadId, address: { teamId } } }),
        ...(args.addressed === 'mention' || args.addressed === 'direct' ? { addressed: args.addressed } : {}),
        // 点名目标：判定层读到 `meta.employeeId` 就跳过打分直接派（与群聊适配器同口径）。
        ...(employeeId === undefined ? {} : { meta: { employeeId } }),
      })
      return result
    },

    /** 待答问询（「待确认」面板与聊天里的 `<ticket-ask>` 按钮共用）。 */
    'employee/ticketAskPending': async (args): Promise<import('./domain/ticket-ask.ts').AskRecord[]> => {
      const service = requireTicketService()
      const threadKey = typeof args.threadKey === 'string' && args.threadKey.trim() !== '' ? args.threadKey.trim() : undefined
      return service.askPending(threadKey)
    },

    /**
     * 答复问询。`askId` 幂等：重复答复只生效一次（第二次由仓储 CAS 拒掉，
     * 不会因为「人多点了一次」派两次工）。
     */
    'employee/ticketAskAnswer': async (args): Promise<import('./ticket-ask-ports.ts').TicketAnswerResult> => {
      const service = requireTicketService()
      await service.refreshPolicy()
      const askId = requireString(args.askId, 'askId')
      const raw = requireString(args.raw, 'raw')
      const by = typeof args.by === 'string' && args.by.trim() !== '' ? args.by.trim() : callerUserId(args)
      return service.askAnswer({ askId, raw, by })
    },

    /**
     * 工单面板：在办工单 + 「谁在等、等了多久」+ 当前策略版本。
     *
     * 只读、不触发任何动作（看门狗才是唯一会自动动手的东西，它挂在 60s tick 上）。
     * 带上 `policyVersion` 是为了排查「改了设置为什么没生效」——对比版本号一眼能看出
     * 策略快照是不是旧的。
     */
    'employee/ticketSurvey': async (): Promise<{
      policyVersion: string
      survey: import('./ticket-watchdog-ports.ts').WatchdogSurveyRow[]
      tickets: import('./ticket-service.ts').TicketRow[]
    }> => {
      const service = requireTicketService()
      await service.refreshPolicy()
      return { policyVersion: service.policyVersion(), survey: service.survey(), tickets: service.tickets() }
    },

    // ---------- P1-4 记忆治理（只读列表 + 人工编辑/删除/清空/锁定；无配置键） ----------
    /**
     * 读某员工（+ 可选团队）的记忆条目列表。
     * 总是返回 self 域；给了 teamId 才额外返回 team 与 team-member 两域。
     * 每条带来源标注（蒸馏 / 投影 / 手动）与所在文件绝对路径。纯只读，不写盘。
     */
    'employee/memoryList': async (args): Promise<{
      self: import('./employee-state-store.ts').MemoryDomainView
      team: import('./employee-state-store.ts').MemoryDomainView | null
      teamMember: import('./employee-state-store.ts').MemoryDomainView | null
    }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      await assertMemorySubject(employeeId, teamId)
      const self = readDomainMemory('self', employeeId, '')
      if (teamId === '') return { self, team: null, teamMember: null }
      return {
        self,
        team: readDomainMemory('team', '', teamId),
        teamMember: readDomainMemory('team-member', employeeId, teamId),
      }
    },
    /** 锁定状态查询（管理面展示「已锁定 / 未锁定」）。 */
    'employee/memoryLockStatus': async (args): Promise<import('./employee-state-store.ts').ManualLockState> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const domain = requireDomain(args.domain)
      await assertMemorySubject(employeeId, teamId)
      return readDomainLock(domain, employeeId, teamId)
    },
    /**
     * 人工新增一条记忆（写进人手段 `## 决策与约定`，不动蒸馏段、**不落锁**——
     * 人手段本来就不被系统重写覆盖，锁住蒸馏反而会停掉自动记忆）。
     */
    'employee/memoryAddEntry': async (args): Promise<{ ok: boolean }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const domain = requireDomain(args.domain)
      const text = requireString(args.text, 'text')
      await assertMemorySubject(employeeId, teamId)
      const ok = appendDomainEntry(domain, employeeId, teamId, text)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'employee/memory-add', target: domain, detailJson: JSON.stringify({ teamId: teamId || null, chars: text.length }) })
      return { ok }
    },
    /** 人工编辑单条记忆文本（改完落锁：此后蒸馏不再整段覆盖本段，直到解锁）。 */
    'employee/memoryEditEntry': async (args): Promise<{ ok: boolean }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const domain = requireDomain(args.domain)
      const index = requireInt(args.index, 'index')
      const text = requireString(args.text, 'text')
      await assertMemorySubject(employeeId, teamId)
      const ok = editDomainEntry(domain, employeeId, teamId, index, text)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'employee/memory-edit', target: `${domain}#${index}`, detailJson: JSON.stringify({ teamId: teamId || null }) })
      return { ok }
    },
    /** 人工删除单条记忆（删完落锁：被删条目不被蒸馏复活）。 */
    'employee/memoryDeleteEntry': async (args): Promise<{ ok: boolean }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const domain = requireDomain(args.domain)
      const index = requireInt(args.index, 'index')
      await assertMemorySubject(employeeId, teamId)
      const ok = deleteDomainEntry(domain, employeeId, teamId, index)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'employee/memory-delete', target: `${domain}#${index}`, detailJson: JSON.stringify({ teamId: teamId || null }) })
      return { ok }
    },
    /** 清空某域 `## 自动蒸馏` 整段（清完落锁）。 */
    'employee/memoryClearDistill': async (args): Promise<{ ok: boolean }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const domain = requireDomain(args.domain)
      await assertMemorySubject(employeeId, teamId)
      const ok = clearDomainDistill(domain, employeeId, teamId)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'employee/memory-clear-distill', target: domain, detailJson: JSON.stringify({ teamId: teamId || null }) })
      return { ok }
    },
    /** 解锁：删除 sidecar 锁文件，此后蒸馏恢复可整段替换本段。 */
    'employee/memoryUnlock': async (args): Promise<{ ok: true }> => {
      const employeeId = requireString(args.employeeId, 'employeeId')
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      const domain = requireDomain(args.domain)
      await assertMemorySubject(employeeId, teamId)
      unlockDomain(domain, employeeId, teamId)
      auditLog({ actorKind: 'human', employeeId, userId: callerUserId(args), action: 'employee/memory-unlock', target: domain, detailJson: JSON.stringify({ teamId: teamId || null }) })
      return { ok: true }
    },
  }
}
