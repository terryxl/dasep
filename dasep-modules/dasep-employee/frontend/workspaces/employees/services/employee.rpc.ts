/**
 * 数字员工 RPC 客户端（前端服务层）—— 与 backend/src/employee-rpc.ts 的 channel/方法/类型同契约。
 *
 * ⚠️ 契约归属：channel / 方法常量与 DTO **只在本模块**（backend 与 frontend 各一份，靠模块内
 * 约定对齐），**不放进 dasep-common**。走 dasepRPC：`createDshRpc().call('<channel>/<namespace>/<method>', { args })`
 * 命中 DSH 进程侧 `registerModuleChannel` 挂的 `/api/dasep-employee/*` 路由。
 * 领域类型（EmployeeDetail / TeamDetail）来自 @dasep-ai/common/digital-employee（共享契约层）。
 */
import { useMemo } from 'react'
import { type EmployeeDetail, type EmployeeSession, type PurgePreview, type TeamDetail, type RosterProjection } from '@domain/index'
import { createDshRpc, type ImBindingWire, type DshPromptContentPart, type MessageModelRequest } from '@dasep-ai/common'
import type { ChainEntry, MockUiDefinition } from '@dasep-ai/component'

/** 默认档目标解析结果（backend employee/imResolveText；matchedBy 区分命中来源）。 */
export interface ImResolveResult {
  kind: 'employee' | 'team'
  id: string
  name: string
  matchedBy: 'binding' | 'name'
}

/**
 * QQ 通道状态（backend `QqChannelStatus`）。
 *
 * `detail` 是人话级别的说明：`disabled`（开关关着）/ `missing-credentials`（没填 AppID/Secret）/
 * `connecting` / `ready` / 断开原因（`close 1006` 之类）。前端只做展示，不做状态机判断。
 */
export interface ImChannelStatusWire {
  enabled: boolean
  configured: boolean
  connected: boolean
  appId: string
  detail: string
  /** 凭据来源：`config` 手填 / `plugin` 官方插件扫码落盘 / `none`。旧后端可能不带。 */
  source?: 'config' | 'plugin' | 'none'
}

/**
 * QQ 扫码接入相位（对齐 backend `im/qq-scan-bind.ts` 的 `QqScanPhase`）。
 *
 * `waiting` 携带 `qrSvg`（data URL）与原始 `url`（码显示异常时给「浏览器打开」兜底）。
 * `bound` 表示凭据已写进 `employeeModule.im` 且通道正在连。
 */
