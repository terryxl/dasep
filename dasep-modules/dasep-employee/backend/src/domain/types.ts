/**
 * 数字员工 / 团队领域类型与 DAO 契约（契约层，只写类型，无实现）。
 *
 * 表由 dasep-storage 创建（digital-employee-schema.ts：dasep_employee /
 * dasep_employee_skill / dasep_employee_capability / dasep_team / dasep_team_member，
 * 应用业务库 ~/.dasep/storage/dasep.db）；DAO 实现（复用 IAppDb/SqliteAppDb）在
 * dasep-storage 注入（createEmployeeStore / createTeamStore）。
 * 纯函数（intersectCapabilities / missingSkillReferences）见 ./capabilities.ts。
 */

import type { WatchLevel, MessageModelRequest } from '@dasep-ai/common'

/** 员工状态：active=启用可被调度；disabled=停用（不再装配/派单）。 */
export type EmployeeStatus = 'active' | 'disabled'

/** 团队成员类型：employee=数字员工；human=真人（dasep 通讯录 userId）。 */
export type TeamMemberType = 'employee' | 'human'

/** 员工类型（P1/S29）：worker=普通执行员工；lead=管家（当前仅系统内置 Lead 使用）。 */
export type EmployeeKind = 'worker' | 'lead'

/** dasep_employee 行（领域对象） */
export interface Employee {
    id: string
    name: string
    /** 昵称（2026-10-30）：与 name 同行展示；聊天里可直接喊（不必 @）。不参与唯一性。 */
    nickname: string | null
    role: string | null
    persona: string | null
    model: string
    credentialScope: string | null
    sandboxMode: string
    memoryScope: string | null
    contextMode: string
    /**
     * 长期记忆开关（2026-11-01）：true（默认）= 装配链注入 SELF.md / TEAM.md 跨会话长期状态；
     * false = 只读当前会话历史。
     * P2-1（2026-11-03）：contextMode 为预留字段（DB 列保留兼容既有员工数据），
     * 装配链不再消费它；未来若落地真实历史窗口语义可复用此列。
     */
    longTermMemory: boolean
    status: EmployeeStatus
    /**
     * 停用时刻（ms；null = 当前启用 / 从未停用过）。
     * 2026-10-31：停用只「禁言」，不打断已在跑的那一轮——回复回写按此判断
     * 「这一轮是停用前开始的」从而放行，避免停用瞬间把已产出的回复丢掉。
     */
    disabledAt: number | null
    /** S27：采纳来源模板（dasep_employee_market.id，可空）。 */
    marketTemplateId: string | null
    /** P1(S29)：worker / lead（系统内置 Lead=lead；普通 upsert 链路不可写此字段）。 */
    kind: EmployeeKind
    /** P1(S29)：系统内置（不可删除可停用；由 ensureBuiltinLead 装配，普通链路不可伪造）。 */
    isBuiltin: boolean
    /** P4(S32)：语义技能标签（选人匹配用；非工具名白名单）。 */
    capabilityTags: string[]
    /** 头像 id（前端头像目录的稳定键，如 'a01'；null=未设置 → 前端按名字映射/默认头像渲染）。 */
    avatar: string | null
    createdAt: number
    updatedAt: number
}

/** 员工详情 = 员工 + skill 白名单 + 能力白名单（DAO JOIN 关联表的结果） */
export interface EmployeeDetail extends Employee {
    skills: string[]
    capabilityAllowlist: string[]
}

/** 员工创建/更新入参（新建向导产物；skills / capabilityAllowlist 事务写入关联表）。
 *  id 缺省/为空由调用方生成 slug（kebab-case，唯一不可改）；upsert 以 id 为准合并更新。 */
export interface EmployeeInput {
    id?: string
    name: string
    /** 昵称（可空；显式 null = 清空）。 */
    nickname?: string | null
    role?: string | null
    persona?: string | null
    model?: string
    credentialScope?: string | null
    sandboxMode?: string
    memoryScope?: string | null
    contextMode?: string
    /** 长期记忆开关（显式传覆盖；未传保留旧值；新员工默认 true=开）。 */
    longTermMemory?: boolean
    status?: EmployeeStatus
    /** 引用 dasep_skill.name（同库）；DAO 引用硬拒：未安装/未启用 → 抛错带缺失列表 */
    skills?: string[]
    capabilityAllowlist?: string[]
    /** S27：采纳来源模板（dasep_employee_market.id；新建向导不传，市场采纳由模块写入）。 */
    marketTemplateId?: string | null
    /** P1(S29)：仅内置装配（ensureBuiltinLead）写入；管理 RPC 不透传（防伪造内置员工）。 */
    kind?: EmployeeKind
    isBuiltin?: boolean
    /** P4(S32)：语义技能标签。 */
    capabilityTags?: string[]
    /** 头像 id（前端头像目录键；null=清除回默认头像）。 */
    avatar?: string | null
}

/** dasep_team 行（领域对象；策略列存 JSON 字符串，本层反序列化为对象） */
export interface Team {
    id: string
    name: string
    leadEmployeeId: string | null
    routingPolicy: Record<string, unknown>
    meetingPolicy: Record<string, unknown>
    quota: Record<string, unknown>
    sandboxMode: string | null
    credentialScope: string | null
    /**
     * 团队工作空间（2026-10-29）：绝对路径。员工在该团队的**任务会话**以它为 cwd 建立，
     * DSH 沙箱可写边界 = 会话 cwd ⇒ 这就是「团队文件都落在哪、员工能写哪」的答案。
     * null = 未配置（会话回落 DSH 进程 cwd，行为同旧版）。
     */
    workspacePath: string | null
    /** 头像 id（前端头像目录稳定键，如 'a37'；null=未设置 → 前端按名字哈希取群头像渲染）。 */
    avatar: string | null
    /**
     * 群级提示词（2026-11-25）：这个群的设定正文（服务对象 / 数据口径 / 权限与发布 / 交付去处）。
     * 空串 = 未设定 → 装配时该段不注入。语义上「属群」不「属人」，所以存在这张表而不是员工表。
     */
    teamPrompt: string
    /** 群设定版本号：内容真变更时 +1，供审计与「这轮按哪版执行」复盘。 */
    teamPromptVersion: number
    createdAt: number
    updatedAt: number
}

/** 团队成员行（多态：memberType=employee → employeeId；human → userId） */
export interface TeamMember {
    teamId: string
    memberType: TeamMemberType
    employeeId: string | null
    userId: string | null
    teamRole: string | null
}

/** 团队成员入参（addMember / team upsert 内嵌） */
export interface TeamMemberInput {
    memberType: TeamMemberType
    employeeId?: string | null
    userId?: string | null
    teamRole?: string | null
}

/** 团队详情 = 团队 + 成员列表 + lead 姓名（展示用；lead 被删/未设 → null） */
export interface TeamDetail extends Team {
    members: TeamMember[]
    leadName: string | null
}

/** 团队创建/更新入参（id 缺省由调用方生成 slug；members 可选，空数组不清已有成员） */
export interface TeamInput {
    id?: string
    name: string
    leadEmployeeId?: string | null
    routingPolicy?: Record<string, unknown>
    meetingPolicy?: Record<string, unknown>
    quota?: Record<string, unknown>
    sandboxMode?: string | null
    credentialScope?: string | null
    /** 团队工作空间绝对路径（合并更新：显式传覆盖，含 ''/null = 清除；未传保留旧值） */
    workspacePath?: string | null
    /** 头像 id（前端头像目录键；null=清除回默认群头像） */
    avatar?: string | null
    /**
     * 群级提示词（2026-11-25）：合并更新语义 —— 显式传（含 ''/null = 清除）覆盖，未传保留旧值。
     * 长度上限由 RPC 侧把关（TEAM_PROMPT_MAX_CHARS），DAO 只做 trim。
     */
    teamPrompt?: string | null
    members?: TeamMemberInput[]
}

/** 员工 DAO 契约（实现层 dasep-storage；宿主/模块经 createEmployeeStore(db) 取单例） */
export interface IEmployeeStore {
    /** 创建/更新员工：事务写 dasep_employee + skill/capability 关联表；skill 引用硬拒 */
    upsert(input: EmployeeInput): Promise<EmployeeDetail>
    /** 读员工详情（含 skill/能力 JOIN）；无记录返回 undefined */
    get(id: string): Promise<EmployeeDetail | undefined>
    /** 员工列表（含 skill/能力 JOIN），按 name 排序 */
    list(): Promise<EmployeeDetail[]>
    /** 删除员工（级联删关联表与团队内成员行；lead 引用 SET NULL） */
    remove(id: string): Promise<boolean>
    /** 启停员工（active/disabled）；返回更新后详情或 undefined */
    setStatus(id: string, status: EmployeeStatus): Promise<EmployeeDetail | undefined>
    /**
     * 设置员工模型（可为空串 = 未设置，装配时用「模型与智能」个人自定义 tab 的默认模型）。
     * 非空格式 `<provider>:<modelId>`（对齐 DSH ModelSelection；装配时 session/selectModel）。
     */
    setModel(id: string, model: string): Promise<EmployeeDetail | undefined>
}

/** 团队 DAO 契约（实现层 dasep-storage；createTeamStore(db)） */
export interface ITeamStore {
    /** 创建/更新团队：事务写 dasep_team + members；lead/成员引用校验（不存在 → 抛错） */
    upsert(input: TeamInput): Promise<TeamDetail>
    /** 读团队详情（含成员）；无记录返回 undefined */
    get(id: string): Promise<TeamDetail | undefined>
    /** 团队列表（含成员与 lead 名） */
    list(): Promise<TeamDetail[]>
    /** 删除团队（级联删成员行） */
    remove(id: string): Promise<boolean>
    /** 拉人进组：加一个成员（员工或真人）；引用校验 */
    addMember(teamId: string, member: TeamMemberInput): Promise<TeamDetail>
    /** 移出成员：refId = employeeId（memberType=employee）或 userId（human） */
    removeMember(teamId: string, memberType: TeamMemberType, refId: string): Promise<TeamDetail>
}

