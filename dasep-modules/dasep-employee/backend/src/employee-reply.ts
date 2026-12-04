/**
 * P3/S31 · 员工回复回写团队聊天室（群里 @ 员工的回答从此可见）。
 *
 * ## 为什么单独一个文件
 * 回写是「员工协作闭环」的另一半：P2 给的工具让员工**主动**发言（team_chat_say），
 * 但员工**被 @ 后的自然语言回复**此前没有任何回写通道（M5）——群里提问、员工在自己的
 * DSH 会话里回答，群里的人永远看不到。这里把捕获到的回复写进 dasep_chat_message。
 *
 * ## 落点约束（架构 2026-10-29）
 * 逻辑全部在本模块；dasep-desktop/host 的 `agent/assistant-stream` 捕获器只负责把
 * (sessionId, text) 递进来——host 不碰 DAO、不做业务判断（同 P2 协作工具的分工）。
 *
 * ## 与 P2 `team_chat_say` 的边界（防双发）
 * - `team_chat_say` = 员工**主动**调工具发言 → 工具内已直接写 chat_message；
 * - 本函数 = 员工 agent 的**自然语言输出**（assistant text-delta）自动回写；
 * 两者来源不同（tool call vs assistant text），天然不重叠。
 *
 * ## 与「Lead 意图回复」的边界（防双发，重要）
 * Lead 被投喂 task-intent 后的自然语言回复，会被 host 捕获器 markReplied → 消费者以
 * Lead 身份回发聊天室（index.ts 的 chatStore.send）。若本函数再回写一次，群里会出现
 * **同一个人同一句话两条**。故：该会话存在 awaiting 意图 → 判定为 Lead 意图回复 → 跳过
 * （交消费者处理），只回写「非意图会话」的员工回复。
 *
 * ## 2026-11-06 方案 A：Agent 状态标记回写（群聊 ②③ + ① 的落库侧）
 * 模型调用链的**终态**（回复失败 / 被停止 / 被截断 / 上下文已压缩）同样要在群里可见。
 * DSH 会话事件（turn/end reason、compact-checkpoint）由 employee-assembly 的
 * `session/event` 监听转成 {@link AgentStatusMarker}，经 {@link flushTeamAgentStatus}
 * 走与回复**同一条团队路由**落 dasep_chat_message（群聊单一数据源 SQLite）。
 * 与回复回写的差别：状态标记不吃「叫停 / Lead 意图」闸门（被叫停恰恰是要显示的终态），
 * 停用员工也放行（allowInactiveSender——终态必须落，否则「停用后失败」群里零痕迹）。
 */
import type { EmployeeDetail, EmployeeSession, IEmployeeStore, ITeamStore, IChatMessageStore, IAuditStore, IEmployeeSessionStore, ITaskBoardStore } from './domain/index.ts'
import type { ILeadIntentStore } from './db/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { encodeAgentStatus, type AgentStatusMarker, type MessageModelRequest } from '@dasep-ai/common'
import { RUNNING_TURN_TTL_MS, getEmployeeRunningTurns } from './employee-running-turns.ts'
import { hasChatBody, stripReasoningBlocks } from './chat-reasoning.ts'
import { isTaskDecline } from './task-decline.ts'

/** 运行时日志（输出回写）：落 .dasep，便于排查「员工回了但群里没看到」。 */
const log = () => getDefaultLogger('dasep-employee.reply')

/** 聊天室单条上限（与 chat-store CONTENT_MAX 对齐；超长截断不丢）。 */
export const REPLY_MAX_CHARS = 2000

/**
 * Lead 在工具调用前说的过程独白（「我先看一下工作区/看板…」）只走推理链路，不进群正文。
 * 群里应该看到的是阶段状态行 + 最终分工清单；这类句子既不是结论也不是给真人的回复。
 * 只认短句 + 明确的「先看/先查/先确认」前缀，避免误吞 Lead 的正常简短结论。
 */
export function isLeadProgressMonologue(text: string): boolean {
    const t = text.trim()
    if (t === '' || t.length > 120) return false
    if (!/^(我先|先|让我先|我来先|正在|准备)/.test(t)) return false
    if (!/(看|查|确认|读|检查|整理)/.test(t)) return false
    /**
     * 2026-11-26 修：问句与「索要」一律不是独白 —— 那是给真人的回复，必须留在群正文。
     *
     * 反例（旧规则会误吞，用户在群里看不到管家要什么、任务就卡住）：
     *   「我先确认一下：③的差评数据我拿不到，需要你提供门店账号。」
     *   「我来看下你给的菜单，③的交付物是要周报还是月报？」
     * 判定口径取「宁可少吞」：漏判的代价只是多一条旁白，误判的代价是回复丢失。
     */
    if (/[?？]/.test(t)) return false
    if (/(你|您|请|需要|提供|补充)/.test(t)) return false
    return !/(已派|已分|已完成|分工清单|派完|完成分派)/.test(t)
}

