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
import type { EmployeeDetail, IEmployeeStore, ITeamStore, IChatMessageStore, IAuditStore, IEmployeeSessionStore, ITaskBoardStore } from './domain/index.ts'
import type { ILeadIntentStore } from './db/index.ts'
import { getDefaultLogger } from '@dasep-ai/common'
import { RUNNING_TURN_TTL_MS } from './employee-running-turns.ts'

/** 运行时日志（输出回写）：落 .dasep，便于排查「员工回了但群里没看到」。 */
const log = () => getDefaultLogger('dasep-employee.reply')

/** 聊天室单条上限（与 chat-store CONTENT_MAX 对齐；超长截断不丢）。 */
export const REPLY_MAX_CHARS = 2000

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
    /** 任务板（可选）：任务会话回复按任务所属团队路由（多团队任职不进错群，2026-10-31）。 */
    taskBoard?: Pick<ITaskBoardStore, 'get'>
    /** 审计真人占位（无 RPC userId，与协作工具同口径）。 */
    callerUserId?: string
    /** P1-1 参数化：聊天室单条消息入库上限（现读配置；缺省回落 REPLY_MAX_CHARS=2000）。 */
    contentMaxChars?: () => number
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
    rawReasoning?: string,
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
        // ⓪ 会话维度闸门（2026-11-04）：回写只服务「群内唤醒（team）」与「任务播报（task）」。
        // 单聊（chat）/ 试聊（test）与团队无关 —— 旧实现缺这层过滤，单聊回复按 myTeams[0]
        // 落进员工所在第一个团队群，私聊内容连 reasoning 一起泄漏到群里（2026-11-04 用户实报）。
        if (sess.chatKind !== 'team' && sess.chatKind !== 'task') {
            log().info('员工回复回写跳过：非群聊会话（单聊/试聊不进群）', {
                where: WHERE,
                fields: { sessionId, employeeId: sess.employeeId, chatKind: sess.chatKind, chars: text.length },
            })
            return { written: false, reason: `非群聊会话（${sess.chatKind}）不回写` }
        }
        const emp: EmployeeDetail | undefined = await deps.employees.get(sess.employeeId)
        if (emp === undefined) {
            log().warn('员工回复回写跳过：员工不存在', { where: WHERE, fields: { sessionId, employeeId: sess.employeeId } })
            return { written: false, reason: '员工不存在' }
        }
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

        // ③ 回写目标团队（多团队路由，2026-10-31）：
        //    任务会话（chatKind='task'，sessionKey=taskId）→ 按**任务所属团队**回写——员工可同时
        //    在多个团队任职，多群并行派活是常态；此前一律取 myTeams[0]，B 团队的任务回复会
        //    误进 A 团队群。查不到任务/无 taskBoard → 回落「所属第一个团队」（旧口径兜底）。
        //    单聊/试聊已在 ⓪ 拦截，走到这里的只有 team / task。
        const myTeams = await teamsOf(deps, emp.id)
        if (myTeams.length === 0) {
            log().warn('员工回复回写跳过：员工不属于任何团队', { where: WHERE, fields: { sessionId, employeeId: emp.id } })
            return { written: false, reason: '员工不属于任何团队' }
        }
        let team: (typeof myTeams)[number] | undefined
        if (sess.chatKind === 'task' && sess.sessionKey !== '' && deps.taskBoard !== undefined) {
            try {
                const task = await deps.taskBoard.get(sess.sessionKey)
                if (task !== undefined) team = myTeams.find((t) => t.id === task.teamId)
            } catch (err) {
                // 任务查不到 → 回落第一个团队（多团队路由降级），记 warn 便于排查「回复进错群」。
                log().warn('任务查询失败（回落首个团队路由）', {
                    where: WHERE,
                    fields: { sessionId, taskId: sess.sessionKey, error: err instanceof Error ? err.message : String(err) },
                })
            }
        }
        if (team === undefined) team = myTeams[0]!

        // P1-1 参数化：回复截断线与聊天室入库上限同源（现读配置，缺省 2000 等价现状）。
        const replyMax = deps.contentMaxChars?.() ?? REPLY_MAX_CHARS
        const content = text.length > replyMax ? `${text.slice(0, replyMax)}…（已截断）` : text
        const msg = await deps.chat.send(
            {
                teamId: team.id,
                senderKind: 'employee',
                senderId: emp.id,
                senderName: emp.name,
                content,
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
              log().warn('员工推理链路回写失败（忽略）', { where: WHERE, fields: { sessionId, error: String(rErr) } })
            }
          }
        }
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