/**
 * 员工会话维度：chat=单聊 inbox；test=试聊（临时）；team=团队上下文（S11 起）；
 * task=任务会话（S37 起，每个任务一条独立会话，见 sessionKey）。
 */
export type EmployeeChatKind = 'chat' | 'test' | 'team' | 'task'

/**
 * 会话子键：同一维度下区分多条并行会话。目前只有 `task` 维度用（存 taskId），
 * 其余维度恒为空串 `''`（保持「一个维度一条 active」的旧语义）。
 */
export const EMPTY_SESSION_KEY = ''

/** 员工会话状态：active=可继续对话；closed=已关闭（不再复用） */
export type EmployeeSessionStatus = 'active' | 'closed'

/** dasep_employee_session 行（员工 ↔ DSH 会话映射；可继续 = 幂等复用同一 sessionId） */
export interface EmployeeSession {
    employeeId: string
    /** DSH 会话全键（session-<uuid>）；employee 删时级联删 */
    sessionId: string
    chatKind: EmployeeChatKind
    /**
     * S37 会话子键：`task` 维度存 taskId（一个任务一条独立会话，可并行多个任务）；
     * 其余维度为空串。表主键 = (employee_id, chat_kind, session_key)。
     */
    sessionKey: string
    status: EmployeeSessionStatus
    /** S21 叫停标记：NULL=未中断；时间戳=真人/Lead 叫停（执行方暂停当前轮，不删 inbox） */
    interruptedAt: number | null
    /**
     * 建会话时实际使用的 cwd（2026-10-29）= DSH 沙箱的可写根 = 团队工作空间。
     * NULL = 未知（历史行 / 建会话时解析不出工作空间，回落 DSH 进程 cwd）。
     * 用途：判定「团队工作空间改过、这条会话还留在旧目录」→ 提示/触发重开会话。
     */
    cwd?: string | null
    createdAt: number
    lastActiveAt: number
    /**
     * 会话标题（隔离落地：员工会话的 user_title 只存 dasep.db，**不写 main.db 的
     * dasep_session_meta**——host dasep-meta 的 setTitle/autoTitle 按员工映射分流到此列）。
     * NULL/undefined = 未命名（选择器回落「#序号 · 时间戳」）。
     */
    userTitle?: string | null
    /**
     * P0-4 重构计数：投进这条会话的轮次数（重开会话后归零）。
     * 与 `taskCount` 一起作为「定期重构会话」的触发依据（配置见 `EmployeeSessionSettings`）。
     */
    turnCount?: number
    /** P0-4 重构计数：这条会话期间完成的任务数（重开会话后归零）。 */
    taskCount?: number
    /**
     * 最近一次「自动重构」的元信息（2026-10-31，JSON 字符串）：
     * `{from,trigger,threshold,turns,tasks,at}`。NULL/undefined = 这条会话不是自动重构出来的。
     *
     * 必须落库（而不是只随 openChat 返回值带一次）：重构常发生在**后台投喂**路径
     * （mailbox → sendChat → openChat），那一刻用户不在页面，返回值没人接。
     * 落库后用户下次打开仍能看到「会话已归档重开」提示。
     */
    rebuildInfo?: string | null
}

/** 员工会话 DAO 契约（实现层 dasep-storage；createEmployeeSessionStore(db)）。
 *  S6 装配：chat/open 幂等取/建会话 → 冷恢复（S8）经 getBySession 反查员工。 */
export interface IEmployeeSessionStore {
    /** 取某员工某维度（+子键）的 active 会话（无 → undefined）。sessionKey 省略 = 空串。 */
    getActive(employeeId: string, chatKind?: EmployeeChatKind, sessionKey?: string): Promise<EmployeeSession | undefined>
    /** 记录员工 ↔ DSH 会话映射（同维度+子键重复记录 = 覆盖 sessionId，并清叫停标记；
     *  `cwd` 为该会话的沙箱可写根，省略 = 未知；
     *  `rebuildInfo` 非空 = 这次「记录」是自动重构（落库供 UI 提示），省略/null = 普通新建或手动重开） */
    record(
        employeeId: string,
        sessionId: string,
        chatKind?: EmployeeChatKind,
        sessionKey?: string,
        cwd?: string | null,
        rebuildInfo?: string | null,
    ): Promise<EmployeeSession>
    /** 关闭会话（status → closed；不再被幂等复用） */
    close(employeeId: string, chatKind: EmployeeChatKind, sessionKey?: string): Promise<EmployeeSession | undefined>
    /** S21 叫停/恢复：interruptedAt=时间戳 → 叫停；null → 恢复。会话不存在/已 closed → 拒绝。 */
    setInterrupted(employeeId: string, chatKind: EmployeeChatKind, interruptedAt: number | null, sessionKey?: string): Promise<EmployeeSession | undefined>
    /** 某员工全部会话（按最近活跃倒序）；传 chatKind 则只看该维度。 */
    listByEmployee(employeeId: string, chatKind?: EmployeeChatKind): Promise<EmployeeSession[]>
    /** 反查：DSH 会话 id → 员工会话（冷恢复 S8 / mailbox 路由用） */
    getBySession(sessionId: string): Promise<EmployeeSession | undefined>
    /**
     * 隔离用：返回本库（dasep.db）`dasep_employee_session` 中**全部去重**的 DSH 会话 id
     * （active + closed 都算，子键维度不限）。「新建任务」侧栏 / 工作空间浮层据此把数字员工
     * 单聊与任务会话从 DSH 会话列表中剔除，避免与首页左侧新建任务的历史混在一起。
     * ⚠️ 只读、幂等、无参；失败由调用方兜底（取不到 → 不过滤，员工会话暂现，可接受降级）。
     */
    listAllSessionIds(): Promise<string[]>
    /**
     * 侧栏活动标志用：所有 **active** 单聊 / 群聊会话的绑定（员工 → 维度 → 子键 → DSH sessionId）。
     *
     * 为什么需要：员工侧栏要在头像行显示「正在回复中 / 未查看消息」，而判定口径（水位、当前会话
     * 豁免、running）与主程序左侧会话行走**同一份** `sessionActivityStore`，它按 **DSH sessionId**
     * 索引。所以前端要先拿到「员工/群聊 → sessionId」这张表，再去问那个 store。
     * 只读、幂等、无参；`chat_kind='task'` 不在内（任务会话不进侧栏）。
     */
    listActiveChatSessions(): Promise<{
        employeeId: string
        chatKind: EmployeeChatKind
        sessionKey: string
        sessionId: string
        lastActiveAt: number
    }[]>
    /**
     * 群聊删除后的映射清理（2026-11-02）：消息删掉后，员工会话的上下文也要清 ——
     * DSH 侧会话由前端经宿主桥 `dasep-session/delete` 真删（归档 + 删 jsonl + 清缓存），
     * 这里删掉本库对应的 team 维度行，下一次唤醒才会新建干净会话。
     * 安全边界：只删 `chat_kind='team' AND session_key=teamId` 的行。
     * @returns 实际删除行数（幂等）
     */
    removeTeamSessions(teamId: string, sessionIds: string[]): Promise<number>
    /**
     * P2-2：删群时清掉该群**全部** team 维度会话映射（不等前端回 sessionIds）。
     * 与 removeTeamSessions 的区别：后者按显式 sessionIds 删（群聊删消息后前端回交），
     * 本方法按 `chat_kind='team' AND session_key=teamId` 无条件删全部行 —— 删群场景下
     * DSH 会话未必经宿主桥真删，但库侧映射/镜像/FTS 必须一并收敛，否则留下指向已删群的
     * 幽灵映射。连带清理：镜像消息（dasep_session_message）+ FTS 索引行。
     * @returns 实际删除映射行数（幂等）
     */
    removeAllTeamSessions(teamId: string): Promise<number>
    /**
     * 会话标题（隔离落地）：按 DSH 会话 id 写 user_title 到本库 dasep_employee_session。
     * host dasep-meta 的 setTitle/autoTitle 检出员工会话时改道到这里，main.db 不落行。
     * @returns false = 该 sessionId 不是员工会话（调用方回落原 main.db 路径）
     */
    setTitleBySession(sessionId: string, title: string): Promise<boolean>
    /**
     * 审计用：全部 `chat_kind = 'task'` 的会话绑定（taskId → DSH sessionId）。
     *
     * 任务执行的全部「模型调用过程 / token 消耗」都落在这条会话上，审计报告页按任务
     * 逐个展示时需要它。**只读、无参**；同一 taskId 可能有多条（重开会话会换 sessionId，
     * 旧行仍在表里）→ 调用方按 `lastActiveAt` 排序自行取舍。
     */
    listTaskSessions(): Promise<{ taskId: string; sessionId: string; lastActiveAt: number; cwd: string | null }[]>
    /**
     * P0-4：给会话的重构计数 +1（`turn` = 轮次 / `task` = 完成任务数），并回写 last_active_at。
     * 用单条原子 UPDATE，避免「读-改-写」并发丢计数。会话不存在 → 静默无事（返回 void）。
     */
    bumpRebuildCounter(employeeId: string, chatKind: EmployeeChatKind, field: 'turn' | 'task', sessionKey?: string): Promise<void>
    /** P0-4：重开会话后把两个计数清零（配合 bumpRebuildCounter 形成周期）。 */
    resetRebuildCounters(employeeId: string, chatKind: EmployeeChatKind, sessionKey?: string): Promise<void>
}