export type ImScanPhaseWire =
  | { phase: 'idle' }
  | { phase: 'waiting'; url: string; qrSvg: string; issuedAt: number }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | { phase: 'bound'; appId: string }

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
  // 2026-11-25：群设定 ↔ 实际权限漂移审计（只读；P4-a）
  teamPromptAudit: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamPromptAudit`,
  skillListInstalled: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/skillListInstalled`,
  /**
   * 2026-11-26：技能包声明的工具名清单（只读）。
   * 能力白名单下拉/已选 chip 用它过滤 —— 技能工具由技能在装配时动态带入，不进库、不可手勾。
   */
  skillOwnedTools: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/skillOwnedTools`,
  // 2026-11-09：一句话建团队（预览草案 / 确认后提交）
  teamDraft: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamDraft`,
  teamProvision: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamProvision`,
  // S6 员工会话（chat/open 幂等可继续；send 随 S7 注入装配挂载）
  chatOpen: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatOpen`,
  chatGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatGet`,
  chatClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatClose`,
  // 单聊零模型本地应答（2026-11-12，员工维度落库；问候类不落 DSH，只落本表）
  dmReplyAppend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/dmReplyAppend`,
  dmReplyList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/dmReplyList`,
  // 2026-11-13：本地后台任务（start 立即返回 pending 行，DSH 后台续跑；update 回写结果/报错）
  dmJobStart: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/dmJobStart`,
  dmJobUpdate: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/dmJobUpdate`,
  // S37 任务会话：每个任务一条独立会话（子键 = taskId），与单聊主线隔离
  taskChatOpen: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskChatOpen`,
  taskChatGet: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskChatGet`,
  taskChatClose: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskChatClose`,
  // P1 会话选择器：某员工全部会话（含已归档），按最近活跃倒序
  sessionList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/sessionList`,
  /** 侧栏活动标志数据源：active 单聊 / 群聊 → DSH sessionId（无参）。 */
  chatSessions: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatSessions`,
  chatSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/chatSend`,
  // S9 roster 投影 + 群聊 CRUD + 员工启停
  roster: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/roster`,
  employeeSetStatus: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/setStatus`,
  // 聊天窗口聚合（左侧「任务」tab：单聊 + 群聊按最近活跃排序）
  conversations: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/conversations`,
  // S23 群聊构建器：员工创建/编辑（upsert 服务端二次校验）/删除
  employeeUpsert: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/upsert`,
  employeeRemove: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/remove`,
  /** 删除前影响预览（只读）：弹框逐项列出会删的会话/目录/文件与保留项。 */
  employeeRemovePreview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/removePreview`,
  teamRemovePreview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamRemovePreview`,
  taskRemovePreview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRemovePreview`,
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
  mailboxDeleteDead: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/mailboxDeleteDead`,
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
  // 派发确认（2026-11-01）：待派发列表 + 批准/驳回（注意别与上面的 taskDispatch 混淆：
  // 那个是「把已有任务投喂给某个员工」，这里是「人对着 Lead 的草案点头」）。
  taskPendingDispatch: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingDispatch`,
  /** 输入框 # 历史任务（主任务，创建时间倒序，含分配者/执行者）。 */
  taskRefs: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskRefs`,
  taskDispatchReview: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskDispatchReview`,
  /**
   * 待确认派发「建个人来干」（2026-12-01）：按任务标题预填岗位 → 建人入群 → 改派并开工。
   * 与批准/驳回同一道闸（同一行 `dispatch_state='proposed'`），revision CAS 防并发。
   */
  taskDispatchCreateAssignee: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskDispatchCreateAssignee`,
  /** 求助等待：待答复列表 + 真人答复（恢复任务并直投员工会话）。 */
  taskPendingAsk: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingAsk`,
  taskAnswerAsk: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskAnswerAsk`,
  /**
   * 四类待办汇总 + 提醒开关（待办提醒巡检唯一数据源）。
   *
   * 巡检跑在模块 activate 里（与人在哪个页面无关），60 秒一轮；合成一条 RPC 才不会
   * 每分钟打四个接口，也避免「派发已减、验收还没加」的中间态造出假提醒。
   */
  taskPendingSummary: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPendingSummary`,
  /** 改派：pending 换人 / in_progress 交接（投喂双方 + 打断前负责人）。 */
  taskReassign: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskReassign`,
  // S15 TaskRouter：目标解析 → 子任务 DAG 创建 + 派发
  taskPlan: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskPlan`,
  taskDispatch: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskDispatch`,
  // 任务板改版（2026-10-30）：查看页任务轴 + 产物页
  taskTimeline: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskTimeline`,
  taskArtifacts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskArtifacts`,
  /** 历史产物（任务板头部）：按筛选目标=群/员工/全部，扫对应工作空间全量文件（mtime 倒序） */
  workspaceArtifacts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/workspaceArtifacts`,
  /** 任务 token 用量（审计报告「token消耗」列）：taskId → 各会话累计 */
  taskTokenUsage: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskTokenUsage`,
  /** 任务执行历史（2026-11-26）：每一次执行（第几次/谁/会话/起止/结果/失败原因） */
  taskAttempts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskAttempts`,
  /** 任务执行次数（2026-12-05）：批量，任务板列表「执行 N 次」 */
  taskAttemptCounts: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskAttemptCounts`,
  // S16 任务执行检查点（进度/失败，CAS 保护）
  taskProgress: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/taskProgress`,
  // S18 群聊聊天室（协作消息落 SQLite）
  teamChatList: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatList`,
  teamChatSend: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatSend`,
  // 群聊多选删除（2026-11-01）：批量删除聊天室消息（硬删行，返回实际删除条数）
  teamChatDelete: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatDelete`,
  /** 群聊删除后清会话映射（2026-11-02）：DSH 会话已由宿主桥删掉，这里只清本库 team 维度行。 */
  teamChatForget: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatForget`,
  /** 群聊推理链路（2026-11-04）：按团队拉各成员群会话的镜像消息（投喂/回复），链路 tab 数据源。 */
  teamChatChain: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatChain`,
  // 执行中追加（2026-10-30）：查运行中员工 / 追加消息排队进运行会话（session/prompt queue）
  teamChatRunning: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatRunning`,
  teamChatFollowup: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatFollowup`,
  /** 群聊叫停（2026-11-06 方案 A）：打断本团队运行中员工的当前轮。 */
  teamChatInterrupt: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatInterrupt`,
  // 群聊 Router（2026-11-03）：预演 / 转交 / 待办队列视图
  teamChatRoute: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatRoute`,
  teamChatTransfer: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatTransfer`,
  teamChatQueue: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/teamChatQueue`,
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
  // P0-5 记忆面月度成本聚合（dasep_audit 里 memory/* 事件按月×员工×团队×action 汇总）
  memoryCost: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/memoryCost`,
  // S25 IM 桥接绑定（外部会话键 ↔ 员工/群聊；绑定管理在员工/群聊详情）
  imBindings: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imBindings`,
  imBind: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imBind`,
  imUnbind: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imUnbind`,
  /** 默认档（不绑定）时的目标解析：绑定优先 → 名字/昵称匹配员工 → null。 */
  imResolveText: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imResolveText`,
  /** QQ 通道连接状态（是否已配置凭据 / 是否已连上）。 */
  imChannelStatus: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imChannelStatus`,
  /** 保存凭据后立即对齐连接（不等 60s 巡检）。 */
  imChannelSync: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imChannelSync`,
  /** 启动 / 刷新扫码（二维码由本模块自己出，与官方插件无关）。 */
  imScanStart: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imScanStart`,
  /** 只读扫码相位（前端 1.5s 轮询）。 */
  imScanState: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imScanState`,
  /** 解绑机器人：清凭据 + 停通道。 */
  imScanReset: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imScanReset`,
  /** 停掉后端扫码 SDK 循环（离开绑定页 / 切通道时调用，避免后台空转）。 */
  imScanStop: `${EMPLOYEE_CHANNEL}/${EMPLOYEE_NS}/imScanStop`,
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

/**
 * 侧栏活动标志用的会话绑定（对齐 backend `employee/chatSessions`）。
 *
 * `chatKind`：`chat` = 员工单聊主线；`team` = 群聊（sessionKey = teamId）；`test` = 试聊。
 */
export interface EmployeeChatSessionWire {
  employeeId: string
  chatKind: 'chat' | 'test' | 'team' | 'task'
  sessionKey: string
  sessionId: string
  lastActiveAt: number
  /**
   * 会话内**真实对话内容**条数（user + assistant；system/tool 是链路底座镜像，不算）。
   *
   * 2026-11-27：用来挡「空会话被标成未读」—— chatOpen 刚建出来、一条消息都没有的会话，
   * updatedAt 是创建时刻，而共享 store 的「无已读水位 = 未读」会让它永远亮绿点。
   * 缺省（老后端未返回）= undefined，前端按旧口径处理。
   */
  messageCount?: number
  /**
   * 最新一轮「后台自动注入 → 模型自动回复」的结束时间（ms；没有则 0）。
   *
   * 2026-12-04：真人没在聊天框说话，但 Lead 选择框回执等系统消息仍会触发自动回复，
   * 推进会话 updatedAt → 侧栏误报未读绿点。前端据此把「最后一轮是自动的」当作已读。
   */
  lastAutoAt?: number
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

/** 后台任务状态：pending=执行中 / done=成功 / failed=失败 / consumed=结果已处理。 */
export type EmployeeDmJobStatus = 'pending' | 'done' | 'failed' | 'consumed'

/** 单聊本地轮次的一行（user 原话 + 管家回复；后端 dasep_dm_reply 行）。 */
export interface EmployeeDmReplyWire {
  id: string
  employeeId: string
  chatKind: 'dm' | 'task'
  taskId: string | null
  /** 命中的意图键（greeting / createTeam …）。 */
  intent: string
  userText: string
  /** 管家回复正文：后台任务失败时这里就是给真人看的明确/通用报错。 */
  replyText: string
  createdAt: number
  /** 任务类型（team-draft / …）；空串 = 无后台任务的即时回执。 */
  jobKind: string
  jobStatus: EmployeeDmJobStatus
  /** 成功结果 JSON（前端据此恢复草案确认卡等结果 UI）。 */
  resultJson: string | null
  /** 原始异常，只进日志排查，前端不渲染。 */
  errorDetail: string | null
  updatedAt: number | null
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
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter'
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
   * 叫停时刻（null = 未叫停）。2026-11-07 起 `status` 直接是 `'cancelled'`；
   * 本字段保留记时刻 + 兼容旧库数据，渲染仍可优先看它。
   */
  cancelledAt: number | null
  /** 最近真实活动时刻（员工回话 / 进度 / 交付都刷；SLA 心跳，不再是 updatedAt）。 */
  activityAt: number
  /** 最近一次 status 真的变化时刻（审计用）。 */
  stateChangedAt: number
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
  /**
   * 交付小结（2026-11-09，L7）：员工 `task_complete` 写的产出物/结论/交付位置。
   * 独立列，不再被 `taskProgress` 覆盖；`null` = 尚未交付或老库数据。
   */
  resultSummary: string | null
  /** 2026-12-03：群聊 # 历史任务引用的材料溯源 id（不是执行依赖）。 */
  sourceRefTaskIds?: string[]
  /**
   * 派发确认态（2026-11-01；null = 无需确认 / 已放行）。
   * `proposed` 时 `status` 仍是 `pending` —— 「待派发」看这个字段，不要看 status。
   */
  dispatchState: 'proposed' | 'approved' | 'rejected' | null
  /**
   * 求助等待（2026-11-01；null = 不在等答复）。
   * `waiting` 时 `status` 仍是 `in_progress`，但 SLA 已暂停 —— 「等待答复」看这个字段。
   */
  askState: 'waiting' | null
  /** 求助正文（答复后清空；等待中才显示）。 */
  askQuestion: string | null
  /** 求助时刻 / 被问对象（`lead` = 已投给 Lead，`human` = 降级给真人）。 */
  askedAt: number | null
  askedTo: 'lead' | 'human' | null
  createdAt: number
  updatedAt: number
  /**
   * 转派 / 协办标记（2026-11-22）：`forward`=被转派 / `assist`=协办子任务 / `null`=普通任务。
   */
  delegateKind: 'forward' | 'assist' | null
  /** 协办子任务指向的原任务 id（仅 assist 有值）。 */
  parentTaskId: string | null
  /** 最近一次转派前的负责人（forward 用；UI 标「由 X 转交」）。 */
  delegatedFromOwnerId: string | null
  /**
   * 指派来源（2026-12-01）：human-direct=真人群聊 @ / human-board=真人任务板 /
   * employee=管家或数字员工派下来的 / null=存量。决定员工能不能「拒接」。
   */
  assignSource: 'human-direct' | 'human-board' | 'employee' | null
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
  /** team-history/employee-history = 历史产物：工作空间全量文件（不按任务开工时间过滤）。 */
  source: 'session' | 'team-fallback' | 'team-history' | 'employee-history'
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
  /**
   * 输入/输出分项是否是真数（2026-11-26）。
   * 老账本按会话只存了 total → false，此时 input/output 恒为 0，UI 要显示「—」而不是 0。
   */
  inputAvailable: boolean
}

/** 任务一次执行的 wire 形态（「任务详情 · 执行历史」区块，2026-11-26）。 */
export interface TaskAttemptWire {
  /** 同任务内第几次执行（1 起） */
  attemptNo: number
  employeeId: string | null
  /** 负责人姓名（员工已删则 null） */
  employeeName: string | null
  /** 当次执行的 DSH 会话（可跳「模型调用过程」） */
  sessionId: string | null
  startedAt: number
  /** null = 还在跑 */
  endedAt: number | null
  outcome: 'ok' | 'error' | 'stopped' | 'truncated' | null
  error: string | null
  /** claim=认领开工 / retry=自动重试 / redispatch=重派 */
  source: string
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
  /**
   * 本轮模型请求摘要（2026-11-08「复制元数据」）：后端 `dasep_chat_message.model_json`
   * 解析所得，只有员工自然语言回复有值；真人消息 / 老库数据为 null。
   */
  modelRequest?: MessageModelRequest | null
}

/** 群聊推理链路（2026-11-04）：一条镜像消息（后端 dasep_session_message 行的 wire 形态）。 */
export interface TeamChatChainMessageWire {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  sender: string | null
  seq: number
  createdAt: number
}

/** 群聊推理链路：一个成员的一条会话镜像链（服务端按最近活跃倒序排好）。 */
export interface TeamChatChainWire {
  employeeId: string
  sessionId: string
  lastActiveAt: number
  messages: TeamChatChainMessageWire[]
  /**
   * 会话类型（2026-11-04 补，对齐 backend TeamChatChainSession）：
   * `team` = 群聊专用会话；`task` = 本团队名下任务的任务会话（群里 @ 常被转成任务，
   * 回复经任务会话播报进群 —— 不算进来成员的群内回复就没有链路）。旧后端可能不带。
   */
  chainKind?: 'team' | 'task' | 'history'
  /** `chainKind='task'` 时的任务标题；team/history 会话为 null/缺省。 */
  taskTitle?: string | null
  /**
   * 历史轮次会话的准入锚点（2026-11-08，对齐 backend TeamChatChainAnchor）：
   * 本群该员工的消息（时间 + 正文片段）。前端按「文本指纹 + 时间窗」精确挑轮次，
   * 保证 `chainKind='history'` 只显示这个员工在这个群里真实产生过的回复。
   */
  anchors?: { at: number; text: string }[]
  /**
   * DSH 逐事件回放出的完整调用链（2026-11-04，前端 transport.chain 二次取数填充）。
   * undefined = 该会话 DSH 快照拉取失败/超时 → 渲染层回退 `messages` 镜像链；
   * 空数组 = 拉到了但确实没有事件。服务端 RPC 不返回此字段（纯前端加工）。
   */
  entries?: ChainEntry[]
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
  /** 该员工名下的待办队列条数（忙碌期间纯 @ 的新需求入队；0 = 没有排队）。 */
  queued: number
  /** 员工权威名（2026-12-02）：新建员工即时派活时前端 members 尚未刷新，占位行用它显示真名。 */
  employeeName?: string
}

/** teamChatFollowup 结果 wire（对齐 backend，2026-10-30）。queued=false = 未找到运行会话（前端回落常规发送）。 */
export interface TeamChatFollowupResultWire {
  accepted: true
  queued: boolean
  sessionId: string | null
  messageId: string
}

/**
 * 路由预演 wire（对齐 backend `employee/teamChatRoute`，2026-11-03；2026-11-09 同步分流口径）。
 * 无副作用：只回答「这句话会判给谁 / 会不会派」。
 * kind 语义：status=助理直答状态；none=助理回执后不派发；lead=助理回执后交管家；
 * employee=群内唯一成员直派；mention/quote=按点名或引用续轮。
 * ⚠️ 预演不再调用 L1 模型（Router 只在管家不可用时兜底），故 model 恒为 null。
 */
export interface TeamChatRouteWire {
  kind: 'mention' | 'quote' | 'status' | 'employee' | 'lead' | 'none'
  /** 是否含显式 @（kind='mention' 时有意义）。 */
  explicit: boolean
  targets: Array<{ employeeId: string; name: string }>
  strictMode: boolean
  routerModel: string
  /** L1 实际使用的模型（`provider:model`；走全局默认为 null；L0 命中也为 null）。 */
  model: string | null
}

/** 待办队列视图 wire（对齐 backend `employee/teamChatQueue`）：按员工聚合的 pending 明细。 */
export interface TeamChatQueueWire {
  groups: Array<{
    employeeId: string
    employeeName: string
    pending: number
    items: Array<{ id: string; content: string; senderName: string; createdAt: number }>
  }>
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
 * P0-5 记忆面月度成本聚合行 wire（对齐 backend MemoryCostRow）。
 *
 * token 来自 dasep_audit.detail_json 的 inputTokens/outputTokens —— 记忆面调用无供应商
 * usage，全部为 ≈3.6 字/token 的估算值（detail_json.estimated=true），页面要带「估算」标注，
 * 不要与任务审计页的供应商精确 token 相加。
 *
 * employeeId=null 且 action='memory/distill' 的行 = 主程序蒸馏（distill-main 桶，由 host
 * 复用员工审计通道写入），前端要单独标「主程序蒸馏」。
 */
export interface MemoryCostRowWire {
  /** 本地时区月份桶（YYYY-MM）。 */
  month: string
  /** 员工 UUID（human 触发 / 主程序蒸馏桶 = null）。 */
  employeeId: string | null
  /** 团队 UUID（可空）。 */
  teamId: string | null
  /** memory/summarize / memory/distill / memory/retrieve。 */
  action: string
  inputTokens: number
  outputTokens: number
  calls: number
}

/**
 * 四类待办汇总 wire（对齐 backend `PendingSummary`）。
 *
 * `notify` 是**后端现读**的提醒开关：巡检每轮都拿到最新值，人改完设置最多 60 秒生效，
 * 不用为「开关」再单独打一次设置接口。
 */
export interface PendingSummaryWire {
  dispatch: number
  ask: number
  approval: number
  review: number
  notify: boolean
  /**
   * 降级标记：某一类计数查询失败、按 0 兜底时为 true（对齐后端 `PendingSummary.degraded`）。
   *
   * 巡检必须据此**跳过本轮的增量比较**：失败那轮少报 → 恢复那轮数字变大 → 被当成「新增待办」，
   * 于是抖一次重复弹一次提醒（巡检纪律是「只在增加时提醒」）。
   */
  degraded?: boolean
}

/**
 * 改派结果 wire（对齐 backend `ReassignResult`）。
 *
 * `notified=false` 要如实告诉人「消息没送到」——否则他以为新负责人已经知道了，
 * 而对方下一轮什么都没收到，任务就这么停着。
 */
export interface ReassignResultWire {
  task: TeamTaskWire
  fromOwnerId: string | null
  toOwnerId: string
  notified: boolean
  interrupted: boolean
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
      /** 群设定与实际权限对不对得上（只读；返回空 issues = 一致）。 */
      teamPromptAudit: (id: string) =>
        rpc.call<{ issues: import('@domain/index').TeamPromptPolicyIssue[] }>(EMPLOYEE_METHODS.teamPromptAudit, { args: { id } }),
      skillListInstalled: () => rpc.call<InstalledSkillWire[]>(EMPLOYEE_METHODS.skillListInstalled, { args: {} }),
      /** 技能包声明的工具名（能力白名单下拉过滤用；取不到 → 空数组 = 不过滤）。 */
      skillOwnedTools: () => rpc.call<string[]>(EMPLOYEE_METHODS.skillOwnedTools, { args: {} }),
      // S6 员工会话
      chatOpen: (employeeId: string) => rpc.call<EmployeeChatOpenResult>(EMPLOYEE_METHODS.chatOpen, { args: { employeeId } }),
      chatGet: (employeeId: string) => rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.chatGet, { args: { employeeId } }),
      chatClose: (employeeId: string) => rpc.call<EmployeeChatOpenResult | null>(EMPLOYEE_METHODS.chatClose, { args: { employeeId } }),
      /**
       * 单聊零模型本地应答（2026-11-12）。
       * 「你好」这类问候由前端判成 greeting、不提交 session/prompt（不烧模型），DSH 里因此没有这一轮；
       * 不落库的话页面切走再回来（只从 DSH 事件流重放）整轮就消失。这里补一份员工维度的记录：
       *   - append 在本地回执渲染的同时调用（写模型轮次不调）；
       *   - list 在打开会话时取回，前端按 created_at 与 DSH 消息交错插入。
       */
      dmReplyAppend: (input: {
        employeeId: string
        chatKind?: 'dm' | 'task'
        taskId?: string
        intent: string
        userText: string
        replyText: string
      }) => rpc.call<EmployeeDmReplyWire>(EMPLOYEE_METHODS.dmReplyAppend, { args: input }),
      dmReplyList: (employeeId: string, opts?: { chatKind?: 'dm' | 'task'; taskId?: string; limit?: number }) =>
        rpc.call<EmployeeDmReplyWire[]>(EMPLOYEE_METHODS.dmReplyList, {
          args: { employeeId, chatKind: opts?.chatKind ?? 'dm', taskId: opts?.taskId ?? '', limit: opts?.limit },
        }),
      /**
       * 2026-11-13：启动本地后台任务（不 await 耗时生成，DSH 后台跑完自己回写库）。
       * 返回 pending 行，前端立刻按行渲染「用户原话 + 正在处理…」，之后靠 dmReplyList 轮询/重挂载读回终态。
       */
      dmJobStart: (input: {
        employeeId: string
        chatKind?: 'dm' | 'task'
        taskId?: string
        jobKind: string
        userText: string
      }) => rpc.call<EmployeeDmReplyWire>(EMPLOYEE_METHODS.dmJobStart, { args: input }),
      /** 回写任务状态：确认创建 / 取消 → consumed 并写收尾文案；结果卡提交失败 → failed 并写报错。 */
      dmJobUpdate: (input: {
        id: string
        replyText?: string
        jobStatus?: EmployeeDmJobStatus
        resultJson?: string | null
        errorDetail?: string | null
      }) => rpc.call<EmployeeDmReplyWire | null>(EMPLOYEE_METHODS.dmJobUpdate, { args: input }),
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
       * 侧栏活动标志：active 单聊 / 群聊 → DSH sessionId。
       * 与主程序会话行共用 `sessionActivityStore`（按 sessionId 记水位 / running），
       * 所以这里只要拿到映射，判定逻辑不用自己写。
       */
      chatSessions: () => rpc.call<EmployeeChatSessionWire[]>(EMPLOYEE_METHODS.chatSessions, { args: {} }),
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
      /**
       * 2026-11-09：一句话建团队。teamDraft 只出草案（零写库），确认卡点「确认创建」
       * 才调 teamProvision —— 后者是唯一写库入口，服务端还会再做一次校验与单事务落库。
       * 类型用内联 import() 引入，避免为两个方法动本文件顶部的 @domain 导入清单。
       */
      /** 第二参 = 当前员工 id：后端按该员工生效模型生成草案，缺省回落「设置·模型与智能」主模型。 */
      teamDraft: (business: string, employeeId = '') =>
        rpc.call<import('@domain/index').TeamDraft>(EMPLOYEE_METHODS.teamDraft, { args: { business, employeeId } }),
      teamProvision: (draft: import('@domain/index').TeamDraft) =>
        rpc.call<import('@domain/index').TeamProvisionResult>(EMPLOYEE_METHODS.teamProvision, { args: { draft } }),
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
      /** 删除前影响预览（只读）：会话条数、工作空间目录、会保留的东西。 */
      employeeRemovePreview: (id: string) =>
        rpc.call<PurgePreview>(EMPLOYEE_METHODS.employeeRemovePreview, { args: { id } }),
      teamUpsert: (input: {
        id?: string
        name: string
        leadEmployeeId?: string | null
        quota?: Record<string, number>
        workspacePath?: string | null
        /** 头像 id（前端头像目录键；null=清除回默认群头像） */
        avatar?: string | null
        /**
         * 本群设定（群级提示词，2026-11-25）：''/null = 清除，不传 = 保留旧值。
         * 服务端二次校验长度（≤2000 字）。
         */
        teamPrompt?: string | null
        /**
         * 群聊成员（employee 型）全量清单：显式传入且非空时服务端**全量替换**成员行
         * （2026-10-30 创建群聊页新增「群聊成员」多选；不传/空数组 = 不动已有成员）。
         */
        members?: ReadonlyArray<{ memberType: 'employee' | 'human'; employeeId?: string; userId?: string; teamRole?: string | null }>
      }) =>
        rpc.call<TeamDetail>(EMPLOYEE_METHODS.teamUpsert, { args: input }),
      teamRemove: (id: string) => rpc.call<{ removed: boolean }>(EMPLOYEE_METHODS.teamRemove, { args: { id } }),
      /** 删群前影响预览（只读）：成员/消息/任务/会议/群工作空间目录。 */
      teamRemovePreview: (id: string) =>
        rpc.call<PurgePreview>(EMPLOYEE_METHODS.teamRemovePreview, { args: { id } }),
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
      mailboxRevive: (id: string) =>
        rpc.call<{ revived: boolean; reason?: string }>(EMPLOYEE_METHODS.mailboxRevive, { args: { id } }),
      mailboxPurgeDead: (mailbox?: string) =>
        rpc.call<{ purged: number }>(EMPLOYEE_METHODS.mailboxPurgeDead, { args: mailbox === undefined || mailbox === '' ? {} : { mailbox } }),
      /** 单条死信删除（真删，仅 dead_letter=1 命中；与「全部归档」保留取证不同）。 */
      mailboxDeleteDead: (id: string) => rpc.call<{ deleted: boolean }>(EMPLOYEE_METHODS.mailboxDeleteDead, { args: { id } }),
      // S14 共享任务板
      taskCreate: (input: { teamId: string; title: string; description?: string | null; ownerId?: string | null; blockedBy?: string[] }) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskCreate, { args: input }),
      taskList: (teamId: string) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { teamId } }),
      /** P1-2：多群聊批量拉取（后端 IN 查询），把任务板「按群聊数扇出」收敛为单次调用 */
      taskListByTeams: (teamIds: string[]) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { teamIds } }),
      /** 按 id 批量取（聊天「本次拆分」卡片：只取该次派出的那几条任务的最新状态） */
      taskListByIds: (ids: string[]) => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { ids } }),
      /** 按负责人查全部任务（跨群聊；2026-10-31 单聊「任务列表」浮动面板）。
       *  任务↔会话隔离（2026-11-04）：传 `originChatEmployeeId` 时严格只回「该员工单聊里派出的任务」，
       *  群里派的/任务会话派的/旧数据一律不进单聊列表。 */
      taskListByOwner: (ownerId: string, opts?: { originChatEmployeeId?: string }) =>
        rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskList, { args: { ownerId, ...opts } }),
      taskRefs: (scope: { teamId: string } | { employeeId: string }, query?: string) =>
        rpc.call<import('../taskRef').TaskRefOption[]>(EMPLOYEE_METHODS.taskRefs, { args: { ...scope, ...(query === undefined || query === '' ? {} : { query }) } }),
      taskUpdate: (id: string, expectedRevision: number, patch: { title?: string; description?: string | null; blockedBy?: string[] }) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskUpdate, { args: { id, expectedRevision, patch } }),
      taskClaim: (id: string, expectedRevision: number, employeeId: string) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskClaim, { args: { id, expectedRevision, employeeId } }),
      taskRelease: (id: string, expectedRevision: number) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskRelease, { args: { id, expectedRevision } }),
      taskComplete: (id: string, expectedRevision: number) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskComplete, { args: { id, expectedRevision } }),
      taskRemove: (id: string) => rpc.call<{ removed: boolean }>(EMPLOYEE_METHODS.taskRemove, { args: { id } }),
      /** 删任务前影响预览（只读）：任务会话、tasks/ 产物目录、依赖阻断。 */
      taskRemovePreview: (id: string) =>
        rpc.call<PurgePreview>(EMPLOYEE_METHODS.taskRemovePreview, { args: { id } }),
      /** 待验收列表（超时自动通过的兜底在后端 tick，前端只管展示）。 */
      taskPendingReview: () => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskPendingReview, { args: {} }),
      /** 验收：accept=通过并结算；reject 必须带 note（员工只看得见这句话）。 */
      taskReview: (id: string, expectedRevision: number, decision: 'accept' | 'reject', note?: string) =>
        rpc.call<{ task: TeamTaskWire; decision: 'accept' | 'reject'; notified: boolean }>(EMPLOYEE_METHODS.taskReview, {
          args: { id, expectedRevision, decision, ...(note === undefined ? {} : { note }) },
        }),
      /**
       * 待派发列表（Lead 拆出、等真人点头的草案；也是「@ 指派的人不擅长」的落点）。
       *
       * @param teamId 只取该团队（2026-12-01 群聊待确认条按当前群拉；任务板不传 = 全库）
       */
      taskPendingDispatch: (teamId?: string) =>
        rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskPendingDispatch, {
          args: teamId === undefined ? {} : { teamId },
        }),
      /** 派发确认：approve=放行并开工（有前置未完成时只放行）；reject 必须带 note（Lead 只看得见这句话）。 */
      taskDispatchReview: (id: string, expectedRevision: number, decision: 'approve' | 'reject', note?: string) =>
        rpc.call<{ task: TeamTaskWire; decision: 'approve' | 'reject'; started: boolean; notified: boolean }>(
          EMPLOYEE_METHODS.taskDispatchReview,
          { args: { id, expectedRevision, decision, ...(note === undefined ? {} : { note }) } },
        ),
      /**
       * 待确认派发「建个人来干」：后台按任务标题预填岗位（H5/前端 → workspace-write），
       * 建完即入群、改派、开工。**持久写入** —— 调用前必须已过一次明确确认。
       */
      taskDispatchCreateAssignee: (id: string, expectedRevision: number) =>
        rpc.call<{ task: TeamTaskWire; employee: { id: string; name: string; sandboxMode?: string } }>(
          EMPLOYEE_METHODS.taskDispatchCreateAssignee,
          { args: { id, expectedRevision } },
        ),
      /** 等待答复的任务（员工用 task_ask 挂起，SLA 已暂停；真人在此直接答）。 */
      taskPendingAsk: () => rpc.call<TeamTaskWire[]>(EMPLOYEE_METHODS.taskPendingAsk, { args: {} }),
      /**
       * 答复求助：恢复任务 + 直投员工会话（等待那段从任务计时里剔除）。
       *
       * 第 4 个参数是「答复即改任务」：给出后后端先把新说明写进任务（整段替换），再把答复连同
       * 新版说明一起投给员工。不传 = 只答复。返回的 `revised` 说明这次到底有没有改到说明
       * （给了但与原文一致时后端不写库，避免无意义地推高 revision）。
       */
      taskAnswerAsk: (id: string, expectedRevision: number, answer: string, revisedDescription?: string) =>
        rpc.call<{ task: TeamTaskWire; notified: boolean; revised: boolean }>(EMPLOYEE_METHODS.taskAnswerAsk, {
          args: { id, expectedRevision, answer, ...(revisedDescription === undefined ? {} : { revisedDescription }) },
        }),
      /** 四类待办汇总（数字员工页角标与待办提醒共用；含提醒开关，一轮一个往返）。 */
      taskPendingSummary: () => rpc.call<PendingSummaryWire>(EMPLOYEE_METHODS.taskPendingSummary, { args: {} }),
      /**
       * 改派（换负责人）。
       *
       * `by` 是显示名：真人的名字不在员工表里，群播报与审计只能由调用方给。
       * `pending` = 换人；`in_progress` = 交接（后端会打断前负责人当前这一轮）。
       */
      taskReassign: (id: string, expectedRevision: number, toEmployeeId: string, by?: string) =>
        rpc.call<ReassignResultWire>(EMPLOYEE_METHODS.taskReassign, {
          args: { id, expectedRevision, toEmployeeId, ...(by === undefined ? {} : { by }) },
        }),
      /** 真人叫停任务：本次调用会打断负责人正在跑的那一轮（cancelledTurn=真的打断了）。 */
      taskCancel: (id: string, expectedRevision: number, reason?: string) =>
        rpc.call<{ task: TeamTaskWire; notified: boolean; cancelledTurn: boolean }>(EMPLOYEE_METHODS.taskCancel, {
          args: { id, expectedRevision, ...(reason !== undefined && reason.trim() !== '' ? { reason } : {}) },
        }),
      // S15 TaskRouter：目标 → 子任务 DAG 创建；派发 → 员工会话（from 默认群聊 Lead）
      taskPlan: (teamId: string, goal: string, assignTo?: string | null) =>
        rpc.call<TaskPlanResult>(EMPLOYEE_METHODS.taskPlan, { args: { teamId, goal, assignTo: assignTo ?? null } }),
      taskDispatch: (taskId: string, toEmployeeId: string, fromEmployeeId?: string) =>
        rpc.call<EmployeeMailboxSendResult>(EMPLOYEE_METHODS.taskDispatch, {
          args: {
            taskId,
            toEmployeeId,
            // 群未显式设 Lead 时后端无法推断发起方，会硬拒「请显式指定 fromEmployeeId」；
            // 真人从发布页派发时由调用方补上（默认内置管家），避免整条派发链路在该分支上断掉。
            ...(fromEmployeeId === undefined ? {} : { fromEmployeeId }),
          },
        }),
      // 任务板改版（2026-10-30）：查看页任务轴 + 产物页
      taskTimeline: (taskId: string) =>
        rpc.call<TaskTimelineResultWire>(EMPLOYEE_METHODS.taskTimeline, { args: { taskId } }),
      taskArtifacts: (taskId: string) =>
        rpc.call<TaskArtifactsResultWire>(EMPLOYEE_METHODS.taskArtifacts, { args: { taskId } }),
      /** 历史产物（任务板头部）：target = 'team:<id>' / 'emp:<id>' / ''（全部）。 */
      workspaceArtifacts: (target: string) =>
        rpc.call<TaskArtifactsResultWire>(EMPLOYEE_METHODS.workspaceArtifacts, { args: { target } }),
      /** 任务 token 用量（审计报告）：只传当前页的 taskId，省得后端算全表。 */
      taskTokenUsage: (taskIds?: readonly string[]) =>
        rpc.call<Record<string, TaskUsageWire>>(
          EMPLOYEE_METHODS.taskTokenUsage,
          { args: taskIds === undefined ? {} : { taskIds: [...taskIds] } },
        ),
      /** 任务执行历史（2026-11-26）：每一次执行的留痕，任务详情页「执行历史」区块用。 */
      taskAttempts: (taskId: string) =>
        rpc.call<TaskAttemptWire[]>(EMPLOYEE_METHODS.taskAttempts, { args: { taskId } }),
      /** 批量执行次数（2026-12-05）：任务板列表「执行 N 次」，一次拿全页。 */
      taskAttemptCounts: (taskIds: readonly string[]) =>
        rpc.call<Record<string, number>>(EMPLOYEE_METHODS.taskAttemptCounts, { args: { taskIds: [...taskIds] } }),
      // S16：记录进度/失败（CAS 保护；checkpoint 可 null 清空；failed 标失败+重试计数）
      taskProgress: (id: string, expectedRevision: number, patch: { checkpoint?: { note: string; stage?: string; at: number } | null; failed?: { reason: string } }) =>
        rpc.call<TeamTaskWire>(EMPLOYEE_METHODS.taskProgress, { args: { id, expectedRevision, patch } }),
      // S18 群聊聊天室（协作消息落 SQLite；TeamChat 共享组件数据通道）
      teamChatList: (teamId: string, opts?: { limit?: number; before?: string; after?: string }) =>
        rpc.call<TeamChatMessageWire[]>(EMPLOYEE_METHODS.teamChatList, { args: { teamId, ...opts } }),
      teamChatSend: (teamId: string, content: string, senderKind: 'employee' | 'human', senderId: string, senderName: string) =>
        rpc.call<TeamChatMessageWire>(EMPLOYEE_METHODS.teamChatSend, { args: { teamId, content, senderKind, senderId, senderName } }),
      // 群聊多选删除（2026-11-01）：ids = dasep_chat_message.id 列表（幂等，返回实际删除条数）
      teamChatDelete: (teamId: string, ids: string[]) =>
        rpc.call<{ removed: number; sessionIds: string[] }>(EMPLOYEE_METHODS.teamChatDelete, { args: { teamId, ids } }),
      /** 群聊推理链路（2026-11-04）：各成员群会话的镜像消息（投喂/回复），链路 tab 数据源。 */
      teamChatChain: (teamId: string) =>
        rpc.call<TeamChatChainWire[]>(EMPLOYEE_METHODS.teamChatChain, { args: { teamId } }),
      /** 群聊删除后清会话映射（DSH 侧会话已由宿主桥删除，这里是本模块的映射表）。 */
      teamChatForget: (teamId: string, ids: string[]) =>
        rpc.call<{ forgot: number }>(EMPLOYEE_METHODS.teamChatForget, { args: { teamId, ids } }),
      // 执行中追加（2026-10-30）：TeamChat 挂载/轮询查运行中员工；确认追加时排队进运行会话
      teamChatRunning: (teamId: string) =>
        rpc.call<TeamChatRunningWire[]>(EMPLOYEE_METHODS.teamChatRunning, { args: { teamId } }),
      teamChatFollowup: (teamId: string, content: string, targetEmployeeId: string, senderName: string) =>
        rpc.call<TeamChatFollowupResultWire>(EMPLOYEE_METHODS.teamChatFollowup, {
          args: { teamId, content, targetEmployeeId, senderName },
        }),
      /** 群聊叫停（2026-11-06 方案 A·群聊③）：打断运行中员工的当前轮（不设叫停标记，
       *  部分已聚合回复照常进群 + turn/end aborted 落「回复中断」状态行）。 */
      teamChatInterrupt: (teamId: string, employeeId?: string) =>
        rpc.call<{ stopped: Array<{ employeeId: string; cancelledTurn: boolean }> }>(EMPLOYEE_METHODS.teamChatInterrupt, {
          args: { teamId, employeeId: employeeId ?? '' },
        }),
      // 群聊 Router（2026-11-03）：路由预演（无副作用）/ 目标不可用时的「转交」/ 待办队列视图
      teamChatRoute: (teamId: string, content: string) =>
        rpc.call<TeamChatRouteWire>(EMPLOYEE_METHODS.teamChatRoute, { args: { teamId, content } }),
      teamChatTransfer: (teamId: string, content: string, senderName: string) =>
        rpc.call<{ transferred: boolean; toLead: string | null }>(EMPLOYEE_METHODS.teamChatTransfer, {
          args: { teamId, content, senderName },
        }),
      teamChatQueue: (teamId: string) =>
        rpc.call<TeamChatQueueWire>(EMPLOYEE_METHODS.teamChatQueue, { args: { teamId } }),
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
      // P0-5 记忆面月度成本聚合（只读；入参全可选；token 为 ≈3.6 字/token 估算值）
      memoryCost: (filter?: { employeeId?: string; teamId?: string; action?: string; month?: string }) =>
        rpc.call<MemoryCostRowWire[]>(EMPLOYEE_METHODS.memoryCost, { args: filter ?? {} }),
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
      /** QQ 通道连接状态（未配置凭据时 enabled/configured=false）。 */
      imChannelStatus: () => rpc.call<ImChannelStatusWire>(EMPLOYEE_METHODS.imChannelStatus, { args: {} }),
      /** 保存「机器人凭据」后立刻重连（不等 60s 巡检）；返回同步后的状态。 */
      imChannelSync: () => rpc.call<ImChannelStatusWire | null>(EMPLOYEE_METHODS.imChannelSync, { args: {} }),
      /** 启动 / 刷新扫码（二维码由模块后端用官方 SDK 自己出，不依赖插件）。 */
      imScanStart: () => rpc.call<ImScanPhaseWire>(EMPLOYEE_METHODS.imScanStart, { args: {} }),
      /** 只读扫码相位（前端轮询）。 */
      imScanState: () => rpc.call<ImScanPhaseWire>(EMPLOYEE_METHODS.imScanState, { args: {} }),
      /** 解绑机器人：清凭据 + 停通道，返回通道状态。 */
      imScanReset: () => rpc.call<ImChannelStatusWire | null>(EMPLOYEE_METHODS.imScanReset, { args: {} }),
      /** 停掉后端扫码循环（离开页面 / 切通道时调用）。 */
      imScanStop: () => rpc.call<ImScanPhaseWire>(EMPLOYEE_METHODS.imScanStop, { args: {} }),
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

