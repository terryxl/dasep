/**
 * 数字员工 RPC 客户端（前端服务层）—— 与 backend/src/employee-rpc.ts 的 channel/方法/类型同契约。
 *
 * ⚠️ 契约归属：channel / 方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），**不放进 dasep-common**。走 dasepRPC：`createDshRpc().call('<channel>/<namespace>/<method>', { args })`
 * 命中 DSH 进程侧 `registerModuleChannel` 挂的 `/api/dasep-employee/*` 路由。
 * 领域类型（EmployeeDetail / TeamDetail）来自 @dasep-ai/common/digital-employee（共享契约层）。
 */
import { useMemo } from 'react'
import { type EmployeeDetail, type EmployeeSession, type TeamDetail, type RosterProjection } from '@domain/index'
import { createDshRpc, type ImBindingWire, type DshPromptContentPart } from '@dasep-ai/common'
import type { MockUiDefinition } from '@dasep-ai/component'

/** 默认档目标解析结果（backend employee/imResolveText；matchedBy 区分命中来源）。 */
export interface ImResolveResult {
  kind: 'employee' | 'team'
  id: string
  name: string
  matchedBy: 'binding' | 'name'
}

/* ── G1（2026-11-01）常驻职责（Routine）wire 形状 ───────────────────────── */

/**
 * 执行频率（与 `@dasep-ai/common` 的 `Frequency` 逐字段对齐）。
 *
 * 这里不复用 common 的类型而抄一份：本模块前端只消费 `@domain` 与少量 common 导出，
 * 频率编辑器也没引进来（职责的频率表单是简化版：每天/每周/间隔）。等职责表单升级成
 * 完整频率编辑器时再换成 common 的 Frequency，届时删掉这段。
 */
export interface RoutineFrequencyWire {
  mode: 'cycle' | 'interval'
  kind: 'once' | 'daily' | 'weekly' | 'biweekly' | 'monthly' | 'yearly'
  time: string
  weekdays: number[]
  monthlyDay: string
  month: string
  day: string
  onceAt: string
  intervalHours: string
}

/** 可订阅的事件类型（与 backend RoutineEventKind 对齐）。 */
export type RoutineEventKindWire = 'task.completed' | 'task.cancelled' | 'meeting.closed'

/** 职责（backend EmployeeRoutine 的 JSON 投影）。 */
export interface RoutineWire {
  id: string
  employeeId: string
  teamId: string | null
  name: string
  prompt: string
  triggerType: 'schedule' | 'event'
  frequency: RoutineFrequencyWire | null
  validity: { longTerm: boolean; start: string; end: string }
  eventKind: RoutineEventKindWire | null
  enabled: boolean
  nextRunAt: number | null
  lastRunAt: number | null
  runCount: number
  lastError: string | null
  createdAt: number
  updatedAt: number
}

/** 新建 / 更新职责的入参（带 id = 更新）。 */
export interface RoutineUpsertWire {
  id?: string
  employeeId: string
  teamId?: string | null
  name: string
  prompt: string
  triggerType: 'schedule' | 'event'
  frequency?: RoutineFrequencyWire | null
  validity?: { longTerm: boolean; start: string; end: string }
  eventKind?: RoutineEventKindWire | null
  enabled?: boolean
}

/**
 * 资源目录生效路径（backend `employee/effectivePaths` 的返回）。
 *
 * `root` 是**后端算出来的**生效资源根（配置为空 / 判为非法 → 回落 `defaultRoot`），
 * `isCustom` 用来决定设置页是否显示「恢复默认」。
 */
export interface EmployeeEffectivePathsWire {
  /** 默认资源根（`~/.dasep` 的真实绝对路径，含用户名）。 */
  defaultRoot: string
  /** 生效资源根。 */
  root: string
  /** 生效根 ≠ 默认根（= 用户设过且被判合法）。 */
  isCustom: boolean
  /** 员工长期记忆根（`<root>/employee`）。 */
  stateRoot: string
  /** 默认工作空间根（`<root>/workspaces`）。 */
  workspacesRoot: string
}

/** 数字员工 RPC channel（与 backend EMPLOYEE_CHANNEL 对齐）。 */
export const EMPLOYEE_CHANNEL = 'dasep-employee' as const
/** 方法命名空间（与 backend EMPLOYEE_NS 对齐）。 */
export const EMPLOYEE_NS = 'employee' as const