// ---------------------------------------------------------------------------
// S11 持久 mailbox（员工间消息，照 agent-team 0.1.7「持久 mailbox」语义自建）
// ---------------------------------------------------------------------------

/** 邮件类型：chat=普通消息；task=任务派发（含 Lead 意图投喂）；notice=系统通知 */
export type MailboxKind = 'chat' | 'task' | 'notice'

/** 消息投递状态：queued=已落盘待投递；delivered=已投递（不再重投）。
 *  「queued − delivered = 待重投」即崩溃恢复判定（重启后 queued 重投，delivered 不重投）。 */
export type MailboxState = 'queued' | 'delivered'

/** dasep_mailbox 行（收件方粒度单投递；投递幂等由 markDelivered 保证） */
export interface MailboxMessage {
    id: string
    /** 收件方（员工 id；团队 mailbox 用 team:<teamId> 预留） */
    mailbox: string
    /** 发件方（员工 id；真人用 user:<userId>） */
    sender: string
    kind: MailboxKind
    /** JSON 消息体（内容由业务方定；字节上限 65536） */
    payload: string
    state: MailboxState
    createdAt: number
    deliveredAt: number | null
    /** 投递原子占位时间戳（ms）：非 null = 已被某次投递认领，防并发重复投喂；成功后置 delivered 并清空；失败/崩溃回滚为 null 等重投 */
    deliveryClaimedAt: number | null
    /** 投递重试计数（P2-2：对齐 lead_intent 的 attempts 机制，毒丸消息上限转死信） */
    deliveryAttempts: number
    /** 是否已转死信（投递超限，停止重投） */
    deadLetter: boolean
    /** 转死信时间戳（ms）；未转 null */
    deadLetteredAt: number | null
    /** T3：下次可重投时间戳（ms）；NULL = 立即可重投。未到期消息被恢复循环跳过（指数退避）。 */
    nextRetryAt: number | null
}

/** 入队入参 */
export interface MailboxEnqueueInput {
    mailbox: string
    sender: string
    kind?: MailboxKind
    payload: string
}

/** mailbox DAO 契约（实现层 dasep-storage；createMailboxStore(db)） */
export interface IMailboxStore {
    /** 入队：校验（收/发非空、payload JSON 可解析、字节≤65536、pending≤64）→ 事务落盘 queued → 返回 */
    enqueue(input: MailboxEnqueueInput): Promise<MailboxMessage>
    /** 取某收件方待投递消息（queued，按创建时间升序；= 崩溃恢复候选；T3：跳过 next_retry_at 未到期消息） */
    listPending(mailbox: string): Promise<MailboxMessage[]>
    /** 投递确认（幂等）：queued → delivered（返回 true=本次投递）；已 delivered → false（不重复投递） */
    markDelivered(id: string): Promise<boolean>
    /** 重启恢复候选：全部 queued 消息（崩溃时未投递的重新投递；已 delivered 自然排除；T3：跳过未到期消息） */
    pendingAfterRestart(): Promise<MailboxMessage[]>
    /** 某收件方消息历史（按创建时间倒序，limit 默认 100） */
    listByMailbox(mailbox: string, limit?: number): Promise<MailboxMessage[]>
    /** 某收件方当前 pending 数（≤64 上限校验用） */
    countPending(mailbox: string): Promise<number>
    /** 原子占位：把一条 queued 消息标记为「投递中」，返回是否本次成功占位（唯一赢家）；并发第二人拿不到占位 → 不重复投喂 */
    claimForDelivery(id: string): Promise<boolean>
    /** 回滚占位（投递失败）：delivery_claimed_at 清 null，消息留 queued 下轮重投 */
    resetClaim(id: string): Promise<void>
    /** 回收过期的「投递中」占位（崩溃残留）：清掉超过阈值仍未投递的占位，使其重新可被认领 */
    resetStaleClaims(olderThanMs: number): Promise<void>
    /** 租约心跳（T2，2026-10-31）：投喂进行中周期性刷新 delivery_claimed_at，防止长投喂被 resetStaleClaims 误判崩溃残留而重投（双投）。 */
    touchClaim(id: string): Promise<void>
    /**
     * P2-2：投递失败后记录一次重试；达到上限（cap）则置死信并停止重投，返回是否本次转为死信。
     * T3：未达上限时按指数退避设置 next_retry_at = now + nextRetryDelayMs（调用方按 attempts 计算），
     * 未到期消息被恢复循环跳过（避免 60s tick 空转烧完重试额度）；转死信时 next_retry_at 置 NULL。
     * 同一条消息只会计数一次（WHERE state='queued' AND dead_letter=0 保证已死信不再累加）。
     */
    recordDeliveryFailure(id: string, cap: number, nextRetryDelayMs: number): Promise<boolean>
    /**
     * F2（2026-10-31）死信可见：列死信（`dead_letter=1`）。不传 mailbox = 全库。
     * 死信此前只是「停止重投 + 一条 warn 日志」—— 消息静默消失，只能翻日志才知道丢了什么。
     */
    listDeadLetters(filter?: { mailbox?: string; limit?: number }): Promise<MailboxMessage[]>
    /** 按 id 取单条死信（仅 `dead_letter=1`）；用于重投前校验指向的任务是否还有效。 */
    getDeadLetter(id: string): Promise<MailboxMessage | undefined>
    /**
     * F2 死信重投：清死信标记 + 重试计数归零 + 清退避时间（消息仍 state='queued'），
     * 下一轮恢复循环会照常投递。返回是否命中（false = id 不存在或本来就不是死信）。
     */
    reviveDeadLetter(id: string): Promise<boolean>
    /**
     * F2 死信清理：把死信标为**已归档**（`dead_letter=2`）而不是物理删除 —— 消息体留作取证，
     * 但所有 `dead_letter = 0` 的调度/计数查询都会跳过它。返回归档条数。
     */
    purgeDeadLetters(filter?: { mailbox?: string }): Promise<number>
    /**
     * 单条死信删除（2026-12-09）：物理删除指定死信（仅 `dead_letter=1` 命中），
     * 与「全部归档」的保留取证语义不同，供真人确认无用后清理列表。返回是否删到。
     */
    deleteDeadLetter(id: string): Promise<boolean>
    /**
     * 删任务时连带清理指向这些任务的死信（2026-12-10）：任务已删掉后重投只是往空任务会话
     * 发一条谁也执行不了的消息。返回清理条数。
     */
    deleteDeadLettersByTaskIds(taskIds: readonly string[]): Promise<number>
}

// ---------------------------------------------------------------------------
// 群聊 FIFO 待办队列（2026-11-03 Router：忙时纯 @ 新需求入队，不打断当前轮）
// ---------------------------------------------------------------------------

/** 队列项状态：pending=已入队待投喂；delivered=已投进员工会话（DSH inbox 排队接续）。 */
export type InboxQueueState = 'pending' | 'delivered'

/**
 * dasep_employee_inbox_queue 行（群聊 FIFO 待办队列）。
 *
 * 语义：员工正在执行时，群里 @ 它的新需求**不建任务、不抢跑**——先落队列表 +
 * `session/prompt mode:'queue'` 追加进它正在跑的会话（DSH 自身的 FIFO 保证当前轮结束后
 * 按序接续）。队列表是**可见性层**：真人能看到「X 名下排了 N 条」，投喂成功即记 delivered。
 */
export interface InboxQueueItem {
    id: string
    teamId: string
    /** 目标员工（被 @ 且正在忙的那位）。 */
    employeeId: string
    /** 原始消息正文（投喂给员工时原样带上）。 */
    content: string
    senderName: string
    state: InboxQueueState
    createdAt: number
    deliveredAt: number | null
}

/** 入队入参 */
export interface InboxQueueEnqueueInput {
    teamId: string
    employeeId: string
    content: string
    senderName: string
}

/** 群聊 FIFO 待办队列 DAO 契约（实现层 dasep-storage；createInboxQueueStore(db)）。 */
export interface IInboxQueueStore {
    /** 入队（content 非空 ≤2000；返回落库行）。 */
    enqueue(input: InboxQueueEnqueueInput): Promise<InboxQueueItem>
    /** 某员工在某团队的 pending 数（入队回执「第 N 位」用）。 */
    countPending(teamId: string, employeeId: string): Promise<number>
    /** 团队队列视图（created_at 升序；state 可选过滤；面板展示用）。 */
    listByTeam(teamId: string, opts?: { state?: InboxQueueState; limit?: number }): Promise<InboxQueueItem[]>
    /** 标记已投喂（幂等；返回是否本次置位）。 */
    markDelivered(id: string): Promise<boolean>
    /** 批量标记已投喂（机会式排空：员工空闲判定后按员工+团队一把置位；返回置位数）。 */
    markDeliveredByEmployee(teamId: string, employeeId: string): Promise<number>
    /** 群聊删除后清队列（幂等；返回删除行数）。 */
    removeByTeam(teamId: string): Promise<number>
}

// ---------------------------------------------------------------------------
// S13 共享任务板（照 agent-team「共享任务板」语义：任务=完整版本化快照、
// blockedBy DAG、CAS expectedRevision、owner claim/释放/Lead 分配）
// ---------------------------------------------------------------------------

/** CAS 陈旧副本错误码：expectedRevision 与库内 revision 不符（并发覆盖被拒）。 */
export const TEAM_TASK_STALE_REVISION = 'TEAM_TASK_STALE_REVISION'

/** 团队任务状态机：pending（未开始/已释放）→ in_progress（带 owner）→ completed */
export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'dead_letter'

/** 团队任务执行检查点（S16：断点续跑/进度记录载体；JSON 落 dasep_task.checkpoint） */
export interface TeamTaskCheckpoint {
    /** 执行进度说明（模型/员工回写，如「已产出 3/10 份物料清单」） */
    note: string
    /** 阶段标记（员工自定义，如 step:3 或 section:contract） */
    stage?: string
    /** 记录时刻（ms epoch） */
    at: number
}