/**
 * 同一轮模型输出在多个 step 里各说一段时，回写群聊前合并成一条的方法（2026-12-04）。
 *
 * 为什么按 step 分段而不是逐 delta 拼：每个 step 的 `text-delta` 是一整段完整话，
 * 直接首尾相接会出现 `...state.Now I have...` 这种糊在一起的正文。空段直接丢掉，
 * 避免某个 step 只有工具调用/推理时留下多余空行。
 * 纯函数放这里（而不是 assembly 里），便于单测锁定「N 段 → 1 条」口径。
 */
export function joinReplyStepParts(parts: readonly string[]): string {
  return parts
    .map((p) => (typeof p === 'string' ? p.trimEnd() : ''))
    .filter((p) => p !== '')
    .join('\n\n')
}

/**
 * 把一个 step 内的流式 text-delta / reasoning-delta 累加到**该 step 自己的那一段**。
 *
 * 2026-12-04 踩坑：每个 delta 单独 push 成一段，join 时每个字/词都被 `\n\n` 拆行，
 * 群里出现一列逐行碎片。step 边界由 `assistant-stream` 的 start 帧决定，
 * chunk 帧只负责往当前段尾部追加。
 */
export function appendReplyStepDelta(parts: string[], delta: string): void {
  if (typeof delta !== 'string' || delta === '') return
  if (parts.length === 0) parts.push(delta)
  else parts[parts.length - 1] += delta
}

/** 状态标记 message 的截断线（终态文案给个可读上限，防止原始错误 JSON 刷屏）。 */
const STATUS_MESSAGE_MAX_CHARS = 200

/**
 * 停用后回写宽限窗口（2026-10-31）。
 *
 * 停用只「禁言」，不打断已在跑的那一轮（graceful）。而一轮的回复是在**跑完之后**才到这里的，
 * 若不设宽限，用户点停用的瞬间，员工刚产出的回答会被丢掉。
 *
 * 口径取「运行登记 TTL」为参照 ——「运行中」的最长认定时长就是它，超过它还没回来的回复，
 * 必然不是停用前那一轮。但**不直接等于**：`RUNNING_TURN_TTL_MS` 是运行登记的心跳 TTL，
 * 它变大（排查需要、长任务放宽）会把这里一并放宽 → 停用后还能发言的窗口悄悄变长。
 * 两者语义不同，用一个显式上界钉住（2026-11-03）。
 *
 * 不会误放停用后新起的轮次：停用后 mailbox 投递（`requireActiveEmployee`）、群聊 @ 解析、
 * Lead 派单、任务认领全部按 status 过滤，新轮次根本起不来。
 */
/** 停用宽限的硬上界：宽限越长 = 停用后仍可落库的窗口越长，必须有上界。 */
const REPLY_DISABLED_GRACE_CAP_MS = 10 * 60_000
export const REPLY_DISABLED_GRACE_MS = Math.min(RUNNING_TURN_TTL_MS, REPLY_DISABLED_GRACE_CAP_MS)

/** 回写结果（written=false 时 reason 说明跳过原因，便于 host 日志定位）。 */
export interface ReplySinkResult {
    written: boolean
    reason?: string
}

/** 依赖（模块 backend apply 时组装；host 侧只是把已开的 store 递进来）。 */
export interface ReplySinkDeps {
    sessionStore: IEmployeeSessionStore
    employees: IEmployeeStore
    teams: ITeamStore
    chat: IChatMessageStore
    audit: IAuditStore
    leadIntents: ILeadIntentStore
    /** 任务板（可选）：任务会话回复按任务所属团队路由（多团队任职不进错群，2026-10-31）。
     *  2026-11-07 起还要按 teamId 捞在飞任务并刷活动心跳（员工回话 = 真实产出）；
     *  单聊主线会话的回复同样要刷「单聊派出的任务」，故 listByTeams 也在这个窄接口里。 */
    taskBoard?: Pick<ITaskBoardStore, 'get' | 'listByTeam' | 'listByTeams' | 'touchActivity'>
    /** 审计真人占位（无 RPC userId，与协作工具同口径）。 */
    callerUserId?: string
    /** P1-1 参数化：聊天室单条消息入库上限（现读配置；缺省回落 REPLY_MAX_CHARS=2000）。 */
    contentMaxChars?: () => number
    /**
     * 任务会话一轮结束的旁路钩子（2026-11-26）。
     *
     * 调用点：任务会话（`chatKind='task'`，`sessionKey=taskId`）的
     *  ① 正文成功回写群 → `markerKind=null`（本轮跑通）；
     *  ② 终态标记（失败/停止/截断）落库成功 → 带上对应的 `markerKind` 与可读文案。
     * 装配层（index.ts）据此收口执行历史、写 last_error、决定「自动重试 or 退回待认领」。
     * 约定：钩子内部自己吞异常；这里的调用也包了 try/catch，绝不能把已落库的回复/状态搞没。
     */
    onTaskTurnEnd?: (event: TaskTurnEndEvent) => void | Promise<void>
    /**
     * 任务会话里员工明确「接不了 / 需要重新指派」时的旁路钩子（2026-12-01）。
     *
     * 调用点：正文已回写群、且 `isTaskDecline(text)` 为真。**不 await、不阻塞回写**——
     * 钩子内部要挂一个最长 50s 的真人问询，绝不能把这条回复的落库拖到问询结束。
     *
     * 为什么不在本函数里直接回收任务：这里的 deps 只有 taskBoard 的窄接口（无 release /
     * claim / dispatch），也没有建员工、发问询的能力。装配层（index.ts）才有全套依赖，
     * 故与 onTaskTurnEnd 同款：这里只报信号，处置交给注册表里的实现。
     */
    onTaskDecline?: (event: TaskDeclineEvent) => void
}

