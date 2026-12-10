/**
 * 员工间消息服务（S12）—— 兄弟经 mailbox 转发路由（员工 → 员工）。
 *
 * 语义（对齐 agent-team「持久 mailbox」+ dasep §8 · 3：兄弟间须经 mailbox，不直接 subagent send_message）：
 *   - send(from, to, message)：
 *       1) from/to 须存在且 active（disabled 拒；from === to 拒）；
 *       2) mailbox.enqueue 落盘 queued（**返回前已持久 = 不丢**）；
 *       3) 投递 = 复用会话服务 sendChat（幂等 openChat + session/prompt steer）投喂收件员工；
 *       4) 投递成功 → markDelivered（幂等 = 不重）；失败（DSH 未装配 / 会话失效）→ 留在 queued，
 *          由 recoverPending 崩溃恢复循环重投。
 *   - recoverPending()：pendingAfterRestart（queued 全量）→ 逐个投递 → markDelivered；
 *       投递失败的留 queued 下轮重试；返回本次成功投递数。启动时调用一次。
 */
import type { ChatMessage, EmployeeDetail, IChatMessageStore, IMailboxStore, ITeamDigestStore } from './domain/index.ts'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { getDistillLlm } from './employee-memory-distill.ts'
import { createTeamChatDigestService } from './team-chat-digest.ts'
import type { EmployeeSessionService } from './employee-session-service.js'
import type { ILeadIntentStore } from './db/index.ts'
import type { EmployeeRunningTurnRegistry } from './employee-running-turns.js'

const log = () => getDefaultLogger('dasep-employee.mailbox')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-mailbox-service.ts' }

/** P0-2：崩溃残留「投递中」占位回收阈值（claim 超过该时长仍未投递 → 清占位，使其重新可被认领）。 */
const MAILBOX_STALE_CLAIM_MS = 5 * 60 * 1000

/** T1（2026-10-31）：单条投喂硬超时，与 stale claim 回收阈值对齐。超时按「失败」处理（回滚占位 → 计数重试/死信），
 *  DSH/LLM 卡死不再拖垮整个 60s 巡检恢复循环（recoverPending 的单条投喂由此有界）。 */
const MAILBOX_FEED_TIMEOUT_MS = MAILBOX_STALE_CLAIM_MS

/** T2（2026-10-31）：投喂进行中的占位租约心跳周期。远小于 5min 回收阈值，
 *  保证长投喂期间 delivery_claimed_at 持续刷新，不被 resetStaleClaims 误判崩溃残留而重投（防双投）。 */
const MAILBOX_CLAIM_HEARTBEAT_MS = 30 * 1000

/** T3（2026-10-31）：投递重试指数退避 —— 第 1 次失败后 30s、第 2 次 60s、第 3 次 120s…封顶 15min。
 *  防止毒丸消息在 60s 巡检 tick 里被空转重试烧完额度；配合死信上限（fault.maxRetries）快速收敛。 */
const MAILBOX_RETRY_BASE_MS = 30 * 1000
const MAILBOX_RETRY_CAP_MS = 15 * 60 * 1000
function retryBackoffMs(prevAttempts: number): number {
    return Math.min(MAILBOX_RETRY_BASE_MS * 2 ** prevAttempts, MAILBOX_RETRY_CAP_MS)
}

/**
 * 2026-12-04 隔离闸门：这些前缀都是团队群聊/任务协作上下文，**不得**在崩溃恢复时
 * 降级投进员工个人主线。历史 queued 消息命中即标记已投递（丢弃），绝不走 `deliver()`。
 */
export function isForbiddenPrivatePayload(text: string): boolean {
    const t = typeof text === 'string' ? text.trim() : ''
    if (t === '') return false
    return (
        t.startsWith('[团队讨论·') ||
        t.includes('【真人已拍板·无需再拆派】') ||
        t.startsWith('[求助·等你答复]') ||
        t.startsWith('[答复·') ||
        t.startsWith('[任务意图·') ||
        t.startsWith('[任务收口·系统]') ||
        t.startsWith('[授权请求·系统]') ||
        t.startsWith('[任务改派·系统]')
    )
}

/** 员工间消息投递结果（wire 形状）。 */
export interface EmployeeMailboxSendResult {
    accepted: true
    messageId: string
    /** true = 已投递给收件员工会话（markDelivered）；false = 留在队列（恢复循环重投） */
    delivered: boolean
    queued: boolean
}