/** 一次执行的结果：跑通 / 模型错误 / 被叫停 / 输出被截断（NULL=还在跑）。 */
export type TaskAttemptOutcome = 'ok' | 'error' | 'stopped' | 'truncated'

/**
 * 任务的一次执行（`dasep_task_attempt` 行）。
 *
 * 用户口径（2026-11-26）：任务认领之后应该有**每一次执行的历史**——谁跑的、哪条会话、
 * 什么时候跑到什么时候、结果如何、失败原因是什么。`checkpoint`/`last_error` 是单值字段，
 * 新一轮一写就盖掉上一轮，所以历史必须单独 append-only 存。
 */
export interface TaskAttempt {
    id: string
    taskId: string
    /** 当次执行负责人（NULL=人工/系统触发） */
    employeeId: string | null
    /** 当次执行的 DSH 会话 id（审计页据此展开「模型调用过程」） */
    sessionId: string | null
    /** 同任务内第几次执行（1 起） */
    attemptNo: number
    startedAt: number
    /** NULL = 还在跑 */
    endedAt: number | null
    /** NULL = 还在跑 */
    outcome: TaskAttemptOutcome | null
    error: string | null
    /** claim=认领开工 / retry=自动重试 / redispatch=重派 */
    source: string
}

/** dasep_task 行（任务=完整版本化快照；owner 不自动释放，显式 release） */
export interface TeamTask {
    id: string                      // UUID 主键（系统生成）
    teamId: string                  // 团队 UUID（外键）
    title: string
    description: string | null
    status: TeamTaskStatus
    ownerId: string | null          // 员工 UUID（claim/Lead 分配后；completed 保留作完成记录）
    blockedBy: string[]             // 前置任务 id（UUID）列表 → DAG
    writeScopes: string[]           // 写作用域（重叠警告预留，S15 TaskRouter 用）
    revision: number                // CAS 版本号（每次变更 +1）
    /** S16：执行检查点（进行中任务的断点续跑信息；null=无进度记录） */
    checkpoint: TeamTaskCheckpoint | null
    /** S16：失败重试计数（taskProgress failed 时 +1；重试/释放不清零） */
    retryCount: number
    /** S16：最近一次失败归因（瞬态可重试 vs 业务失败不重试；null=无失败记录） */
    lastError: string | null
    /**
     * 幂等来源键（2026-10-29）：`(teamId, sourceKey)` 唯一。
     *
     * 用于「同一条 Lead 意图被重复消费时不重复建任务」—— 消费者在 `markDone` 之前抛异常
     * 会整段重跑（attempts<3 时下轮重试），此前每跑一次就多一套子任务。
     * null = 人工/普通工具创建的任务（无幂等键，允许同名）。
     */
    sourceKey: string | null
    /**
     * 叫停时刻（ms epoch；null = 未被叫停）。
     *
     * 2026-11-07 终态分离：`status` 已直接落 `'cancelled'`（V3 重建表放宽了 CHECK），
     * `completed` 现在**只代表真完成**。本列保留：① 旧库迁移时兼容旧前端的渲染判据；
     * ② 记「哪一刻被叫停」这个时间点（status 只说结果、不说时间）。
     */
    cancelledAt: number | null
    /**
     * S34 SLA 看门狗：进入 in_progress 的时刻（ms epoch；NULL=未认领/已释放）。
     * 作为心跳起点（startedAt）；任何写操作都会刷新 updated_at（= lastProgressAt/lastOutputAt）。
     */
    claimedAt: number | null
    /** S34：最近一次 SLA 评级（ok/stale/overdue；NULL=未评估/已结算）。 */
    slaState: WatchLevel | null
    /** S35 容错闭环：死信标记（1=重试耗尽/业务失败，需人工介入；0=否）。 */
    deadLetter: number
    /**
     * F5（2026-10-31）SLA 回收次数：同一任务被看门狗回收（release 回 pending）的累计次数。
     * 用于「回收冷却」（原负责人短期内不得再认领，阻断 认领→超时→回收→立刻再认领 死循环）
     * 与「连续回收升级人工」（达上限即置 deadLetter）。
     */
    reclaimCount: number
    /** F5：最近一次被回收的时刻（ms epoch；null = 从未回收）。 */
    lastReclaimedAt: number | null
    /** F5：最近一次被回收时的负责人（冷却只约束这个人；换人接手不受限）。 */
    lastReclaimOwnerId: string | null
    /**
     * 交付验收（2026-11-01）：null = 不走验收（旧行为 / 验收关闭 / 尚未交付）。
     *
     * 为什么是列而不是一种 `status`：验收期间员工确实还在岗 / 在等人点头，`status`
     * 该是 in_progress 就还是 in_progress —— 这是**叠在执行态上的一层标注**，不是状态迁移。
     * （2026-11-07 起 status 的 CHECK 已放宽到 5 值，但理由没变：验收不是终态。）
     *
     * 组合读法：
     *   `status='in_progress' && reviewState==='submitted'` → **待验收**（等真人点头，SLA 不催）
     *   `status='completed'   && reviewState==='accepted'`  → 验收通过完结
     *   `status='in_progress' && reviewState==='rejected'`  → 被打回，员工继续改
     */
    reviewState: TeamTaskReviewState | null
    /** 交付时刻（ms epoch）；打回后清空 —— 重新交付时重新计时。 */
    submittedAt: number | null
    /** 验收时刻（人工点头或超时自动通过）。 */
    reviewedAt: number | null
    /** 验收人：`user:<uuid>` / `employee:<uuid>` / `system:timeout`（超时自动通过，不伪装成人工）。 */
    reviewedBy: string | null
    /** 验收意见；打回时是原因（会原样转给员工，别写只有自己看得懂的话）。 */
    reviewNote: string | null
    /**
     * 交付小结（2026-11-09）：员工 `task_complete` 时写的「产出物/结论/交付位置」。
     *
     * 此前只写进 `checkpoint.note`，下一次 `task_progress` 就把它覆盖掉了 —— 任务结案后
     * 想回溯「这条到底交了什么」只能翻聊天记录。落成独立列后：验收人点头时看得见、
     * 任务轴/汇总可读、管家收口有据可依。`release`（交付作废）会清空，打回保留（返工要看上次交了什么）。
     */
    resultSummary: string | null
    /**
     * 待认领老化催办时刻（2026-11-09，L5）：SLA 只管 in_progress，`pending` 任务无人认领时
     * 没有任何一环会出声。巡检每秒/每轮回扫 `pending` 并按本列节流（每 `escalateMs` 催一次）。
     * NULL = 从未催过（含新任务与老库）。
     */
    pendingNudgeAt: number | null
    /**
     * 派发确认（2026-11-01）：`null` = 无需确认 / 已放行（旧行为）；`proposed` = 待真人确认派发；
     * `approved` = 已确认放行（可以认领）；`rejected` = 被驳回（任务已作废，等同叫停）。
     *
     * 为什么还是「列」：`status` 只有 pending/in_progress/completed 三态且 CHECK 不能放宽。
     * 而「待批准」在语义上就是 `status='pending'` 的一个前置子态 —— 任务确实还没开工，
     * 只是**不许现在开工**。用列叠标注，和 `reviewState`、`cancelledAt` 是同一套做法。
     *
     * 组合读法：
     *   `status='pending' && dispatchState==='proposed'` → **待派发**（等真人点头，SLA 不催、员工看不见）
     *   `status='pending' && (dispatchState===null || 'approved')` → 可认领/已投喂
     */
    dispatchState: TeamTaskDispatchState | null
    /**
     * 求助等待（2026-11-01）：`waiting` = 执行者卡住、把问题抛给 Lead/真人，任务**挂起等答复**。
     *
     * 为什么必须有这个态：员工发 `teammate_message` 问完就继续"安静地等"，任务仍是
     * `in_progress`，SLA 看门狗 60s 一轮照样按 `updated_at` 判停滞 → 催他「请回报进度」。
     * 他其实在等人回话，被催的是完全没有意义的一句，还顺手把 `sla_state` 从 ok 翻成 stale。
     * 所以等待必须是**显式状态**：SLA 跳过它、完成后要恢复、无人答复要有兜底。
     *
     * 还是「列」不是第四种 status：等待期间任务确实在 in_progress（人还在岗、会话还开着），
     * 只是「现在不该催他」—— 和 `reviewState`（等人点头）、`dispatchState`（等人放行）同构。
     */
    askState: TeamTaskAskState | null
    /** 求助正文（原样给答复方看；答复后清空）。 */
    askQuestion: string | null
    /** 求助时刻（ms epoch）；答复时按这段时长**顺延** `claimedAt`（等待不该算在员工头上）。 */
    askedAt: number | null
    /** 被问对象：`lead` = 已投递给团队 Lead（自动闭环）/ `human` = 降级给真人（真人不答就真卡住）。 */
    askedTo: TeamTaskAskTo | null
    /**
     * 任务↔会话隔离（2026-11-04）：任务是在**哪种会话**里被派出来的。
     * - `'chat'`：员工单聊（originKey = 员工 id）—— 派发/进度/完成播报不进任何群，任务列表只在来源单聊出现；
     * - `'team'`：团队群聊（originKey = teamId）—— 播报进该群（旧行为）；
     * - `'task'`：任务会话里再派生（originKey = taskId）；
     * - `null`：人工在任务板/RPC 建的（无来源会话；任务板可见，聊天侧会话任务列表不展示）。
     */
    originKind: 'chat' | 'team' | 'task' | null
    /** 来源会话键（与 originKind 配对；originKind 为 null 时本字段也为 null）。 */
    originKey: string | null
    /**
     * 转派 / 协办标记（2026-11-22）：
     * - `'forward'`：任务被员工 `task_delegate` 转派给同事（负责人换人，任务 id 不变）；
     * - `'assist'`：为别人的任务新建的协办子任务；
     * - `null`：普通任务。
     */
    delegateKind: 'forward' | 'assist' | null
    /** 协办子任务指向的原任务 id（仅 assist 有值；forward 不挂）。 */
    parentTaskId: string | null
    /** 最近一次转派前的负责人（forward 用；UI 标「由 X 转交」）。 */
    delegatedFromOwnerId: string | null
    /**
     * 指派来源（2026-12-01）：决定「员工说接不了」时能不能拒接改派。
     *
     * - `human-direct`：真人在群聊里 @ 指派（明确授权）；
     * - `human-board`：真人在任务板/任务详情里指派；
     * - `employee`：管家或数字员工用 `task_assign` 派下来的；
     * - `null`：存量任务（改列之前建的），按「不许拒接」处理 —— 历史数据不动，口径从宽。
     */
    assignSource: 'human-direct' | 'human-board' | 'employee' | null
    /**
     * 2026-12-03：本任务依据的「历史任务引用」id 列表（群聊 # 引用的任务）。
     * 与 `blockedBy` 不同：这是**材料溯源**，不构成执行依赖（被引任务通常已完成）。
     * 空数组 = 普通任务；老库补列前也是空数组。
     */
    sourceRefTaskIds: string[]
    createdAt: number
    updatedAt: number
    /**
     * 最近一次**真实活动**时刻（2026-11-07 心跳拆分）：员工回话、`task_report` 进度汇报、
     * 交付、状态变更都会刷。SLA 看门狗只盯这一列，不再拿 `updatedAt` 同时冒充
     * 「进度」和「产出」两个信号 —— 那是「人明明回了话却还被催」的根因。
     */
    activityAt: number
    /**
     * 最近一次 `status` 列真的变化时刻（审计用）。看门狗写 `sla_state`、员工回话、
     * 改标题换负责人都**不刷**它：那些不是状态迁移。
     */
    stateChangedAt: number
}