/** 员工拒接任务的事件载荷（见 {@link ReplySinkDeps.onTaskDecline}）。 */
export interface TaskDeclineEvent {
    /** 任务 id（= 任务会话的 sessionKey） */
    taskId: string
    employeeId: string
    sessionId: string
    /** 任务所属团队（播报与改派都在这个群里） */
    teamId: string
    /** 员工拒接的原话（已剥 reasoning；问询里如实展示，便于真人判断是不是误判） */
    text: string
}

/** 任务会话一轮结束的载荷（见 {@link ReplySinkDeps.onTaskTurnEnd}）。 */
export interface TaskTurnEndEvent {
    /** 任务 id（= 任务会话的 sessionKey） */
    taskId: string
    employeeId: string
    sessionId: string
    /** null = 本轮跑通（正文已回写）；其余为终态标记种类 */
    markerKind: 'reply-error' | 'reply-stopped' | 'reply-truncated' | null
    /** 终态可读文案（失败原因原样透传，供 last_error / 执行历史展示） */
    message?: string
}

/** 员工所属团队（员工型成员行命中）。 */
async function teamsOf(deps: ReplySinkDeps, employeeId: string): Promise<Awaited<ReturnType<ITeamStore['list']>>> {
    const all = await deps.teams.list()
    return all.filter((t) => t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId))
}

/**
 * 会话 → 员工归属（含「只进群聊/任务会话」维度闸门）。
 *
 * 回复回写与状态标记共用的第一段路由：非员工会话 / 单聊（chat）/ 试聊（test）一律不进群 ——
 * 单聊回复按旧口径曾误进员工所在第一个团队群（2026-11-04 用户实报），这层闸门是它的修复。
 * 返回 undefined = 不进群（日志已记；reason 供调用方上抛可观测性）。
 */
export async function lookupTeamChatSession(
    deps: ReplySinkDeps,
    sessionId: string,
): Promise<{ sess: EmployeeSession; emp: EmployeeDetail } | undefined> {
    const WHERE = 'dasep-employee/employee-reply#lookupTeamChatSession'
    const sess = await deps.sessionStore.getBySession(sessionId)
    if (sess === undefined) {
        log().warn('群聊回写跳过：非员工会话', { where: WHERE, fields: { sessionId } })
        return undefined
    }
    if (sess.chatKind !== 'team' && sess.chatKind !== 'task') {
        log().info('群聊回写跳过：非群聊会话（单聊/试聊不进群）', {
            where: WHERE,
            fields: { sessionId, employeeId: sess.employeeId, chatKind: sess.chatKind },
        })
        return undefined
    }
    const emp = await deps.employees.get(sess.employeeId)
    if (emp === undefined) {
        log().warn('群聊回写跳过：员工不存在', { where: WHERE, fields: { sessionId, employeeId: sess.employeeId } })
        return undefined
    }
    return { sess, emp }
}

/**
 * 员工 → 回写目标团队（多团队路由，2026-10-31；回复与状态标记共用）。
 *
 * 任务会话（chatKind='task'，sessionKey=taskId）→ 按**任务所属团队**回写——员工可同时
 * 在多个团队任职，多群并行派活是常态；查不到任务/无 taskBoard → 回落「所属第一个团队」。
 */
