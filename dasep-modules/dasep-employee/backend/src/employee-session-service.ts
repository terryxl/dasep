/**
 * 员工会话装配服务（S6）—— 按员工配置 spawn「可继续子代理」。
 *
 * 语义：
 *   openChat(employeeId)：员工须存在且 active；
 *     1) 幂等取该员工 chat 维度 active 会话（dasep_employee_session）→ 存在则**原样复用**
 *        （可继续：DSH 会话持久化，同一 sessionId 继续对话；冷恢复 S8 天然满足）；
 *     2) 无 → 调 DSH 进程内 sessionController（Host API 服务，命名空间 `session`：create /
 *        prompt / selectModel，同 automation 访问 `ctx.llm` 的纪律）create 新会话 →
 *        成功后才写映射（先建后记，绝不记悬空 id）。
 *
 * 装配边界（模块不变量）：本服务只负责**建会话 + 映射 + 发消息**；persona / 能力白名单注入
 * 归 S7 的 host 插件 dasep-employee-assembly（assemble 追加 persona 段 + restrict 白名单外工具），
 * 模块侧不需要也不允许碰 DSH 装配链（模块 ctx 是普通对象，无事件接口）。
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { type EmployeeChatKind, type EmployeeDetail, type EmployeeSession, type IEmployeeSessionStore, type ITaskBoardStore, type ITeamStore, type TeamTask, narrowestSandboxMode } from './domain/index.ts'
import { type DshPromptContentPart, type DshPromptRequest, type SandboxMode, getDbRoot, getDefaultLogger, logCatch, markHeadlessSession, setSandboxMode } from '@dasep-ai/common'
import type { IMessageStore, SessionMapKey } from '@dasep-ai/common/long-conversation'
import { cleanWorkspacePath, defaultEmployeeWorkspace, defaultTeamWorkspace, ensureDir } from './workspace-defaults.ts'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
// 2026-11-13：员工生效模型单一真源（员工显式模型 → 回落「设置·模型与智能」主模型）。
import { resolveEffectiveModel, resolveGlobalDefaultModel } from './domain/employee-model.ts'
// P1-2b：重建交接「真摘要」（读旧会话档案 → LLM 中文摘要；失败回退锚点）。
import { generateRebuildHandoverSummary } from './session-handover-summary.ts'
import type { SessionMessageStore } from './db/session-message-store.ts'

const log = () => getDefaultLogger('dasep-employee.session')

/** 一次发送最多挂几枚附件（防手滑拖一整个文件夹，也防提示词被撑爆）。 */
const MAX_ATTACHMENTS = 10

/**
 * EmployeeSession.chat_kind（含 'test'）→ ConversationScenario（'main'|'chat'|'team'|'task'）。
 * test 维度无对应场景，归一为 'chat'（P1-0 镜像 mapKey 组装用）。
 */
export function toScenario(chatKind: string): SessionMapKey['scenario'] {
  if (chatKind === 'task') return 'task'
  if (chatKind === 'team') return 'team'
  return 'chat'
}

/**
 * 档位归一 / 收窄数学都在 `domain/capabilities.ts`（`asEmployeeSandboxMode` /
 * `narrowestSandboxMode`）——host 每轮装配也用同一份，本文件只做「查库取候选值」。
 */

/**
 * 清洗前端传上来的附件片：只认 `{ type:'file', receiptId }`（receiptId 必须是非空字符串，
 * 它由 DSH 上传端点签发，前端伪造也过不了 DSH 的校验）；其余一律丢弃并截断到上限。
 *
 * ⚠️ 不接收 `text` / `image` 片：正文由 `message` 单独传，图片走文件上传拿 receiptId，
 * 不在这里开口子（避免把整段文本塞进 content 绕过审计）。
 */
export function normalizeAttachments(value: unknown): readonly DshPromptContentPart[] {
  if (!Array.isArray(value)) return []
  const out: DshPromptContentPart[] = []
  for (const raw of value) {
    if (out.length >= MAX_ATTACHMENTS) break
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Record<string, unknown>
    if (item.type !== 'file') continue
    if (typeof item.receiptId !== 'string' || item.receiptId.trim() === '') continue
    out.push({ type: 'file', receiptId: item.receiptId.trim() })
  }
  return out
}

/**
 * DSH 进程内 **`sessionController`** 服务的窄接口（只声明本服务用到的面）。
 *
 * 它由 vendor `@deepseek-ai/dsh-api-session-controller` 提供：
 * `super(ctx, 'sessionController', { namespace: 'session' })`，以 `@Remote('create' | 'prompt' | 'selectModel')`
 * 暴露 Host API，形状对齐 `session/create`、`session/prompt`、`session/selectModel` 三个 RPC 端点。
 *
 * ⚠️ **不要**误用 `ctx.sessions`——那是 core 的 `SessionStore`（`create(id?, options?)` 同步返回
 * `Session` 实例）。把 `create({})` 的请求对象当会话 id 传进去会直接炸 session header 校验
 * （`session header id "[object Object]" does not match session id "[object Object]"`）。
 */
export interface SessionsServiceNarrow {
    /**
     * 创建会话。契约对齐 DSH 官方 session/create 端点（vendor session-controller）：
     * 全部可选；返回 DSH 会话全键 session-<uuid>。
     */
    create(request?: {
        workspaceId?: string
        cwd?: string
        sessionId?: string
        agentPreset?: string
    }): Promise<{ sessionId: string; agentPreset?: string }>
    /**
     * 向已建会话提交提示词（chat/send）。契约对齐 DSH 官方 session/prompt 端点：
     * requestId 由调用方铸造（幂等标识）；mode=steer = 直接投喂一条用户消息。
     * `signal` 与 RPC 层一致（controller 实现里首行即 `signal.throwIfAborted()`，
     * 进程内直调必须显式给一个未中止的 signal）。
     */
    prompt?(request: DshPromptRequest, signal: AbortSignal): Promise<{ accepted: true }>
    /**
     * 为会话安装模型选择（S18b）。契约对齐 DSH 官方 session/selectModel：
     * Session-local（只影响该会话下一次请求）；DSH 会顺带把选择持久化为新全局默认
     * （DSH 产品行为，聊天窗选模型同理；员工会话装配沿用该端点，副作用在文档注明）。
     */
    selectModel?(request: { sessionId: string; provider: string; model: string }): Promise<{ selected: { provider: string; model: string } }>
    /**
     * 打断该会话**当前正在跑的一轮**（S21 叫停的真正执行侧，2026-10-29）。
     * 契约对齐 DSH 官方 `session/cancel`（vendor session-controller `@Remote('cancel')`）：
     * **同步**返回、`keepInbox: true`（不丢待处理消息）。会话没 attach（没在跑 / 进程重启后）
     * 时 DSH 抛 `session/not-found` —— 调用方按「本来就没在跑」处理，不算失败。
     */
    cancel?(request: { sessionId: string }): unknown
}

/**
 * DSH 会话服务取用器：ctx 是完整 cordis 上下文（模块装配器透传），服务缺失返回 undefined。
 *
 * 取的是 `ctx.sessionController`（Host API，#session 命名空间），**不是** `ctx.sessions`
 * （core SessionStore，签名与返回都不同，见上）。模块未被 `inject` 声明也不影响读取——
 * cordis 的 service 读访问不受 inject 约束；inject 只决定 fiber 就绪时机。
 */
export function getSessionsService(ctx: unknown): SessionsServiceNarrow | undefined {
    const c = ctx as { sessionController?: unknown }
    const service = c.sessionController as SessionsServiceNarrow | undefined
    if (service === undefined) return undefined
    // 运行时防御：create 必须可调用，否则按未装配处理（避免签名漂移静默炸）。
    return typeof (service as { create?: unknown }).create === 'function' ? service : undefined
}

/** chat/open 返回值（wire 形状）。 */
export interface EmployeeChatOpenResult {
    employeeId: string
    sessionId: string
    chatKind: EmployeeChatKind
    /** S37 会话子键：task 维度 = taskId，其余维度 = '' */
    sessionKey: string
    status: EmployeeSession['status']
    createdAt: number
    lastActiveAt: number
    /** true = 复用了既有会话（可继续）；false = 本次新建 */
    existing: boolean
    /**
     * 该会话建立时实际使用的 cwd（= 沙箱可写边界）。NULL = 未知（历史行 / 当时解析不出工作空间）。
     * 2026-10-29 起落库，用于识别「团队工作空间改过、会话仍在旧目录」。
     */
    cwd: string | null
    /** 团队当前工作空间（按会话维度解析出来的期望 cwd）；未配置 / 解析不出 = null */
    expectedCwd: string | null
    /** true = 会话 cwd 已知且与当前团队空间不一致 → UI 提示「重开会话」才生效 */
    workspaceDrifted: boolean
    /**
     * 本次打开是否**触发了自动重构**（2026-10-31）。
     * null = 没重构；非 null = 这个返回值是「刚重开的新会话」，UI 据此在聊天里显示一条
     * 「会话已归档重开」的系统提示（否则用户会觉得上下文莫名其妙断了）。
     */
    rebuilt: {
        /** 被归档的旧会话 id（可点进历史会话查看） */
        previousSessionId: string
        trigger: 'turns' | 'tasks'
        /** 本次触发的阈值（轮次或任务数） */
        threshold: number
        /** 触发时旧会话累计的轮次 / 任务数 */
        reachedTurns: number
        reachedTasks: number
        at: number
    } | null
}

/**
 * 路径等价判定（工作空间漂移检测用）：忽略大小写（Windows/macOS 常见）与末尾分隔符，
 * 分隔符统一成正斜杠。**不做 realpath**（不碰 fs；符号链接/大小写敏感盘会误判，
 * 宁可漏报也不谎报「需要重开会话」）。
 */
export function sameWorkspace(a: string | null | undefined, b: string | null | undefined): boolean {
    if (typeof a !== 'string' || typeof b !== 'string') return false
    const norm = (p: string): string => p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const na = norm(a)
    return na !== '' && na === norm(b)
}

/**
 * 叫停结果 = 会话行 + 是否真的打断了一个正在跑的轮。
 *
 * `cancelledTurn=false` 有两种正常情况：① 该会话本来 idle（没有轮在跑）；② DSH 未装配
 * `session/cancel`（版本漂移）。两种都不算失败——**标记已落库**，下次投喂就会被拦。
 */
export interface EmployeeInterruptResult extends EmployeeChatOpenResult {
    cancelledTurn: boolean
    /** 级联处理的 active 任务会话数（这些才是员工真正干活的地方）。 */
    taskSessions: number
}

/** 重开会话结果（2026-10-29）。 */
export interface EmployeeSessionRestartResult {
    employeeId: string
    chatKind: EmployeeChatKind
    sessionKey: string
    /** 被丢弃的旧会话 id（此前没有会话 = null） */
    previousSessionId: string | null
    /** 新会话（含 cwd / expectedCwd / workspaceDrifted，重开后 drift 必为 false） */
    session: EmployeeChatOpenResult
    /** 是否真的打断了旧会话正在跑的那一轮 */
    cancelledTurn: boolean
    /** 是否补投了任务上下文（仅 task 维度且拿得到任务） */
    bootstrapped: boolean
}