/** 求助等待态（见 `TeamTask.askState`）。 */
export type TeamTaskAskState = 'waiting'

/** 被问对象（见 `TeamTask.askedTo`）。 */
export type TeamTaskAskTo = 'lead' | 'human'

/** 派发确认态（见 `TeamTask.dispatchState`）。 */
export type TeamTaskDispatchState = 'proposed' | 'approved' | 'rejected'

/** 交付验收态（见 `TeamTask.reviewState`）。 */
export type TeamTaskReviewState = 'submitted' | 'accepted' | 'rejected'

/** 创建任务入参（创建即指定 team；ownerId 可空=待 claim） */
export interface TeamTaskInput {
    teamId: string
    title: string
    description?: string | null
    /** Lead 分配/创建即指定 owner（可空=待 claim） */
    ownerId?: string | null
    /** 前置任务 id（必须存在且同团队） */
    blockedBy?: string[]
    writeScopes?: string[]
    /**
     * 幂等来源键（可选）：同团队内重复 create 同一个 sourceKey → **返回既有任务**，不新建。
     * 供「可重试的自动化消费者」用（如 Lead 意图：`lead-intent:<intentId>:<序号>`）。
     */
    sourceKey?: string
    /**
     * 派发确认（2026-11-01）：`'proposed'` = 建完先停在「待真人确认」，不许认领/投喂。
     *
     * 只由 `task_assign` 在「派发确认」开着时传 —— 别的建任务路径（@员工、人工建单、Lead 意图）
     * 不传 = 老的「建了就能认领」行为。为什么不在 DAO 里读配置：DAO 保持零配置依赖（可单测），
     * 闸门放在调用方，读不到设置的最坏结果是「没拦住」，而不是「全站任务都认领不了」。
     */
    dispatchState?: 'proposed'
    /**
     * 来源会话绑定（2026-11-04，任务↔会话隔离）：创建方会话的种类与键。
     * 由 `task_assign`（按执行会话推导）与群聊直派（('team', teamId)）传入；
     * 人工在任务板建不传 = null。见 `TeamTask.originKind` 注释。
     */
    originKind?: 'chat' | 'team' | 'task'
    originKey?: string
    /** 转派/协办标记（2026-11-22）：assist 子任务 / forward 转派任务。 */
    delegateKind?: 'forward' | 'assist'
    /**
     * 指派来源（2026-12-01）：谁把这条活派给 owner 的。
     *
     * 决定拒接语义 —— 真人指派（群聊 @ / 任务板）必须执行；只有管家/数字员工派的
     * （`'employee'`）才允许员工说「接不了」并改派。不传 = NULL（存量/未知，按不许拒接处理）。
     */
    assignSource?: 'human-direct' | 'human-board' | 'employee'
    /** 协办子任务指向的原任务 id（assist 用）。 */
    parentTaskId?: string
    /** 转派前的负责人（forward 用，记录「由谁转交」）。 */
    delegatedFromOwnerId?: string
    /** 来源引用任务 id（材料溯源，不是执行依赖；DAO 校验同团队 UUID，脏值丢弃）。 */
    sourceRefTaskIds?: string[]
}

/** 更新补丁（CAS：只覆盖显式给的字段；不更新 status/owner——状态迁移走 claim/release/complete） */
export interface TeamTaskPatch {
    title?: string
    description?: string | null
    blockedBy?: string[]
    writeScopes?: string[]
    /**
     * 换负责人（2026-11-01，`task_update` 用）：草案期发现「这活该给另一个人」时改这一列。
     *
     * ⚠️ 只有**未开工**的任务能换（调用方守卫，store 不判 status —— 它只管写）。
     * 开工后换人 = 把一条 `in_progress` 的任务挂到另一个人名下，前一个人还在写文件，
     * 两个人会同时动同一个工作目录。
     */
    ownerId?: string
    /** 转派前的负责人（2026-11-22，`task_delegate` forward 换派时写；UI 标「由 X 转交」）。 */
    delegatedFromOwnerId?: string
    /** 转派标记（2026-11-22，forward 换派时把任务标成 `'forward'`）。 */
    delegateKind?: 'forward'
}

/** 进度/失败补丁（S16 taskProgress：CAS 保护，status 不变；只写 checkpoint/失败归因） */
export interface TeamTaskProgressPatch {
    /** 覆盖执行检查点（null 清空；undefined 不动） */
    checkpoint?: TeamTaskCheckpoint | null
    /** 标记失败：last_error=原因 + retry_count+1（status 不动，可继续重试/释放） */
    failed?: { reason: string }
}

/** 团队聊天室消息（S18：协作消息进 SQLite dasep_chat_message，不走 DSH 会话双写；单聊仍走 DSH） */
export interface ChatMessage {
    id: string                       // UUID 主键（系统生成）
    teamId: string                    // 团队 UUID（外键）
    senderKind: 'employee' | 'human'  // 发件人类型
    senderId: string                  // 员工 UUID 或 user:<uuid>（真人）
    senderName: string                // 发件人显示名（快照，防员工改名后历史失真）
    content: string                   // 正文（≤2000 字）
    /** 本批任务 id（2026-10-31）：仅 `task_assign` 派发播报有；空数组 = 普通消息 */
    taskIds: string[]
    /**
     * 本轮模型请求摘要（2026-11-08「复制元数据」）：provider/model/usage/耗时。
     * 只有员工自然语言回复回写时带；真人消息、系统回执、老库数据为 null。
     * 形状见 `@dasep-ai/common` 的 `MessageModelRequest`（后端落库 / 前端解析同源）。
     */
    modelRequest?: MessageModelRequest | null
    createdAt: number                 // ms epoch
}

/** 聊天室查询游标（before：以消息 id 为游标取更早消息；按 created_at 升序返回） */
export interface ChatListOptions {
    /** 取早于此消息 id 的更早消息（不含 itself；首屏不传=取最近） */
    before?: string
    /**
     * 取晚于此消息 id 的**更新**消息（不含 itself；增量轮询用）。
     * 与 `before` 互斥：同时传时 `before` 优先（历史分页语义）。
     */
    after?: string
    /** 返回条数上限（默认 50；≤200） */
    limit?: number
}

/** 团队聊天室 DAO 契约（实现层 dasep-storage；createChatStore(db)） */
export interface IChatMessageStore {
    /**
     * 发送：校验 team 存在、content 非空 ≤2000、employee sender 须存在且 active（human 须 user:<uuid> 前缀）。
     *
     * @param options.allowInactiveSender 放行「已停用但这一轮是停用前就在跑」的员工发言
     *   （2026-10-31 停用口径：停用=禁言，不打断已在跑的那一轮，回复不能丢）。
     *   只有 `employee-reply` 的停用宽限窗口会传 true；其余路径一律不带，停用员工照旧发不出话。
     */
    send(
        input: {
            teamId: string
            senderKind: 'employee' | 'human'
            senderId: string
            senderName: string
            content: string
            /**
             * 本批任务 id（可选）：`task_assign` 的派发播报带上这次派出的任务，
             * 群聊窗口据此渲染「本次任务拆分」卡片。其它消息不传（= NULL）。
             */
            taskIds?: string[]
            /**
             * 本轮模型请求摘要（2026-11-08）：只有员工自然语言回复回写 (`flushEmployeeReplyToChat`)
             * 会带，随行写 `model_json`；其它路径不传（= NULL）。前端「复制元数据」读它。
             */
            modelRequest?: MessageModelRequest | null
        },
        options?: { allowInactiveSender?: boolean },
    ): Promise<ChatMessage>
    /** 团队消息（created_at 升序 = 聊天时间线；before 游标分页） */
    listByTeam(teamId: string, options?: ChatListOptions): Promise<ChatMessage[]>
    /**
     * 批量删除（2026-11-01 群聊多选删除）：只删 `team_id` 匹配的行（防跨群误删），
     * 不存在的 id 幂等跳过；返回实际删除条数。群聊消息落 SQLite 纯文本，
     * 没有工具调用/模型上下文需要级联 —— 硬删行即完整语义。
     */
    removeMany(teamId: string, ids: readonly string[]): Promise<number>
    /**
     * 按 id 批量取消息（created_at 升序时间线；P0-2 群聊历史摘要器取「新增历史」内容用）。
     * 非法/不存在的 id 幂等跳过（不抛）；空输入返回空数组。
     */
    getByIds(teamId: string, ids: readonly string[]): Promise<ChatMessage[]>
}