export async function resolveTeamForSession(
    deps: ReplySinkDeps,
    sess: EmployeeSession,
    emp: EmployeeDetail,
): Promise<{ id: string; name: string } | undefined> {
    const WHERE = 'dasep-employee/employee-reply#resolveTeamForSession'
    const myTeams = await teamsOf(deps, emp.id)
    if (myTeams.length === 0) {
        log().warn('群聊回写跳过：员工不属于任何团队', { where: WHERE, fields: { sessionId: sess.sessionId, employeeId: emp.id } })
        return undefined
    }
    let team: (typeof myTeams)[number] | undefined
    if (sess.chatKind === 'team' && sess.sessionKey !== '') {
        // sendTeamChat 建的群会话，子键就是 teamId —— 按它精确回群。
        // 旧口径直接落到「员工所属第一个团队」，员工身兼多群时回复会串群。
        team = myTeams.find((t) => t.id === sess.sessionKey)
    } else if (sess.chatKind === 'task' && sess.sessionKey !== '' && deps.taskBoard !== undefined) {
        try {
            const task = await deps.taskBoard.get(sess.sessionKey)
            if (task !== undefined) team = myTeams.find((t) => t.id === task.teamId)
        } catch (err) {
            // 任务查不到 → 回落第一个团队（多团队路由降级），记 warn 便于排查「回复进错群」。
            log().warn('任务查询失败（回落首个团队路由）', {
                where: WHERE,
                fields: { sessionId: sess.sessionId, taskId: sess.sessionKey, error: err instanceof Error ? err.message : String(err) },
            })
        }
    }
    const picked = team ?? myTeams[0]!
    return { id: picked.id, name: picked.name }
}

/**
 * 员工回群后刷新关联任务的**活动心跳**（2026-11-07）。
 *
 * 定位口径：
 *  - `chatKind='task'`：`sessionKey` 就是 taskId，直接精确命中；
 *  - `chatKind='team'`：`sessionKey` 是 teamId，按「该员工 + 该团队 + in_progress」捞出
 *    他名下在飞的任务（闲聊/催办唤醒建的就是这种会话，没有单一 taskId）。
 *
 * 任何异常只落日志：心跳是增强信号，绝不能让一次 touch 失败把已经写进群里的回复搞没。
 */
async function touchTaskActivity(
    deps: ReplySinkDeps,
    sess: EmployeeSession,
    employeeId: string,
    teamId: string,
): Promise<void> {
    const WHERE = 'dasep-employee/employee-reply#touchTaskActivity'
    const board = deps.taskBoard
    if (board === undefined) return
    try {
        const ids: string[] = []
        if (sess.chatKind === 'task' && sess.sessionKey !== '') {
            ids.push(sess.sessionKey)
        } else {
            const all = await board.listByTeam(teamId)
            for (const t of all) {
                if (t.ownerId === employeeId && t.status === 'in_progress') ids.push(t.id)
            }
        }
        let touched = 0
        for (const id of Array.from(new Set(ids))) {
            if (await board.touchActivity(id)) touched += 1
        }
        if (touched > 0) {
            log().info('任务活动心跳已刷新（员工回话）', {
                where: WHERE,
                fields: { sessionId: sess.sessionId, employeeId, teamId, chatKind: sess.chatKind, touched },
            })
        }
    } catch (err) {
        logCatch(log(), { file: 'dasep-employee/employee-reply', fn: 'touchTaskActivity' }, err, {
            sessionId: sess.sessionId, employeeId, teamId,
        })
    }
}

/**
 * 员工在**单聊主线**里回话时刷新「单聊派出的任务」的活动心跳（2026-11-07）。
 *
 * 单聊会话 chatKind='chat' 不进群，`flushEmployeeReplyToChat` 会在第一道闸门就返回；
 * 但员工明明开口了，任务却会因为 activity_at 停在 claim 那一刻被 SLA 判停滞 —— 群聊侧
 * 修过的「回了我还被催」，单聊必须一起修，否则收敛到 dasep_task 后立刻复发。
 *
 * 定位口径：该员工所属团队下、originKind='chat' && originKey=员工 id、owner 是自己、
 * status=in_progress 的任务。只认来源绑定，不误刷群里派给同一个人的其它任务。
 */
async function touchDmTaskActivity(deps: ReplySinkDeps, sessionId: string): Promise<void> {
    const WHERE = 'dasep-employee/employee-reply#touchDmTaskActivity'
    const board = deps.taskBoard
    if (board === undefined) return
    try {
        const sess = await deps.sessionStore.getBySession(sessionId)
        if (sess === undefined || sess.chatKind !== 'chat') return
        const myTeams = await teamsOf(deps, sess.employeeId)
        if (myTeams.length === 0) return
        const all = await board.listByTeams(myTeams.map((t) => t.id))
        let touched = 0
        for (const t of all) {
            if (t.originKind !== 'chat' || t.originKey !== sess.employeeId) continue
            if (t.ownerId !== sess.employeeId || t.status !== 'in_progress') continue
            if (await board.touchActivity(t.id)) touched += 1
        }
        if (touched > 0) {
            log().info('单聊任务活动心跳已刷新（员工回话）', {
                where: WHERE,
                fields: { sessionId, employeeId: sess.employeeId, touched },
            })
        }
    } catch (err) {
        logCatch(log(), { file: 'dasep-employee/employee-reply', fn: 'touchDmTaskActivity' }, err, { sessionId })
    }
}

