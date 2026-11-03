/**
 * 工单看门狗（第 9 步）：判断一张**未结束**的工单是不是「卡住了」，并给出该做什么。
 *
 * ## 为什么需要这一层
 *
 * 上游引擎只认两种推进方式：**员工主动 `report`**，或**人给消息**。两者都没有时，
 * 工单就永远停在那里 —— 而这是最常见的故障：
 *
 * - 员工这一轮跑完了，但没按约定输出 `[TICKET_REPORT]` 标记（模型忘了、被截断、跑飞了）；
 * - 派工提示词进去了，会话却因为 DSH 侧的会话故障没起来（`start` 入队后没人 `assignmentStarted`）；
 * - 员工报了 `waiting` 但没说在等什么，人就无从答起。
 *
 * 这三种在数据库里长得一样：`ticket.ended` 为空、latest assignment 是 `running`、`report` 很久没动。
 *
 * ## 判据一律「距上次有动静多久」，不用计时器
 *
 * 看门狗自己**不记时**（不存 `nudgeAt` 到库里、不依赖进程存活）：每轮只看
 * `now - max(createdAt, startedAt, report.at, deliveredAt, idleAt)`。这样宿主重启、
 * 进程换了、tick 漏了几轮，判定都不会漂 —— 状态全在时间戳里。
 *
 * 「上次催过没有」是唯一的进程内记忆（`lastActionAt`），只管**冷却**：漏了它最坏是重催一次，
 * 不会造成错误判定。所以它可以丢，库里的字段不能丢。
 *
 * ## 阶梯只有三级，且每一级都可解释
 *
 * ```
 * 静默 ≥ silentMs   → nudge（note 一句：请回报进度）
 * 静默 ≥ stuckMs    → retry（报 failed 后重新派工）或 handOver（转人工）
 * 排队 ≥ queueMs    → handOver（派工根本没起来，重试同一个 bug 没有意义）
 * ```
 *
 * **人该负责的态一律不动**（`ticketStage() === 'person'`：等投递修复、等问题答复、等验收、
 * blocked/failed 等人）。看门狗只处理「没人被通知到」的静默，不替人做决定 ——
 * 替人「自动收尾」比卡住危险得多（会静默丢活）。
 *
 * 纯函数、零 I/O、不 import DSH：便于单测，且与 `ticket-core/` 一样可以整块搬走。
 */
import { latestAssignment, ticketStage, type Ticket, type TicketStage } from './ticket-core/index.ts'

/** 触发动作的原因码（进日志与工单摘要，别写成自由文本）。 */
export type WatchReason =
    /** 派工在跑，但很久没有任何报告 / 投喂 / 回合结束。 */
    | 'silent'
    /** 员工报了 waiting，但没说在等谁，人也无从答起。 */
    | 'waiting'
    /** 派工一直没启动（executor 队列或会话创建卡住）。 */
    | 'queued'
    /** 上一个派工已结束，却没有新派工顶上（工单停在 idle）。 */
    | 'idleEnded'

export interface WatchdogOptions {
    /** 多久没动静先催一次（note，不判失败）。 */
    readonly silentMs: number
    /** 多久没动静判失败（重新派工或转人工）。必须大于 `silentMs`。 */
    readonly stuckMs: number
    /** 两次「催 / 问状态」的最小间隔（防每 60s 刷屏）。 */
    readonly cooldownMs: number
    /** 派工一直没启动多久算「队列卡死」。 */
    readonly queueMs: number
    /** 最多自动派几次（含首次）；到顶就转人工，不无限重试。 */
    readonly maxAttempts: number
    /** false = 超时直接转人工，不自动重派（保守档）。 */
    readonly autoRetry: boolean
}

/**
 * 默认阈值。
 *
 * `silentMs` 10 分钟：DSH 一轮长任务常见 5–8 分钟，取 10 不误伤「正在想」的回合。
 * `stuckMs` 20 分钟：两轮都被静默吞掉才判失败 —— 判早了会把还在跑的长任务掐死。
 * `queueMs` 5 分钟：`start` 是同步入队，5 分钟还没 `assignmentStarted` 一定是卡了。
 * `maxAttempts` 3：重试 3 次仍无进展，说明不是偶发（模型/提示词/权限问题），该人看了。
 */