/** 团队历史摘要缓存行（P0-2：超窗历史 LLM 摘要的持久缓存；表 dasep_team_digest，PK = team_id）。 */
export interface TeamDigestRow {
    /** 团队 UUID */
    teamId: string
    /** 已纳入摘要的最新历史消息 id（窗口起点之前的最后一条历史；增量判定的边界） */
    digestUntilId: string
    /** 摘要文本（渲染时再按 summary.maxChars 截断） */
    summary: string
    /** 最近一次更新（ms epoch） */
    updatedAt: number
}

/** 团队历史摘要缓存 DAO 契约（实现层 db/team-digest-store.ts；createTeamDigestStore(db)） */
export interface ITeamDigestStore {
    get(teamId: string): Promise<TeamDigestRow | undefined>
    /** 整行覆盖（幂等；冲突即更新，供窗口滑动后的增量演进） */
    upsert(row: TeamDigestRow): Promise<void>
    /** 删除缓存行（群聊消息被删后置失效；幂等）。摘要只是投喂提示词素材，删了下次投喂重建。 */
    invalidate(teamId: string): Promise<void>
}

/** 会议发言者（员工 UUID 或真人 user:<uuid>；真人投票/发言同走 transcript）。 */
export type MeetingSpeakerKind = 'employee' | 'human'

/** 会议单条发言（transcript 元素，seq 单调递增）。 */
export interface MeetingTranscript {
    id: string                    // UUID
    meetingId: string             // 会议 UUID
    seq: number                   // 发言序号（1 起单调）
    round: number                 // 发言所在轮次（≥1）
    speakerKind: MeetingSpeakerKind
    speakerId: string             // 员工 UUID 或 user:<uuid>
    speakerName: string
    content: string               // 发言正文
    createdAt: number
}

/** 会议纪要（close 时产出；summary 主持人提供或纯函数确定性生成）。 */
export interface MeetingSummary {
    agenda: string                // 议题
    conclusion: string | null     // 结论/共识（可空 = 未达成共识）
    actionItems: MeetingActionItem[]
}

/** 行动项（从 transcript 确定性提取：标注「行动项/行动/TODO/Action」行；@成员名 归属）。 */
export interface MeetingActionItem {
    owner: string | null          // 归属（员工名/真人名；无标记为 null = 主持人分配）
    task: string
}

/** 会议策略（创建时快照到 dasep_meeting.meeting_policy）。 */
export interface MeetingPolicy {
    maxRounds?: number            // 轮次上限（默认 3）
    minAgree?: number             // 共识所需最少「同意/无异议」人数（默认 2）
    allowVote?: boolean           // 是否允许表决（true 时「表决: 同意/反对」计数入共识判定）
}

/** 会议（团队会议室，S19）。 */
export interface Meeting {
    id: string                    // UUID
    teamId: string                // 团队 UUID
    title: string
    agenda: string
    status: 'open' | 'closed'
    round: number                 // 当前轮次（respond 推进）
    meetingPolicy: MeetingPolicy  // 策略快照
    summary: MeetingSummary | null // close 后产出
    createdAt: number
    closedAt: number | null
}

/** 会议 DAO 契约（实现层 dasep-storage；createMeetingStore(db)）。 */
export interface IMeetingStore {
    /** 开会：校验 team 存在、title/agenda 非空；策略默认 { maxRounds:3, minAgree:2, allowVote:false } */
    create(input: { teamId: string; title: string; agenda: string; meetingPolicy?: MeetingPolicy }): Promise<Meeting>
    /** 会议详情（含 transcript 升序） */
    get(id: string): Promise<{ meeting: Meeting; transcript: MeetingTranscript[] } | undefined>
    /** 团队会议列表（createdAt 降序，新会在前；供会议室面板选择） */
    listByTeam(teamId: string): Promise<Meeting[]>
    /** 发言：校验会议 open、speaker 合法（employee 须 active 且是团队成员 / human 须 user:<uuid> 且是团队成员）；round 取会议当前轮 */
    respond(input: {
        meetingId: string
        speakerKind: MeetingSpeakerKind
        speakerId: string
        speakerName: string
        content: string
    }): Promise<MeetingTranscript>
    /** 推进轮次（round+1；须 open；round 已达 maxRounds → 拒绝，提示先 close） */
    advanceRound(id: string): Promise<Meeting>
    /**
     * 表决（S21 真人参与③）：会议策略 allowVote=true 时成员投「同意/反对/弃权」，
     * 自动写 transcript 表决行（`表决: <vote>`，round=当前轮）。须 open；非表决会 → 拒绝。
     */
    vote(input: {
        meetingId: string
        speakerKind: MeetingSpeakerKind
        speakerId: string
        speakerName: string
        vote: 'agree' | 'disagree' | 'abstain'
    }): Promise<MeetingTranscript>
    /**
     * 收会：open→closed；summary 缺省用确定性 buildMeetingSummary（结论 = 末轮「结论」行
     * 或「表决」统计；行动项 = extractActionItems）。须 open；空 transcript 允许（纪要结论空）。
     */
    close(id: string, summary?: MeetingSummary | null): Promise<Meeting>
}