/** 员工间消息服务（注入 mailbox/员工 store + 会话服务）。 */
export interface EmployeeMailboxService {
    /**
     * 员工间消息。**可选 teamId**（2026-11-27）：传入 = 群内协作 —— 写一条群时间线消息 +
     * 用群维度会话唤醒对方（回复回群）；不传 = 显式一对一留言，投递到收件员工单聊主线。
     * 2026-12-04：团队/任务上下文（求助、答复、选择框回执、意图）一律不再走这里进私聊。
     */
    send(fromId: string, toId: string, message: string, teamId?: string): Promise<EmployeeMailboxSendResult>
    /** S15b：任务派发 → 收件员工会话（kind='task'，payload 含任务信息）；from 须 active 员工 UUID（发起方，通常团队 Lead）。 */
    dispatchTask(toId: string, fromId: string, task: { id: string; title: string; teamId?: string }): Promise<EmployeeMailboxSendResult>
    /** S19：会议轮次提醒 → 收件员工会话（kind='notice'）；投递文案含议题与轮次。 */
    notifyMeeting(toId: string, fromId: string, meeting: { id: string; title: string; agenda: string; round: number }): Promise<EmployeeMailboxSendResult>
    /** S26b：聊天室无 @ 真人消息 → 投喂团队 Lead（mailbox kind='task'；Lead 分析判定任务/讨论）。
     *  投喂成功即登记 Lead 意图（awaiting，带原文），host 捕获器收到回复后置 pending。 */
    notifyTaskIntent(input: {
        toLeadId: string
        fromId: string
        teamId: string
        originalText: string
        senderName: string
        /** 改派意图（可选，2026-11-04）：任务被 SLA 回收退回待认领，Lead @ 成员后系统把**该任务**
         *  直接改派给它（不新建）。改派意图不走合并窗口（语义与普通意图不同，合并会丢改派标记）。 */
        reassign?: { taskId: string; reason: string }
        /** 意图种类（2026-11-09，L1）：`collect` = 任务收口，请 Lead 汇总结果。
         *  收口意图**不合并**（并进派活意图会让「请汇总」被当成新需求再拆一遍活），
         *  消费侧也不会因回复里的 @ 建任务。 */
        kind?: 'task' | 'collect' | 'approval'
    }): Promise<EmployeeMailboxSendResult & { sessionId: string | null }>
    /** 崩溃恢复：queued 重投 + 幂等标记；返回本次成功投递数（失败留 queued）。 */
    recoverPending(): Promise<number>
    /** F2（2026-10-31）：死信列表（不传 mailbox = 全库；dead_letter=1 才算，已归档的 2 不出现）。 */
    listDeadLetters(filter?: { mailbox?: string; limit?: number }): Promise<import('./domain/index.ts').MailboxMessage[]>
    /** 按 id 取单条死信；重投前校验指向的任务是否还有效。 */
    getDeadLetter(id: string): Promise<import('./domain/index.ts').MailboxMessage | undefined>
    /** F2：死信重投 —— 清死信标记与重试计数，回到普通 queued 等待下一轮投递。 */
    reviveDeadLetter(id: string): Promise<boolean>
    /** F2：死信归档（标记 dead_letter=2，保留消息体作取证但不参与任何调度）。 */
    purgeDeadLetters(filter?: { mailbox?: string }): Promise<number>
    /** 2026-12-09：单条死信删除（真删，只对 dead_letter=1 生效），供列表逐条清理。 */
    deleteDeadLetter(id: string): Promise<boolean>
    /** 2026-12-10：删任务时连带清理指向这些任务的死信，避免留下无法重投的孤儿消息。 */
    deleteDeadLettersByTaskIds(taskIds: readonly string[]): Promise<number>
}