/**
 * 把捕获到的员工回复写进其所属团队的聊天室。
 *
 * 无条件跳过（不写）：空文本 / 非员工会话 / 员工已停用 / 该会话是 Lead 意图会话 /
 * 员工不属于任何团队。任何异常由调用方 catch（回写失败绝不阻断会话）。
 */
export async function flushEmployeeReplyToChat(
    deps: ReplySinkDeps,
    sessionId: string,
    rawText: string,
    rawReasoning?: string,
    /**
     * 本轮模型请求摘要（2026-11-08）：由 employee-assembly 的 session/event 捕获器
     * 从 `assistant/message` 定稿帧汇总后递进来，随回复正文写进 `dasep_chat_message.model_json`
     * （群聊「复制元数据」用）。不传 = 无数据（真人消息、系统回执、Lead 意图等路径）。
     */
    modelRequest?: MessageModelRequest | null,
): Promise<ReplySinkResult> {
    const WHERE = 'dasep-employee/employee-reply#flushEmployeeReplyToChat'
    try {
        // 2026-12-01：模型偶尔把 <reasoning> 当最终正文输出。剥掉后再判空：
        // 纯推理不落群正文（推理链路另走 rawReasoning），也只有真正的人可读内容才配刷新 SLA 心跳。
        const raw = typeof rawText === 'string' ? rawText : ''
        if (!hasChatBody(raw)) return { written: false, reason: '仅推理内容' }
        const text = stripReasoningBlocks(raw)
        if (sessionId === '') return { written: false, reason: '空 sessionId' }

        // ① 会话 → 员工（含 team/task 维度闸门；停用/不存在都不回写）
        const found = await lookupTeamChatSession(deps, sessionId)
        if (found === undefined) {
            // 单聊 / 试聊不进群，但员工回话仍是真实产出：刷新单聊任务心跳（见 touchDmTaskActivity）。
            await touchDmTaskActivity(deps, sessionId)
            return { written: false, reason: '非群聊会话或员工不存在' }
        }
        const { sess, emp } = found
        // 叫停闸门（2026-11-03）：会话处于叫停态 = 这一轮被人/Lead 打断了，它的输出是「被毙掉的稿子」。
        // 旧实现只看员工状态与团队归属，叫停后迟到的回复照样进群 —— 人刚点了「叫停」，
        // 群里又冒出一条新回复，等于叫停不生效。
        if (sess.interruptedAt !== null) {
            log().info('员工回复回写跳过：会话已叫停（被打断轮次的输出不回写）', {
                where: WHERE,
                fields: { sessionId, employeeId: sess.employeeId, interruptedAt: sess.interruptedAt, chars: text.length },
            })
            return { written: false, reason: '会话已叫停' }
        }
        // 停用口径（2026-10-31）：停用 = 禁言，不打断已在跑的那一轮。
        // 宽限窗口内仍落地回复，否则用户点停用的瞬间，员工刚产出的回答会凭空消失。
        let disabledGrace = false
        if (emp.status !== 'active') {
            const disabledAt = emp.disabledAt
            const withinGrace = disabledAt !== null && Date.now() - disabledAt <= REPLY_DISABLED_GRACE_MS
            if (!withinGrace) {
                log().warn('员工回复回写跳过：员工已停用', { where: WHERE, fields: { sessionId, employeeId: emp.id } })
                return { written: false, reason: '员工已停用' }
            }
            disabledGrace = true
            log().info('员工回复回写放行：停用宽限窗口内（停用前已在跑的这一轮）', {
                where: WHERE,
                fields: { sessionId, employeeId: emp.id, disabledAgoMs: Date.now() - (disabledAt ?? 0) },
            })
        }

        // ② 防双发：Lead 意图会话的回复由消费者回发，本函数不写。
        const awaiting = await deps.leadIntents.getAwaitingBySession(sessionId)
        if (awaiting !== undefined) {
            log().info('员工回复回写跳过：Lead 意图回复（交消费者回发）', { where: WHERE, fields: { sessionId, employeeId: emp.id } })
            return { written: false, reason: 'Lead 意图回复（交消费者回发）' }
        }

        // ③ 回写目标团队（多团队路由；与状态标记共用）
        const team = await resolveTeamForSession(deps, sess, emp)
        if (team === undefined) return { written: false, reason: '员工不属于任何团队' }
        // P1-1 参数化：回复截断线与聊天室入库上限同源（现读配置，缺省 2000 等价现状）。
        const replyMax = deps.contentMaxChars?.() ?? REPLY_MAX_CHARS

        // 2026-11-27 修：Lead 过程独白同时回写群正文。
        // 原实现只落 <reasoning>（推理链路 tab 默认折叠），一旦这一轮模型只产出这句
        // （工具调用失败 / 被叫停），群里就「完全没有回复」；且提前 return 走不到末尾的
        // running 清理，蓝点常驻。现在保留 reasoning 记录，同时继续走正文回写。
        if (emp.kind === 'lead' && sess.chatKind === 'team' && isLeadProgressMonologue(text)) {
            try {
                const rContent = `<reasoning>${text.length > replyMax ? `${text.slice(0, replyMax)}…（已截断）` : text}</reasoning>`
                await deps.chat.send(
                    {
                        teamId: team.id,
                        senderKind: 'employee',
                        senderId: emp.id,
                        senderName: emp.name,
                        content: rContent,
                    },
                    disabledGrace ? { allowInactiveSender: true } : undefined,
                )
                log().info('Lead 过程独白已转推理链路（同时回写群正文）', {
                    where: WHERE,
                    fields: { sessionId, employeeId: emp.id, teamId: team.id, chars: text.length },
                })
            } catch (rErr) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushEmployeeReplyToChat.leadProgress' }, rErr, { sessionId })
            }
            // 不再提前 return：继续走下面的正文回写 + running 清理，避免「群里没回复 + 蓝点常驻」。
        }

        const content = text.length > replyMax ? `${text.slice(0, replyMax)}…（已截断）` : text
        const msg = await deps.chat.send(
            {
                teamId: team.id,
                senderKind: 'employee',
                senderId: emp.id,
                senderName: emp.name,
                content,
                // 本轮模型请求摘要（provider/model/usage/耗时） → model_json，元数据按钮读它。
                modelRequest: modelRequest ?? null,
            },
            // 停用宽限：只有「宽松判定通过」的那一轮才放行，避免停用员工借这条通道继续发言。
            disabledGrace ? { allowInactiveSender: true } : undefined,
        )
        await deps.audit.record({
            actorKind: 'employee',
            employeeId: emp.id,
            userId: deps.callerUserId ?? 'user:local',
            teamId: team.id,
            action: 'chat/employee-reply-flush',
            target: emp.name,
            detailJson: JSON.stringify({ messageId: msg.id, chars: content.length, truncated: text.length > replyMax }),
        })
        // 2026-12-01 修：群会话里的自然语言回话**不再**刷新任务 activity_at。
        // 旧口径把任何群聊发言都当产出，结果员工只回一句「未卡住，正在写」甚至泄漏一段
        // <reasoning>，就能把 SLA 心跳一直续上，H5 实现任务因此 50 分钟没代码也没被回收。
        // 真实进度由 task_report / submit / 状态变更自己刷心跳；只有 chatKind='task'
        // （一会话对一任务）的回复才精确刷这一条，不会误刷同员工名下所有在飞任务。
        // 追加：明确「接不了 / 需要重新指派」这类拒接文本也不刷 —— 只读员工被派了写代码的
        // 活时只能回纯文本，续上心跳就会永久挂死。不刷让 SLA 到期自然回收（见 task-decline.ts）。
        const declined = sess.chatKind === 'task' && isTaskDecline(text)
        if (sess.chatKind === 'task' && !declined) await touchTaskActivity(deps, sess, emp.id, team.id)
        // 2026-12-01：明确拒接 → 立即报信号给装配层（回收 + 真人选人问询），不再干等 SLA
        // 到期。这里**不 await**：钩子内部要挂最长 50s 的真人问询，await 会把这条回复的落库
        // 和「运行中」清理一并拖住（上一轮刚修过蓝点常驻）。钩子内部自己吞异常。
        if (declined && sess.sessionKey !== '' && deps.onTaskDecline !== undefined) {
            try {
                deps.onTaskDecline({ taskId: sess.sessionKey, employeeId: emp.id, sessionId, teamId: team.id, text })
            } catch (hookErr) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushEmployeeReplyToChat.onTaskDecline' }, hookErr, { sessionId, taskId: sess.sessionKey })
            }
        }
        // 关键节点：输出（员工自然语言回复 → 团队聊天室）。
        log().info('员工回复已回写团队聊天室', {
            where: WHERE,
            fields: {
                sessionId,
                employeeId: emp.id,
                employeeName: emp.name,
                teamId: team.id,
                teamName: team.name,
                messageId: msg.id,
                chars: content.length,
                truncated: text.length > replyMax,
            },
        })
        // 推理链路（issue 1）：把聚合到的 reasoning 作为一条可折叠「推理过程」消息写入同一团队聊天室，
        // 与回复正文分开（正文是给人看的结论，推理是过程，群聊里默认折叠避免刷屏）。
        // 用 <reasoning> 包裹便于前端识别渲染；senderKind=employee 与回复同口径（计入 digest 无害）。
        if (rawReasoning !== undefined) {
          const r = rawReasoning.trim()
          if (r !== '') {
            try {
              const rContent = `<reasoning>${r.length > replyMax ? `${r.slice(0, replyMax)}…（已截断）` : r}</reasoning>`
              await deps.chat.send(
                {
                  teamId: team.id,
                  senderKind: 'employee',
                  senderId: emp.id,
                  senderName: emp.name,
                  content: rContent,
                },
                disabledGrace ? { allowInactiveSender: true } : undefined,
              )
              log().info('员工推理链路已回写团队聊天室', {
                where: WHERE,
                fields: { sessionId, employeeId: emp.id, employeeName: emp.name, teamId: team.id, chars: r.length },
              })
            } catch (rErr) {
              // 推理消息写失败绝不阻断（正文已经写了，只是少一条过程记录）
              logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushEmployeeReplyToChat.reasoning' }, rErr, { sessionId })
            }
          }
        }
        // 2026-11-26：正文已进群 = 这一轮跑完了，「运行中」登记到此摘掉。
        // 以前只在 TTL 到期时自然失效 —— 于是成功回复后群里还挂着「处理中 1m45s」，
        // 真人再发一条还会被当成「正在执行」（见 flushTeamAgentStatus 同段注释）。
        try {
          getEmployeeRunningTurns().clear(emp.id, sessionId)
        } catch (clearErr) {
          logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushEmployeeReplyToChat.clearRunning' }, clearErr, { sessionId })
        }
        // 2026-11-26 任务执行闭环：任务会话这一轮跑通 → 收口本轮执行历史（outcome=ok）。
        // 旁路：钩子/写历史失败绝不能把已经进群的正文搞没。
        if (sess.chatKind === 'task' && sess.sessionKey !== '' && deps.onTaskTurnEnd !== undefined) {
          try {
            await deps.onTaskTurnEnd({ taskId: sess.sessionKey, employeeId: emp.id, sessionId, markerKind: null })
          } catch (hookErr) {
            logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushEmployeeReplyToChat.onTaskTurnEnd' }, hookErr, { sessionId, taskId: sess.sessionKey })
          }
        }
        return { written: true }
    } catch (err) {
        // 回写失败绝不阻断会话：记 error 日志后按「未写入」返回（调用方无需再处理）。
        logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushEmployeeReplyToChat' }, err, {
            sessionId,
            chars: typeof rawText === 'string' ? rawText.length : 0,
        })
        return { written: false, reason: '回写异常' }
    }
}