/** 任务板 DAO 契约（实现层 dasep-storage；createTaskBoardStore(db)） */
export interface ITaskBoardStore {
    /**
     * 创建任务：校验 team 存在、owner 存在且 active、blockedBy 存在且同团队、maxTasks=256；revision=1。
     * 带 `sourceKey` 时**幂等**：同团队已有该 sourceKey → 直接返回既有任务（不新建、不报错）。
     */
    create(input: TeamTaskInput): Promise<TeamTask>
    /** 按幂等键取任务（无则 undefined）。 */
    findBySourceKey(teamId: string, sourceKey: string): Promise<TeamTask | undefined>
    /** 读任务；无记录返回 undefined */
    get(id: string): Promise<TeamTask | undefined>
    /** 团队任务列表（按 created_at 升序；= 任务板投影） */
    listByTeam(teamId: string): Promise<TeamTask[]>
    /** P1-2：多团队批量拉取（IN 查询；空数组返回空）；用于任务板按团队扇出收敛为单次调用 */
    listByTeams(teamIds: string[]): Promise<TeamTask[]>
    /**
     * 按 id 批量取（IN 查询；非法/空 id 静默丢弃，未知 id 不存在于结果里）。
     *
     * 用途：聊天窗口的「本次任务拆分」卡片 —— 卡片锚定的是**某一次 `task_assign` 调用派出的
     * 那几条任务**（id 从工具返回正文里取），与「我是不是这些团队的 Lead」解耦：
     * 团队负责人改过、或历史卡片所在团队已变，卡片依然能显示那批任务的最新状态。
     */
    listByIds(ids: string[]): Promise<TeamTask[]>
    /**
     * P1-4：该员工名下仍在执行的任务数（status='in_progress' 且未取消）。
     * 停用前置校验用——有活在飞时不允许停用（否则任务会被静默吊死，SLA 一路告警）。
     */
    countInProgressByOwner(employeeId: string): Promise<number>
    /** 更新（CAS）：expectedRevision 不符 → 抛 TEAM_TASK_STALE_REVISION（陈旧副本被拒） */
    update(id: string, expectedRevision: number, patch: TeamTaskPatch): Promise<TeamTask>
    /** 认领（CAS）：pending → in_progress + ownerId（已被他人持有/completed → 抛状态机错误） */
    /**
     * 2026-12-07：per-call 冷却豁免。F5 回收冷却默认拦「原负责人在冷却窗口内再认领」，
     * 但 **主动改派**（Lead @ 原负责人 / 改派意图超时兜底退回原负责人）是明确决策，
     * 不该被防自动死循环的闸门拦死 —— 调用方传 bypassReclaimCooldown=true 豁免。
     */
    claim(id: string, expectedRevision: number, employeeId: string, callOpts?: { bypassReclaimCooldown?: boolean }): Promise<TeamTask>
    /** 释放（CAS）：in_progress → pending + ownerId=null（owner 不自动释放，显式 release；检查点/失败归因保留作重试上下文） */
    release(id: string, expectedRevision: number): Promise<TeamTask>
    /**
     * 改派（2026-11-01）：换负责人（CAS；`pending` 与 `in_progress` 都允许）。
     *
     * 为什么不复用 `update({ ownerId })`：那三个副作用少一个都会把改派变成坑 ——
     *   ① `claimed_at` 重置（仅 in_progress）：新人从接手那刻开始计时。沿用前任的耗时，
     *      他一接手就可能 overdue 被回收 —— 「接手即背锅」是最快让人不敢用改派的方式；
     *   ② 清 `ask_*` 四列：那条求助是**前任**问的，换人之后没人会去答。留着会出现
     *      「新人 + 任务还在等答复」，SLA 继续跳过，谁都不催，任务静默停住；
     *   ③ 待验收（`review_state='submitted'`）**拒绝**改派：活已经交完了，换执行人没有意义。
     *      要换就先打回（打回本身会清交付态、刷新计时），再改派。
     */
    reassign(
        id: string,
        expectedRevision: number,
        newOwnerId: string,
        /** 新的指派来源（2026-12-01）；不传 = 保持原值（旧调用方语义不变）。 */
        assignSource?: 'human-direct' | 'human-board' | 'employee',
    ): Promise<TeamTask>
    /**
     * F5（2026-10-31）SLA 回收：release 回 pending 的同时记一笔回收（reclaim_count+1、
     * last_reclaimed_at=now、last_reclaim_owner_id=原负责人），供冷却与升级判定使用。
     * 与 `release` 分开而不是合并成参数：人工 release（员工主动放弃）不该被算作一次回收，
     * 否则正常协作也会把人锁进冷却。
     */
    recordReclaim(id: string, expectedRevision: number): Promise<TeamTask>
    /** 完成（CAS）：pending 或 in_progress → completed（owner 保留作完成记录）；带 summary 时落 `resultSummary` */
    complete(id: string, expectedRevision: number, summary?: string): Promise<TeamTask>
    /**
     * 交付验收（2026-11-01）：in_progress + 未交付 → `reviewState='submitted'`（status 不动）。
     *
     * 为什么不直接 completed：员工说「做完了」和活真的合格是两件事。交付只登记
     * 「活我交了、小结在这」，是否结算由人点头（`acceptReview`）或打回（`rejectReview`）。
     * 打回后再次交付 = 又一次 submit（submitted_at 重新计时）。
     *
     * `summary`（2026-11-09）：写进 `result_summary` 列（供验收人/任务轴/管家汇总读取）。
     * 不传 = 不动该列（历史调用点行为不变）。
     */
    submit(id: string, expectedRevision: number, summary?: string): Promise<TeamTask>
    /**
     * 验收通过（CAS）：待验收 → completed + `reviewState='accepted'`。
     *
     * 依赖解锁/完成播报等副作用与 `complete` 完全一致 —— 由实现层共用同一段收尾，
     * 不在这里复制一份（否则「验收通过」和「直接完成」迟早会走出两种行为）。
     */
    acceptReview(id: string, expectedRevision: number, by: string, note?: string): Promise<TeamTask>
    /**
     * 打回（CAS）：待验收 → `reviewState='rejected'`，status 退回 in_progress 继续做。
     *
     * 三件事必须一起发生，否则会出现「任务看着打回了但员工不知道」：
     *   ① `review_note` 写原因（会原样转给员工）；
     *   ② `last_error` 记同一原因（面板与 SLA 归因都能看到）；
     *   ③ `claimed_at` 刷新为现在 —— 打回等于重新派活，责任时钟要从这一刻重新算，
     *      否则一个已跑了两小时的任务打回后会立刻被判 overdue。
     * 不动 `retry_count`：那是「失败重试」计数（喂给死信判定），打回属于正常的返工循环，
     * 混进去会让「改了三版」被当成「失败三次」直接进死信。
     */
    rejectReview(id: string, expectedRevision: number, by: string, reason: string): Promise<TeamTask>
    /** 待验收列表（按交付时刻升序 = 等得最久的排前面）；超时自动通过与面板列表共用它。 */
    listPendingReview(limit?: number): Promise<TeamTask[]>
    /**
     * 待派发列表（2026-11-01）：`dispatch_state='proposed'` 的任务，按创建时间升序。
     *
     * 这就是「派发确认」那道闸前排队的一队任务 —— 真人看完点头才变成可认领。
     * 按 created_at 升序（不是 submitted_at）：先提的应该先被看到。
     */
    /**
     * 待真人确认派发的任务（`dispatch_state='proposed'`）。
     *
     * @param limit 上限（缺省 100，封顶 200）
     * @param teamId 只取该团队（2026-12-01：群聊侧的待确认条要按当前团队拉，
     *   否则 A 群里会显示 B 群待派的活）
     */
    listPendingDispatch(limit?: number, teamId?: string): Promise<TeamTask[]>
    /**
     * 批准派发（CAS）：`proposed` → `approved`，**status 一动不动**（仍是 pending）。
     *
     * 为什么要先分两步（批准 / 认领投喂）：批准之后还有「前置任务没完成」的情况 ——
     * 这时候只该放行、不该开工（开了就跑成并行，串行链就废了）。所以批准只管摘闸，
     * 认领与投喂留在调用方按 `blockedBy` 判断。
     */
    approveDispatch(id: string, expectedRevision: number): Promise<TeamTask>
    /**
     * 驳回派发（CAS）：`proposed` → `rejected` + status 置 `cancelled` + `cancelled_at` 标记。
     *
     * 为什么直接作废而不是「退回让 Lead 改改再提」：没批准的任务在系统里等于**不存在**，
     * 让它以 pending 挂着会被候选池/看板当成「待开工」，看起来像员工迟不动手。
     * 叫停语义（`cancelled_at`）正好表达「这张单被否了」，原因写进 checkpoint 与 last_error 留痕。
     *
     * 操作人不在入参里：这是 DAO，不认识 user/employee 身份；谁驳的由调用方记审计。
     */
    rejectDispatch(id: string, expectedRevision: number, reason?: string): Promise<TeamTask>
    /**
     * 求助挂起（CAS）：`in_progress` 任务置 `ask_state='waiting'` + 记问题/时刻/对象。
     *
     * **不动 `status`、不动 `claimed_at`**：等待期间人还在岗，只是「不该被催」。
     * 时长补偿放在 `answerAsk` 做（顺延 claimedAt），因为等待多久要等答复那一刻才知道。
     *
     * 允许重复调用（覆盖问题）：员工补充信息时比分两次提问更自然，也不会留下两条待答。
     */
    ask(id: string, expectedRevision: number, question: string, askedTo: TeamTaskAskTo): Promise<TeamTask>
    /**
     * 答复并恢复（CAS）：清等待态 + **顺延 `claimed_at`**（把等待这段剔除，否则等了两天的任务
     * 一恢复就被判 overdue 回收）。
     *
     * 答复正文不进任务表（没有存它的列，也不该塞进 review_note 那种验收字段）——
     * 它走 mailbox 投给员工，员工会话与群聊里都有据可查。
     */
    answerAsk(id: string, expectedRevision: number): Promise<TeamTask>
    /** 等待答复中的任务（按 asked_at 升序；超时兜底与面板统计共用）。 */
    listWaitingAsk(limit?: number): Promise<TeamTask[]>
    /**
     * 叫停（CAS）：pending 或 in_progress → **独立终态 `cancelled`**（2026-11-07）+ `cancelled_at`
     * 标记（reason 记入 checkpoint）。此前复用 completed，导致统计 / 看板 / 工具层把「放弃」
     * 算成「做完」；现在 completed 只代表真完成。
     * 与 `complete` 的区别：① 终态值不同；② 不要求 owner 是调用者（Lead 叫停别人的任务）；
     * ③ 不该再被 claim —— 终态天然不可 claim（claim 只接受 pending）。
     */
    cancel(id: string, expectedRevision: number, reason?: string): Promise<TeamTask>
    /** S16：进度/失败记录（CAS；status 不动，只写 checkpoint / last_error+retry_count；幂等=以 revision 保护） */
    progress(id: string, expectedRevision: number, patch: TeamTaskProgressPatch): Promise<TeamTask>
    /** 删除任务（级联 blockedBy 引用由调用方清理——本 DAO 不自动重写其他任务） */
    remove(id: string): Promise<boolean>
    /**
     * S34 SLA 看门狗（助理）：列出需评估的 in_progress 任务（owner 非空），按 updated_at 升序（最久未动优先）。
     * 看门狗每轮扫描此集合，对每个任务调 evaluateWatchLevel 分类。
     */
    listInProgressForSla(limit?: number): Promise<TeamTask[]>
    /**
     * S34 SLA 看门狗（助理）：写最近评级（不看 revision，看门狗独占该列；不刷新 updated_at 以免污染心跳信号）。
     * 仅对未结算任务（pending/in_progress）生效。
     */
    setSlaState(id: string, state: WatchLevel): Promise<boolean>
    /** S35 容错闭环：扫描待闭环任务（in_progress + 有 last_error + 未死信，按 updated_at 升序）。 */
    listForFaultLoop(limit?: number): Promise<TeamTask[]>
    /**
     * L5（2026-11-09）：**待开工老化扫描** —— pending 且已存在超过 `olderThanTs` 的任务
     * （含 `dispatch_state='proposed'` 的等批准任务）。按 created_at 升序，供 supervisor tick
     * 催办：proposed → 提醒真人确认；已批准却仍是 pending → 说明投喂失败/员工没接到，重新派工。
     *
     * 上层用 `pending_nudge_at` 节流（同一任务 N 分钟内只催一次），避免每 tick 刷群。
     */
    listStalePending(olderThanTs: number, limit?: number): Promise<TeamTask[]>
    /** L5：记录一次催办时刻（节流用；不影响 revision / activity_at，纯旁路列）。 */
    markPendingNudge(id: string, at: number): Promise<boolean>
    /** S35 容错闭环：置死信（dead_letter=1 + status='dead_letter'；仅未结算任务可写）。 */
    markDeadLetter(id: string, reason: string): Promise<boolean>
    /**
     * 2026-12-07 真人「引用原任务 + 重试」→ 把**原任务**复活为 in_progress（不新建任务）。
     *
     * 仅终态（dead_letter / cancelled / completed）可复活；清死信/叫停标记、交付与等待态、
     * last_error；**保留 retry_count**（重试次数是历史事实，交给 attempt 表累加；清零会让
     * 「执行 N 次」与失败统计对不上）。调用方随后 startAttempt(source='retry') + dispatchTask。
     */
    reviveForRetry(id: string, expectedRevision: number, ownerId: string): Promise<TeamTask>
    /**
     * 2026-11-07 心跳：记录一次「真实产出/活动」（员工在群里回话、流式产出落地等）。
     *
     * 刻意**不走 CAS、不看 revision**（旁路信号，不能和业务写互相挤掉）、不刷
     * `state_changed_at`（状态没变）、不刷 `sla_state`（看门狗独占）、不刷 `updated_at`
     * （那列仍表示「任务内容被改过」，前端卡片靠它做变更检测）。
     * 只对 `in_progress` 生效：终态任务不该被一次迟到回写「续命」。返回是否命中。
     */
    touchActivity(id: string): Promise<boolean>
    /**
     * 任务执行历史（2026-11-26）。
     *
     * `start`：开一次执行（认领开工 / 自动重试 / 重派），attempt_no 自动递增；
     * `finish`：关掉该任务最近一条还没结束的执行（本轮跑通 / 失败 / 被叫停 / 被截断）；
     * `listAttempts`：按开始时间升序返回全部执行，供「任务详情/审计」展示每一次的详情。
     */
    startAttempt(input: { taskId: string; employeeId: string | null; sessionId?: string | null; source?: string }): Promise<TaskAttempt>
    finishAttempt(input: { taskId: string; outcome: TaskAttemptOutcome; error?: string | null; sessionId?: string | null }): Promise<boolean>
    listAttempts(taskId: string): Promise<TaskAttempt[]>
    /** 批量统计每个任务的执行次数（任务板列表「执行 N 次」；无记录的任务返回 0）。 */
    countAttempts(taskIds: readonly string[]): Promise<Record<string, number>>
}

