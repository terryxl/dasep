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
 */
import type { EmployeeDetail, IEmployeeStore, ITeamStore, IChatMessageStore, IAuditStore, IEmployeeSessionStore } from './domain/index.ts'
import type { ILeadIntentStore } from './db/index.ts'
import { getDefaultLogger } from '@dasep-ai/common'

/** 运行时日志（输出回写）：落 .dasep，便于排查「员工回了但群里没看到」。 */
const log = () => getDefaultLogger('dasep-employee.reply')

/** 聊天室单条上限（与 chat-store CONTENT_MAX 对齐；超长截断不丢）。 */
export const REPLY_MAX_CHARS = 2000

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
    /** 审计真人占位（无 RPC userId，与协作工具同口径）。 */
    callerUserId?: string
}

/** 员工所属团队（员工型成员行命中）。 */
async function teamsOf(deps: ReplySinkDeps, employeeId: string): Promise<Awaited<ReturnType<ITeamStore['list']>>> {
    const all = await deps.teams.list()
    return all.filter((t) => t.members.some((m) => m.memberType === 'employee' && m.employeeId === employeeId))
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
): Promise<ReplySinkResult> {
    const WHERE = 'dasep-employee/employee-reply#flushEmployeeReplyToChat'
    try {
        const text = typeof rawText === 'string' ? rawText.trim() : ''
        if (text === '') return { written: false, reason: '空文本' }
        if (sessionId === '') return { written: false, reason: '空 sessionId' }

        // ① 会话 → 员工（停用/不存在都不回写）
        const sess = await deps.sessionStore.getBySession(sessionId)
        if (sess === undefined) {
            log().warn('员工回复回写跳过：非员工会话', { where: WHERE, fields: { sessionId, chars: text.length } })
            return { written: false, reason: '非员工会话' }
        }
        const emp: EmployeeDetail | undefined = await deps.employees.get(sess.employeeId)
        if (emp === undefined) {
            log().warn('员工回复回写跳过：员工不存在', { where: WHERE, fields: { sessionId, employeeId: sess.employeeId } })
            return { written: false, reason: '员工不存在' }
        }
        if (emp.status !== 'active') {
            log().warn('员工回复回写跳过：员工已停用', { where: WHERE, fields: { sessionId, employeeId: emp.id } })
            return { written: false, reason: '员工已停用' }
        }

        // ② 防双发：Lead 意图会话的回复由消费者回发，本函数不写。
        const awaiting = await deps.leadIntents.getAwaitingBySession(sessionId)
        if (awaiting !== undefined) {
            log().info('员工回复回写跳过：Lead 意图回复（交消费者回发）', { where: WHERE, fields: { sessionId, employeeId: emp.id } })
            return { written: false, reason: 'Lead 意图回复（交消费者回发）' }
        }

        // ③ 员工所属团队（多团队取第一个；U1 修复后 roster 全库，回写仍以「所属」为准）
        const myTeams = await teamsOf(deps, emp.id)
        if (myTeams.length === 0) {
            log().warn('员工回复回写跳过：员工不属于任何团队', { where: WHERE, fields: { sessionId, employeeId: emp.id } })
            return { written: false, reason: '员工不属于任何团队' }
        }
        const team = myTeams[0]!

        const content = text.length > REPLY_MAX_CHARS ? `${text.slice(0, REPLY_MAX_CHARS)}…（已截断）` : text
        const msg = await deps.chat.send({
            teamId: team.id,
            senderKind: 'employee',
            senderId: emp.id,
            senderName: emp.name,
            content,
        })
        await deps.audit.record({
            actorKind: 'employee',
            employeeId: emp.id,
            userId: deps.callerUserId ?? 'user:local',
            teamId: team.id,
            action: 'chat/employee-reply-flush',
            target: emp.name,
            detailJson: JSON.stringify({ messageId: msg.id, chars: content.length, truncated: text.length > REPLY_MAX_CHARS }),
        })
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
                truncated: text.length > REPLY_MAX_CHARS,
            },
        })
        return { written: true }
    } catch (err) {
        // 回写失败绝不阻断会话：记 error 日志后按「未写入」返回（调用方无需再处理）。
        log().error('员工回复回写异常（已忽略，不影响会话）', {
            where: WHERE,
            fields: { sessionId, chars: typeof rawText === 'string' ? rawText.length : 0, error: err instanceof Error ? err.message : String(err) },
        })
        return { written: false, reason: '回写异常' }
    }
}