/**
 * turn/end reason → 状态标记（群聊 ②③ 的文案组装；纯函数）。
 *
 * 与主聊天 describeModelError 同一套关键映射（429/限流、超时、401、欠费、5xx、网络），
 * 但后者在 dasep-component（前端 UI 包），模块 backend 不反向依赖 UI 包 —— 此处保留
 * 精简版；后续如把 describeModelError 下沉 dasep-common，两处再合并。
 *
 * @param reason turn/end 事件的 data.reason（{ kind, error?, reason? }）。
 * @param retry 本轮 llm/retry 计数（无重试 / 重试后成功 → undefined）。
 */
export function describeAgentStatusFromTurnEnd(
    reason: unknown,
    retry?: { retry: number; max: number },
): AgentStatusMarker | null {
    const r = reason as { kind?: unknown; error?: { message?: unknown; code?: unknown }; reason?: { kind?: unknown } } | undefined
    const kind = typeof r?.kind === 'string' ? r.kind : ''
    if (kind === 'aborted') {
        const cause = typeof r?.reason?.kind === 'string' ? r.reason.kind : ''
        return {
            kind: 'reply-stopped',
            message: cause === 'user' ? '回复中断（用户已停止本轮回复）' : '回复中断（本轮已被停止）',
        }
    }
    if (kind === 'max-tokens') {
        return { kind: 'reply-truncated', message: '回复被截断（达到模型最大输出长度）' }
    }
    if (kind === 'error') {
        const rawMsg = typeof r?.error?.message === 'string' ? r.error.message : ''
        const code = typeof r?.error?.code === 'string' ? r.error.code : ''
        const t = rawMsg.toLowerCase()
        let friendly: string
        if (code === 'RATE_LIMIT' || t.includes('429') || t.includes('rate limit') || t.includes('频率')) {
            friendly = '模型限流（429），请稍后重试或更换模型'
        } else if (t.includes('401') || t.includes('unauthorized') || t.includes('invalid api key') || t.includes('authentication')) {
            friendly = 'API Key 无效或未配置'
        } else if (t.includes('quota') || t.includes('balance') || t.includes('欠费') || t.includes('余额')) {
            friendly = '模型账户额度不足或已欠费'
        } else if (t.includes('503') || t.includes('502') || t.includes('service unavailable') || t.includes('server error')) {
            friendly = '模型服务端暂时不可用'
        } else if (t.includes('timeout') || t.includes('timed out') || t.includes('econnrefused') || t.includes('fetch failed') || t.includes('network')) {
            friendly = '无法连接到模型服务，请检查网络后重试'
        } else if (rawMsg !== '' && rawMsg.length <= STATUS_MESSAGE_MAX_CHARS) {
            friendly = rawMsg
        } else {
            friendly = '模型调用失败，请重试或检查模型配置'
        }
        const retryNote = retry !== undefined ? `（已自动重试 ${retry.retry}/${retry.max} 次）` : ''
        return { kind: 'reply-error', message: `回复失败：${friendly}${retryNote}` }
    }
    // completed / blocked：无终态可标。
    return null
}