// ---------------------------------------------------------------------------
// S22 审计双记（employeeId + 发起人 userId 全链路留痕）
// ---------------------------------------------------------------------------

/** 审计动作主体：数字员工执行 / 真人直接操作。 */
export type AuditActorKind = 'employee' | 'human'

/**
 * 审计条目（写入端）：`record` 只记元信息（动作/目标/结果码/参数键），
 * 不落消息正文与敏感值（对齐 host office-audit 的 append-only 元信息语义）。
 * - employee 动作：employeeId 必填 + 发起人 userId 双记（数字员工代表真人执行，责任可追溯）；
 * - human 动作：employeeId 为空（真人自己的操作）。
 */
export interface AuditEntry {
    actorKind: AuditActorKind
    /** 员工 UUID（actorKind=employee 必填；human 为 null） */
    employeeId: string | null
    /** 发起真人 userId（未接真实身份时前端占位 user:local） */
    userId: string
    /** 动作所属团队 UUID（可空） */
    teamId?: string | null
    /** 动作名（chat/send、mailbox/send、task/claim、meeting/vote、interrupt、approval/respond…） */
    action: string
    /** 目标对象描述（sessionId / 任务标题 / 会议标题；可空） */
    target?: string | null
    /** 非敏感元信息 JSON 字符串（结果码/参数键；不落正文与敏感值） */
    detailJson?: string | null
    /**
     * O3（2026-11-09）：该条审计归属的任务 UUID（任务轴按此列精确过滤）。
     * 不传时由 audit-store 从 detailJson 的 `"taskId"` 自动抽取；两者都没有 = null。
     */
    taskId?: string | null
}

/** 审计查询过滤（audit/list，S24 审计报表复用）：全部可选，叠加 AND。 */
export interface AuditFilter {
    employeeId?: string
    userId?: string
    teamId?: string
    action?: string
    /** O3：只看归属该任务的审计行（历史行无 task_id 时按 detailJson 兜底匹配） */
    taskId?: string
    /** 上限（默认 50，最大 200） */
    limit?: number
    /** 游标：只取 created_at <= before 的更早记录（降序分页，before = 上一页最后一条 created_at） */
    before?: number
}

/** 审计读取行（list 返回；含主键与时间戳）。 */
export interface AuditRecord extends AuditEntry {
    id: string
    created_at: number
}

/**
 * P0-5 记忆面月度成本聚合行（`memoryCostMonthly` 返回；按月 × 员工 × 团队 × action 汇总）。
 *
 * token 来自 `dasep_audit.detail_json`（`$.inputTokens` / `$.outputTokens`）——
 * 记忆面调用无供应商 usage，全部为 ≈3.6 字/token 的估算值（detail_json.estimated=true）。
 */
export interface MemoryCostRow {
    /** 月份桶（本地时区，`YYYY-MM`）。 */
    month: string
    /** 员工 UUID（human 触发 / 无员工归属时为 null）。 */
    employeeId: string | null
    /** 团队 UUID（可空）。 */
    teamId: string | null
    /** 记忆面动作名（memory/summarize / memory/distill / memory/retrieve）。 */
    action: string
    /** 估算输入 token 合计。 */
    inputTokens: number
    /** 估算输出 token 合计。 */
    outputTokens: number
    /** 该桶内审计事件条数（= 记忆面调用次数）。 */
    calls: number
}

/** P0-5 记忆面月度成本聚合过滤（全部可选，叠加 AND；month 形如 `YYYY-MM`）。 */
export interface MemoryCostFilter {
    employeeId?: string
    teamId?: string
    /** 只看某类记忆动作（如只看 memory/retrieve）；省略 = 全部 memory/*。 */
    action?: string
    /** 指定月份（`YYYY-MM`）；省略 = 全部月份。 */
    month?: string
}

/** 审计 DAO 契约（实现层 dasep-storage；createAuditStore(db)）。 */
export interface IAuditStore {
    /** 落一条审计（写失败不阻断业务：调用方 catch 后 warn；幂等语义=每次调用一行） */
    record(input: AuditEntry): Promise<AuditRecord>
    /** 审计查询（createdAt 降序；支持过滤 + before 游标；员工/团队删除后历史行仍可查） */
    list(filter?: AuditFilter): Promise<AuditRecord[]>
    /**
     * P0-5：记忆面成本月度聚合 —— `dasep_audit` 中 `memory/*` 事件按月 × 员工 × 团队 ×
     * action GROUP BY，sum detail_json 里的估算 token。无记忆事件返回空数组（不报错）。
     */
    memoryCostMonthly(filter?: MemoryCostFilter): Promise<MemoryCostRow[]>
}

// ---------------------------------------------------------------------------
// P3/M6：个人任务（普通员工单聊派活；不进 dasep_task —— SQLite 无法 ALTER 放宽
// dasep_task.team_id 约束，且个人任务不需要 DAG/CAS：单 owner、无并发冲突，故无
// revision。团队任务仍走 dasep_task + TaskBoard 的 DAG/CAS 语义，两者互不干扰。）
// ---------------------------------------------------------------------------

/** 个人任务状态：pending=待开工；in_progress=进行中；completed=完成；failed=失败终态。 */
export type PersonalTaskStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** dasep_personal_task 行（领域对象） */
export interface PersonalTask {
    id: string
    employeeId: string
    title: string
    description: string | null
    status: PersonalTaskStatus
    /** 最近进展（与 TeamTask.checkpoint 同款语义：{ note, stage?, at }） */
    checkpoint: string | null
    retryCount: number
    lastError: string | null
    createdAt: number
    updatedAt: number
}

/** 个人任务 DAO 契约（实现层 dasep-storage；createPersonalTaskStore(db)）。 */
export interface IPersonalTaskStore {
    /** 建单（真人单聊普通员工派活）；status=pending。 */
    create(input: { employeeId: string; title: string; description?: string | null }): Promise<PersonalTask>
    /** 按 id 取；无则 undefined。 */
    get(id: string): Promise<PersonalTask | undefined>
    /** 该员工未结算任务（pending/in_progress，created_at 升序）。 */
    listByEmployee(employeeId: string, limit?: number): Promise<PersonalTask[]>
    /** 开工（pending → in_progress）；非 pending 抛错（状态机）。 */
    claim(id: string): Promise<PersonalTask>
    /** 记进展（同步刷新 updated_at）；已结算（completed/failed）拒绝。 */
    progress(id: string, patch: { checkpoint?: string | null; failed?: string | null }): Promise<PersonalTask>
    /** 完成（pending/in_progress → completed，带小结）。 */
    complete(id: string, summary?: string): Promise<PersonalTask>
    /** 删除（员工删除/任务清理；返回是否命中）。 */
    remove(id: string): Promise<boolean>
}

// ---------------------------------------------------------------------------
// 删除影响预览（2026-11-14）—— 员工/群删除确认弹框的数据契约。
//
// 为什么放共享层：前端 `@domain` 直接引用本文件（纯类型、零 runtime 依赖），
// 后端 employee-purge 提供实现；弹框据此逐项列出「会删哪些会话/目录/文件、什么会保留」，
// 避免把判定文案写死在 UI 里与现实脱节。
// ---------------------------------------------------------------------------

/** 预览里的一个分组（如「聊天会话」「工作空间目录」）。 */
export interface PurgePreviewGroup {
    /** 分组标题。 */
    readonly label: string
    /** 明细行（计数描述 / 绝对路径 / 名称）。 */
    readonly items: readonly string[]
}

/** 删除前的影响预览（只读）。 */
export interface PurgePreview {
    readonly kind: 'employee' | 'team' | 'task'
    readonly id: string
    readonly name: string
    /** 头部分句摘要（前端渲染成小标签）。 */
    readonly highlights: readonly string[]
    /** 将被删除的内容；空分组不返回。 */
    readonly removes: readonly PurgePreviewGroup[]
    /** 明确保留的内容（磁盘真实项目目录、审计流水、别人的东西）。 */
    readonly keeps: readonly PurgePreviewGroup[]
    /** 阻断原因（内置员工 / 未停用 / 已不存在）；非空时确认按钮应禁用。 */
    readonly blockers: readonly string[]
}