export function createEmployeeMailboxService(deps: {
    mailbox: IMailboxStore
    employees: {
        get(id: string): Promise<EmployeeDetail | undefined>
    }
    sessions: EmployeeSessionService
    leadIntents: ILeadIntentStore
    /**
     * 团队聊天室（可选注入）：投喂任务 / 意图时附一段「团队最近讨论」摘要。
     *
     * 为什么放在这里而不是让工具自己查：员工被 @ 进来时**没有机会先调工具**——
     * 它拿到的第一条消息就是派发文案。此前这条文案只有任务标题，员工完全不知道群里
     * 前文说了什么（团队上下文只经群/任务会话投喂，绝不落个人私聊）。
     * 摘要随消息落 payload，恢复重投时也能原样带上。未注入 → 退化为旧行为（无摘要）。
     */
    chat?: IChatMessageStore
    /**
     * 群聊历史摘要缓存（P0-2 可选注入）：chat 注入时若同时注入本 DAO，chatDigest 走
     * 「滑动窗口原文 + 历史 LLM 摘要」组装器（team-chat-digest.ts，配置消费
     * employeeModule.longConversation）；未注入 → chatDigest 退化为旧行为（最近 8 条 × 200 字）。
     */
    digest?: ITeamDigestStore
    /**
     * 运行中轮次登记（可选注入，「执行中追加」的写入源）：投喂成功即记
     * `(teamId, 收件员工, 会话)`，`teamChatRunning`/`teamChatFollowup` 读它。
     * 未注入 → 不登记（追加能力退化为查不到运行会话 → 走常规分派）。
     */
    runningTurns?: EmployeeRunningTurnRegistry
    /**
     * P0-5 计费归集（可选）：群聊历史摘要 LLM 合并成功后回调（由 index.ts 接 auditStore
     * 落 memory/summarize）。未注入 = 摘要照常生成，只是不记成本。
     */
    onDigestBilling?: (b: { teamId: string; inputChars: number; outputChars: number }) => void
}): EmployeeMailboxService {
    async function requireActiveEmployee(employeeId: string): Promise<EmployeeDetail> {
        const employee = await deps.employees.get(employeeId)
        if (employee === undefined) throw new Error(`员工不存在: ${employeeId}`)
        if (employee.status !== 'active') throw new Error(`员工已停用，无法收发消息: ${employeeId}`)
        return employee
    }

    /**
     * 团队最近讨论摘要（给被投喂方补前文）。失败/未注入 → 空串（投喂照旧，不因摘要失败而丢消息）。
     *
     * P0-2 改造后：注入摘要缓存组件时走「滑动窗口原文 + 历史 LLM 摘要」组装器
     * （team-chat-digest.ts）——窗口 = 最近 8 条原文，超窗历史进摘要（按需生成 + 持久缓存），
     * 配置消费 employeeModule.longConversation（summary.enabled=false 时行为等价旧版：8 条 × 200 字）。
     * 未注入摘要组件 → 旧行为不变。摘要进的是模型提示词，不是存档——完整原文员工可 team_chat_read。
     */
    async function chatDigest(teamId: string | undefined, limit = 8): Promise<string> {
        if (deps.chat === undefined || typeof teamId !== 'string' || teamId === '') return ''
        try {
            if (deps.digest !== undefined) {
                const svc = createTeamChatDigestService({
                    chat: deps.chat,
                    digest: deps.digest,
                    llm: getDistillLlm,
                    onBilling: deps.onDigestBilling,
                })
                return await svc.build(teamId)
            }
            // 未注入摘要缓存（旧装配/降级）→ 旧行为：最近 limit 条 × 200 字原文拼接。
            const msgs: ChatMessage[] = await deps.chat.listByTeam(teamId, { limit })
            const lines = msgs.map((m) => {
                const d = new Date(m.createdAt)
                const hh = String(d.getHours()).padStart(2, '0')
                const mm = String(d.getMinutes()).padStart(2, '0')
                const text = m.content.length > 200 ? `${m.content.slice(0, 200)}…` : m.content
                return `${hh}:${mm} ${m.senderName}：${text}`
            })
            return lines.join('\n')
        } catch (err) {
            // 摘要失败不影响投喂（群消息读不到就退化成「无前文」）。
            log().warn('团队讨论摘要读取失败（投递照旧，退化为无前文）', {
                where: `${WHERE.file}#chatDigest`,
                teamId: typeof teamId === 'string' ? teamId : '',
                error: String(err),
            })
            return ''
        }
    }

    /** 单条投递：原子占位 → sendChat 投喂收件员工**主线**会话 → markDelivered（失败回滚占位）。 */
    async function deliver(messageId: string, toId: string, text: string): Promise<boolean> {
        return (await claimAndDeliver(messageId, () => deps.sessions.sendChat(toId, text))) !== null
    }

    /**
     * 群内协作消息投递（2026-11-27）：投喂收件员工的**群维度会话**，让它的回复回写群。
     * 只投会话、不再写群时间线 —— 时间线那条在 send 首次已写，崩溃重投不能重复。
     */
    async function deliverTeam(messageId: string, toId: string, teamId: string, text: string): Promise<boolean> {
        return (await claimAndDeliver(messageId, () => deps.sessions.sendTeamChat(toId, teamId, text))) !== null
    }

    /**
     * S37 任务投递：sendTaskChat 投喂收件员工**每任务独立会话**（子键 = taskId）；
     * 与 deliver 同款「成功 markDelivered / 失败留 queued」语义。
     * 返回投喂成功的会话 id（null = 失败）——「执行中追加」靠它登记运行轮次。
     */
    async function deliverTask(messageId: string, toId: string, taskId: string, text: string): Promise<string | null> {
        const out = await claimAndDeliver(messageId, () => deps.sessions.sendTaskChat(toId, taskId, text))
        return out?.sessionId ?? null
    }

    /**
     * 原子占位投递（P0-2 修复核心）：先把消息标记为「投递中」（claimForDelivery 用 delivery_claimed_at
     * 做唯一赢家占位），再真正投喂 DSH 会话；成功 → markDelivered（queued→delivered），
     * 失败 → 回滚占位（留 queued 下轮重投）。并发第二个人拿不到占位 → 不会重复投喂同一条消息。
     * 返回值透传 feed 的结果（如 deliverTask 需要 sessionId）。
     *
     * T1/T2（2026-10-31）：
     *  - 超时：feed 包一层 MAILBOX_FEED_TIMEOUT_MS 硬超时 —— DSH 卡死时单条投喂有界，恢复循环不被拖垮；
     *    超时按「失败」处理（回滚占位 → 恢复循环计数重试/死信）。
     *  - 心跳：feed 进行中每 30s 刷新 delivery_claimed_at —— 长投喂（>5min）不会被下一轮
     *    resetStaleClaims 误判崩溃残留而重投（防双投）。
     *  - 残余窗口：超时后 feed 若仍在后台完成（迟到结果），claim 已回滚 → 下轮可能重投，属
     *    at-least-once 固有窗口；已由「超时 < 会话 sendChat 成功时长」+ 心跳大幅收窄。彻底去重要
     *    靠消息级幂等 key（后续项，见审计 A/T 系列）。
     */
    async function claimAndDeliver<T>(messageId: string, feed: () => Promise<T>): Promise<T | null> {
        const claimed = await deps.mailbox.claimForDelivery(messageId)
        if (!claimed) return null
        const heartbeat = setInterval(() => {
            deps.mailbox.touchClaim(messageId).catch((err) => {
                log().warn('mailbox 投递心跳刷新失败（占位可能过期被重投，at-least-once 窗口）', {
                    where: `${WHERE.file}#claimAndDeliver`,
                    messageId,
                    error: String(err),
                })
            })
        }, MAILBOX_CLAIM_HEARTBEAT_MS)
        try {
            const r = await withFeedTimeout(messageId, feed)
            await deps.mailbox.markDelivered(messageId)
            return r
        } catch (err) {
            // 投喂失败（DSH 未装配 / 会话失效 / 员工不可达 / 超时）→ 回滚占位，恢复循环下轮重投（不丢）。
            log().warn('mailbox 投递失败或超时（回滚占位，待下轮重投）', {
                where: 'dasep-employee/employee-mailbox-service#claimAndDeliver',
                messageId,
                error: err instanceof Error ? err.message : String(err),
            })
            await deps.mailbox.resetClaim(messageId).catch((err) => {
                log().warn('mailbox 回滚占位失败（消息可能卡在投递中状态）', {
                    where: `${WHERE.file}#claimAndDeliver`,
                    messageId,
                    error: String(err),
                })
            })
            return null
        } finally {
            clearInterval(heartbeat)
        }
    }

    /** 给 feed 包一层硬超时：超时以「失败」抛出（调用方回滚占位）；feed 仍在跑的迟到结果被忽略（见 claimAndDeliver 注释）。 */
    async function withFeedTimeout<T>(messageId: string, feed: () => Promise<T>): Promise<T> {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            return await Promise.race([
                feed(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        reject(new Error(`mailbox 投喂超时（>${MAILBOX_FEED_TIMEOUT_MS / 1000}s）: ${messageId}`))
                    }, MAILBOX_FEED_TIMEOUT_MS)
                }),
            ])
        } finally {
            if (timer !== undefined) clearTimeout(timer)
        }
    }

    return {
        async send(fromId, toId, message, teamId?): Promise<EmployeeMailboxSendResult> {
            const text = typeof message === 'string' ? message.trim() : ''
            if (text === '') throw new Error('消息不能为空')
            if (fromId === toId) throw new Error('不能给自己发消息，请选择其他收件员工')
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toId)]
            const team = typeof teamId === 'string' ? teamId.trim() : ''
            // 落盘（不丢）：payload 带上 teamId，recoverPending 崩溃重投时据此还原群路径。
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                kind: 'chat',
                payload: JSON.stringify({ text, from: from.id, fromName: from.name, ...(team !== '' ? { teamId: team } : {}) }),
            })
            const body = `[同事消息·${from.name}] ${text}`
            let delivered = false
            if (team !== '') {
                // 2026-11-27 用户口径「群里协作的内容都要在群里」：此前 teammate_message 走
                // sendChat 灌进收件员工**单聊主线**，而 employee-reply 只放行 team/task 会话回群
                // → 协作消息只出现在某个员工的私聊面板、群里永远看不到。改成两步：
                //  ① 群时间线写一条可见消息（senderKind='employee'，host 只对 human 做意图
                //     投喂，不会循环唤起全员；与 employee-reply 回写群是同一种安全写法）；
                //  ② 用**群维度会话**唤醒对方（chatKind='team'），对方回复由 employee-reply 回写群。
                if (deps.chat !== undefined) {
                    try {
                        await deps.chat.send({
                            teamId: team,
                            senderKind: 'employee',
                            senderId: from.id,
                            senderName: from.name,
                            content: body,
                        })
                    } catch (err) {
                        // 群时间线写失败不阻断会话投递（正文仍会经会话回复进群）。
                        log().warn('协作消息写群时间线失败（不阻断投递）', {
                            where: `${WHERE.file}#send`,
                            teamId: team,
                            messageId: msg.id,
                            error: String(err),
                        })
                    }
                }
                delivered = await deliverTeam(msg.id, to.id, team, body)
            } else {
                // 未指定团队（RPC / 求助 / 答复 / 叫停通知）→ 维持旧行为，投单聊主线。
                delivered = await deliver(msg.id, to.id, body)
            }
            log().info('员工留言投递', {
                where: `${WHERE.file}#send`,
                fromId: from.id,
                toId: to.id,
                messageId: msg.id,
                delivered,
                viaTeam: team !== '',
            })
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered }
        },

        async dispatchTask(toId, fromId, task): Promise<EmployeeMailboxSendResult> {
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toId)]
            // 被 @ 的人拿到的第一条消息就是这条派发文案 —— 附上群最近讨论，它才知道前文。
            const digest = await chatDigest(task.teamId)
            // 周期活提示（2026-11-27）：派工消息是员工最容易想起「这是不是每周都要干」的时机。
            // 只提醒、不代建 —— 职责归属必须是员工本人，管家不替别人设。
            const routineHint = '\n\n（若这是固定周期重复的例行工作，用 routine_manage 的 upsert 自己设成你的常驻职责；缺数据就在职责要求里写明需要谁提供什么。）'
            // 2026-11-27 实测：派工文案原先只给标题，模型从工作区目录名
            // `tasks/<id 前 8 位>-<标题>/` 猜 taskId，task_report 传成
            // `9e6151f9-每周门店+外卖菜单制作` / `88456ab6`，被 storage UUID 校验拒绝，
            // 任务状态一直停在 in_progress 并被反复催办。这里把完整 UUID 原样给出。
            const taskIdHint = `\n任务 id（task_report / task_ask / task_complete 必须原样传这个完整 UUID，不要用工作区目录名）：${task.id}`
            const body = digest === ''
                ? `[任务派发·${from.name}] ${task.title}${taskIdHint}${routineHint}`
                : `[任务派发·${from.name}] ${task.title}${taskIdHint}${routineHint}\n\n[团队最近讨论，供你了解背景；需要全文用 team_chat_read]\n${digest}`
            // 落盘（不丢）：kind='task'，payload 携带任务信息（恢复投递时可用于重组消息）。
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                kind: 'task',
                payload: JSON.stringify({
                    taskId: task.id,
                    taskTitle: task.title,
                    teamId: task.teamId ?? null,
                    digest,
                    from: from.id,
                    fromName: from.name,
                }),
            })
            // S37：投递改走每任务独立会话（deliverTask → sendTaskChat，子键 = task.id），
            // 不再污染收件员工的单聊主线。
            const sessionId = await deliverTask(msg.id, to.id, task.id, body)
            const delivered = sessionId !== null
            // 「执行中追加」写入源：投喂成功 = 这条会话开始执行 → 登记运行轮次（TTL 10min）。
            if (delivered && typeof task.teamId === 'string' && task.teamId !== '') {
                deps.runningTurns?.markRunning({ teamId: task.teamId, employeeId: to.id, sessionId: sessionId! })
            }
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered }
        },

        async notifyMeeting(toId, fromId, meeting): Promise<EmployeeMailboxSendResult> {
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toId)]
            // 落盘（不丢）：kind='notice'；payload 携带会议信息（恢复投递重组文案）。
            const body = `[会议提醒·${meeting.title}] 第 ${meeting.round} 轮议题：${meeting.agenda}。请就议题发言（发言后由主持人收录进会议记录）。`
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                kind: 'notice',
                payload: JSON.stringify({ meetingId: meeting.id, meetingTitle: meeting.title, agenda: meeting.agenda, round: meeting.round, text: body }),
            })
            const delivered = await deliver(msg.id, to.id, body)
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered }
        },

        async notifyTaskIntent({ toLeadId, fromId, teamId, originalText, senderName, reassign: reassignIn, kind: kindIn }): Promise<EmployeeMailboxSendResult & { sessionId: string | null }> {
            const text = typeof originalText === 'string' ? originalText.trim() : ''
            if (text === '') throw new Error('投递消息不能为空')
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toLeadId)]
            const displayName = typeof senderName === 'string' && senderName.trim() !== '' ? senderName.trim() : '真人'
            const isCollect = kindIn === 'collect'
            const isApproval = kindIn === 'approval'
            // Lead 判定「任务 / 讨论」需要前文：它自己的会话里没有群消息，只有这一条意图。
            const digest = await chatDigest(teamId)
            const digestBlock = digest === '' ? '' : `\n\n[团队最近讨论]\n${digest}`
            // 改派意图（2026-11-04）：SLA 回收唤醒。文案引导 Lead @ 成员；不走合并窗口
            // （改派语义与普通任务意图不同，并进旧意图会丢 reassign_task_id → 改派变新建）。
            const reassign = reassignIn !== undefined && typeof reassignIn.taskId === 'string' && reassignIn.taskId !== ''
                ? reassignIn
                : null
            let mergedInto: string | null = null
            // 收口意图同样不合并：并进「请派活」的意图里，Lead 会把汇总请求当新需求再拆一遍任务。
            const mergeWindowMs = reassign !== null || isCollect || isApproval ? 0 : getEmployeeModuleSettings().assign.intentMergeWindowSeconds * 1000
            if (mergeWindowMs > 0) {
                try {
                    const awaiting = await deps.leadIntents.findAwaitingForLead(teamId, to.id)
                    if (awaiting !== undefined && Date.now() - awaiting.createdAt <= mergeWindowMs) {
                        const appended = await deps.leadIntents.appendAwaitingText(awaiting.id, `${displayName}：${text}`)
                        if (appended) mergedInto = awaiting.id
                    }
                } catch (err) {
                    // 合并是优化不是正确性依赖：取不到/写不进 → 退化成「新建一条意图」。
                    log().warn('Lead 意图合并失败（回落为新建意图）', {
                        where: 'dasep-employee/employee-mailbox-service#notifyTaskIntent.merge',
                        fields: { teamId, leadEmployeeId: to.id, error: String(err) },
                    })
                }
            }
            const body = isCollect
                ? `[任务收口·系统] 团队这批任务已全部结束，请汇总结果：\n${text}${digestBlock}\n\n请直接给出**最终结论**（一段话即可）：整体结果、关键产出、未完成/终止项及原因、是否还需补派。` +
                  `注意：本次回复里 **不要 @ 成员派新活**（@ 会被系统当成新任务创建）；确有补派必要时，先用一句话说明理由再 @。不要输出 Markdown 代码块围栏。`
                : isApproval
                ? `[授权请求·系统] ${text}${digestBlock}\n\n请判断：符合策略就直接代批并说明依据；需要真人决定就回复一句「请到授权面板处理」，系统会把这句话发到群里。` +
                  `注意：本次回复里 **不要 @ 成员派新活**（@ 会被系统当成新任务创建）。`
                : reassign !== null
                ? `[任务改派·系统] ${reassign.reason}\n请分析后 @ 一位合适的成员接手；系统会把该任务**直接改派**给被你 @ 的成员（不会新建任务）。${digestBlock}`
                : mergedInto === null
                    ? `[任务意图·真人] 团队内收到一条消息，请分析判断是「任务」还是「讨论」：\n${text}${digestBlock}\n\n若为任务：请回复执行方案并 @ 相应专家员工（如 @线下专员），系统会按你的分配创建任务并指派；若为讨论：直接回复要对真人说的话即可，不要复述你的判定过程（如「这属于讨论类型」），不要输出 Markdown 代码块围栏。\n【分工硬约束】你是团队管家（Lead），职责是拆解与监督，**不要自己承接执行任务**：task_assign 的 assignee 必须填团队里擅长该项的员工，**绝对不要填你自己的名字**。即使文档是你写的、需求由你理清，实现/执行也必须派给具体员工；只有团队里确实没有其他在职成员时才允许自派，且必须在群里说明原因。**不要新建团队**：当前团队缺人时只在群里说明并等真人补充成员，禁止调用建团队工具另起炉灶。`
                    : `[任务意图·补充] 同一批需求里又收到一条补充消息，已并入上一条意图（合并后的全文见下，无需重复判定，直接按整体要求一次性分派）：\n${displayName}：${text}${digestBlock}\n\n【分工硬约束】派活时 assignee 必须是团队里擅长该项的员工，**不要填你自己**（除非团队只剩你一个人）；文档由你写不构成自接理由。`
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                // 落 mailbox 的 kind 必须是受校验约束的 'chat' | 'task' | 'notice'（运行时 KINDS 集合
                // + 数据库 CHECK 约束都不认 'task-intent'）。意图本身由 dasep_lead_intent 表单独记录，
                // 这里 kind 只是投递桶，用 'task' 表达「待处理的执行意图」语义即可。
                kind: 'task',
                payload: JSON.stringify({ teamId, originalText: text, senderName: displayName, from: from.id, fromName: from.name, text: body, mergedInto }),
            })
            // 投喂 = 原子占位 → **群维度会话**（chatKind='team'，子键 = teamId）+ prompt steer；成功 → 登记 Lead 意图（awaiting）。
            // ⚠️ 2026-11-03：此前走 `sendChat`（单聊主线），群内意图连同 Lead 回复一起灌进 Lead 的私聊
            // （用户实证：私聊里出现「[任务意图·真人] 团队内收到一条消息…」）。群内唤醒必须落群会话。
            const opened = await claimAndDeliver(msg.id, () => deps.sessions.sendTeamChat(to.id, teamId, body))
            const sessionId = opened?.sessionId ?? null
            const delivered = sessionId !== null
            if (sessionId !== null) {
                if (mergedInto === null) {
                    await deps.leadIntents.createAwaiting({
                        sessionId,
                        teamId,
                        leadEmployeeId: to.id,
                        originalText: text,
                        senderName: displayName,
                        reassignTaskId: reassign !== null ? reassign.taskId : null,
                        intentKind: isCollect ? 'collect' : isApproval ? 'approval' : 'task',
                    })
                } else {
                    log().info('Lead 意图已合并（窗口内追加，不新建意图）', {
                        where: 'dasep-employee/employee-mailbox-service#notifyTaskIntent',
                        fields: { teamId, leadEmployeeId: to.id, intentId: mergedInto, chars: text.length },
                    })
                }
                // 「执行中追加」写入源：Lead 意图投喂成功 = Lead 主线开始执行 → 登记运行轮次。
                deps.runningTurns?.markRunning({ teamId, employeeId: to.id, sessionId })
            }
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered, sessionId }
        },

        // ---------- F2（2026-10-31）死信管理面：看得到 / 救得回 / 可归档 ----------
        async listDeadLetters(filter) {
            return deps.mailbox.listDeadLetters(filter)
        },

        async getDeadLetter(id) {
            return deps.mailbox.getDeadLetter(id)
        },

        async reviveDeadLetter(id) {
            const revived = await deps.mailbox.reviveDeadLetter(id)
            if (revived) {
                log().info('死信已重投（回到 queued，下一轮恢复循环会再投一次）', {
                    where: 'dasep-employee/employee-mailbox-service#reviveDeadLetter',
                    fields: { messageId: id },
                })
            }
            return revived
        },

        async purgeDeadLetters(filter) {
            return deps.mailbox.purgeDeadLetters(filter)
        },

        async deleteDeadLetter(id) {
            const deleted = await deps.mailbox.deleteDeadLetter(id)
            if (deleted) {
                log().info('单条死信已删除', {
                    where: 'dasep-employee/employee-mailbox-service#deleteDeadLetter',
                    fields: { messageId: id },
                })
            }
            return deleted
        },

        async deleteDeadLettersByTaskIds(taskIds) {
            const removed = await deps.mailbox.deleteDeadLettersByTaskIds(taskIds)
            if (removed > 0) {
                log().info('已清理指向被删任务的死信', {
                    where: 'dasep-employee/employee-mailbox-service#deleteDeadLettersByTaskIds',
                    fields: { removed, taskIds },
                })
            }
            return removed
        },

        async recoverPending(): Promise<number> {
            // P0-2：先回收过期的「投递中」占位（崩溃残留），否则这些消息卡在占位状态无法重投。
            await deps.mailbox.resetStaleClaims(MAILBOX_STALE_CLAIM_MS).catch((err) => {
                log().warn('mailbox 过期占位回收失败（崩溃残留占位可能滞留）', {
                    where: `${WHERE.file}#recoverPending`,
                    error: String(err),
                })
            })
            // T3：死信上限接 fault.maxRetries 配置（现读，配置变更下轮生效；默认 3）。
            const cap = getEmployeeModuleSettings().fault.maxRetries
            const pending = await deps.mailbox.pendingAfterRestart()
            let delivered = 0
            for (const m of pending) {
                // P2-2：投递一次并登记失败重试；超限转死信（停止重投）+ 告警。deliver/deliverTask 返回真值=投递成功。
                // T3：失败后按指数退避写 next_retry_at（未到期消息被 pendingAfterRestart 跳过，不再每 tick 空转）。
                const attemptDeliver = async (fn: () => Promise<boolean | string | null>): Promise<void> => {
                    const ok = await fn()
                    if (ok) {
                        delivered += 1
                        return
                    }
                    try {
                        const dead = await deps.mailbox.recordDeliveryFailure(m.id, cap, retryBackoffMs(m.deliveryAttempts))
                        if (dead) {
                            log().warn('mailbox 消息投递超过上限，转死信（停止重投）', { messageId: m.id, mailbox: m.mailbox, kind: m.kind, attempts: cap })
                        }
                    } catch (err) {
                        // 计数失败不阻断主流程
                        log().warn('mailbox 投递失败计数写入失败（不阻断主流程）', {
                            where: `${WHERE.file}#recoverPending`,
                            messageId: m.id,
                            error: String(err),
                        })
                    }
                }
                // S37：任务消息走每任务独立会话（子键 = taskId），与主线隔离。
                if (m.kind === 'task') {
                    let taskId: string | undefined
                    let taskTitle: string | undefined
                    let fromName: string | undefined
                    let digest = ''
                    let teamId = ''
                    let originalText = ''
                    try {
                        const payload = JSON.parse(m.payload) as {
                            taskId?: unknown; taskTitle?: unknown; fromName?: unknown; digest?: unknown
                            teamId?: unknown; text?: unknown
                        }
                        taskId = typeof payload.taskId === 'string' ? payload.taskId : undefined
                        taskTitle = typeof payload.taskTitle === 'string' ? payload.taskTitle : undefined
                        fromName = typeof payload.fromName === 'string' ? payload.fromName : undefined
                        digest = typeof payload.digest === 'string' ? payload.digest : ''
                        teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : ''
                        originalText = typeof payload.text === 'string' ? payload.text : ''
                    } catch (err) {
                        taskId = undefined
                        log().warn('recoverPending 任务消息 payload 解析失败（不投私聊）', {
                            where: `${WHERE.file}#recoverPending`,
                            messageId: m.id,
                            error: String(err),
                        })
                    }
                    if (taskId !== undefined) {
                        // 与主投递路径保持一致：把完整 UUID 交给模型，别让它从目录名猜 id。
                        const head = `[任务派发·${fromName ?? '系统'}] ${taskTitle ?? '（任务标题缺失）'}` +
                            `\n任务 id（task_report / task_ask / task_complete 必须原样传这个完整 UUID，不要用工作区目录名）：${taskId}`
                        const body = digest === ''
                            ? head
                            : `${head}\n\n[团队最近讨论，供你了解背景；需要全文用 team_chat_read]\n${digest}`
                        await attemptDeliver(() => deliverTask(m.id, m.mailbox, taskId, body))
                    } else if (teamId !== '') {
                        // Lead 意图没有 taskId 但有 teamId：恢复也必须落群维度会话，不能降级个人主线。
                        const body = originalText !== '' ? originalText : '（任务会话定位失败，已按群维度重投）'
                        log().warn('recoverPending 任务消息 taskId 缺失，按群维度会话重投（不进私聊）', { messageId: m.id })
                        await attemptDeliver(() => deliverTeam(m.id, m.mailbox, teamId, body))
                    } else {
                        // 2026-12-04：没有 taskId 也没有 teamId 的任务上下文，宁可丢也不进私聊。
                        log().warn('recoverPending 任务消息定位信息缺失，按隔离规则丢弃（不投私聊）', { messageId: m.id })
                        await deps.mailbox.markDelivered(m.id)
                    }
                    continue
                }
                let text = ''
                let fromName: string | undefined
                let teamId = ''
                try {
                    const payload = JSON.parse(m.payload) as { text?: unknown; fromName?: unknown; teamId?: unknown }
                    text = typeof payload.text === 'string' ? payload.text : ''
                    fromName = typeof payload.fromName === 'string' ? payload.fromName : undefined
                    // 2026-11-27：群内协作消息落盘时带 teamId，崩溃重投必须还原群路径，
                    // 否则会退回单聊主线 —— 对方永远收不到、群里也看不到回复。
                    teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : ''
                } catch (err) {
                    text = ''
                    log().warn('recoverPending 消息 payload 解析失败（兜底投出）', {
                        where: `${WHERE.file}#recoverPending`,
                        messageId: m.id,
                        error: String(err),
                    })
                }
                // 2026-12-04 隔离：历史团队/任务 payload 即使还在 queued，也绝不重投员工私聊。
                if (isForbiddenPrivatePayload(text)) {
                    log().warn('recoverPending 团队/任务历史消息拒绝重投私聊（按隔离规则丢弃）', {
                        where: `${WHERE.file}#recoverPending`,
                        messageId: m.id,
                        mailbox: m.mailbox,
                    })
                    await deps.mailbox.markDelivered(m.id)
                    continue
                }
                // 兜底：payload 异常/空文本也投出去（避免不可恢复消息永久卡队列）。
                const body = text !== '' ? text : '（消息体缺失，恢复投递）'
                const prefix = fromName !== undefined ? `[同事消息·${fromName}] ` : '[同事消息] '
                const full = `${prefix}${body}`
                await attemptDeliver(() => teamId !== ''
                    ? deliverTeam(m.id, m.mailbox, teamId, full)
                    : deliver(m.id, m.mailbox, full))
            }
            return delivered
        },
    }
}
