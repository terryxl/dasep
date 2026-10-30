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
import type { ChatMessage, EmployeeDetail, IChatMessageStore, IMailboxStore } from './domain/index.ts'
import { getDefaultLogger } from '@dasep-ai/common'
import type { EmployeeSessionService } from './employee-session-service.js'
import type { ILeadIntentStore } from './db/index.ts'
import type { EmployeeRunningTurnRegistry } from './employee-running-turns.js'

const log = () => getDefaultLogger('dasep-employee.mailbox')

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
    send(fromId: string, toId: string, message: string): Promise<EmployeeMailboxSendResult>
    /** S15b：任务派发 → 收件员工会话（kind='task'，payload 含任务信息）；from 须 active 员工 UUID（发起方，通常团队 Lead）。 */
    dispatchTask(toId: string, fromId: string, task: { id: string; title: string; teamId?: string }): Promise<EmployeeMailboxSendResult>
    /** S19：会议轮次提醒 → 收件员工会话（kind='notice'）；投递文案含议题与轮次。 */
    notifyMeeting(toId: string, fromId: string, meeting: { id: string; title: string; agenda: string; round: number }): Promise<EmployeeMailboxSendResult>
    /** S21：团队聊天室真人消息 → 团队成员员工（kind='notice'，提醒参与讨论；原文随 payload 落盘）。 */
    notifyTeamChat(toId: string, fromId: string, message: string): Promise<EmployeeMailboxSendResult>
    /** S26b：聊天室无 @ 真人消息 → 投喂团队 Lead（kind='task-intent'；Lead 分析判定任务/讨论）。
     *  投喂成功即登记 Lead 意图（awaiting，带原文），host 捕获器收到回复后置 pending。 */
    notifyTaskIntent(input: {
        toLeadId: string
        fromId: string
        teamId: string
        originalText: string
        senderName: string
    }): Promise<EmployeeMailboxSendResult & { sessionId: string | null }>
    /** 崩溃恢复：queued 重投 + 幂等标记；返回本次成功投递数（失败留 queued）。 */
    recoverPending(): Promise<number>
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
     * 前文说了什么（`notifyTeamChat` 全仓零调用，群消息对员工是单向投喂口）。
     * 摘要随消息落 payload，恢复重投时也能原样带上。未注入 → 退化为旧行为（无摘要）。
     */
    chat?: IChatMessageStore
    /**
     * 运行中轮次登记（可选注入，「执行中追加」的写入源）：投喂成功即记
     * `(teamId, 收件员工, 会话)`，`teamChatRunning`/`teamChatFollowup` 读它。
     * 未注入 → 不登记（追加能力退化为查不到运行会话 → 走常规分派）。
     */
    runningTurns?: EmployeeRunningTurnRegistry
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
     * 只取最近 `limit` 条、每条截 200 字：摘要进的是模型提示词，不是存档——
     * 完整原文员工可以自己用 `team_chat_read` 工具拉。
     */
    async function chatDigest(teamId: string | undefined, limit = 8): Promise<string> {
        if (deps.chat === undefined || typeof teamId !== 'string' || teamId === '') return ''
        try {
            const msgs: ChatMessage[] = await deps.chat.listByTeam(teamId, { limit })
            const lines = msgs.map((m) => {
                const d = new Date(m.createdAt)
                const hh = String(d.getHours()).padStart(2, '0')
                const mm = String(d.getMinutes()).padStart(2, '0')
                const text = m.content.length > 200 ? `${m.content.slice(0, 200)}…` : m.content
                return `${hh}:${mm} ${m.senderName}：${text}`
            })
            return lines.join('\n')
        } catch {
            // 摘要失败不影响投喂（群消息读不到就退化成「无前文」）。
            return ''
        }
    }

    /** 单条投递：sendChat 投喂收件员工**主线**会话；成功 markDelivered，失败留 queued（不重投本次）。 */
    async function deliver(messageId: string, toId: string, text: string): Promise<boolean> {
        try {
            await deps.sessions.sendChat(toId, text)
            await deps.mailbox.markDelivered(messageId)
            return true
        } catch {
            // DSH 未装配 / 会话失效 / 收件员工临时不可达 → 留 queued，恢复循环下轮重试（不丢）。
            return false
        }
    }

    /**
     * S37 任务投递：sendTaskChat 投喂收件员工**每任务独立会话**（子键 = taskId）；
     * 与 deliver 同款「成功 markDelivered / 失败留 queued」语义。
     * 返回投喂成功的会话 id（null = 失败）——「执行中追加」靠它登记运行轮次。
     */
    async function deliverTask(messageId: string, toId: string, taskId: string, text: string): Promise<string | null> {
        try {
            const out = await deps.sessions.sendTaskChat(toId, taskId, text)
            await deps.mailbox.markDelivered(messageId)
            return out.sessionId
        } catch {
            // DSH 未装配 / 任务会话失效 / 收件员工临时不可达 → 留 queued，恢复循环下轮重试（不丢）。
            return null
        }
    }

    return {
        async send(fromId, toId, message): Promise<EmployeeMailboxSendResult> {
            const text = typeof message === 'string' ? message.trim() : ''
            if (text === '') throw new Error('消息不能为空')
            if (fromId === toId) throw new Error('不能给自己发消息，请选择其他收件员工')
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toId)]
            // 落盘（不丢）：返回前已持久。
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                kind: 'chat',
                payload: JSON.stringify({ text, from: from.id, fromName: from.name }),
            })
            const delivered = await deliver(msg.id, to.id, `[同事消息·${from.name}] ${text}`)
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered }
        },

        async dispatchTask(toId, fromId, task): Promise<EmployeeMailboxSendResult> {
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toId)]
            // 被 @ 的人拿到的第一条消息就是这条派发文案 —— 附上群最近讨论，它才知道前文。
            const digest = await chatDigest(task.teamId)
            const body = digest === ''
                ? `[任务派发·${from.name}] ${task.title}`
                : `[任务派发·${from.name}] ${task.title}\n\n[团队最近讨论，供你了解背景；需要全文用 team_chat_read]\n${digest}`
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

        async notifyTeamChat(toId, fromId, message): Promise<EmployeeMailboxSendResult> {
            const text = typeof message === 'string' ? message.trim() : ''
            if (text === '') throw new Error('投递消息不能为空')
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toId)]
            const body = `[团队讨论·${from.name}] ${text}`
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                kind: 'notice',
                payload: JSON.stringify({ text: body }),
            })
            const delivered = await deliver(msg.id, to.id, body)
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered }
        },

        async notifyTaskIntent({ toLeadId, fromId, teamId, originalText, senderName }): Promise<EmployeeMailboxSendResult & { sessionId: string | null }> {
            const text = typeof originalText === 'string' ? originalText.trim() : ''
            if (text === '') throw new Error('投递消息不能为空')
            const [from, to] = [await requireActiveEmployee(fromId), await requireActiveEmployee(toLeadId)]
            const displayName = typeof senderName === 'string' && senderName.trim() !== '' ? senderName.trim() : '真人'
            // Lead 判定「任务 / 讨论」需要前文：它自己的会话里没有群消息，只有这一条意图。
            const digest = await chatDigest(teamId)
            const digestBlock = digest === '' ? '' : `\n\n[团队最近讨论]\n${digest}`
            const body = `[任务意图·真人] 团队内收到一条消息，请分析判断是「任务」还是「讨论」：\n${text}${digestBlock}\n\n若为任务：请回复执行方案并 @ 相应专家员工（如 @线下专员），系统会按你的分配创建任务并指派；若为讨论：直接回复观点即可。`
            const msg = await deps.mailbox.enqueue({
                mailbox: to.id,
                sender: from.id,
                kind: 'task-intent',
                payload: JSON.stringify({ teamId, originalText: text, senderName: displayName, from: from.id, fromName: from.name, text: body }),
            })
            // 投喂 = 复用会话服务 sendChat（幂等 openChat + prompt steer）；成功 → 登记 Lead 意图（awaiting）。
            let sessionId: string | null = null
            let delivered = false
            try {
                const opened = await deps.sessions.sendChat(to.id, body)
                sessionId = opened.sessionId
                await deps.mailbox.markDelivered(msg.id)
                delivered = true
            } catch {
                // DSH 未装配 / 会话失效 → 留 queued 恢复循环重投（不丢）；意图登记不阻塞发送。
            }
            if (sessionId !== null && delivered) {
                await deps.leadIntents.createAwaiting({
                    sessionId,
                    teamId,
                    leadEmployeeId: to.id,
                    originalText: text,
                    senderName: displayName,
                })
                // 「执行中追加」写入源：Lead 意图投喂成功 = Lead 主线开始执行 → 登记运行轮次。
                deps.runningTurns?.markRunning({ teamId, employeeId: to.id, sessionId })
            }
            return { accepted: true, messageId: msg.id, delivered, queued: !delivered, sessionId }
        },

        async recoverPending(): Promise<number> {
            const pending = await deps.mailbox.pendingAfterRestart()
            let delivered = 0
            for (const m of pending) {
                // S37：任务消息走每任务独立会话（子键 = taskId），与主线隔离。
                if (m.kind === 'task') {
                    let taskId: string | undefined
                    let taskTitle: string | undefined
                    let fromName: string | undefined
                    let digest = ''
                    try {
                        const payload = JSON.parse(m.payload) as { taskId?: unknown; taskTitle?: unknown; fromName?: unknown; digest?: unknown }
                        taskId = typeof payload.taskId === 'string' ? payload.taskId : undefined
                        taskTitle = typeof payload.taskTitle === 'string' ? payload.taskTitle : undefined
                        fromName = typeof payload.fromName === 'string' ? payload.fromName : undefined
                        digest = typeof payload.digest === 'string' ? payload.digest : ''
                    } catch {
                        taskId = undefined
                    }
                    if (taskId !== undefined) {
                        const head = `[任务派发·${fromName ?? '系统'}] ${taskTitle ?? '（任务标题缺失）'}`
                        const body = digest === ''
                            ? head
                            : `${head}\n\n[团队最近讨论，供你了解背景；需要全文用 team_chat_read]\n${digest}`
                        if (await deliverTask(m.id, m.mailbox, taskId, body)) delivered += 1
                    } else {
                        // taskId 解析失败：无法定位任务会话，但消息绝不能丢 —— 降级投主线并告警（便于取证）。
                        log().warn('recoverPending 任务消息 taskId 缺失，降级投主线', { messageId: m.id })
                        if (await deliver(m.id, m.mailbox, '（任务会话定位失败）')) delivered += 1
                    }
                    continue
                }
                let text = ''
                let fromName: string | undefined
                try {
                    const payload = JSON.parse(m.payload) as { text?: unknown; fromName?: unknown }
                    text = typeof payload.text === 'string' ? payload.text : ''
                    fromName = typeof payload.fromName === 'string' ? payload.fromName : undefined
                } catch {
                    text = ''
                }
                // 兜底：payload 异常/空文本也投出去（避免不可恢复消息永久卡队列）。
                const body = text !== '' ? text : '（消息体缺失，恢复投递）'
                const prefix = fromName !== undefined ? `[同事消息·${fromName}] ` : '[同事消息] '
                if (await deliver(m.id, m.mailbox, `${prefix}${body}`)) delivered += 1
            }
            return delivered
        },
    }
}