/**
 * 把一条 Agent 状态标记写进该员工所属团队的聊天室（群聊 ①②③ 的落库终点）。
 *
 * 与回复回写的差别（见文件头「方案 A」注释）：不吃叫停 / Lead 意图闸门；停用员工放行
 * （终态必须落，否则「停用后失败」群里零痕迹）。任何异常吃掉返回 false（绝不影响会话）。
 */
export async function flushTeamAgentStatus(
    deps: ReplySinkDeps,
    sessionId: string,
    marker: AgentStatusMarker,
): Promise<boolean> {
    const WHERE = 'dasep-employee/employee-reply#flushTeamAgentStatus'
    try {
        if (sessionId === '') return false
        const found = await lookupTeamChatSession(deps, sessionId)
        if (found === undefined) return false
        const { emp } = found
        const team = await resolveTeamForSession(deps, found.sess, emp)
        if (team === undefined) return false
        const msg = await deps.chat.send(
            {
                teamId: team.id,
                senderKind: 'employee',
                senderId: emp.id,
                senderName: emp.name,
                content: encodeAgentStatus(marker),
            },
            { allowInactiveSender: true },
        )
        /**
         * 2026-11-26（16:38 实录修）：本轮既然已经终态落库（失败 / 停止 / 截断），
         * 「运行中」登记必须同时摘掉。否则群里会同时出现「回复失败 429」和
         * 「已接手·处理中 2m23s」一路往下涨（只能等 10 分钟 TTL），
         * 且真人下一条需求会被 teamChatSend 误判成「还在执行」→ 走 steer 并回一句
         * 「已打断…这条需求立即处理」的假回执。
         * compacted 不清：压缩是轮次中途事件，跑完还有后续。
         */
        if (marker.kind === 'reply-error' || marker.kind === 'reply-stopped' || marker.kind === 'reply-truncated') {
            try {
                getEmployeeRunningTurns().clear(emp.id, sessionId)
            } catch (clearErr) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushTeamAgentStatus.clearRunning' }, clearErr, {
                    sessionId,
                    employeeId: emp.id,
                    markerKind: marker.kind,
                })
            }
        }
        await deps.audit.record({
            actorKind: 'employee',
            employeeId: emp.id,
            userId: deps.callerUserId ?? 'user:local',
            teamId: team.id,
            action: 'chat/agent-status-flush',
            target: emp.name,
            detailJson: JSON.stringify({ messageId: msg.id, markerKind: marker.kind }),
        })
        log().info('Agent 状态标记已回写团队聊天室', {
            where: WHERE,
            fields: {
                sessionId,
                employeeId: emp.id,
                employeeName: emp.name,
                teamId: team.id,
                markerKind: marker.kind,
                messageId: msg.id,
            },
        })
        // 2026-11-26 任务执行闭环：任务会话的终态标记（失败/停止/截断）是「这一轮结束了」
        // 的唯一可靠信号 —— 装配层据此收口执行历史 + 写 last_error + 决定自动重试/退回待认领。
        // compacted 不算终态（压缩是中途事件，跑完还有后续），不触发。
        if (
            found.sess.chatKind === 'task' &&
            found.sess.sessionKey !== '' &&
            (marker.kind === 'reply-error' || marker.kind === 'reply-stopped' || marker.kind === 'reply-truncated') &&
            deps.onTaskTurnEnd !== undefined
        ) {
            try {
                await deps.onTaskTurnEnd({
                    taskId: found.sess.sessionKey,
                    employeeId: emp.id,
                    sessionId,
                    markerKind: marker.kind,
                    message: marker.message,
                })
            } catch (hookErr) {
                logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushTeamAgentStatus.onTaskTurnEnd' }, hookErr, {
                    sessionId,
                    taskId: found.sess.sessionKey,
                    markerKind: marker.kind,
                })
            }
        }
        return true
    } catch (err) {
        // 状态标记写失败绝不阻断（只是少一条终态可见性，回复主链路不受影响）。
        logCatch(log(), { file: 'dasep-modules/dasep-employee/backend/src/employee-reply.ts', fn: 'flushTeamAgentStatus' }, err, {
            sessionId,
            markerKind: marker.kind,
        })
        return false
    }
}