export const DEFAULT_WATCHDOG_OPTIONS: WatchdogOptions = {
    silentMs: 10 * 60_000,
    stuckMs: 20 * 60_000,
    cooldownMs: 10 * 60_000,
    queueMs: 5 * 60_000,
    maxAttempts: 3,
    autoRetry: true,
}

/** 一次判定的结论。`ok` 之外的都由装配层落到引擎上。 */
export type WatchVerdict =
    | {
        kind: 'ok'
        stage: TicketStage
        /** 谁该动：人（等人答/验收）、员工（正在跑）、没有（已结束）。 */
        waitingOn: 'person' | 'worker' | 'nobody'
        /** 当前这一态是从何时开始的（面板按此排序「谁等最久」）。 */
        since?: string
    }
    | { kind: 'nudge'; ticketId: string; assignmentId: string; silentMs: number; text: string }
    | { kind: 'askStatus'; ticketId: string; assignmentId: string; waitingMs: number }
    | {
        kind: 'retry'
        ticketId: string
        assignmentId: string
        attempt: number
        reason: WatchReason
        summary: string
    }
    | {
        kind: 'handOver'
        ticketId: string
        assignmentId?: string
        attempt: number
        reason: WatchReason
        summary: string
        question: string
    }
    /**
     * 卡在看门狗**动不了**的态：latest assignment 已结束、工单却还没结束。
     *
     * 上游正常路径下不会产生这种态（`retry` 在同一次 `atomic` 里先结束旧派工再建新的）。
     * 真出现了，说明有人绕开引擎直接写了库；`report` 会因 `assignmentEnded` 抛错，
     * 所以这里只能报出来（装配层记 warn + 面板可见），不能假装已经处理。
     */
    | { kind: 'stuck'; ticketId: string; assignmentId: string; reason: WatchReason; since?: string }

/** 催办正文。**必须带汇报标记的写法**：员工看到才知道怎么结束这一轮。 */
export function nudgeText(input: { title: string; silentMs: number }): string {
    const minutes = Math.max(1, Math.round(input.silentMs / 60_000))
    return [
        `【进度确认】工单「${input.title}」已 ${minutes} 分钟没有收到进展回报。`,
        '请用一两句话说明当前做到哪一步、卡在哪里；如果已经完成，请按约定在回复末尾输出：',
        '[TICKET_REPORT]{"state":"ready","summary":"<做了什么、结果如何>"}',
        '如果做不下去，请用 state=blocked 并在 summary 里写清需要谁提供什么。',
    ].join('\n')
}

/** 判失败时写进 assignment.report 的摘要（人从面板先看这一句）。 */
export function failureSummary(input: { reason: WatchReason; ageMs: number; attempt: number }): string {
    const minutes = Math.max(1, Math.round(input.ageMs / 60_000))
    const why = input.reason === 'queued'
        ? `派工 ${minutes} 分钟仍未启动（会话未建立）`
        : input.reason === 'waiting'
            ? `员工报「等待」已 ${minutes} 分钟，未说明在等什么`
            : input.reason === 'idleEnded'
                ? `上一个派工已结束 ${minutes} 分钟，没有新派工接上`
                : `派工 ${minutes} 分钟无任何进展回报`
    return `看门狗判定（第 ${input.attempt} 次派工）：${why}`
}

/** 转人工时挂的问题。**必须是问句**：`attention` 的语义是「等人答」，不是通知。 */
export function handOverQuestion(input: { reason: WatchReason; attempt: number; maxAttempts: number }): string {
    if (input.reason === 'queued') {
        return `这张工单的派工一直没能启动（已 ${input.attempt} 次），是否重试，还是改由人工处理？`
    }
    return `这张工单已连续 ${input.maxAttempts} 次没有任何进展回报，是否继续重试，还是改由人工处理？`
}

