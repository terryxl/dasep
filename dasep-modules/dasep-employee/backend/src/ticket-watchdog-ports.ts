/**
 * 工单看门狗装配层（第 9 步）：把 `judgeTicket()` 的结论落到引擎上，并顺带给问询收尸。
 *
 * ## 一个 tick 只做三件事
 *
 * 1. `sweepAsks()` —— 过期问询标过期（只动 `dasep_ticket_ask`，不需要引擎）；
 * 2. 遍历**未结束**的工单，逐张判定；
 * 3. 按结论调引擎：`note`（催）/ `requestStatus`（问等待中的员工）/ `report` + `retryTicket`（判失败重派）
 *    / `report` + `question`（转人工）。
 *
 * ## 为什么单张失败不中止整轮
 *
 * 一张工单的异常（比如人正好在这一刻叫停了它 → `ticketEnded`）不该把其余几十张的巡检一起吞掉。
 * 每张一个 try/catch，失败记一条 warn 并在结果里留痕；下一轮重新判定，不做「失败重试队列」——
 * 判据本来就从时间戳算，重算比补偿简单。
 *
 * ## 冷却记忆为什么可以丢
 *
 * `lastActionAt` 只用于「别每 60 秒催一次」。进程重启后记忆清空，最坏是多催一次；
 * 而判定本身完全由库里的时间戳决定（见 `ticket-watchdog.ts` 文件头），不会因为记忆丢失而误判。
 */
import type { Engine, Repositories, Ticket } from './domain/ticket-core/index.ts'
import {
    judgeTicket,
    type WatchdogOptions,
    type WatchReason,
    type WatchVerdict,
} from './domain/ticket-watchdog.ts'

interface WatchdogLog {
    (event: string, fields: Record<string, unknown>): void
}

/** 引擎上本层用到的四个入口（窄接口，避免把整个 Engine 传进来）。 */
export type WatchdogEngine = Pick<Engine, 'note' | 'requestStatus' | 'report' | 'retryTicket'>

export interface TicketWatchdogDeps {
    repo: Pick<Repositories, 'tickets'>
    engine: WatchdogEngine
    options?: Partial<WatchdogOptions>
    now?: () => string
    /** 过期问询收尸（第 6 步 `createTicketAskService().sweep`）。缺省 = 本轮不收尸。 */
    sweepAsks?: () => number
    log?: WatchdogLog
}

/** 一条动作的执行结果（`ok:false` 时带原因，便于面板/日志对账）。 */
export interface WatchdogActionRecord {
    ticketId: string
    kind: WatchVerdict['kind']
    reason?: WatchReason
    ok: boolean
    error?: string
}

export interface WatchdogTickResult {
    at: string
    /** 本轮扫到的未结束工单数。 */
    scanned: number
    /** 真正落到引擎上的动作数（ok / stuck 不算）。 */
    acted: number
    /** 人该动的工单数（待投递修复、待答、待验收、blocked/failed）。 */
    waitingOnPerson: number
    /** 其中等得最久的那张，已经等了多久（毫秒）；没有人的待办时为 0。 */
    oldestPersonWaitMs: number
    expiredAsks: number
    actions: readonly WatchdogActionRecord[]
    /** 看门狗动不了的工单（需要人从面板处理）。 */
    stuck: readonly string[]
}

/** 面板/巡检展示用的一行（只读，不触发任何动作）。 */
export interface WatchdogSurveyRow {
    ticketId: string
    title: string
    stage: string
    waitingOn: 'person' | 'worker' | 'nobody'
    since?: string
    ageMs: number
}

export interface TicketWatchdog {
    /** 一轮巡检（挂在 supervisor 的 60s tick 上）。 */
    tick(): WatchdogTickResult
    /** 只看不动：给面板列出「谁在等、等了多久」。 */
    survey(): WatchdogSurveyRow[]
}

