/**
 * 工单执行器的装配层：把模块自己的会话能力接成 `TicketSessionPort`。
 *
 * 纯逻辑在 `domain/ticket-executor.ts`（零 I/O、可单测）；本文件是唯一允许碰
 * DSH / 会话服务 / 数据库的一层，职责只有三件：
 *  1. 「开会话 + 投首条派工提示词」→ `openTaskChat` + `sendTaskChat`
 *  2. 「追加信息」→ `promptQueue`（`mode: 'queue'`，不打断正在跑的那轮）
 *  3. 「叫停」→ `cancelTurn`（按 sessionId 取消当前轮，**不落叫停标记**）
 *
 * ## 为什么用任务会话而不是单聊主线
 *
 * 一张工单可能多次派工（重试 = 新派工）。每次派工都用**独立**的任务会话
 * （子键 = `<ticketId>-a<seq>`），好处是：重试不会污染上一次的上下文、
 * 多张工单并行时彼此看不见对方的对话、长工单也不会把员工主线撑爆。
 * 员工单人对话里那条永续主线保持原样，一行没动 —— 这是「不影响主程序/主对话」的边界。
 */
import type { EngineForExecutor, Ticket, Trigger } from './domain/ticket-core/index.ts'
import { TicketExecutor, extractTicketReport, type TicketExecutorDeps, type TicketSessionPort } from './domain/ticket-executor.ts'
import type { EmployeeSessionService } from './employee-session-service.ts'

/** 工单执行员工的读写（实现见 `db/ticket-sql-repo.ts` 的 `ownerOf` / `setOwner`）。 */
export interface TicketOwnerStore {
    ownerOf(ticketId: string): string | undefined
    setOwner(ticketId: string, employeeId: string): void
}

export interface TicketExecutorLog {
    (event: string, fields: Record<string, unknown>): void
}

/**
 * 会话端口实现。
 *
 * `known` 只用于 `deliver` 的降级路径（`promptQueue` 缺失时改用 `sendTaskChat`）——
 * 端口契约里 `deliver` 只给 sessionId，而 `sendTaskChat` 要 (employeeId, taskKey)，
 * 所以 open 时顺手记一份映射。进程内 Map 即可：丢了也只影响降级路径（主路径不依赖它）。
 */
export function createTicketSessionPort(sessions: EmployeeSessionService, log?: TicketExecutorLog): TicketSessionPort {
    const known = new Map<string, { employeeId: string; sessionKey: string }>()
    return {
        async open({ employeeId, sessionKey, prompt }) {
            const opened = await sessions.openTaskChat(employeeId, sessionKey)
            known.set(opened.sessionId, { employeeId, sessionKey })
            // 首条提示词必须与开会话同一步完成：只建会话不投喂 = 空转的会话，员工不知道要干什么。
            await sessions.sendTaskChat(employeeId, sessionKey, prompt)
            return { sessionId: opened.sessionId }
        },
        async deliver(sessionId, text) {
            if (typeof sessions.promptQueue === 'function') return sessions.promptQueue(sessionId, text)
            const owner = known.get(sessionId)
            if (owner === undefined) {
                log?.('追加投递降级失败：会话归属未知（promptQueue 缺失）', { sessionId })
                return false
            }
            await sessions.sendTaskChat(owner.employeeId, owner.sessionKey, text)
            return true
        },
        async stop(sessionId, reason) {
            const cancelled = sessions.cancelTurn(sessionId)
            if (!cancelled) log?.('叫停派工会话未生效（会话可能已结束）', { sessionId, reason })
        },
    }
}

export interface TicketExecutorAssembly {
    engine: EngineForExecutor
    sessions: EmployeeSessionService
    owners: TicketOwnerStore
    /**
     * trigger 回查（装配层直接传 `repo.triggers`）。
     *
     * 为什么必须传：`TicketInput`（trigger 分支）只存 triggerId + note，**不含原文**。
     * 少了它，员工收到的追加消息只有「来自人的消息（时间）」—— 看不到人到底说了什么，
     * 这个 bug 不报错，只是员工答非所问。
     */
    triggers?: { get(id: string): Pick<Trigger, 'text'> | undefined }
    log?: TicketExecutorLog
}

/** 组装一个可直接交给引擎的 Executor。 */
export function createTicketExecutor(input: TicketExecutorAssembly): TicketExecutor {
    const deps: TicketExecutorDeps = {
        engine: input.engine,
        sessions: createTicketSessionPort(input.sessions, input.log),
        // fail-closed：工单没指定员工 → 不派人（执行器会记一条 failed 报告，等人补指派）。
        workerOf: (ticket: Ticket) => input.owners.ownerOf(ticket.id),
        triggerText: input.triggers === undefined ? undefined : (triggerId: string) => input.triggers!.get(triggerId)?.text,
        log: input.log,
    }
    return new TicketExecutor(deps)
}

/**
 * 一次员工回合结束后调用：抠汇报标记 → 回报引擎 → 记回合结束。
 *
 * @returns `text` 是去掉标记后的可见正文（聊天/群消息里不该露出原始 JSON），
 *          `reported` 表示引擎是否接受了这次汇报（工单已结束 → false，属正常）。
 *
 * 顺序有讲究：**先 report 再 turnEnded**。反过来的话，`ready` 报告结束工单之后
 * `turnEnded` 会打在已结束的工单上（引擎抛 `ticketEnded`，虽被吞掉但日志变噪音）。
 */
export function reportTurnToTicket(
    executor: TicketExecutor,
    sessionId: string,
    rawText: string,
): { text: string; reported: boolean } {
    const { report, text } = extractTicketReport(rawText)
    let reported = false
    if (report !== undefined) reported = executor.submitReport(sessionId, report)
    executor.turnEnded(sessionId)
    return { text, reported }
}