/** 判定上下文。`lastActionAt` 只用于冷却（缺省 = 从没催过）。 */
export interface JudgeContext {
    /** 当前时刻（ISO）。 */
    now: string
    options?: Partial<WatchdogOptions>
    /** 上一次对这张工单「催 / 问状态」的时刻。 */
    lastActionAt?: string
    /**
     * 显式派工计数（缺省 = 只按 `assignments.length` 推断）。
     *
     * 由装配层传入「本进程已经重派过几次 + 1」：`maxAttempts` 不能再只靠数组长度，
     * 见 `attemptOf()` 的说明。
     */
    attempt?: number
}

/**
 * 这是第几次派工（`maxAttempts` 的分子）。
 *
 * ## 为什么不能只看 `assignments.length`
 *
 * 「重派 = 追加一条 assignment」是引擎当前的**隐式契约**，不是类型保证。一旦上层改成
 * 复用/替换最近一条派工行、或清理历史行（统计、瘦身），长度就不再增长 —— 而
 * `attempt < maxAttempts` 会**恒真**：看门狗每轮判失败 → 重派 → 下一轮再判失败，
 * 工单在「失败 / 重派」之间无限打转，真正的故障（模型、提示词、权限）永远没人看到。
 *
 * ## 口径
 *
 * 取 `max(1, 显式计数, 数组长度)`：
 *  - 显式计数（`context.attempt`）是**进程内**的重派次数 + 1，不依赖引擎怎么存派工；
 *  - 数组长度保留为**持久下限**：进程重启后计数归零，也不会比已经发生过的派工次数更小，
 *    最坏是多试一轮，不会把上限抹掉。
 */
function attemptOf(ticket: Ticket, context: JudgeContext): number {
    const raw = context.attempt
    const counted = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 0
    return Math.max(1, counted, ticket.assignments.length)
}

/**
 * 判定一张工单。
 *
 * 顺序即优先级，前一条命中就不再往下看：**已经该人处理的，绝不再被看门狗碰**。
 */
export function judgeTicket(ticket: Ticket, context: JudgeContext): WatchVerdict {
    const options: WatchdogOptions = { ...DEFAULT_WATCHDOG_OPTIONS, ...context.options }
    const nowMs = Date.parse(context.now)
    if (!Number.isFinite(nowMs)) throw new Error(`judgeTicket: 非法时刻 ${context.now}`)

    const stage = ticketStage(ticket)
    if (stage.stage === 'ended') return { kind: 'ok', stage, waitingOn: 'nobody' }

    // ①②③ 人该动的三种态：投递失败待人修、有问题待答、ready 待验收。
    // blocked/failed 且没有更新的人消息时，`ticketStage` 也归到 person —— 同样不碰。
    if (stage.stage === 'person') {
        return { kind: 'ok', stage, waitingOn: 'person', since: personSince(ticket, stage.action) }
    }

    const assignment = latestAssignment(ticket)
    if (assignment === undefined) {
        // 工单建了但一个派工都没有：不是「跑得慢」，是派工没建出来。
        const ageMs = nowMs - Date.parse(ticket.createdAt)
        if (ageMs >= options.queueMs) {
            return handOver(ticket, undefined, attemptOf(ticket, context), 'queued', ageMs, options)
        }
        return { kind: 'ok', stage, waitingOn: 'worker', since: ticket.createdAt }
    }

    // ④ 派工已结束却没有新派工顶上：引擎动不了（`report` 会因 assignmentEnded 抛），只能报出来。
    if (assignment.state === 'ended') {
        const ageMs = nowMs - Date.parse(assignment.endedAt ?? assignment.createdAt)
        if (ageMs >= options.queueMs) {
            return { kind: 'stuck', ticketId: ticket.id, assignmentId: assignment.id, reason: 'idleEnded', since: assignment.endedAt }
        }
        return { kind: 'ok', stage, waitingOn: 'worker', since: assignment.endedAt }
    }

    // ⑤ 派工还在排队，或者 running 但没有 startedAt（= executor 没真正起来）。
    if (assignment.state === 'pending' || assignment.startedAt === undefined) {
        const ageMs = nowMs - Date.parse(assignment.createdAt)
        if (ageMs >= options.queueMs) {
            return handOver(ticket, assignment.id, attemptOf(ticket, context), 'queued', ageMs, options)
        }
        return { kind: 'ok', stage, waitingOn: 'worker', since: assignment.createdAt }
    }

    const attempt = attemptOf(ticket, context)

    // ⑥ 员工说在等，但没挂问题 ⇒ 人根本不知道要答什么，只能问它还等不等。
    if (assignment.report?.state === 'waiting') {
        const waitingMs = nowMs - Date.parse(assignment.report.at)
        if (waitingMs >= options.stuckMs) {
            return escalate(ticket, assignment.id, attempt, 'waiting', waitingMs, options)
        }
        if (cooled(context, options)) {
            return { kind: 'askStatus', ticketId: ticket.id, assignmentId: assignment.id, waitingMs }
        }
        return { kind: 'ok', stage, waitingOn: 'worker', since: assignment.report.at }
    }

    // ⑦ 在跑：距最近一次「有动静」多久（报告、投喂、回合结束都算动静）。
    const lastAt = latestOf([
        assignment.startedAt,
        assignment.report?.at,
        assignment.deliveredAt,
        assignment.idleAt,
    ])
    const silentMs = nowMs - Date.parse(lastAt ?? assignment.startedAt)
    if (silentMs >= options.stuckMs) {
        return escalate(ticket, assignment.id, attempt, 'silent', silentMs, options)
    }
    if (silentMs >= options.silentMs && cooled(context, options)) {
        return {
            kind: 'nudge',
            ticketId: ticket.id,
            assignmentId: assignment.id,
            silentMs,
            text: nudgeText({ title: ticket.title, silentMs }),
        }
    }
    return { kind: 'ok', stage, waitingOn: 'worker', since: lastAt }
}