/**
 * 重开会话后的「补课消息」（纯函数，便于单测）：新 DSH 会话没有旧对话历史，
 * 任务会话必须把任务卡片重新说一遍，否则员工只能从零猜自己在干什么。
 *
 * 刻意**不复述进度总结**：进度真源是任务板 + `~/.dasep/employee/teams/<id>/` 的状态 md，
 * 让员工自己先看目录现状（上一轮的产物还在原地），比塞一段可能过期的摘要更可靠。
 */
export function buildRestartBootstrap(input: {
    task: Pick<TeamTask, 'id' | 'title' | 'description' | 'status'>
    cwd: string | null
    reason?: string
}): string {
    const { task, cwd } = input
    const reason = typeof input.reason === 'string' && input.reason.trim() !== '' ? input.reason.trim() : '人工重开'
    const desc = typeof task.description === 'string' && task.description.trim() !== ''
        ? task.description.trim().slice(0, 800)
        : '（无描述）'
    const lines = [
        `【任务会话已重建】这是任务「${task.title}」的**新会话**，旧会话已关闭。原因：${reason}。`,
        `- 任务 ID：${task.id}（当前状态：${task.status}）`,
        `- 工作目录（你的沙箱可写根）：${cwd === null ? '（未配置团队工作空间，回落默认目录）' : cwd}`,
        `- 任务描述：${desc}`,
        '',
        '请这样继续：',
        '1. 先看一眼工作目录里已有内容（`ls` 或列目录）——上一轮的产物通常在原地，**不要从头重做**；',
        '2. 需要背景时读团队状态 md（TEAM.md 与你自己在团队里的 md），不要假设自己记得旧对话；',
        '3. 继续推进任务，完成或遇到阻塞时按惯例更新任务板/上报。',
    ]
    return lines.join('\n')
}

/**
 * P0-4：这条会话该不该按配置重构（纯函数）。
 *
 * 判定刻意保守：
 *  - **只动主线单聊**（`chat`）。任务会话是「一次任务一条」，重开等于把任务上下文扔掉，
 *    有害无益；team/test 维度同理不动。
 *  - **叫停中的不碰**：`interruptedAt` 非空说明人正在干预，重建会把干预状态一起清掉。
 *  - 总开关关着 → 永远 false（默认关，不改变现有行为）。
 */
export function shouldRebuildSession(
    s: Pick<EmployeeSession, 'chatKind' | 'interruptedAt' | 'turnCount' | 'taskCount'>,
    cfg: Pick<import('./domain/index.ts').EmployeeSessionSettings, 'rebuildEnabled' | 'rebuildTrigger' | 'rebuildAfterTurns' | 'rebuildAfterTasks'>,
): boolean {
    if (!cfg.rebuildEnabled) return false
    if (s.chatKind !== 'chat') return false
    if (s.interruptedAt !== null && s.interruptedAt !== undefined) return false
    if (cfg.rebuildTrigger === 'tasks') return (s.taskCount ?? 0) >= cfg.rebuildAfterTasks
    return (s.turnCount ?? 0) >= cfg.rebuildAfterTurns
}

/**
 * P0-4：主线会话重建后的「交接消息」（纯函数，便于单测）。
 *
 * 与 `buildRestartBootstrap` 同一思路：**不复述对话摘要**（那正是要甩掉的"摘要的摘要"），
 * 只给确定性、可自查的锚点——你是谁、你最近碰过哪些任务、目录在哪、去哪读背景。
 *
 * P1-2b 升级：入参可选 `summary`（真摘要）与 `previousSessionId`（旧会话 checkpoint 引用）。
 *   - **无摘要（缺省 / null / 空串）→ 输出与旧版逐字节一致**（`rebuildSummaryEnabled` 默认关，
 *     行为与 P1-2 前完全相同）；
 *   - 有摘要 → 首段插入「旧会话摘要（重建前上下文，非当前对话原文）」+ 摘要文本，并附
 *     旧会话档案 id 引用行；既有锚点段（你是谁/触发/近期任务/请这样继续/工作目录）原样保留。
 */
export function buildChatHandover(input: {
    employeeName: string
    trigger: 'turns' | 'tasks'
    rounds: number
    tasks: number
    cwd: string | null
    recentTasks: readonly { title: string; status: string }[]
    /** P1-2b 真摘要（LLM 读旧会话档案生成）；缺省/空 = 纯锚点（旧版输出）。 */
    summary?: string | null
    /** P1-2b 旧会话档案 sessionId（checkpoint 引用）；仅在有摘要时渲染。 */
    previousSessionId?: string | null
}): string {
    const { employeeName, trigger, rounds, tasks, cwd, recentTasks } = input
    const why = trigger === 'tasks'
        ? `按「完成任务数」触发（上限 ${tasks} 个）`
        : `按「对话轮次」触发（上限 ${rounds} 轮）`
    const summaryText = typeof input.summary === 'string' ? input.summary.trim() : ''
    const prevId = typeof input.previousSessionId === 'string' ? input.previousSessionId.trim() : ''
    const lines = [
        `【会话已重建】${employeeName} 的主线会话按配置重开了（${why}），这是**新会话**。`,
    ]
    if (summaryText !== '') {
        lines.push('旧会话已归档：历史消息还在，但不在你当前的上下文里——**不要假设自己记得刚才的对话**。')
        lines.push('', '【旧会话摘要】（重建前上下文，非当前对话原文，仅供衔接参考）')
        lines.push(summaryText)
        if (prevId !== '') {
            lines.push('', `旧会话档案：会话 id \`${prevId}\`，完整历史消息已保留在档案中可查（不在你当前上下文里）。`)
        }
    } else {
        lines.push('旧会话已归档：历史消息还在，但不在你当前的上下文里——**不要假设自己记得刚才的对话**。')
    }
    if (recentTasks.length > 0) {
        lines.push('', '你近期参与过的任务（对齐用，已完成的不必重做）：')
        for (const t of recentTasks.slice(0, 10)) lines.push(`- ${t.title}（${t.status}）`)
    }
    lines.push('', '请这样继续：')
    lines.push('1. 需要背景时读团队状态 md（TEAM.md 与你在团队里的 md）和任务板，不要靠回忆；')
    lines.push('2. 长期记忆若已启用，优先从 memory 读，而不是猜；')
    lines.push(`3. 工作目录（沙箱可写根）：${cwd === null ? '（未配置团队工作空间，回落默认目录）' : cwd}`)
    return lines.join('\n')
}

/** 会话装配服务（注入员工/会话 store + DSH sessionController 窄服务）。 */
export interface EmployeeSessionService {
    openChat(employeeId: string): Promise<EmployeeChatOpenResult>
    getChat(employeeId: string): Promise<EmployeeChatOpenResult | undefined>
    closeChat(employeeId: string): Promise<EmployeeChatOpenResult | undefined>
    /**
     * S37 任务会话：每个任务一条**独立**会话（子键 = taskId），与单聊主线隔离。
     * 幂等语义同 openChat（同 (employeeId, 'task', taskId) 有 active 就复用）。
     * 这样多任务并行时上下文不互相污染，长任务也不会把主线撑爆。
     */
    openTaskChat(employeeId: string, taskId: string): Promise<EmployeeChatOpenResult>
    getTaskChat(employeeId: string, taskId: string): Promise<EmployeeChatOpenResult | undefined>
    closeTaskChat(employeeId: string, taskId: string): Promise<EmployeeChatOpenResult | undefined>
    /**
     * S37 任务会话投喂：镜像 sendChat，但幂等 open 的是「每任务独立会话」（子键 = taskId），
     * 与单聊主线隔离。这样任务相关的讨论/进度不会污染员工主线的永续上下文，多任务并行也互不串。
     */
    sendTaskChat(
        employeeId: string,
        taskId: string,
        message: string,
        attachments?: readonly DshPromptContentPart[],
    ): Promise<{ accepted: true; employeeId: string; sessionId: string }>
    /**
     * 群聊维度投喂（2026-11-03）：每群一条**独立**会话（子键 = teamId），与员工单聊主线隔离。
     *
     * 为什么需要：团队 Lead 判定「任务 / 讨论」这类群内唤醒此前走 `sendChat`（单聊主线），
     * 结果群里那条消息连同 Lead 的回复一起灌进了 Lead 的**私聊**——用户在私聊里看到
     * 「[任务意图·真人] 团队内收到一条消息…」。群内唤醒必须落在群维度会话里。
     * cwd = 团队 shared 目录（workspace resolver 的 team 分支），天然按群隔离。
     */
    sendTeamChat(
        employeeId: string,
        teamId: string,
        message: string,
        attachments?: readonly DshPromptContentPart[],
    ): Promise<{ accepted: true; employeeId: string; sessionId: string }>
    /** S21 叫停：真人/Lead 叫停员工当前轮（interrupted_at 时间戳；不删 inbox；执行方暂停当前轮）。 */
    interrupt(employeeId: string): Promise<EmployeeInterruptResult>
    /** S21 恢复：解除叫停（interrupted_at → null）。 */
    resume(employeeId: string): Promise<EmployeeChatOpenResult | undefined>
    /**
     * 任务维度叫停（2026-10-29）：置 `(employeeId, 'task', taskId)` 的 interrupted_at，
     * 并**真的打断**该任务会话正在跑的那一轮（DSH session/cancel，keepInbox）。
     *
     * 与 chat 维度的 `interrupt` 互不影响：一个员工可以「主聊被叫停」而任务继续，
     * 也可以「这条任务被叫停」而其它任务/主线照常。会话还没建 → 返回 undefined（没在跑，无需打断）。
     */
    interruptTaskChat(employeeId: string, taskId: string): Promise<EmployeeInterruptResult | undefined>
    /** 任务维度恢复：清 interrupted_at（任务重新可投喂）。 */
    resumeTaskChat(employeeId: string, taskId: string): Promise<EmployeeChatOpenResult | undefined>
    /**
     * 重开会话（2026-10-29）：丢掉当前会话，按**当前**团队工作空间建一条新的。
     *
     * 为什么需要：`workspace_path` 只影响新建会话——团队改了空间，已在跑的任务会话 cwd 已定，
     * 于是「越界写」的判定基准依旧是旧目录，而人在 UI 上看不出任何异常（除非每次都对比 cwd）。
     * 这条入口把「改空间 → 生效」补齐：旧会话关闭（先打断在跑的那轮，避免残留动作落到旧目录），
     * 新会话按新空间建，任务会话补投一条「为什么重开 + 任务是什么」的上下文。
     *
     * **代价是上下文丢失**（新 DSH 会话没有旧对话历史），所以只由人/Lead 显式触发，
     * 永远不自动重开。任务会话靠 `buildRestartBootstrap` 把任务卡片重新说一遍 + 指向状态 md。
     */
    restartSession(employeeId: string, chatKind: EmployeeChatKind, sessionKey?: string): Promise<EmployeeSessionRestartResult>
    /**
     * 直接打断某个 DSH 会话的活跃轮（不写库标记）。给「按 taskId 找到会话」这类调用方兜底用：
     * 返回 true = 确实递交了打断；false = 会话没 attach（没在跑）或 DSH 未提供 cancel。
     */
    cancelTurn(sessionId: string): boolean
    /**
     * P0-4：给该员工的**主线会话**记一个"完成任务"（重构触发依据之一）。
     * 只累加 chat 维度 —— 任务会话是「一任务一条」，它的 task_count 恒为 1 没有意义。
     * 旁路操作，失败静默（绝不影响任务完成本身）。
     */
    bumpTaskCount(employeeId: string): Promise<void>
    /** S21 叫停状态查询（无会话 → undefined）。 */
    interruptState(employeeId: string): Promise<{ employeeId: string; interrupted: boolean; interruptedAt: number | null } | undefined>
    /**
     * 给员工单聊会话投喂一条消息（S7）：幂等 openChat（无会话先建）→ DSH session/prompt(steer)。
     * persona / 能力白名单由 host 插件 dasep-employee-assembly 在该会话的装配链上生效。
     *
     * @param attachments - 待随本次消息一起提交的附件片（DSH 上传回执 receiptId）。
     *   与正文 `message` 是**并列**关系：正文在前、附件片紧随其后，一起进 content 数组。
     *   只带附件不带正文也允许（比如「把这个文件给他」）。
     * @param systemHint - 只给模型看、不进镜像的后台备注（2026-11-07 单聊任务登记用）。
     *   追加在正文之后一起进 DSH prompt，但 `mirrorFedMessage` 仍只写 `message` ——
     *   用户在消息气泡 / 冷恢复历史里看到的永远是自己敲的原文，不会被系统备注污染。
     *   群聊 `sendTeamChat` 的 body 加工是同一口径，只是群消息原本就与会话分开落库。
     */
    sendChat(
        employeeId: string,
        message: string,
        attachments?: readonly DshPromptContentPart[],
        systemHint?: string,
    ): Promise<{ accepted: true; employeeId: string; sessionId: string }>
    /**
     * 「执行中追加」（2026-10-30）：往指定会话投一条纯文本（`mode=queue`）。
     *
     * 与 sendChat 的三点差异：**不建会话**（目标必须是已存在的运行中会话）、
     * **不走叫停闸门**（queue 语义本身排队，被叫停会话投进去也不会立刻执行）、
     * **不校验员工状态**（目标会话由调用方从运行登记里查得）。
     * DSH queue 语义：会话正在跑 → 追加进 inbox 等当前轮结束后自动接续；
     * 会话其实已空闲 → 等同普通下一条消息。返回 false = DSH 未装配 / 拒绝受理
     * （调用方回落常规投喂路径，消息不丢）。
     * 可选成员：测试假件不实现时，调用方按 false 处理（回落常规路径）。
     */
    promptQueue?(sessionId: string, text: string): Promise<boolean>
    /**
     * 「执行中追加 · 打断」（2026-11-04）：往指定会话投一条纯文本（`mode=steer`），
     * 与 promptQueue 同构（不建会话 / 不走叫停闸门 / 不校验员工状态），差异只在
     * DSH 追加语义：steer = 进 `next-step`，**正在运行的那一轮在当前步骤边界立即读取**
     * （打断当前工作先处理这条）；queue = 进 `next-turn` 排队等本轮结束（见 promptQueue）。
     * 群聊「执行中追加消息模式 = 打断」时由 teamChatSend 调用；返回 false = DSH 未装配 /
     * 拒绝受理（调用方回落常规投喂路径，消息不丢）。
     */
    promptSteer?(sessionId: string, text: string): Promise<boolean>
}