/** 卡死态重复告警的间隔：它不会自愈，每 60s 刷一条没有意义。 */
const STUCK_LOG_COOLDOWN_MS = 60 * 60_000

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createTicketWatchdog(deps: TicketWatchdogDeps): TicketWatchdog {
    const { repo, engine } = deps
    const now = deps.now ?? (() => new Date().toISOString())
    const log = deps.log ?? (() => {})
    const options = deps.options ?? {}
    /** ticketId → 上次「催 / 问状态 / 报卡死」的时刻（仅冷却用，可丢）。 */
    const lastActionAt = new Map<string, string>()
    /**
     * ticketId → 本进程**已重派**的次数（`maxAttempts` 的显式分子，见 `judgeTicket` 的 `attemptOf`）。
     *
     * 为什么另记一份：域层的 `assignments.length` 依赖「重派必定追加派工行」这条隐式契约，
     * 一旦引擎改成复用/替换派工行，长度不再增长 → `attempt < maxAttempts` 恒真 → 无限重派。
     * 这里在每次成功 `retry` 后自增；进程重启归零，但域层仍以 `assignments.length` 为持久下限兜底。
     */
    const retryCounts = new Map<string, number>()
    /** 判定用的派工计数（1 = 首次派工；n = 已重派 n-1 次）。 */
    const attemptOf = (ticketId: string): number => (retryCounts.get(ticketId) ?? 0) + 1

    const survey = (): WatchdogSurveyRow[] => {
        const at = now()
        const nowMs = Date.parse(at)
        return repo.tickets.open().map((ticket) => {
            const verdict = judgeTicket(ticket, {
                now: at,
                options,
                lastActionAt: lastActionAt.get(ticket.id),
                attempt: attemptOf(ticket.id),
            })
            const since = verdict.kind === 'ok' ? verdict.since : undefined
            return {
                ticketId: ticket.id,
                title: ticket.title,
                stage: verdict.kind === 'ok' ? verdict.stage.stage : verdict.kind,
                waitingOn: verdict.kind === 'ok' ? verdict.waitingOn : 'worker',
                ...(since === undefined ? {} : { since }),
                ageMs: since === undefined || !Number.isFinite(nowMs) ? 0 : Math.max(0, nowMs - Date.parse(since)),
            }
        })
    }

    /** 把一条结论落到引擎上；返回是否真的动过。 */
    const apply = (ticket: Ticket, verdict: WatchVerdict, at: string): WatchdogActionRecord => {
        const record = (ok: boolean, error?: string): WatchdogActionRecord => ({
            ticketId: verdict.kind === 'ok' ? ticket.id : verdict.ticketId,
            kind: verdict.kind,
            ...(verdict.kind === 'ok' ? {} : 'reason' in verdict && verdict.reason !== undefined ? { reason: verdict.reason } : {}),
            ok,
            ...(error === undefined ? {} : { error }),
        })

        switch (verdict.kind) {
            case 'ok':
                return record(true)

            case 'nudge': {
                engine.note(verdict.ticketId, verdict.text)
                lastActionAt.set(verdict.ticketId, at)
                log('工单静默 → 已催办', {
                    ticketId: verdict.ticketId,
                    assignmentId: verdict.assignmentId,
                    silentMs: verdict.silentMs,
                })
                return record(true)
            }

            case 'askStatus': {
                // 引擎只在「running 且报 waiting」时真的投喂；返回 false 说明它已经不在等了。
                const asked = engine.requestStatus(verdict.ticketId)
                if (!asked) {
                    log('问状态被跳过（工单已不在等待态）', { ticketId: verdict.ticketId, assignmentId: verdict.assignmentId })
                    return record(true)
                }
                lastActionAt.set(verdict.ticketId, at)
                log('员工只报「等待」未说明等什么 → 已问状态', {
                    ticketId: verdict.ticketId,
                    assignmentId: verdict.assignmentId,
                    waitingMs: verdict.waitingMs,
                })
                return record(true)
            }

            case 'retry': {
                // 顺序不能反：`retryTicket` 只接受「failed / blocked / 投递失败」的工单，
                // 先报 failed 才让它可重试；反了会抛 `notRetryable`，工单停在原地。
                engine.report(verdict.ticketId, { state: 'failed', summary: verdict.summary })
                engine.retryTicket(verdict.ticketId)
                // 显式计数：不依赖引擎是否真的追加了一条 assignment（见 retryCounts 说明）。
                retryCounts.set(verdict.ticketId, (retryCounts.get(verdict.ticketId) ?? 0) + 1)
                log('工单超时无进展 → 已判失败并重新派工', {
                    ticketId: verdict.ticketId,
                    assignmentId: verdict.assignmentId,
                    attempt: verdict.attempt,
                    retries: retryCounts.get(verdict.ticketId),
                    reason: verdict.reason,
                })
                return record(true)
            }

            case 'handOver': {
                // 挂问题是**唯一**能把工单变成「等人答」的方式（`attention` 只由 report.question 产生）。
                engine.report(verdict.ticketId, {
                    state: 'failed',
                    summary: verdict.summary,
                    question: verdict.question,
                })
                log('工单转人工（已挂问题，等人答）', {
                    ticketId: verdict.ticketId,
                    attempt: verdict.attempt,
                    reason: verdict.reason,
                    question: verdict.question,
                })
                return record(true)
            }

            case 'stuck': {
                const last = lastActionAt.get(verdict.ticketId)
                const quiet = last === undefined || Date.parse(at) - Date.parse(last) >= STUCK_LOG_COOLDOWN_MS
                if (!quiet) return record(false, '同上（已告警，冷却中）')
                lastActionAt.set(verdict.ticketId, at)
                log('工单卡在看门狗动不了的态（需人工从面板处理）', {
                    ticketId: verdict.ticketId,
                    assignmentId: verdict.assignmentId,
                    since: verdict.since,
                })
                return record(false, '看门狗动不了（派工已结束、工单未结束），需人工处理')
            }
        }
    }

    return {
        tick(): WatchdogTickResult {
            const at = now()

            // ① 先收尸：过期问询不影响工单判定，失败了也不该拖垮整轮。
            let expiredAsks = 0
            if (deps.sweepAsks !== undefined) {
                try {
                    expiredAsks = deps.sweepAsks()
                } catch (error) {
                    log(`过期问询收尸失败：${messageOf(error)}`, { where: 'ticket-watchdog#tick' })
                }
            }

            const tickets = repo.tickets.open()
            const actions: WatchdogActionRecord[] = []
            const stuck: string[] = []
            let acted = 0
            let waitingOnPerson = 0
            let oldestPersonWaitMs = 0
            const nowMs = Date.parse(at)

            for (const ticket of tickets) {
                let verdict: WatchVerdict
                try {
                    verdict = judgeTicket(ticket, {
                        now: at,
                        options,
                        lastActionAt: lastActionAt.get(ticket.id),
                        attempt: attemptOf(ticket.id),
                    })
                } catch (error) {
                    actions.push({ ticketId: ticket.id, kind: 'ok', ok: false, error: messageOf(error) })
                    log(`工单判定异常：${messageOf(error)}`, { where: 'ticket-watchdog#tick', ticketId: ticket.id })
                    continue
                }

                if (verdict.kind === 'ok') {
                    if (verdict.waitingOn === 'person') {
                        waitingOnPerson += 1
                        if (verdict.since !== undefined && Number.isFinite(nowMs)) {
                            const age = nowMs - Date.parse(verdict.since)
                            if (Number.isFinite(age) && age > oldestPersonWaitMs) oldestPersonWaitMs = age
                        }
                    }
                    continue
                }

                if (verdict.kind === 'stuck') {
                    stuck.push(verdict.ticketId)
                }
                try {
                    const record = apply(ticket, verdict, at)
                    actions.push(record)
                    if (record.ok && verdict.kind !== 'stuck') acted += 1
                    if (!record.ok && record.error !== undefined && verdict.kind !== 'stuck') {
                        log(`看门狗动作失败：${record.error}`, {
                            where: 'ticket-watchdog#tick',
                            ticketId: ticket.id,
                            kind: verdict.kind,
                        })
                    }
                } catch (error) {
                    actions.push({ ticketId: ticket.id, kind: verdict.kind, ok: false, error: messageOf(error) })
                    log(`看门狗动作异常：${messageOf(error)}`, {
                        where: 'ticket-watchdog#tick',
                        ticketId: ticket.id,
                        kind: verdict.kind,
                    })
                }
            }

            // ② 记忆只留还开着的工单：否则长跑几个月会攒下几千条死条目。
            const alive = new Set(tickets.map((ticket) => ticket.id))
            for (const id of [...lastActionAt.keys()]) if (!alive.has(id)) lastActionAt.delete(id)
            for (const id of [...retryCounts.keys()]) if (!alive.has(id)) retryCounts.delete(id)

            return {
                at,
                scanned: tickets.length,
                acted,
                waitingOnPerson,
                oldestPersonWaitMs,
                expiredAsks,
                actions,
                stuck,
            }
        },

        survey,
    }
}