/** 方法常量（与 backend EMPLOYEE_METHODS 对齐）。 */
export const EMPLOYEE_METHODS = {
  employeeList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/list`,
  employeeGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/get`,
  teamList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamList`,
  teamGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamGet`,
  skillListInstalled: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/skillListInstalled`,
  // S6 员工会话（chat/open 幂等可继续；send 随 S7 注入装配挂载）
  chatOpen: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatOpen`,
  chatGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatGet`,
  chatClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatClose`,
  // S37 任务会话：每个任务一条独立会话（子键 = taskId），与单聊主线隔离
  taskChatOpen: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskChatOpen`,
  taskChatGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskChatGet`,
  taskChatClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskChatClose`,
  // P1 会话选择器：某员工全部会话（含已归档），按最近活跃倒序
  sessionList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/sessionList`,
  chatSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatSend`,
  // S9 roster 投影 + 群聊 CRUD + 员工启停
  roster: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/roster`,
  employeeSetStatus: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/setStatus`,
  // 聊天窗口聚合（左侧「任务」tab：单聊 + 群聊按最近活跃排序）
  conversations: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/conversations`,
  // S23 群聊构建器：员工创建/编辑（upsert 服务端二次校验）/删除
  employeeUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/upsert`,
  employeeRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/remove`,
  teamUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamUpsert`,
  teamRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamRemove`,
  teamAddMember: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamAddMember`,
  teamRemoveMember: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamRemoveMember`,
  /** 资源目录（2026-11-01）：生效的资源根 / 状态根 / 工作空间根（只读回显，不写配置）。 */
  effectivePaths: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/effectivePaths`,
  // G1（2026-11-01）常驻职责（Routine）：定时 / 事件触发
  routineList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineList`,
  routineUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineUpsert`,
  routineRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineRemove`,
  routineToggle: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/routineToggle`,
  // S12 员工间消息（mailbox 转发路由）
  mailboxSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxSend`,
  mailboxRecover: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxRecover`,
  // F2（2026-10-31）死信管理面
  mailboxDeadLetters: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxDeadLetters`,
  mailboxRevive: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxRevive`,
  mailboxPurgeDead: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxPurgeDead`,
  // S14 共享任务板（DAG + CAS + owner）
  taskCreate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskCreate`,
  taskList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskList`,
  taskUpdate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskUpdate`,
  taskClaim: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskClaim`,
  taskRelease: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRelease`,
  taskComplete: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskComplete`,
  /** 真人叫停任务（2026-10-29）：置终态 + 通知负责人 + 打断他正在跑的那一轮。 */
  taskCancel: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskCancel`,
  taskRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRemove`,
  // 交付验收（2026-11-01）：待验收列表 + 通过/打回
  taskPendingReview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingReview`,
  taskReview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskReview`,
  // S15 TaskRouter：目标解析 → 子任务 DAG 创建 + 派发
  taskPlan: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPlan`,
  taskDispatch: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskDispatch`,
  // 任务板改版（2026-10-30）：查看页任务轴 + 产物页
  taskTimeline: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskTimeline`,
  taskArtifacts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskArtifacts`,
  /** 任务 token 用量（审计报告「token消耗」列）：taskId → 各会话累计 */
  taskTokenUsage: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskTokenUsage`,
  // S16 任务执行检查点（进度/失败，CAS 保护）
  taskProgress: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskProgress`,
  // S18 群聊聊天室（协作消息落 SQLite）
  teamChatList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatList`,
  teamChatSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatSend`,
  // 执行中追加（2026-10-30）：查运行中员工 / 追加消息排队进运行会话（session/prompt queue）
  teamChatRunning: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatRunning`,
  teamChatFollowup: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatFollowup`,
  // S18b 员工模型选择（空串 = 未设置 → 装配用「模型与智能」默认）
  employeeSetModel: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/setModel`,
  // S19 会议室：多轮 transcript → 共识判定 → 纪要 + 行动项
  meetingCreate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingCreate`,
  meetingGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingGet`,
  meetingListByTeam: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingListByTeam`,
  meetingRespond: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingRespond`,
  meetingRound: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingRound`,
  meetingClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingClose`,
  // S21 真人参与：会议投票 + 叫停/恢复 + 审批拦截（dasep-approval 挂起授权）
  meetingVote: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/meetingVote`,
  employeeInterrupt: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/interrupt`,
  employeeResume: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/resume`,
  employeeInterruptState: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/interruptState`,
  /** 重开会话（2026-10-29）：关旧建新，新会话按当前群聊工作空间建 cwd。 */
  sessionRestart: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/sessionRestart`,
  approvalPending: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/approvalPending`,
  approvalRespond: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/approvalRespond`,
  // S22 审计双记（employeeId + userId 留痕；S24 审计报表复用）
  auditList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/auditList`,
  // S25 IM 桥接绑定（外部会话键 ↔ 员工/群聊；绑定管理在员工/群聊详情）
  imBindings: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imBindings`,
  imBind: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imBind`,
  imUnbind: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imUnbind`,
  /** 默认档（不绑定）时的目标解析：绑定优先 → 名字/昵称匹配员工 → null。 */
  imResolveText: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imResolveText`,
} as const

/** 已安装 skill 清单 wire（对齐 backend InstalledSkillWire）。 */
export interface InstalledSkillWire {
  name: string
  description: string
  whenToUse: string | null
  /** 是否允许模型自主派发；false = 仅人工在「/」引用（聊天弹出层同款「仅人工」标记）。 */
  modelInvocable: boolean
  /** 来源：bundled / official / team / community / user（内置技能标「内置」）。 */
  source: string | null
}

/** 聊天窗口聚合项（对齐 backend EmployeeConversation；左侧「任务」tab 数据源）。 */
export interface EmployeeConversation {
  kind: 'chat' | 'team'
  /** chat = 员工 id；team = 群聊 id */
  id: string
  title: string
  lastActiveAt: number
  lastMessage: string | null
  /** chat = 员工启停状态；team = 'group' */
  status: 'active' | 'disabled' | 'group'
}

/** RPC 返回（单条读）。 */
export interface EmployeeGetArgs { id: string }
export interface TeamGetArgs { id: string }

/** chat/open 返回值（对齐 backend EmployeeChatOpenResult）。 */
export interface EmployeeChatOpenResult {
  employeeId: string
  sessionId: string
  chatKind: 'chat' | 'test' | 'team' | 'task'
  status: 'active' | 'closed'
  createdAt: number
  lastActiveAt: number
  /** true = 复用了既有会话（可继续）；false = 本次新建 */
  existing: boolean
  /** 该会话建立时的 cwd（= 沙箱可写根）；null = 未知（历史行 / 未配群聊工作空间） */
  cwd: string | null
  /** 群聊当前工作空间；null = 未配置 */
  expectedCwd: string | null
  /** true = 会话仍在旧目录（群聊空间改过了）→ 提示「重开会话」 */
  workspaceDrifted: boolean
  /** 本次打开是否触发了自动重构（2026-10-31）；非 null = 刚重开的新会话 → 聊天里显示归档提示 */
  rebuilt: {
    previousSessionId: string
    trigger: 'turns' | 'tasks'
    threshold: number
    reachedTurns: number
    reachedTasks: number
    at: number
  } | null
}

/** 重开会话返回值（对齐 backend EmployeeSessionRestartResult）。 */
export interface EmployeeSessionRestartResult {
  employeeId: string
  chatKind: 'chat' | 'test' | 'team' | 'task'
  sessionKey: string
  previousSessionId: string | null
  session: EmployeeChatOpenResult
  cancelledTurn: boolean
  bootstrapped: boolean
}

/** chat/send 返回值（对齐 backend sendChat 契约）。 */
export interface EmployeeChatSendResult {
  accepted: true
  employeeId: string
  sessionId: string
}

/**
 * 随消息一起提交的附件片 —— 与壳 Chat 页 `useChatAttachments#serialize` 的输出同型
 * （DSH 上传端点签发的回执 id，见 dasep-component/src/chat-view/services/fileUpload.ts）。
 *
 * ⚠️ 前端只需原样透传：后端边界会清洗，只保留 `type:'file'` 的片（见 backend
 * employee-session-service.ts#normalizeAttachments），其余静默丢弃。
 */
export type EmployeeAttachmentPart = DshPromptContentPart

/** 员工间消息投递结果（对齐 backend mailboxSend 契约，S12）。 */
export interface EmployeeMailboxSendResult {
  accepted: true
  messageId: string
  delivered: boolean
  queued: boolean
}

/**
 * F2（2026-10-31）死信 wire（对齐 backend `MailboxMessage`，只取展示需要的字段）。
 * `deadLetter = 1` 才算死信；`deliveryAttempts` 是耗尽前的重试次数（写入进死信那一刻的旧值）。
 */
export interface MailboxDeadLetterWire {
  id: string
  /** 收件方：员工 UUID 或 `team:<uuid>`。 */
  mailbox: string
  /** 发件员工 UUID（不会是 human —— mailbox 的 sender 有 UUID 约束）。 */
  sender: string
  kind: string
  /** 原始 payload（JSON 字符串；含正文/任务信息，供人工判断能不能重投）。 */
  payload: string
  createdAt: number
  deliveryAttempts: number
  deadLetteredAt: number | null
}

/** 群聊任务 wire（对齐 backend TeamTask / @dasep-ai/common，S14）。 */
export interface TeamTaskWire {
  id: string
  teamId: string
  title: string
  description: string | null
  status: 'pending' | 'in_progress' | 'completed'
  ownerId: string | null
  blockedBy: string[]
  writeScopes: string[]
  revision: number
  /** S16：执行检查点（断点续跑/进度；null=无） */
  checkpoint: { note: string; stage?: string; at: number } | null
  /** S16：失败重试计数 */
  retryCount: number
  /** S16：最近失败归因 */
  lastError: string | null
  /**
   * 叫停时刻（2026-10-29；null = 未叫停）。
   * 叫停的任务 `status` 仍是 `'completed'`（DB CHECK 只允许三态），靠本字段区分
   * 「做完」与「被叫停」—— 渲染时优先看它。
   */
  cancelledAt: number | null
  /** 认领开工时刻（null = 尚未认领；列表「开始时间」= claimedAt ?? createdAt）。 */
  claimedAt: number | null
  /**
   * 交付验收态（2026-11-01；null = 不走验收/未交付）。
   * `submitted` 时 `status` 仍是 `in_progress` —— 判断「待验收」要看这个字段，不是 status。
   */
  reviewState: 'submitted' | 'accepted' | 'rejected' | null
  /** 交付时刻（打回后清空）。 */
  submittedAt: number | null
  /** 验收时刻 / 验收人（`system:timeout` = 超时自动通过）。 */
  reviewedAt: number | null
  reviewedBy: string | null
  /** 验收意见；打回时是原因。 */
  reviewNote: string | null
  createdAt: number
  updatedAt: number
}

/** taskPlan 结果（对齐 backend taskPlan 契约，S15）。 */
export interface TaskPlanResult {
  goal: string
  created: TeamTaskWire[]
  planCount: number
}

/** 任务产物 wire 单条（对齐 backend TaskArtifactItem；相对扫描根路径统一 `/` 分隔）。 */
export interface TaskArtifactItemWire {
  path: string
  size: number
  mtime: number
}

/** 产物分组（对齐 backend TaskArtifactGroup）：session = 任务会话目录（整目录即产物）；team-fallback = 群聊空间 + mtime 过滤。 */
export interface TaskArtifactGroupWire {
  root: string
  source: 'session' | 'team-fallback'
  items: TaskArtifactItemWire[]
  note: string | null
}

/** taskArtifacts 结果（groups 空 + note 非空 = 没有可扫目录，note 给引导文案）。 */
export interface TaskArtifactsResultWire {
  groups: TaskArtifactGroupWire[]
  note: string | null
}

/** 任务执行轴事件（对齐 backend AuditRecord；时间用 created_at）。 */
export type TaskTimelineEventWire = AuditRecordWire

/** taskTimeline 结果（任务快照 + 相关审计事件，时间升序）。 */
export interface TaskTimelineResultWire {
  task: TeamTaskWire
  events: TaskTimelineEventWire[]
}

/**
 * 单个任务的 token 用量（审计报告「token消耗」）。来源 = host 的 token 用量账本
 * （`assistant/message.data.usage` 精确上报值，按日 + 会话累计后归到任务）。
 *
 * `available=false` 表示账本里**查不到**该任务的会话 = 未知，不是「用了 0」。
 */
export interface TaskUsageWire {
  input: number
  output: number
  total: number
  /** 该任务名下的 DSH 会话 id（最近活跃在前；查看页据此拉模型调用过程）。 */
  sessions: string[]
  available: boolean
}

/** 群聊聊天室消息 wire（对齐 backend ChatMessage / @dasep-ai/common，S18）。 */
export interface TeamChatMessageWire {
  id: string
  teamId: string
  senderKind: 'employee' | 'human'
  senderId: string
  senderName: string
  content: string
  createdAt: number
  /**
   * 本批任务 id（2026-10-31）：只有 `task_assign` 的派发播报消息有值，
   * 群聊窗口据此渲染「本次任务拆分」卡片（其余消息为空数组）。
   */
  taskIds?: string[]
  /** MCP-UI 预埋：后端补齐群聊消息的工具调用数据后写入此字段，前端 TeamChat 即直接亮起（与 TeamChatMessage 同构透传）。 */
  mockUi?: MockUiDefinition | null
}

/**
 * 运行中轮次 wire（对齐 backend EmployeeRunningTurn，2026-10-30）。
 * 「执行中追加」的数据源：TeamChat 据此拦截输入框、确定追加目标（Lead / 被 @ 的运行中成员）。
 */
export interface TeamChatRunningWire {
  teamId: string
  employeeId: string
  sessionId: string
  /** 最近一次投喂时刻（毫秒；TTL 10 分钟内视为运行中）。 */
  startedAt: number
  /** true = 该员工是本群聊 Lead（无 @ 的追加默认投它）。 */
  isLead: boolean
}

/** teamChatFollowup 结果 wire（对齐 backend，2026-10-30）。queued=false = 未找到运行会话（前端回落常规发送）。 */
export interface TeamChatFollowupResultWire {
  accepted: true
  queued: boolean
  sessionId: string | null
  messageId: string
}

/** DSH session/modelCatalog 线格式（员工模型下拉用，S18b；镜像 session-controller types）。 */
export interface ModelCatalogWire {
  default: { provider: string; model: string; reasoningEffort?: string }
  routableProviders: readonly string[]
  groups: readonly {
    id: string
    name: string
    models: readonly { id: string; name: string; description?: string }[]
  }[]
  failures: readonly { id: string; name: string; message: string }[]
}

/** S19 会议室 wire（对齐 @dasep-ai/common Meeting / MeetingTranscript / MeetingPolicy / MeetingSummary）。 */
export interface MeetingWire {
  id: string
  teamId: string
  title: string
  agenda: string
  status: 'open' | 'closed'
  round: number
  meetingPolicy: { maxRounds: number; minAgree: number; allowVote: boolean }
  summary: { agenda: string; conclusion: string | null; actionItems: { owner: string | null; task: string }[] } | null
  createdAt: number
  closedAt: number | null
}

export interface MeetingTranscriptWire {
  id: string
  meetingId: string
  seq: number
  round: number
  speakerKind: 'employee' | 'human'
  speakerId: string
  speakerName: string
  content: string
  createdAt: number
}

export interface MeetingDetailWire {
  meeting: MeetingWire
  transcript: MeetingTranscriptWire[]
}

export interface MeetingRoundResultWire {
  meeting: MeetingWire
  notified: number
}

/** 审批挂起授权 view（对齐 backend ApprovalAskView，S21②）。 */
export interface ApprovalAskViewWire {
  id: string
  sessionId: string
  toolName: string
  reason: string
  askedAt: number
  /** 失效时刻（聊天窗 120s；员工无 UI 会话 30min）—— 倒计时用它，别写死 120s。 */
  expiresAt: number
}

/**
 * 员工授权请求（对齐 backend EmployeeApprovalItem，2026-10-29）。
 *
 * 任务板「等待授权」区块消费：员工会话没有聊天窗，**这里是真人唯一能看到并处理
 * 员工卡在权限上的入口**（否则 30 分钟后按拒绝自动结束，员工任务无故失败）。
 */
export interface EmployeeApprovalWire {
  id: string
  sessionId: string
  employeeId: string | null
  employeeName: string | null
  teamId: string | null
  teamName: string | null
  chatKind: 'chat' | 'test' | 'team' | 'task' | null
  taskId: string | null
  taskTitle: string | null
  toolName: string
  reason: string
  askedAt: number
  expiresAt: number
  escalation: boolean
  /** Lead 可代批（低危写文件类）；真人不受此限。 */
  autoDecidable: boolean
  blockedReason: string | null
}

/** S22 审计记录 wire（对齐 backend AuditRecord：employeeId + 发起人 userId 双记）。 */
export interface AuditRecordWire {
  id: string
  actorKind: 'employee' | 'human'
  employeeId: string | null
  userId: string
  teamId: string | null
  action: string
  target: string | null
  detailJson: string | null
  created_at: number
}

/**
 * 数字员工 RPC hook：每次挂载创建一个通用调用器（singleton），暴露模块方法组。
 * 调用失败抛 DshRpcError（code/message/details），由 UI 层 catch 呈现。
 */
export function useEmployeeRpc() {
  const rpc = useMemo(() => createDshRpc(), [])
  return useMemo(
    () => ({
      employeeList: () => rpc.call<EmployeeDetail[]>(EMPLOYEE_METHODS.employeeList, { args: {} }),
      employeeGet: (id: string) => rpc.call<EmployeeDetail>(EMPLOYEE_METHODS.employeeGet, { args: { id } }),
      teamList: () => rpc.call<TeamDetail[]>(EMPLOYEE_METHODS.teamList, { args: {} }),
      teamGet: (id: string) => rpc.call<TeamDetail>(EMPLOYEE_METHODS.teamGet, { args: { id } }),
      skillListInstalled: () => rpc.call<InstalledSkillWire[]>(EMPLOYEE_METHODS.skillListInstalled, { args: {} }),
      // S6 员工会话
      chatOpen: (employeeId: string) => rpc.call<EmployeeChatOpenResult>(EMPLOYEE_METHODS.chatOpen, { args: { employeeId } }),
      chatGet: (employeeId: string) => rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.chatGet, { args: { employeeId } }),
      chatClose: (employeeId: string) => rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.chatClose, { args: { employeeId } }),
      // S37 任务会话（每任务独立会话，与单聊主线隔离）
      taskChatOpen: (employeeId: string, taskId: string) =>
        rpc.call<EmployeeChatOpenResult>(EMPLOYEE_METHODS.taskChatOpen, { args: { employeeId, taskId } }),
      taskChatGet: (employeeId: string, taskId: string) =>
        rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.taskChatGet, { args: { employeeId, taskId } }),
      taskChatClose: (employeeId: string, taskId: string) =>
        rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.taskChatClose, { args: { employeeId, taskId } }),
      /** P1 会话选择器数据源：某员工全部会话（含已归档 closed），按最近活跃倒序。 */
      sessionList: (employeeId: string) => rpc.call<EmployeeSession[]>(EMPLOYEE_METHODS.sessionList, { args: { employeeId } }),
      /**
       * 投喂一条消息（可带附件）。附件片由 `useChatAttachments#serialize` 在发送时上传得到，
       * 这里只做透传 —— 后端把正文片与附件片拼进 `session/prompt` 的 content 数组。
       */
      chatSend: (employeeId: string, message: string, attachments?: readonly EmployeeAttachmentPart[]) =>
        rpc.call<EmployeeChatSendResult>(EMPLOYEE_METHODS.chatSend, {
          args: { employeeId, message, attachments: attachments ?? [] },
        }),
      // S9 roster + 群聊 CRUD + 员工启停
      roster: () => rpc.call<RosterProjection>(EMPLOYEE_METHODS.roster, { args: {} }),
      // 聊天窗口聚合（左侧「任务」tab）
      conversations: () => rpc.call<EmployeeConversation[]>(EMPLOYEE_METHODS.conversations, { args: {} }),
      employeeSetStatus: (id: string, status: 'active' | 'disabled') =>
        rpc.call<EmployeeDetail>(EMPLOYEE_METHODS.employeeSetStatus, { args: { id, status } }),
      // S23 群聊构建器：upsert（新建不传 id / 编辑传 id 合并更新；服务端二次校验）/ remove
      employeeUpsert: (input: {
        id?: string
        name: string
        /** 昵称（2026-10-30）：与 name 同行展示；聊天里可直接喊，不参与唯一性。 */
        nickname?: string | null
        role?: string | null
        persona?: string | null
        model?: string
        credentialScope?: string | null
        sandboxMode?: string
        memoryScope?: string | null
        contextMode?: string
        /** 长期记忆开关（默认开；关闭后不再注入 SELF.md / TEAM.md）。 */
        longTermMemory?: boolean
        status?: 'active' | 'disabled'
        skills?: string[]
        capabilityAllowlist?: string[]
        /** 头像 id（前端头像目录键；null=清除回默认头像） */
        avatar?: string | null
      }) => rpc.call<EmployeeDetail>(EMPLOYEE_METHODS.employeeUpsert, { args: input }),
      employeeRemove: (id: string) => rpc.call<{ removed: boolean }>(EMPLOYEE_METHODS.employeeRemove, { args: { id } }),
      teamUpsert: (input: {
        id?: string
        name: string
        leadEmployeeId?: string | null
        quota?: Record<string, number>
        workspacePath?: string | null
        /** 头像 id（前端头像目录键；null=清除回默认群头像） */
        avatar?: string | null
        /**
         * 群聊成员（employee 型）全量清单：显式传入且非空时服务端**全量替换**成员行
         * （2026-10-30 创建群聊页新增「群聊成员」多选；不传/空数组 = 不动已有成员）。
         */
        members?: ReadonlyArray<{ memberType: 'employee' | 'human'; employeeId?: string; userId?: string; teamRole?: string | null }>
      }) =>
        rpc.call<TeamDetail>(EMPLOYEE_METHODS.teamUpsert, { args: input }),
      teamRemove: (id: string) => rpc.call<{ removed: boolean }>(EMPLOYEE_METHODS.teamRemove, { args: { id } }),
      teamAddMember: (teamId: string, member: { memberType: 'employee' | 'human'; employeeId?: string; userId?: string; teamRole?: string }) =>
        rpc.call<TeamDetail>(EMPLOYEE_METHODS.teamAddMember, { args: { teamId, member } }),
      teamRemoveMember: (teamId: string, memberType: 'employee' | 'human', refId: string) =>
        rpc.call<TeamDetail>(EMPLOYEE_METHODS.teamRemoveMember, { args: { teamId, memberType, refId } }),
      /** 资源目录：生效的资源根（设置页回显 + 保存后立刻刷新用；只读）。 */
      effectivePaths: () => rpc.call<EmployeeEffectivePathsWire>(EMPLOYEE_METHODS.effectivePaths, { args: {} }),
      // S12 员工间消息
      mailboxSend: (from: string, to: string, message: string) =>
        rpc.call<EmployeeMailboxSendResult>(EMPLOYEE_METHODS.mailboxSend, { args: { from, to, message } }),
      mailboxRecover: () => rpc.call<{ recovered: number }>(EMPLOYEE_METHODS.mailboxRecover, { args: {} }),
      // F2（2026-10-31）死信管理面：投递重试耗尽的消息此前静默消失，现在可查、可重投、可归档。
      mailboxDeadLetters: (filter?: { mailbox?: string; limit?: number }) =>
        rpc.call<MailboxDeadLetterWire[]>(EMPLOYEE_METHODS.mailboxDeadLetters, { args: filter ?? {} }),
      mailboxRevive: (id: string) => rpc.call<{ revived: boolean }>(EMPLOYEE_METHODS.mailboxRevive, { args: { id } }),
      mailboxPurgeDead: (mailbox?: string) =>
        rpc.call<{ purged: number }>(EMPLOYEE_METHODS.mailboxPurgeDead, { args: mailbox === undefined || mailbox === '' ? {} : { mailbox } }),
      // S14 共享任务板
      taskCreate: (input: { teamId: string; title: string; description?: string | null; ownerId?: string | null; blockedBy?: string[] }) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskCreate, { args: input }),
      taskList: (teamId: string) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { teamId } }),
      /** P1-2：多群聊批量拉取（后端 IN 查询），把任务板「按群聊数扇出」收敛为单次调用 */
      taskListByTeams: (teamIds: string[]) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { teamIds } }),
      /** 按 id 批量取（聊天「本次拆分」卡片：只取该次派出的那几条任务的最新状态） */
      taskListByIds: (ids: string[]) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { ids } }),
      /** 按负责人查全部任务（跨群聊；2026-10-31 单聊「任务列表」浮动面板）。 */
      taskListByOwner: (ownerId: string) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { ownerId } }),
      taskUpdate: (id: string, expectedRevision: number, patch: { title?: string; description?: string | null; blockedBy?: string[] }) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskUpdate, { args: { id, expectedRevision, patch } }),
      taskClaim: (id: string, expectedRevision: number, employeeId: string) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskClaim, { args: { id, expectedRevision, employeeId } }),
      taskRelease: (id: string, expectedRevision: number) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskRelease, { args: { id, expectedRevision } }),
      taskComplete: (id: string, expectedRevision: number) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskComplete, { args: { id, expectedRevision } }),
      taskRemove: (id: string) => rpc.call<{ removed: boolean }>(EMPLOYEE_METHODS.taskRemove, { args: { id } }),
      /** 待验收列表（超时自动通过的兜底在后端 tick，前端只管展示）。 */
      taskPendingReview: () => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskPendingReview, { args: {} }),
      /** 验收：accept=通过并结算；reject 必须带 note（员工只看得见这句话）。 */
      taskReview: (id: string, expectedRevision: number, decision: 'accept' | 'reject', note?: string) =>
        rpc.call<{ task: TeamTaskWire; decision: 'accept' | 'reject'; notified: boolean }>(EMPLOYEE_METHODS.taskReview, {
          args: { id, expectedRevision, decision, ...(note === undefined ? {} : { note }) },
        }),
      /** 真人叫停任务：本次调用会打断负责人正在跑的那一轮（cancelledTurn=真的打断了）。 */
      taskCancel: (id: string, expectedRevision: number, reason?: string) =>
        rpc.call<{ task: TeamTaskWire; notified: boolean; cancelledTurn: boolean }>(EMPLOYEE_METHODS.taskCancel, {
          args: { id, expectedRevision, ...(reason !== undefined && reason.trim() !== '' ? { reason } : {}) },
        }),
      // S15 TaskRouter：目标 → 子任务 DAG 创建；派发 → 员工会话（from 默认群聊 Lead）
      taskPlan: (teamId: string, goal: string, assignTo?: string | null) =>
        rpc.call<TaskPlanResult>(EMPLOYEE_METHODS.taskPlan, { args: { teamId, goal, assignTo: assignTo ?? null } }),
      taskDispatch: (taskId: string, toEmployeeId: string) =>
        rpc.call<EmployeeMailboxSendResult>(EMPLOYEE_METHODS.taskDispatch, { args: { taskId, toEmployeeId } }),
      // 任务板改版（2026-10-30）：查看页任务轴 + 产物页
      taskTimeline: (taskId: string) =>
        rpc.call<TaskTimelineResultWire>(EMPLOYEE_METHODS.taskTimeline, { args: { taskId } }),
      taskArtifacts: (taskId: string) =>
        rpc.call<TaskArtifactsResultWire>(EMPLOYEE_METHODS.taskArtifacts, { args: { taskId } }),
      /** 任务 token 用量（审计报告）：只传当前页的 taskId，省得后端算全表。 */
      taskTokenUsage: (taskIds?: readonly string[]) =>
        rpc.call<Record<string, TaskUsageWire>>(
          EMPLOYEE_METHODS.taskTokenUsage,
          { args: taskIds === undefined ? {} : { taskIds: [...taskIds] } },
        ),
      // S16：记录进度/失败（CAS 保护；checkpoint 可 null 清空；failed 标失败+重试计数）
      taskProgress: (id: string, expectedRevision: number, patch: { checkpoint?: { note: string; stage?: string; at: number } | null; failed?: { reason: string } }) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskProgress, { args: { id, expectedRevision, patch } }),
      // S18 群聊聊天室（协作消息落 SQLite；TeamChat 共享组件数据通道）
      teamChatList: (teamId: string, opts?: { limit?: number; before?: string; after?: string }) =>
        rpc.call<TeamChatMessageWire[]>(EMPLOYEE_METHODS.teamChatList, { args: { teamId, ...opts } }),
      teamChatSend: (teamId: string, content: string, senderKind: 'employee' | 'human', senderId: string, senderName: string) =>
        rpc.call<TeamChatMessageWire>(EMPLOYEE_METHODS.teamChatSend, { args: { teamId, content, senderKind, senderId, senderName } }),
      // 执行中追加（2026-10-30）：TeamChat 挂载/轮询查运行中员工；确认追加时排队进运行会话
      teamChatRunning: (teamId: string) =>
        rpc.call<TeamChatRunningWire[]>(EMPLOYEE_METHODS.teamChatRunning, { args: { teamId } }),
      teamChatFollowup: (teamId: string, content: string, targetEmployeeId: string, senderName: string) =>
        rpc.call<TeamChatFollowupResultWire>(EMPLOYEE_METHODS.teamChatFollowup, {
          args: { teamId, content, targetEmployeeId, senderName },
        }),
      // S18b：设置员工模型（'' = 清空 → 装配用「模型与智能」默认）
      setModel: (employeeId: string, model: string) =>
        rpc.call<EmployeeDetail>(EMPLOYEE_METHODS.employeeSetModel, { args: { employeeId, model } }),
      // S18b：直读 DSH 模型目录（session/modelCatalog，只读自动重试）→ 员工模型下拉选项
      modelCatalog: () => createDshRpc().call<ModelCatalogWire>('session/modelCatalog', { args: {} }),
      // S19 会议室
      meetingCreate: (input: { teamId: string; title: string; agenda: string; meetingPolicy?: { maxRounds?: number; minAgree?: number; allowVote?: boolean } }) =>
        rpc.call<MeetingWire>(EMPLOYEE_METHODS.meetingCreate, { args: input }),
      meetingGet: (meetingId: string) => rpc.call<MeetingDetailWire>(EMPLOYEE_METHODS.meetingGet, { args: { meetingId } }),
      meetingListByTeam: (teamId: string) => rpc.call<MeetingWire[]>(EMPLOYEE_METHODS.meetingListByTeam, { args: { teamId } }),
      meetingRespond: (input: { meetingId: string; speakerKind: 'employee' | 'human'; speakerId: string; speakerName?: string; content: string }) =>
        rpc.call<MeetingTranscriptWire>(EMPLOYEE_METHODS.meetingRespond, { args: { ...input, speakerName: input.speakerName ?? '' } }),
      meetingRound: (meetingId: string) => rpc.call<MeetingRoundResultWire>(EMPLOYEE_METHODS.meetingRound, { args: { meetingId } }),
      meetingClose: (meetingId: string, summary?: { agenda: string; conclusion: string | null; actionItems: { owner: string | null; task: string }[] } | null) =>
        rpc.call<MeetingWire>(EMPLOYEE_METHODS.meetingClose, { args: { meetingId, summary: summary ?? null } }),
      meetingVote: (input: { meetingId: string; speakerKind: 'employee' | 'human'; speakerId: string; speakerName?: string; vote: 'agree' | 'disagree' | 'abstain' }) =>
        rpc.call<MeetingTranscriptWire>(EMPLOYEE_METHODS.meetingVote, { args: { ...input, speakerName: input.speakerName ?? '' } }),
      // S21 真人参与：叫停/恢复 + 审批
      interrupt: (employeeId: string) => rpc.call<EmployeeChatOpenResult>(EMPLOYEE_METHODS.employeeInterrupt, { args: { employeeId } }),
      resume: (employeeId: string) => rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.employeeResume, { args: { employeeId } }),
      interruptState: (employeeId: string) =>
        rpc.call<{ employeeId: string; interrupted: boolean; interruptedAt: number | null } | null>(EMPLOYEE_METHODS.employeeInterruptState, { args: { employeeId } }),
      /** 重开会话：关旧建新（新会话按当前群聊工作空间建 cwd；任务会话会补投上下文）。 */
      sessionRestart: (employeeId: string, chatKind: 'chat' | 'test' | 'team' | 'task', sessionKey?: string) =>
        rpc.call<EmployeeSessionRestartResult>(EMPLOYEE_METHODS.sessionRestart, { args: { employeeId, chatKind, sessionKey: sessionKey ?? '' } }),
      approvalPending: (filter?: { teamId?: string; employeeId?: string; sessionId?: string; teamIds?: string[] }) =>
        rpc.call<readonly EmployeeApprovalWire[]>(EMPLOYEE_METHODS.approvalPending, { args: filter ?? {} }),
      approvalRespond: (id: string, allow: boolean, sessionId?: string) =>
        rpc.call<{ consumed: boolean; outcome: 'allowed-once' | 'rejected' | null; reason?: string; employeeId?: string | null; taskId?: string | null }>(
          EMPLOYEE_METHODS.approvalRespond,
          { args: { id, allow, ...(sessionId === undefined ? {} : { sessionId }) } },
        ),
      // S22 审计查询（employeeId/userId 双记维度过滤；before 游标降序分页）
      auditList: (filter?: { employeeId?: string; userId?: string; teamId?: string; action?: string; limit?: number; before?: number }) =>
        rpc.call<AuditRecordWire[]>(EMPLOYEE_METHODS.auditList, { args: filter ?? {} }),
      // S25 IM 桥接绑定（对齐 backend imBindings/imBind/imUnbind；targetKind 用当前对象）
      imBindings: () => rpc.call<ImBindingWire[]>(EMPLOYEE_METHODS.imBindings, { args: {} }),
      // A5（2026-10-31）：takeover=true 表示「明知该会话已绑给别人，仍要改绑」——
      // 后端默认拒绝静默改指（防劫持），必须显式确认才放行。
      imBind: (input: { channel: 'wechat' | 'qq'; externalKey: string; chatType: 'dm' | 'group'; targetKind: 'employee' | 'team'; targetId: string; takeover?: boolean }) =>
        rpc.call<ImBindingWire>(EMPLOYEE_METHODS.imBind, { args: input }),
      imUnbind: (id: string) => rpc.call<{ removed: boolean }>(EMPLOYEE_METHODS.imUnbind, { args: { id } }),
      /** 默认档解析（绑定优先 → 名字/昵称匹配 → null）：前端「试一句话」与 im 入站共用。 */
      imResolveText: (input: { channel: 'wechat' | 'qq'; externalKey?: string; text: string }) =>
        rpc.call<ImResolveResult>(EMPLOYEE_METHODS.imResolveText, { args: input }),
      // G1（2026-11-01）常驻职责：定时 / 事件触发
      /** 职责列表（不传 employeeId = 全库）。 */
      routineList: (employeeId?: string) =>
        rpc.call<RoutineWire[]>(EMPLOYEE_METHODS.routineList, { args: employeeId === undefined ? {} : { employeeId } }),
      /** 新建（无 id）/ 更新（带 id）。 */
      routineUpsert: (input: RoutineUpsertWire) => rpc.call<RoutineWire>(EMPLOYEE_METHODS.routineUpsert, { args: input }),
      routineRemove: (id: string) => rpc.call<boolean>(EMPLOYEE_METHODS.routineRemove, { args: { id } }),
      routineToggle: (id: string, enabled: boolean) =>
        rpc.call<RoutineWire>(EMPLOYEE_METHODS.routineToggle, { args: { id, enabled } }),
    }),
    [rpc],
  )
}