/** 工作空间解析依赖（index.ts 装配时注入真实 store；测试可注入假 store）。 */
export interface WorkspaceResolverDeps {
    teams: Pick<ITeamStore, 'list' | 'get'>
    /** 任务会话按 `task.teamId` 取团队空间；未装配 → 任务会话不解析空间。 */
    taskBoard?: Pick<ITaskBoardStore, 'get'>
}

/**
 * 会话工作空间解析（2026-10-30 版，**默认空间 + 会话隔离**）：
 * `(employeeId, chatKind, sessionKey) → cwd | undefined`。
 *
 * 为什么需要：员工会话一直是 `dsh.create({})`，cwd 回落 **DSH 进程 cwd**（dev 下是
 * vendor/deepseek-harness）—— 沙箱可写边界就是会话 cwd，于是「团队文件写哪」没有答案，
 * 「越界写」的判定基准本身是错的。
 *
 * 口径（2026-10-30 起**不再有「没配空间」的回落**，目录结构见 workspace-defaults.ts）：
 * - `task`（sessionKey=taskId）：**任务所属群的群根**（2026-11-27 改；此前是任务子目录，
 *   与 prompt 里的群工作空间口径打架 → 员工往群根写文件被 sandbox 判越界弹审批）。
 *   任务会话就是「在群里」，可写根与群聊会话一致；产物页按会话 + mtime 区分，不靠目录隔离。
 * - `team`（sessionKey=teamId）：**团队根**（2026-11-26 改；此前是子目录 `<团队根>/shared/`，
 *   导致模型按「群工作区 = 团队根」写根目录时被判越界而弹授权）。`shared/` 降级为可选子目录，
 *   写它同样在边界内。新建群/新会话直接就是团队根，**不需要再重开会话**；
 *   老群已开的会话记录里 cwd 仍是 shared，会由漂移检测提示重开一次。
 * - `chat`/`test`（员工单聊）：**员工自己的默认空间** `~/.dasep/workspaces/employee-<员工UUID>/`
 *   （用户口径：用 UUID 不用中文名，员工改名不挪目录）。
 * - 团队根 = `dasep_team.workspace_path`（手动配过以此为准），没配 → 默认 `team-<名slug>/`
 *   （模块启动迁移会给存量团队补默认值落库；resolver 里的默认值计算是兜底，两者同构）。
 * - 目录不存在 → `mkdirSync(recursive)` 建出来；建不出/非绝对路径 → undefined（fail-open）。
 * - `opts.ensureDir === false`：只解析不建目录。漂移检测（对比记录 cwd vs 当前期望）
 *   会频繁调用，不该有 fs 副作用。
 */
export function createWorkspaceResolver(
    deps: WorkspaceResolverDeps,
): (employeeId: string, chatKind: EmployeeChatKind, sessionKey: string, opts?: { ensureDir?: boolean }) => Promise<string | undefined> {
    return async (employeeId, chatKind, sessionKey, opts) => {
        try {
            let dir: string
            if (chatKind === 'task' && sessionKey !== '') {
                const task = deps.taskBoard === undefined ? undefined : await deps.taskBoard.get(sessionKey)
                if (task === undefined) return undefined
                const team = await deps.teams.get(task.teamId).catch((err: unknown) => {
                    log().warn('团队查询失败，工作空间按默认处理', { employeeId, chatKind, sessionKey, error: String(err) })
                    return undefined
                })
                /**
                 * 2026-11-27 用户口径（工作空间归属重构）：**员工在群里，工作空间就是群级工作空间**。
                 * 任务会话也是「在群里」（task.teamId 所在群），cwd 必须是群根，不再是
                 * `<群根>/tasks/<taskId8>-<标题>` 子目录。
                 *
                 * 事故根因：此前 cwd=任务子目录，而 prompt 里【团队工作空间】写的是群根（群设定同源），
                 * 员工照提示往群根写文件 → sandbox 可写根只有任务子目录 → 判「工作区之外」弹审批。
                 * 现在两端统一到群根：写群内任何位置（根 / tasks/ / shared/）都在边界内，不再白弹授权。
                 *
                 * 与群聊会话（team 分支）完全同一口径；不再有「任务子目录，每任务隔离」这层。
                 * 任务产物的区分改由产物页按会话 + 时间过滤（taskArtifacts），不靠目录隔离。
                 */
                const base = cleanWorkspacePath(team?.workspacePath) ?? defaultTeamWorkspace(team?.name ?? task.teamId)
                dir = base
            } else if (chatKind === 'team' && sessionKey !== '') {
                const team = await deps.teams.get(sessionKey).catch((err: unknown) => {
                    log().warn('团队查询失败，工作空间按默认处理', { employeeId, chatKind, sessionKey, error: String(err) })
                    return undefined
                })
                /**
                 * 2026-11-26 修正（用户实报 16:43）：
                 * 群聊会话 cwd 必须是**团队根**，不能只是 `<团队根>/shared/`。
                 *
                 * 事故：Lead 把海报文案写到 `<团队根>/12月冬日暖食季_海报文案与朋友圈短文.md`（
                 * 就是我们自己给它的「团队工作区」根目录），而会话 cwd 是 shared 子目录，于是
                 * DSH 沙箱判定「写入工作区之外的文件」→ 弹 danger-full-access 授权卡，
                 * 用户看到「群的工作空间就是这个目录，为什么还要授权」。
                 *
                 * 口径：群工作区 = 团队根（tasks/ 与 shared/ 都是它的子目录，用户与模型都这么认）。
                 * 群会话拿到团队根后，写根目录 / tasks/ / shared/ 都在边界内，不再无谓弹窗；
                 * 2026-11-27 起**任务会话也用群根**（见上方 task 分支），两端口径彻底统一。
                 */
                const base = cleanWorkspacePath(team?.workspacePath) ?? defaultTeamWorkspace(team?.name ?? sessionKey)
                dir = base
            } else {
                // 员工单聊 / test：一律员工自己的默认空间（不再依赖「恰好一个团队」的旧规则）。
                dir = defaultEmployeeWorkspace(employeeId)
            }
            if (!isAbsolute(dir)) {
                log().warn('工作空间不是绝对路径，忽略（会话回落默认 cwd）', { employeeId, chatKind, sessionKey, workspace: dir })
                return undefined
            }
            if (opts?.ensureDir !== false && !ensureDir(dir)) return undefined
            return dir
        } catch (err) {
            log().warn('工作空间解析失败（会话回落默认 cwd）', { employeeId, chatKind, sessionKey, error: String(err) })
            return undefined
        }
    }
}

/**
 * 会话失效判据（2026-11-27）：群聊「清上下文」（host 删 DSH 会话 + teamChatForget 清映射）与
 * 投喂并发时，openChatImpl 会复用映射里尚未清除的旧 sessionId，DSH 侧却已删除 →
 * `RemoteError: session "session-xxx" not found`。仅这类错误做「重开会话 + 重试一次」自愈；
 * 其他错误照常抛出，避免把模型/网络故障误判成会话失效而掩盖真实原因。
 */
function isSessionNotFoundError(err: unknown): boolean {
    if (!(err instanceof Error)) return false
    return /session\s+"[^"]+"\s+not found/i.test(err.message) || /SESSION_NOT_FOUND/i.test(err.message)
}