/** 超时后走重试还是转人工：看尝试次数与保守档。 */
function escalate(
    ticket: Ticket,
    assignmentId: string,
    attempt: number,
    reason: WatchReason,
    ageMs: number,
    options: WatchdogOptions,
): WatchVerdict {
    if (options.autoRetry && attempt < options.maxAttempts) {
        return {
            kind: 'retry',
            ticketId: ticket.id,
            assignmentId,
            attempt,
            reason,
            summary: failureSummary({ reason, ageMs, attempt }),
        }
    }
    return handOver(ticket, assignmentId, attempt, reason, ageMs, options)
}

function handOver(
    ticket: Ticket,
    assignmentId: string | undefined,
    attempt: number,
    reason: WatchReason,
    ageMs: number,
    options: WatchdogOptions,
): WatchVerdict {
    return {
        kind: 'handOver',
        ticketId: ticket.id,
        ...(assignmentId === undefined ? {} : { assignmentId }),
        attempt,
        reason,
        summary: failureSummary({ reason, ageMs, attempt }),
        question: handOverQuestion({ reason, attempt, maxAttempts: options.maxAttempts }),
    }
}

/**
 * 冷却判定：从没催过 → 可以催。
 *
 * `lastActionAt` 解析不出来时按「没催过」处理（宁可多催一次，也不因为一条脏时间戳永久闭嘴）。
 */
function cooled(context: JudgeContext, options: WatchdogOptions): boolean {
    if (context.lastActionAt === undefined) return true
    const last = Date.parse(context.lastActionAt)
    if (!Number.isFinite(last)) return true
    return Date.parse(context.now) - last >= options.cooldownMs
}

/** 人的那一态从何时开始（面板排序 / 「等最久」提示用）。 */
function personSince(ticket: Ticket, action: 'delivery' | 'answer' | 'review' | 'blocked' | 'failed'): string | undefined {
    if (action === 'delivery') return ticket.delivery?.at
    // answer / review / blocked / failed 都由最近一份报告引起；attention 本身不带时间戳。
    return latestAssignment(ticket)?.report?.at
}

/** 取最晚的一个可解析时刻（缺省与坏值跳过）。 */
function latestOf(values: ReadonlyArray<string | undefined>): string | undefined {
    let best: string | undefined
    let bestMs = Number.NEGATIVE_INFINITY
    for (const value of values) {
        if (value === undefined) continue
        const ms = Date.parse(value)
        if (!Number.isFinite(ms) || ms <= bestMs) continue
        best = value
        bestMs = ms
    }
    return best
}