export function createEmployeeSessionService(deps: {
    employees: {
        get(id: string): Promise<EmployeeDetail | undefined>
    }
    sessions: IEmployeeSessionStore    /**
     * DSH sessionController 窄服务取用器（惰性）。
     * DSH 服务可能「晚到」（装配了 entry ≠ apply 时就绪），故此处存 getter、调用时才解析；
     * 未装配 → undefined，openChat 报「会话服务未装配」。
     */
    getDshSessions: () => SessionsServiceNarrow | undefined
    /**
     * 团队 DAO（可选）：员工会话落档时，团队 `sandbox_mode` 是「只收窄」的上限
     * （团队设了只读，员工不能更宽）。未注入 → 只看员工自己的档。
     */
    teams?: ITeamStore
    /**
     * 会话工作空间解析（2026-10-29）：建会话时用它算 cwd（= 沙箱可写边界）。
     * 未注入 / 解析不出 → `create({})`，行为同旧版（cwd = DSH 进程 cwd）。
     * 实现见 `createWorkspaceResolver`（index.ts 装配，测试可单测）。
     */
    resolveWorkspaceCwd?: (
        employeeId: string,
        chatKind: EmployeeChatKind,
        sessionKey: string,
        opts?: { ensureDir?: boolean },
    ) => Promise<string | undefined>
    /**
     * 任务板（可选）：重开会话时读任务卡片，给新会话补投「这是什么任务」的上下文。
     * 未注入 → 只重开会话、不补课（员工自行读任务板）。
     */
    taskBoard?: Pick<ITaskBoardStore, 'get'>
    /**
     * P1-0 双写镜像（方案 A）：DSH 受理成功后的投喂/回复消息镜像到 SQLite
     * （`IMessageStore.append`，员工实现 = long-conversation-store.ts）。
     * 未注入 → 镜像关闭（纯 DSH 行为，等价方案 A 落地前）。
     */
    messages?: Pick<IMessageStore, 'append'>
    /**
     * P1-2b 真摘要交接（可选）：会话维度消息镜像 DAO 的 `listBySession` 窄面。
     * 重建时按**旧 sessionId** 直读档案消息生成交接摘要；未注入或 `session.rebuildSummaryEnabled`
     * 关着 → 不读消息、不调 LLM，交接退化为纯锚点（与 P1-2 前行为一致）。
     */
    sessionMessages?: Pick<SessionMessageStore, 'listBySession'>
    /**
     * P1-2b 摘要 LLM 计费回调（可选）：摘要生成成功后按字符估算上报。
     * 由装配方落 `memory/summarize`（kind='rebuild-handover'）审计事件；未注入 = 只摘要不记账。
     */
    onRebuildSummaryBilling?: (b: { employeeId: string; inputChars: number; outputChars: number }) => void
}): EmployeeSessionService {
    /**
     * 团队当前工作空间（期望 cwd），**不建目录**（漂移检测会频繁调用）。
     * 未注入 resolver / 解析不出 → null（= 无从判定，不谎报漂移）。
     */
    async function expectedCwdOf(employeeId: string, chatKind: EmployeeChatKind, sessionKey: string): Promise<string | null> {
        if (deps.resolveWorkspaceCwd === undefined) return null
        const p = await deps.resolveWorkspaceCwd(employeeId, chatKind, sessionKey, { ensureDir: false }).catch((err: unknown) => {
            log().warn('工作空间解析异常（按未配置处理）', { employeeId, chatKind, sessionKey, error: String(err) })
            return undefined
        })
        return typeof p === 'string' && p !== '' ? p : null
    }

    /**
     * 建会话用的 cwd（**会建目录**）。
     *
     * 契约（2026-11-01 收紧）：**永不返回 undefined**。会话 cwd 就是 DSH 沙箱的可写根，旧实现
     * 「解析不出 → 不传 cwd」会让它回落 **DSH 进程 cwd**（dev 下是 `vendor/deepseek-harness`
     * 源码目录）—— 已出实证：员工在被问「你负责什么」时往 `vendor/deepseek-harness/answer.txt`
     * 写了一个文件。员工是自动跑长任务的，可写边界绝不能是「进程从哪起的」。
     *
     * 口径：团队/员工空间解析成功 → 用它；解析不出（未注入 resolver / 非绝对路径 / mkdir 失败）
     * → 兜底到员工自己的默认空间 `~/.dasep/workspaces/employee-<uuid>`。
     * 兜底也建不出来 → 抛错（宁可这条会话建不起来，也不要一条边界不明的会话）。
     */
    async function resolveCwdForCreate(employeeId: string, chatKind: EmployeeChatKind, sessionKey: string): Promise<string> {
        const resolved = deps.resolveWorkspaceCwd === undefined
            ? undefined
            : await deps.resolveWorkspaceCwd(employeeId, chatKind, sessionKey).catch((err: unknown) => {
                log().warn('工作空间解析异常（回落员工默认空间）', { employeeId, chatKind, sessionKey, error: String(err) })
                return undefined
            })
        if (typeof resolved === 'string' && isAbsolute(resolved) && ensureDir(resolved)) return resolved
        const fallback = defaultEmployeeWorkspace(employeeId)
        if (ensureDir(fallback)) {
            log().warn('会话工作空间解析失败，已回落员工默认空间（避免落到 DSH 进程 cwd）', {
                employeeId,
                chatKind,
                sessionKey,
                cwd: fallback,
            })
            return fallback
        }
        throw new Error(`无法为员工 ${employeeId} 准备会话工作空间（${chatKind}）：${fallback} 建不出来`)
    }

    /**
     * 解析会话行上落的「最近一次自动重构」元信息（JSON）。
     * 坏 JSON / 缺字段一律当「没有重构过」——提示是锦上添花，不能让它挡住打开会话。
     */
    function parseRebuildInfo(raw: string | null | undefined): EmployeeChatOpenResult['rebuilt'] {
        if (raw === null || raw === undefined || raw === '') return null
        try {
            const o = JSON.parse(raw) as Record<string, unknown>
            const previousSessionId = typeof o.from === 'string' ? o.from : ''
            if (previousSessionId === '') return null
            return {
                previousSessionId,
                trigger: o.trigger === 'tasks' ? 'tasks' : 'turns',
                threshold: typeof o.threshold === 'number' ? o.threshold : 0,
                reachedTurns: typeof o.turns === 'number' ? o.turns : 0,
                reachedTasks: typeof o.tasks === 'number' ? o.tasks : 0,
                at: typeof o.at === 'number' ? o.at : 0,
            }
        } catch (err) {
            log().warn('重构元信息解析失败，按未重构处理', { error: String(err) })
            return null
        }
    }

    function toResult(
        s: EmployeeSession,
        existing: boolean,
        expectedCwd: string | null = null,
    ): EmployeeChatOpenResult {
        const recorded = s.cwd === undefined || s.cwd === null || s.cwd === '' ? null : s.cwd
        return {
            employeeId: s.employeeId,
            sessionId: s.sessionId,
            chatKind: s.chatKind,
            sessionKey: s.sessionKey,
            status: s.status,
            createdAt: s.createdAt,
            lastActiveAt: s.lastActiveAt,
            existing,
            cwd: recorded,
            expectedCwd,
            // 只有「记录的 cwd 已知」且「团队空间已配置」且「两者不等」才算漂移。
            // 历史行 cwd=NULL（未知）→ 不判漂移：宁可少提示，也不要在老数据上诈唬人。
            workspaceDrifted: recorded !== null && expectedCwd !== null && !sameWorkspace(recorded, expectedCwd),
            // 从会话行读（不是从本次调用链传）：重构可能发生在后台投喂路径，
            // 那一刻没有 UI 接返回值，只有落库才能让用户下次打开看到提示。
            rebuilt: parseRebuildInfo(s.rebuildInfo),
        }
    }

    /**
     * S37 任务子键校验：taskId 是会话子键，空/空白会让「每任务独立」退化成「全员工共用一条」，
     * 故必须硬拒（与会话 id 校验同款严格度）。
     */
    function requireTaskId(taskId: string): string {
        const trimmed = typeof taskId === 'string' ? taskId.trim() : ''
        if (trimmed === '' || !/^[\w-]{1,64}$/.test(trimmed)) {
            throw new Error(`taskId 非法（须为 1-64 位字母数字/下划线/连字符）: ${String(taskId)}`)
        }
        return trimmed
    }

    /**
     * 群维度子键校验：teamId 是会话子键，空/非法会让「每群一条独立会话」退化成共用一条，
     * 群间上下文就会互相污染。规则同 taskId（UUID 天然满足）。
     */
    function requireTeamId(teamId: string): string {
        const trimmed = typeof teamId === 'string' ? teamId.trim() : ''
        if (trimmed === '' || !/^[\w-]{1,64}$/.test(trimmed)) {
            throw new Error(`teamId 非法（须为 1-64 位字母数字/下划线/连字符）: ${String(teamId)}`)
        }
        return trimmed
    }

    async function requireActiveEmployee(employeeId: string): Promise<EmployeeDetail> {
        const employee = await deps.employees.get(employeeId)
        if (employee === undefined) throw new Error(`员工不存在: ${employeeId}`)
        if (employee.status !== 'active') throw new Error(`员工已停用，无法建立会话: ${employeeId}`)
        return employee
    }

    /**
     * 员工会话的最终沙箱档 = 员工档 ∩ 所属团队档（**取更窄者**）。
     *
     * 三条语义：
     *  - 团队 `sandbox_mode` 是「只收窄」的上限 —— 团队设只读，员工不能更宽；
     *  - 员工自己的 `sandbox_mode` 是它的档（建员工时显式选的三档之一）；
     *  - 两者都读不到合法值 → undefined，调用方（{@link applySandboxMode}）据此落**最窄档
     *    read-only**（2026-11-01 收紧：此前 undefined = 不写 → 继承真人默认档，等于没配就放大权限）。
     */
    async function resolveEmployeeSandboxMode(employee: EmployeeDetail): Promise<SandboxMode> {
        const candidates: unknown[] = [employee.sandboxMode]
        if (deps.teams !== undefined) {
            try {
                for (const team of await deps.teams.list()) {
                    if (!team.members.some((m) => m.memberType === 'employee' && m.employeeId === employee.id)) continue
                    candidates.push(team.sandboxMode)
                }
            } catch (err) {
                // 团队读不到 → 只按员工档（不因团队查询失败而阻断建会话）。
                log().warn('团队列表读取失败，员工沙箱档按员工自身档计算', { employeeId: employee.id, error: String(err) })
            }
        }
        // 收窄数学与 host 每轮装配共用同一份纯函数（改档即生效靠它，不靠重开会话）。
        return narrowestSandboxMode(candidates)
    }

    /**
     * 把员工档落到该会话（幂等：档没变时 store 不通知订阅者）。失败只 warn，不阻断建会话。
     *
     * 契约（2026-11-01 收紧）：**配不出合法档一律落 `read-only`**。旧实现「undefined = 不写」→
     * 会话回落 store 的**默认档**（真人设置页里的「默认操作权限」，可能是「完全控制」）——
     * 等于「员工没选权限 = 继承真人的最大权限」。三档只认员工/团队配置，配不出就取最窄。
     */
    async function applySandboxMode(employee: EmployeeDetail, sessionId: string): Promise<void> {
        try {
            setSandboxMode(await resolveEmployeeSandboxMode(employee), sessionId)
        } catch (err) {
            log().warn('员工会话沙箱档落档失败（按最窄档 read-only 兜底）', {
                sessionId,
                employeeId: employee.id,
                error: String(err),
            })
            try {
                setSandboxMode('read-only', sessionId)
            } catch (err) {
                // 兜底落档再失败就交给 DSH 默认档；此处不再抛（不能因为权限档阻断建会话）。
                log().warn('员工会话沙箱档兜底落档再失败，交由 DSH 默认档', { sessionId, employeeId: employee.id, error: String(err) })
            }
        }
    }

    /**
     * 打断某个 DSH 会话的活跃轮（S21 叫停的**执行侧**，2026-10-29）。
     *
     * 此前「叫停」只写 `interrupted_at`，全仓零消费者 —— 模型照跑、工具照调，UI 上那个
     * 「已叫停」徽标纯装饰。这里接 DSH `session/cancel`（内部 `agent.cancel({kind:'user'},
     * {keepInbox:true})`）：打断当前轮但**保留待处理消息**，所以不丢活。
     *
     * 同步调用 + 同步 try/catch：cancel 是本地内存操作（abort controller），不值得异步化。
     * 三种失败都返回 false 且**不阻断**标记落库：
     *  - DSH 未装配 cancel（版本漂移）；
     *  - `session/not-found`：会话没有 attach 的 Agent（本来就没在跑）→ 正常，不 warn；
     *  - 其它异常 → warn（有诊断价值）。
     */
    function cancelTurnImpl(sessionId: string): boolean {
        const dsh = deps.getDshSessions()
        if (dsh === undefined || typeof dsh.cancel !== 'function') return false
        try {
            const out = dsh.cancel({ sessionId })
            // 契约是同步返回；万一未来改成 Promise，吞掉 rejection（不能变成未处理拒绝）。
            if (out !== null && typeof out === 'object' && typeof (out as { catch?: unknown }).catch === 'function') {
                ;(out as Promise<unknown>).catch((err: unknown) => { log().warn('叫停取消返回了 Promise 且被 reject（契约漂移：本应同步返回），已吞掉避免未处理拒绝', { where: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts#cancelTurnImpl', fields: { sessionId, error: String(err) } }) })
            }
            return true
        } catch (err) {
            const text = String(err)
            if (!text.includes('session/not-found')) {
                log().warn('打断员工会话活跃轮失败（叫停标记已落库，下次投喂仍会被拦）', { sessionId, error: text })
            }
            return false
        }
    }

    /**
     * P1-0 双写镜像：DSH 受理成功后，把投喂消息镜像到 SQLite（方案 A —— SQLite 收口读/审计/检索权威）。
     *
     * 时序纪律：**只在 DSH `accepted` 之后调用**（先 DSH 后镜像）；镜像失败只 warn、绝不阻断
     * 用户消息（fail-open，与既有链路一致）；非员工会话（getBySession 反查不到）跳过。
     * 双写一致性收敛在此单点 —— 所有员工会话投喂（sendChat / sendTaskChat / sendTeamChat /
     * deliverText）都经同一 helper。
     */
    async function mirrorFedMessage(sessionId: string, role: 'user' | 'assistant' | 'system', text: string): Promise<void> {
        const store = deps.messages
        if (store === undefined) return
        if (typeof text !== 'string' || text.trim() === '') return
        let mapKey: SessionMapKey | undefined
        try {
            const sess = await deps.sessions.getBySession(sessionId)
            if (sess === undefined) return
            mapKey = { scenario: toScenario(sess.chatKind), owner: sess.employeeId, contextKey: sess.sessionKey }
        } catch (err) {
            log().warn('双写镜像：会话反查失败（跳过本消息）', { sessionId, error: String(err) })
            return
        }
        try {
            await store.append({
                id: randomUUID(),
                mapKey,
                role,
                content: text,
                createdAt: new Date().toISOString(),
            })
        } catch (err) {
            // fail-open：SQLite 写入失败不阻断投喂（DSH 已受理，用户消息不丢）
            log().warn('双写镜像：SQLite 写入失败（fail-open，不阻断投喂）', { sessionId, role, error: String(err) })
        }
    }

    /**
     * 往指定会话投一条纯文本（`mode=steer`）。**不建会话、不走叫停闸门**：
     * 重开会话后的「补课」必须能投进去，否则新会话等于空转。
     * 失败只 warn（会话已建好，员工仍可读任务板/状态 md 自行恢复）。
     */
    async function deliverText(sessionId: string, requestId: string, text: string): Promise<boolean> {
        const dsh = deps.getDshSessions()
        if (dsh === undefined || typeof dsh.prompt !== 'function') return false
        try {
            const out = await dsh.prompt({ requestId, sessionId, mode: 'steer', content: [{ type: 'text', text }] }, new AbortController().signal)
            if (out.accepted === true) {
                log().info('会话补课/回写投喂已受理', {
                    where: 'dasep-employee/employee-session-service#deliverText',
                    fields: { sessionId, chars: text.length },
                })
                await mirrorFedMessage(sessionId, 'user', text)
                return true
            }
            return false
        } catch (err) {
            log().warn('会话补课投喂失败（会话已建好）', { sessionId, error: String(err) })
            return false
        }
    }

    /**
     * 级联叫停 / 恢复该员工的 **active 任务会话**。
     *
     * 为什么必须级联：员工真正干活是在任务会话（`chatKind='task'`）里。群里那个「叫停」如果
     * 只停 chat 维度，任务会话照跑 —— 人看到的「已叫停」就还是装饰。恢复同理级联，否则
     * 任务会话会永远卡在 interrupted。
     *
     * 单条失败不阻断其余（一个会话查不到不该让整次叫停失败）。
     */
    async function cascadeTaskSessions(
        employeeId: string,
        at: number | null,
    ): Promise<{ count: number; cancelledTurn: boolean }> {
        let count = 0
        let cancelledTurn = false
        let rows: EmployeeSession[]
        try {
            rows = await deps.sessions.listByEmployee(employeeId, 'task')
        } catch (err) {
            log().warn('级联叫停：读取员工任务会话失败（只处理 chat 维度）', { employeeId, error: String(err) })
            return { count, cancelledTurn }
        }
        for (const row of rows) {
            if (row.status !== 'active') continue
            try {
                const after = await deps.sessions.setInterrupted(employeeId, 'task', at, row.sessionKey)
                if (after === undefined) continue
                count += 1
                if (at !== null && cancelTurnImpl(after.sessionId)) cancelledTurn = true
            } catch (err) {
                // 单条失败不阻断其余
                log().warn('级联叫停：单条任务会话处理失败（继续其余）', { employeeId, sessionId: row.sessionId, error: String(err) })
            }
        }
        return { count, cancelledTurn }
    }

    /**
     * 投喂闸门：会话被叫停 → 拒投。
     *
     * 消息**不会丢**：mailbox 侧投递失败会留 `queued`（`deliverTask` 返回 false），
     * 恢复后 `recover()` 会重投；RPC 直投则直接把错误抛给人看。
     * 这是「叫停」在**投喂侧**的消费者——不查这一下，叫停只挡得住 UI 文案。
     */
    async function assertNotInterrupted(employeeId: string, chatKind: EmployeeChatKind, sessionKey: string): Promise<void> {
        const s = await deps.sessions.getActive(employeeId, chatKind, sessionKey)
        if (s === undefined || s.interruptedAt === null) return
        const at = new Date(s.interruptedAt).toLocaleString('zh-CN', { hour12: false })
        throw new Error(
            chatKind === 'task'
                ? `该任务已于 ${at} 被叫停，消息未投递（任务恢复或重新派发后才会继续）。`
                : `该员工会话已于 ${at} 被叫停，消息未投递（先恢复再发）。`,
        )
    }

    /**
     * P0-4：按配置重建主线会话；不需要重建 → `undefined`（调用方继续走复用分支）。
     *
     * **失败一律回落 undefined**：宁可继续用旧会话，也不能因为重建失败把投喂挡死
     * （重建是优化项，不是正确性依赖）。
     */
    async function maybeRebuildSession(employee: EmployeeDetail, existing: EmployeeSession): Promise<EmployeeChatOpenResult | undefined> {
        const cfg = getEmployeeModuleSettings().session
        if (!shouldRebuildSession(existing, cfg)) return undefined
        const dsh = deps.getDshSessions()
        if (dsh === undefined) return undefined
        try {
            const cwd = await resolveCwdForCreate(employee.id, existing.chatKind, existing.sessionKey)
            const created = await dsh.create({ cwd })
            if (created === undefined || typeof created.sessionId !== 'string' || created.sessionId === '') return undefined
            await applySandboxMode(employee, created.sessionId)
            // S18b 员工模型装配（2026-11-12）：显式模型 → 装；空 → 回落全局主模型。
            await applyEffectiveModel(created.sessionId, employee, true)
            // 覆盖映射（同维度+子键）：session_id 换新、status=active。
            // rebuildInfo 一并落库：重构常发生在后台投喂路径，UI 那会儿不在场，
            // 只有存下来用户下次打开才能看到「会话已归档重开」。
            const rebuildInfo = JSON.stringify({
                from: existing.sessionId,
                trigger: cfg.rebuildTrigger,
                threshold: cfg.rebuildTrigger === 'tasks' ? cfg.rebuildAfterTasks : cfg.rebuildAfterTurns,
                turns: existing.turnCount ?? 0,
                tasks: existing.taskCount ?? 0,
                at: Date.now(),
            })
            const recorded = await deps.sessions.record(
                employee.id,
                created.sessionId,
                existing.chatKind,
                existing.sessionKey,
                cwd ?? null,
                rebuildInfo,
            )
            markHeadlessSession(created.sessionId, true)
            await deps.sessions.resetRebuildCounters(employee.id, existing.chatKind, existing.sessionKey)
            log().info('员工主线会话按配置重构（旧会话归档，上下文已交接）', {
                where: 'dasep-employee/employee-session-service#maybeRebuildSession',
                fields: {
                    employeeId: employee.id,
                    previousSessionId: existing.sessionId,
                    sessionId: created.sessionId,
                    trigger: cfg.rebuildTrigger,
                    turnCount: existing.turnCount ?? 0,
                    taskCount: existing.taskCount ?? 0,
                },
            })
            // 交接消息：让新会话知道「自己被重开了」而不是彻底失忆。
            // 不查任务列表（要跨团队聚合，成本高且易失败）；背景让员工自己读状态 md / 任务板。
            //
            // P1-2b：真摘要交接（默认关）。开关关着 / 未注入消息 DAO → summary 保持 null，
            // 交接与 P1-2 前逐字节一致；开着则读旧会话档案 → LLM 摘要，任何失败回退 null（锚点）。
            let summary: string | null = null
            if (cfg.rebuildSummaryEnabled && deps.sessionMessages !== undefined) {
                summary = await generateRebuildHandoverSummary({
                    previousSessionId: existing.sessionId,
                    source: deps.sessionMessages,
                    maxChars: cfg.rebuildSummaryMaxChars,
                    onBilling:
                        typeof deps.onRebuildSummaryBilling === 'function'
                            ? (b) => deps.onRebuildSummaryBilling!({ employeeId: employee.id, ...b })
                            : undefined,
                }).catch((err: unknown) => {
                    log().warn('会话重建交接摘要生成失败（回退 null，不影响重建）', {
                        where: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts#maybeRebuildSession',
                        fields: { employeeId: employee.id, previousSessionId: existing.sessionId, error: String(err) },
                    })
                    return null
                })
            }
            const handover = buildChatHandover({
                employeeName: employee.name,
                trigger: cfg.rebuildTrigger,
                rounds: cfg.rebuildAfterTurns,
                tasks: cfg.rebuildAfterTasks,
                cwd: cwd ?? null,
                recentTasks: [],
                summary,
                previousSessionId: existing.sessionId,
            })
            await deliverText(created.sessionId, `employee-rebuild-${randomUUID()}`, handover).catch((err: unknown) => {
                log().warn('会话重建交接说明投递失败（新会话已建立，交接说明可能缺失）', {
                    where: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts#maybeRebuildSession',
                    fields: { employeeId: employee.id, sessionId: created.sessionId, error: String(err) },
                })
                return false
            })
            return toResult(recorded, false, await expectedCwdOf(employee.id, existing.chatKind, existing.sessionKey))
        } catch (err) {
            logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'maybeRebuildSession' }, err, { employeeId: employee.id, previousSessionId: existing.sessionId })
            return undefined
        }
    }

    /**
     * 幂等打开员工会话：可继续（复用 active 会话）或新建（DSH create 成功后落映射）。
     * 维度由入参决定：`chat` 主线（子键 ''）或 `task` 任务会话（子键 = taskId）。
     */
    async function openChatImpl(
        employeeId: string,
        chatKind: EmployeeChatKind,
        sessionKey: string,
    ): Promise<EmployeeChatOpenResult> {
        const employee = await requireActiveEmployee(employeeId)
        const existing = await deps.sessions.getActive(employeeId, chatKind, sessionKey)
        if (existing !== undefined) {
            // P0-4：按配置定期重构主线会话（默认关）。放在「复用」之前——
            // 达标就在这里换掉会话，本次投喂直接落进新会话，不必额外空转一轮。
            const rebuilt = await maybeRebuildSession(employee, existing)
            if (rebuilt !== undefined) return rebuilt
            // 2026-11-30：复用前补一次工作目录。老会话记录的 cwd 可能被外部删掉（清数据 /
            // 手工清理 workspaces 目录）—— DSH prompt 会报 "working-directory: directory does not
            // exist"，这一轮**不会产出任何 assistant 消息**，前端只看到 30s 首帧超时 +
            // 「上次发送未收到回复，可重试」，看起来像模型抽风，实则是目录没了。
            if (typeof existing.cwd === 'string' && existing.cwd !== '' && !ensureDir(existing.cwd)) {
                throw new Error(`会话工作目录不存在且无法重建：${existing.cwd}。请关闭该会话后重新打开。`)
            }
            // 复用既有会话也重落一次档：员工/团队改过档后，下次打开即生效（幂等，档没变不通知）。
            await applySandboxMode(employee, existing.sessionId)
            // 复用既有会话也重装生效模型（2026-11-12）：空 model 员工（如管家）的旧会话是
            // intern-s1 兜底建的，必须每开必装，否则修复不生效；显式模型员工 force=false 跳过。
            await applyEffectiveModel(existing.sessionId, employee)
            // 团队工作空间可能在建会话之后改过 → 顺带把「期望 cwd」算出来，UI 据此提示重开会话。
            return toResult(existing, true, await expectedCwdOf(employeeId, chatKind, sessionKey))
        }
        const dsh = deps.getDshSessions()
        if (dsh === undefined) {
            throw new Error('DSH 会话服务未装配（ctx.sessionController 缺失），无法为员工建立会话')
        }
        // 工作空间（2026-11-01 收紧）：会话 cwd 一律显式传入（员工默认空间兜底），
        // **绝不**让 DSH 回落进程 cwd —— 那是 vendor 源码目录，员工会往里写文件。
        const cwd = await resolveCwdForCreate(employeeId, chatKind, sessionKey)
        const created = await dsh.create({ cwd })
        if (created === undefined || typeof created.sessionId !== 'string' || created.sessionId === '') {
            throw new Error(`DSH 会话创建失败（返回无 sessionId）: ${JSON.stringify(created)}`)
        }
        // 员工级沙箱档（2026-10-29）：不落这一步，员工会话就只能沿用「默认档」——
        // 一个员工切档别的会话跟着变（旧 store 是进程级单值）。
        await applySandboxMode(employee, created.sessionId)
        // 2026-11-13：新建会话强制装配生效模型（员工设置 > 设置页主模型，走单一真源）。
        // force=true 是必需的：selectModel 会把选择持久化为 DSH 全局默认，所以复用会话不重装，
        // 但新会话必须按员工设置装一次，否则「员工设置的模型」从来没真正进过会话。
        await applyEffectiveModel(created.sessionId, employee, true)
        // cwd 落库（2026-10-29）：记下这条会话的沙箱可写根。解析不出（团队没配空间）→ 传 null
        // 显式记「未知」，而不是省略（省略=保持旧值，对新建槽位等价，但语义含糊）。
        const recorded = await deps.sessions.record(employeeId, created.sessionId, chatKind, sessionKey, cwd ?? null)
        // 员工会话没有聊天窗 → 登记为「无 UI 会话」，授权请求改用 30 分钟窗口
        // （默认 120s 会让任务板的轮询根本来不及看到就被判拒绝）。
        markHeadlessSession(created.sessionId, true)
        log().info('员工会话已创建', {
            where: 'dasep-employee/employee-session-service#openChatImpl',
            fields: {
                employeeId,
                sessionId: created.sessionId,
                chatKind,
                sessionKey,
                cwd: cwd ?? null,
                model: typeof employee.model === 'string' && employee.model !== '' ? employee.model : null,
                sandboxMode: String(employee.sandboxMode ?? 'unknown'),
            },
        })
        return toResult(recorded, false, cwd ?? null)
    }

    /**
     * S18b 底层：直接以 provider/model 装配会话模型（绕过 `<provider>:<modelId>` 解析）。
     * 窄服务无 selectModel / DSH 拒绝受理 → warn 降级（会话继续用默认模型）。
     */
    async function applyEmployeeModelParts(sessionId: string, provider: string, model: string): Promise<void> {
        const dsh = deps.getDshSessions()
        if (dsh === undefined || typeof dsh.selectModel !== 'function') {
            log().warn('DSH 会话服务未装配 session/selectModel，员工模型装配跳过（会话用默认模型）', { sessionId })
            return
        }
        try {
            await dsh.selectModel({ sessionId, provider, model })
        } catch (err) {
            log().warn('员工模型装配失败（会话继续用默认模型）', {
                sessionId,
                provider,
                model,
                error: String(err),
            })
        }
    }

    /**
     * S18b：为员工会话安装员工显式模型（`<provider>:<modelId>`）。解析非法 → warn 跳过。
     */
    async function applyEmployeeModel(sessionId: string, ref: string): Promise<void> {
        const sep = ref.indexOf(':')
        if (sep <= 0 || sep === ref.length - 1) {
            log().warn('员工模型引用格式非法，跳过装配（会话用默认模型）', { employeeModel: ref })
            return
        }
        await applyEmployeeModelParts(sessionId, ref.slice(0, sep), ref.slice(sep + 1))
    }

    /**
     * 给员工会话装配「生效模型」（S18b 修正 2026-11-12 / 口径统一 2026-11-13）：
     *   - 员工显式设置了模型（`<provider>:<modelId>`）→ 装该模型（管家同样适用）；
     *   - 员工未设置（model 空）→ 回落「设置·模型与智能·主模型」，走
     *     `resolveGlobalDefaultModel()` 单一真源（动态读 agentDefaultModel，env 仅兜底），
     *     不再直接读启动时的 env 快照 —— 这样设置页换主模型后新开会话立即跟随。
     *     不显式装配会让 DSH 用 `llm-pi-ai.providers` 第一个（intern-s1）兜底，与用户刚设的
     *     主模型脱节 —— 正是「管家回复失败：pi-ai provider "intern-s1" has no configured
     *     model "intern-s1"」的根因（管家/无显式模型员工的会话全部落到 intern-s1）。
     *   新建 / 重开会话传 force=true 装一次；复用会话 force=false 跳过（selectModel 会写 DSH
     *   全局默认，不能每开必装）；空 model 员工（如管家）每开都回落主模型，确保主模型变更
     *   即时生效、且修复覆盖存量会话。装配失败一律 warn 降级，不阻断会话。
     */
    async function applyEffectiveModel(sessionId: string, employee: EmployeeDetail, force = false): Promise<void> {
        // 2026-11-30：统一走 resolveEffectiveModel + agentSafeModel —— doubao 等无函数调用模型
        // 在员工 Agent 会话里会被换成安全回落，避免「28 个协作工具 unresolved → Lead 意图超时」。
        // 员工显式模型优先，但同样过安全判定；source=agent-safe 时记一条 warn 便于排查。
        const own = typeof employee.model === 'string' && employee.model.trim() !== '' ? employee.model : ''
        if (own !== '') {
            const ref = resolveEffectiveModel(own)
            if (ref === null) return
            // force=false（复用会话）时：只在不安全被替换时才装 —— 正常情况仍跳过，
            // 避免每次开会话都 selectModel 把全局默认改写一遍（原设计意图，见 :1052 注释）。
            if (!force && ref.source !== 'agent-safe') return
            if (ref.source === 'agent-safe') {
                log().warn('员工会话模型已按 Agent 安全策略替换（原模型无函数调用）', {
                    employeeId: employee.id, sessionId, requested: own, safe: `${ref.provider}:${ref.model}`, force,
                })
            }
            await applyEmployeeModelParts(sessionId, ref.provider, ref.model)
            return
        }
        const fallback = resolveGlobalDefaultModel()
        if (fallback === null) return // 无全局默认 → 沿用 DSH 默认，不强行装配
        if (fallback.source === 'agent-safe') {
            log().warn('全局默认模型已按 Agent 安全策略替换（原模型无函数调用）', {
                employeeId: employee.id, sessionId, safe: `${fallback.provider}:${fallback.model}`,
            })
        }
        await applyEmployeeModelParts(sessionId, fallback.provider, fallback.model)
    }

    return {
        /** 幂等打开员工单聊会话：可继续（复用 active 会话）或新建（DSH create 成功后落映射）。 */
        async openChat(employeeId): Promise<EmployeeChatOpenResult> {
            return openChatImpl(employeeId, 'chat', '')
        },

        async getChat(employeeId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.getActive(employeeId, 'chat', '')
            return s === undefined ? undefined : toResult(s, true, await expectedCwdOf(employeeId, 'chat', ''))
        },

        async closeChat(employeeId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.close(employeeId, 'chat', '')
            return s === undefined ? undefined : toResult(s, false)
        },

        async openTaskChat(employeeId, taskId): Promise<EmployeeChatOpenResult> {
            return openChatImpl(employeeId, 'task', requireTaskId(taskId))
        },

        async getTaskChat(employeeId, taskId): Promise<EmployeeChatOpenResult | undefined> {
            const key = requireTaskId(taskId)
            const s = await deps.sessions.getActive(employeeId, 'task', key)
            return s === undefined ? undefined : toResult(s, true, await expectedCwdOf(employeeId, 'task', key))
        },

        async closeTaskChat(employeeId, taskId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.close(employeeId, 'task', requireTaskId(taskId))
            return s === undefined ? undefined : toResult(s, false)
        },

        /**
         * 重开会话（2026-10-29）：关旧建新，新会话按**当前**团队工作空间建。
         *
         * 顺序（每步都有理由）：
         *  ① 先打断旧会话正在跑的轮 —— 不打断的话它还会往旧 cwd 写东西，
         *     而「纠正 cwd」正是本操作的目的；
         *  ② 再建新会话（此时 resolver 会确保目录存在）；
         *  ③ 覆盖映射（同主键 UPSERT，旧 sessionId 脱离映射）；
         *  ④ 任务维度补投一条「这是什么任务 + 先看目录现状」的上下文（新会话没有旧历史）。
         *
         * **不自动重开**：上下文会丢，必须由人/Lead 显式触发（UI 只在漂移时提示）。
         */
        async restartSession(employeeId, chatKind, sessionKey = ''): Promise<EmployeeSessionRestartResult> {
            const key = chatKind === 'task' ? requireTaskId(sessionKey) : ''
            const employee = await requireActiveEmployee(employeeId)
            const dsh = deps.getDshSessions()
            if (dsh === undefined) {
                throw new Error('DSH 会话服务未装配（ctx.sessionController 缺失），无法重开会话')
            }
            const previous = await deps.sessions.getActive(employeeId, chatKind, key)
            const cancelledTurn = previous === undefined ? false : cancelTurnImpl(previous.sessionId)

            const cwd = await resolveCwdForCreate(employeeId, chatKind, key)
            const created = await dsh.create({ cwd })
            if (created === undefined || typeof created.sessionId !== 'string' || created.sessionId === '') {
                throw new Error(`DSH 会话创建失败（返回无 sessionId）: ${JSON.stringify(created)}`)
            }
            await applySandboxMode(employee, created.sessionId)
            // S18b 员工模型装配（2026-11-12）：显式模型 → 装；空 → 回落全局主模型。
            await applyEffectiveModel(created.sessionId, employee, true)
            // 覆盖映射：session_id 换新、status=active、interrupted_at 清空（见 store.record 注释）。
            const recorded = await deps.sessions.record(employeeId, created.sessionId, chatKind, key, cwd ?? null)
            markHeadlessSession(created.sessionId, true)
            log().info('员工会话已重开（关旧建新，标记为 headless）', {
                where: 'dasep-employee/employee-session-service#restartSession',
                fields: {
                    employeeId,
                    chatKind,
                    sessionKey: key,
                    previousSessionId: previous === undefined ? null : previous.sessionId,
                    sessionId: created.sessionId,
                    cwd: cwd ?? null,
                },
            })

            // 任务会话补课：没有任务（或未注入任务板）就跳过，不阻断重开本身。
            let bootstrapped = false
            if (chatKind === 'task' && deps.taskBoard !== undefined) {
                const task = await deps.taskBoard.get(key).catch((err: unknown) => {
                    log().warn('重开会话时读任务失败（跳过补课投喂）', { employeeId, taskId: key, error: String(err) })
                    return undefined
                })
                if (task !== undefined) {
                    const text = buildRestartBootstrap({
                        task,
                        cwd: cwd ?? null,
                        reason: previous === undefined ? '该任务此前没有建立过会话' : '工作空间/上下文已重开',
                    })
                    bootstrapped = await deliverText(created.sessionId, `employee-restart-${randomUUID()}`, text)
                }
            }
            return {
                employeeId,
                chatKind,
                sessionKey: key,
                previousSessionId: previous === undefined ? null : previous.sessionId,
                session: toResult(recorded, false, cwd ?? null),
                cancelledTurn,
                bootstrapped,
            }
        },

        /**
         * S21 叫停（chat 维度）：写 interrupted_at **并真的打断当前轮**。
         * 顺序很重要：先落标记再 cancel —— 万一 cancel 之后模型还在收尾调用工具，
         * 工具侧/投喂侧读到的已经是「已叫停」。
         */
        async interrupt(employeeId): Promise<EmployeeInterruptResult> {
            const employee = await deps.employees.get(employeeId)
            if (employee === undefined) throw new Error(`员工不存在: ${employeeId}`)
            if (employee.status !== 'active') throw new Error(`员工已停用: ${employeeId}`)
            const at = Date.now()
            const s = await deps.sessions.setInterrupted(employeeId, 'chat', at)
            if (s === undefined) throw new Error(`员工会话不存在（先 openChat 建会话）: ${employeeId}`)
            let cancelledTurn = cancelTurnImpl(s.sessionId)
            // 级联任务会话：「叫停这个员工」= 全停，不只是单聊主线。
            const cascade = await cascadeTaskSessions(employeeId, at)
            cancelledTurn = cancelledTurn || cascade.cancelledTurn
            return { ...toResult(s, true), cancelledTurn, taskSessions: cascade.count }
        },

        /** S21 恢复：真人解除叫停（interrupted_at → null，同样级联任务会话）。 */
        async resume(employeeId): Promise<EmployeeChatOpenResult | undefined> {
            const s = await deps.sessions.setInterrupted(employeeId, 'chat', null)
            if (s === undefined) return undefined
            await cascadeTaskSessions(employeeId, null)
            return toResult(s, true)
        },

        /** 任务维度叫停：落标记 + 打断该任务会话的活跃轮（会话没建 → undefined，无需打断）。 */
        async interruptTaskChat(employeeId, taskId): Promise<EmployeeInterruptResult | undefined> {
            const key = requireTaskId(taskId)
            const existing = await deps.sessions.getActive(employeeId, 'task', key)
            if (existing === undefined) return undefined
            const s = await deps.sessions.setInterrupted(employeeId, 'task', Date.now(), key)
            if (s === undefined) return undefined
            const cancelledTurn = cancelTurnImpl(s.sessionId)
            return { ...toResult(s, true), cancelledTurn, taskSessions: 1 }
        },

        async resumeTaskChat(employeeId, taskId): Promise<EmployeeChatOpenResult | undefined> {
            const key = requireTaskId(taskId)
            const existing = await deps.sessions.getActive(employeeId, 'task', key)
            if (existing === undefined) return undefined
            const s = await deps.sessions.setInterrupted(employeeId, 'task', null, key)
            return s === undefined ? undefined : toResult(s, true)
        },

        cancelTurn(sessionId): boolean {
            const id = typeof sessionId === 'string' ? sessionId.trim() : ''
            return id === '' ? false : cancelTurnImpl(id)
        },

        /** P0-4：主线会话的「完成任务」计数 +1（旁路，失败静默）。 */
        async bumpTaskCount(employeeId): Promise<void> {
            await deps.sessions.bumpRebuildCounter(employeeId, 'chat', 'task', '').catch((err: unknown) => {
                log().warn('主线会话完成任务计数失败（旁路，不影响任务本身）', { employeeId, error: String(err) })
            })
        },

        /** S21 查询叫停状态（无会话 → undefined；中断 → interruptedAt 时间戳）。 */
        async interruptState(employeeId): Promise<{ employeeId: string; interrupted: boolean; interruptedAt: number | null } | undefined> {
            const s = await deps.sessions.getActive(employeeId, 'chat')
            return s === undefined ? undefined : { employeeId, interrupted: s.interruptedAt !== null, interruptedAt: s.interruptedAt }
        },

        async sendChat(employeeId, message, attachments, systemHint): Promise<{ accepted: true; employeeId: string; sessionId: string }> {
            const text = typeof message === 'string' ? message.trim() : ''
            const parts = normalizeAttachments(attachments)
            const hint = typeof systemHint === 'string' ? systemHint.trim() : ''
            if (text === '' && parts.length === 0) throw new Error('消息不能为空')
            // 幂等 open：无会话先建（先建后记；员工须 active——openChatImpl 内已校验）。
            // S37 签名 (employeeId, chatKind, sessionKey)：单聊主线 = chat 维度 + 空子键。
            const opened = await openChatImpl(employeeId, 'chat', '')
            // 叫停闸门（2026-10-29）：被叫停的会话不再接受投喂 —— 否则「叫停」只是 UI 文案。
            await assertNotInterrupted(employeeId, 'chat', '')
            const dsh = deps.getDshSessions()
            if (dsh === undefined || typeof dsh.prompt !== 'function') {
                throw new Error('DSH 会话服务未装配（sessionController.prompt 缺失），无法发送消息')
            }
            // 正文 + 附件片一起提交：附件先经 DSH 上传端点拿 receiptId（见前端
            // useChatAttachments#serialize），这里只做引用，不搬运字节。
            // systemHint 只拼进 DSH 的 content；下面的双写镜像仍写 `text`（用户原文）。
            const promptText = text === '' ? hint : hint === '' ? text : `${text}\n\n${hint}`
            const content: DshPromptContentPart[] = promptText === '' ? [...parts] : [{ type: 'text', text: promptText }, ...parts]
            const requestId = `employee-chat-${randomUUID()}`
            // session/prompt 的 controller 实现首行即 signal.throwIfAborted()，
            // 进程内直调必须给一个未中止的 signal（RPC 层由传输层注入）。
            log().info('投喂员工单聊消息 → 进入执行', {
                where: 'dasep-employee/employee-session-service#sendChat',
                fields: { employeeId, sessionId: opened.sessionId, chars: text.length, attachments: parts.length, hasSystemHint: hint !== '', requestId },
            })
            let accepted: { accepted: boolean }
            try {
                accepted = await dsh.prompt({
                    requestId,
                    sessionId: opened.sessionId,
                    // 执行中追加消息模式（2026-11-04 配置化）：真源 = config.yml employeeModule
                    // 键的 chat.followupMode（默认 steer=打断 —— 人发消息的语义；queue = 当前轮
                    // 结束后自动接续）。会话空闲时两档等价，只有「员工正在跑」时才有差异。
                    mode: getEmployeeModuleSettings().chat.followupMode,
                    content,
                }, new AbortController().signal)
            } catch (err) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'sendChat' }, err, { employeeId, sessionId: opened.sessionId, requestId })
                throw err
            }
            if (!accepted.accepted) {
                log().warn('DSH 会话拒绝受理单聊消息', {
                    where: 'dasep-employee/employee-session-service#sendChat',
                    fields: { employeeId, sessionId: opened.sessionId, requestId },
                })
                throw new Error(`DSH 会话拒绝受理消息: ${JSON.stringify(accepted)}`)
            }
            // 轮次受理：turn 生命周期开始（模型开始执行）。
            log().info('员工单聊会话 turn 已受理（进入模型执行）', {
                where: 'dasep-employee/employee-session-service#sendChat',
                fields: { employeeId, sessionId: opened.sessionId, requestId },
            })
            // P0-4：轮次计数（重构触发依据）。旁路操作 —— 计数失败绝不影响投递结果。
            await deps.sessions.bumpRebuildCounter(employeeId, 'chat', 'turn', '').catch((err: unknown) => {
                log().warn('轮次计数失败（旁路，不影响投递结果）', { employeeId, sessionId: opened.sessionId, error: String(err) })
            })
            // P1-0 双写镜像：DSH 受理成功 → SQLite（fail-open，不阻断）
            await mirrorFedMessage(opened.sessionId, 'user', text)
            return { accepted: true, employeeId, sessionId: opened.sessionId }
        },

        async promptQueue(sessionId, text): Promise<boolean> {
            const body = typeof text === 'string' ? text.trim() : ''
            if (body === '' || sessionId === '') return false
            const dsh = deps.getDshSessions()
            if (dsh === undefined || typeof dsh.prompt !== 'function') return false
            const requestId = `employee-followup-${randomUUID()}`
            try {
                const accepted = await dsh.prompt(
                    { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text: body }] },
                    new AbortController().signal,
                )
                if (!accepted.accepted) {
                    log().warn('DSH 会话拒绝受理追加消息（queue）', {
                        where: 'dasep-employee/employee-session-service#promptQueue',
                        fields: { sessionId, requestId },
                    })
                    return false
                }
                log().info('追加消息已进入会话队列（mode=queue）', {
                    where: 'dasep-employee/employee-session-service#promptQueue',
                    fields: { sessionId, chars: body.length, requestId },
                })
                return true
            } catch (err) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'promptQueue' }, err, { sessionId, requestId })
                return false
            }
        },

        async promptSteer(sessionId, text): Promise<boolean> {
            const body = typeof text === 'string' ? text.trim() : ''
            if (body === '' || sessionId === '') return false
            const dsh = deps.getDshSessions()
            if (dsh === undefined || typeof dsh.prompt !== 'function') return false
            const requestId = `employee-followup-${randomUUID()}`
            try {
                const accepted = await dsh.prompt(
                    { requestId, sessionId, mode: 'steer', content: [{ type: 'text', text: body }] },
                    new AbortController().signal,
                )
                if (!accepted.accepted) {
                    log().warn('DSH 会话拒绝受理追加消息（steer）', {
                        where: 'dasep-employee/employee-session-service#promptSteer',
                        fields: { sessionId, requestId },
                    })
                    return false
                }
                log().info('追加消息已打断当前轮（mode=steer）', {
                    where: 'dasep-employee/employee-session-service#promptSteer',
                    fields: { sessionId, chars: body.length, requestId },
                })
                return true
            } catch (err) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'promptSteer' }, err, { sessionId, requestId })
                return false
            }
        },

        async sendTaskChat(employeeId, taskId, message, attachments): Promise<{ accepted: true; employeeId: string; sessionId: string }> {
            const text = typeof message === 'string' ? message.trim() : ''
            const parts = normalizeAttachments(attachments)
            if (text === '' && parts.length === 0) throw new Error('消息不能为空')
            // 幂等 open：无任务会话先建（每任务独立会话，子键 = taskId；requireTaskId 校验同 sendChat）。
            const key = requireTaskId(taskId)
            const opened = await openChatImpl(employeeId, 'task', key)
            // 叫停闸门：任务被叫停后不再投喂（mailbox 侧会留 queued，恢复后重投）。
            await assertNotInterrupted(employeeId, 'task', key)
            const dsh = deps.getDshSessions()
            if (dsh === undefined || typeof dsh.prompt !== 'function') {
                throw new Error('DSH 会话服务未装配（sessionController.prompt 缺失），无法发送消息')
            }
            // 正文 + 附件片一起提交（与 sendChat 同款 content 拼装）。
            const content: DshPromptContentPart[] = text === '' ? [...parts] : [{ type: 'text', text }, ...parts]
            const requestId = `employee-task-chat-${randomUUID()}`
            log().info('投喂员工任务会话消息 → 进入执行', {
                where: 'dasep-employee/employee-session-service#sendTaskChat',
                fields: { employeeId, taskId: key, sessionId: opened.sessionId, chars: text.length, attachments: parts.length, requestId },
            })
            let accepted: { accepted: boolean }
            try {
                accepted = await dsh.prompt({
                    requestId,
                    sessionId: opened.sessionId,
                    mode: 'steer',
                    content,
                }, new AbortController().signal)
            } catch (err) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'sendTaskChat' }, err, { employeeId, taskId: key, sessionId: opened.sessionId, requestId })
                throw err
            }
            if (!accepted.accepted) {
                log().warn('DSH 会话拒绝受理任务消息', {
                    where: 'dasep-employee/employee-session-service#sendTaskChat',
                    fields: { employeeId, taskId: key, sessionId: opened.sessionId, requestId },
                })
                throw new Error(`DSH 会话拒绝受理消息: ${JSON.stringify(accepted)}`)
            }
            log().info('员工任务会话 turn 已受理（进入模型执行）', {
                where: 'dasep-employee/employee-session-service#sendTaskChat',
                fields: { employeeId, taskId: key, sessionId: opened.sessionId, requestId },
            })
            // P1-0 双写镜像：DSH 受理成功 → SQLite（fail-open，不阻断）
            await mirrorFedMessage(opened.sessionId, 'user', text)
            return { accepted: true, employeeId, sessionId: opened.sessionId }
        },

        async sendTeamChat(employeeId, teamId, message, attachments): Promise<{ accepted: true; employeeId: string; sessionId: string }> {
            const text = typeof message === 'string' ? message.trim() : ''
            const parts = normalizeAttachments(attachments)
            if (text === '' && parts.length === 0) throw new Error('消息不能为空')
            // 幂等 open：无群会话先建（每群独立会话，子键 = teamId）。
            const key = requireTeamId(teamId)
            const opened = await openChatImpl(employeeId, 'team', key)
            // 叫停闸门：与单聊/任务同口径（当前叫停只覆盖 chat + task，team 维度恒通过）。
            await assertNotInterrupted(employeeId, 'team', key)
            const dsh = deps.getDshSessions()
            if (dsh === undefined || typeof dsh.prompt !== 'function') {
                throw new Error('DSH 会话服务未装配（sessionController.prompt 缺失），无法发送消息')
            }
            const content: DshPromptContentPart[] = text === '' ? [...parts] : [{ type: 'text', text }, ...parts]
            let sessionId = opened.sessionId
            let requestId = `employee-team-chat-${randomUUID()}`
            log().info('投喂员工群聊会话消息 → 进入执行', {
                where: 'dasep-employee/employee-session-service#sendTeamChat',
                fields: { employeeId, teamId: key, sessionId, chars: text.length, attachments: parts.length, requestId },
            })
            const promptOnce = async (sid: string, rid: string): Promise<{ accepted: boolean }> => {
                // 闭包内重新窄化：TS 不把外层 `dsh === undefined` 的检查带到闭包里。
                const api = dsh
                if (api === undefined || typeof api.prompt !== 'function') {
                    throw new Error('DSH 会话服务未装配（sessionController.prompt 缺失），无法发送消息')
                }
                return await api.prompt({ requestId: rid, sessionId: sid, mode: 'steer', content }, new AbortController().signal)
            }

            let accepted: { accepted: boolean }
            try {
                accepted = await promptOnce(sessionId, requestId)
            } catch (err) {
                if (!isSessionNotFoundError(err)) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'sendTeamChat' }, err, { employeeId, teamId: key, sessionId, requestId })
                    throw err
                }
                // 2026-11-27 竞态自愈：清上下文与投喂撞车时，openChatImpl 拿到的是已被 DSH
                // 删除的旧 sessionId。重开会话（关旧建新 + 覆盖映射 + 重装模型）后只重试一次，
                // 避免真人重发一条消息却永远卡在「群里有消息、员工没接住」。
                log().warn('投喂命中会话失效（清上下文竞态），重开会话后重试一次', {
                    where: 'dasep-employee/employee-session-service#sendTeamChat.sessionRetry',
                    fields: { employeeId, teamId: key, staleSessionId: sessionId },
                })
                try {
                    // 与 restartSession 同语义（关旧建新 + 覆盖映射 + 重装模型）；这里内联，
                    // 因为 restartSession 是返回对象上的方法，对象方法内部裸调用会 ReferenceError。
                    const employee = await requireActiveEmployee(employeeId)
                    const cwd = await resolveCwdForCreate(employeeId, 'team', key)
                    const recreated = await dsh.create({ cwd })
                    if (recreated === undefined || typeof recreated.sessionId !== 'string' || recreated.sessionId === '') {
                        throw new Error(`重开会话失败（返回无 sessionId）: ${JSON.stringify(recreated)}`)
                    }
                    await applySandboxMode(employee, recreated.sessionId)
                    await applyEffectiveModel(recreated.sessionId, employee, true)
                    const recorded = await deps.sessions.record(employeeId, recreated.sessionId, 'team', key, cwd ?? null)
                    markHeadlessSession(recreated.sessionId, true)
                    sessionId = recorded.sessionId
                    requestId = `employee-team-chat-retry-${randomUUID()}`
                    accepted = await promptOnce(sessionId, requestId)
                } catch (retryErr) {
                    logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-session-service.ts', fn: 'sendTeamChat.sessionRetry' }, retryErr, { employeeId, teamId: key, sessionId, requestId })
                    throw retryErr
                }
            }
            if (!accepted.accepted) {
                log().warn('DSH 会话拒绝受理群聊消息', {
                    where: 'dasep-employee/employee-session-service#sendTeamChat',
                    fields: { employeeId, teamId: key, sessionId, requestId },
                })
                throw new Error(`DSH 会话拒绝受理消息: ${JSON.stringify(accepted)}`)
            }
            log().info('员工群聊会话 turn 已受理（进入模型执行）', {
                where: 'dasep-employee/employee-session-service#sendTeamChat',
                fields: { employeeId, teamId: key, sessionId, requestId },
            })
            // P1-0 双写镜像：DSH 受理成功 → SQLite（fail-open，不阻断；群聊聊天室消息不经此 —— S11）
            await mirrorFedMessage(sessionId, 'user', text)
            return { accepted: true, employeeId, sessionId }
        },
    }
}
