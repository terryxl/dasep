/**
 * 工单问询的装配层（第 6 步）——`TicketAskPort` 的实现：**问出去、答回来**。
 *
 * ## 一次问询的完整生命周期
 *
 * ```
 * ask(request)                           ← 第 5 步的 Assessor 在 decide(ignore, askedHuman) 之后调
 *   ① supersedeOpen(threadKey)           同一话题旧的待答问询作废（否则同一件事会被问三天）
 *   ② insert(pending)                   ★ 同步落库：进程崩在这里，记录还在，人还能从面板答
 *   ③ 异步 deliver（多路尝试）            群聊消息 / IM 回发；全失败 → note，仍 pending
 *   ④ markDelivered(messageId)          回填消息 id（回执/撤销用）
 *
 * answer(askId, raw)                     ← 人在群里回复 / 面板点选 / RPC
 *   ① 状态校验（过期、已答、被取代）        已答 = 幂等返回，不报错
 *   ② parseAnswer(raw)                  序号 / 姓名 / 跳过 / 说明
 *   ③ markAnswered（CAS）                只有 open 能改成 answered，两人同时答只有一条生效
 *   ④ buildAnswerTrigger → engine.receive → evaluateDue
 *      · skip 不造 Trigger（造了会在 explicit 分支上反过来建单，见 domain/ticket-ask.ts）
 *      · receive 返回 filtered / 抛错 → revertAnswered（人以为处理了、实际没派，比报错更糟）
 * ```
 *
 * ## 为什么不复用 `approvalService`（方案文档原写的落点）
 *
 * `approval` 是**工具调用授权**：`ApprovalAskView` 按 `toolName` + `callId` 锚定会话里的
 * ToolCard，前端弹条只有「允许 / 禁止」两个语义，且作用域是「本回合同格」。
 * 工单问询既没有工具调用，也不是二元许可（可能是「派给谁」三选一，也可能是「要不要做」）。
 * 硬塞进去的结果是：弹条无法锚定、按钮语义错、并且把「工具授权」这条安全通道的语义污染掉。
 * 所以**另立一张表 + 自己的 RPC**，两者各走各的通道。
 *
 * ## 为什么也不直接用 `dasep_im_outbox`
 *
 * 那张表的 CHECK 约束是 `channel IN ('wechat','qq')` + `chat_type IN ('dm','group')`，
 * 语义是「回发到 IM 外部」的一次性文本。问询需要状态机（待答/已答/过期/被取代）、
 * 候选列表、答复回灌 —— 塞不进去。IM 回发只是**投递器之一**（`createImAskDeliverer`）。
 */

import { randomUUID } from 'node:crypto'
import { isoTime } from './domain/ticket-core/index.ts'
import type { EngineForSources, ReceiveResult, Trigger } from './domain/ticket-core/index.ts'
import {
    ASK_MAX_PER_THREAD,
    ASK_TTL_MS,
    answerRejection,
    buildAnswerTrigger,
    buildAskContent,
    parseAnswer,
    type AskCandidateView,
    type AskRecord,
    type AskAnswer,
} from './domain/ticket-ask.ts'
import type { ITicketAskStore } from './db/ticket-ask-store.ts'
import type { TicketAskPort, TicketAskRequest } from './ticket-assessor-ports.ts'

/**
 * 问询消息的系统发件人（群聊里显示为「待确认」）。
 *
 * 为什么用 `user:0000…`：`dasep_chat_message.sender_kind` 只有 `employee|human`
 * 两种（CHECK 约束改不了老库），而系统占位不能借某个真人的身份。这个 uuid 全零是
 * 「本机系统」的固定占位，前端 `isMine` 比对 senderId 所以不会显示成「我」。
 */
export const ASK_SENDER_ID = 'user:00000000-0000-0000-0000-000000000000'
export const ASK_SENDER_NAME = '待确认'

/** 投递上下文（渲染好的正文 + 解析回的载荷，投递器不必自己再拼）。 */
export interface AskDeliverContext {
    ask: AskRecord
    content: string
}

/**
 * 一路投递器。
 *
 * 返回 `undefined` = 这一路没有合适的投递目标（交给下一个）；抛错 = 这一路失败（记下来，试下一个）。
 * 两者都区别于「成功但没有消息 id」—— 成功必须给 id，否则回执无从对应。
 */
export interface AskDeliverer {
    readonly name: string
    deliver(context: AskDeliverContext): Promise<string | undefined>
}

/** 答复结果（RPC 直接回这个结构：人点了按钮要立刻知道成不成）。 */
export interface TicketAnswerResult {
    ok: boolean
    /** 幂等重复（同一条问询第二次答复）—— 当成功处理，前端不该报错。 */
    duplicate?: boolean
    /** skip 的答复：人不让做，没有产生新事件。 */
    skipped?: boolean
    /** 2026-12-01：这是「交付材料补问」的答复，只记录信息，不进工单引擎。 */
    docConfirm?: boolean
    reason?: 'notFound' | 'answered' | 'expired' | 'superseded' | 'unparsed' | 'raceLost' | 'engineRejected' | 'engineFailed'
    message?: string
    ask?: AskRecord
    answer?: AskAnswer
    triggerId?: string
    /** `receive` 的返回值（stored 之外的值说明事件没进队列）。 */
    received?: ReceiveResult
}

export interface TicketAskAssembly {
    store: ITicketAskStore
    /**
     * 答复回灌。`receive` 按 trigger.id 幂等（`ask-answer:<askId>`），所以重复答复不会派两次工。
     *
     * 需要 `evaluateDue`：不立刻评估的话，答复要等下一个 60s tick 才生效 —— 人点了按钮
     * 却半天没反应，只会再点一次。
     */
    engine: Pick<EngineForSources, 'receive'> & { evaluateDue(): void }
    /** 投递器（按序尝试）。缺省 = 只落库，人从待确认面板处理。 */
    deliverers?: readonly AskDeliverer[]
    /**
     * 交付材料补问的答复钩子（2026-12-01）。这类问询的 triggerId 以 `doc-confirm:` 开头，
     * 答复只是「补信息」，**不能**喂进工单引擎再派一次活。
     */
    onDocAnswer?: (input: { ask: AskRecord; answer: AskAnswer; by: string; at: string }) => void | Promise<void>
    now?: () => string
    ttlMs?: number
    maxPerThread?: number
    log?: (event: string, fields: Record<string, unknown>) => void
}

/** 装配结果：`port` 交给 Assessor；其余是给人（RPC / 看门狗）的入口。 */
export interface TicketAskService {
    port: TicketAskPort
    /** 答复（幂等）。 */
    answer(input: { askId: string; raw: string; by?: string; via?: string }): Promise<TicketAnswerResult>
    /** 待答列表（RPC 面板用；`threadKey` 缺省 = 全部）。 */
    pending(threadKey?: string): AskRecord[]
    /**
     * 2026-12-01：把交付小结里的【待确认】落成一条结构化问询（幂等：同一任务已有 open 就不再问）。
     * 答复只补信息，不建工单、不重新派活。
     */
    askDocConfirm(input: { taskId: string; teamId: string; question: string }): void
    /** 惰性过期收尸（挂 supervisor tick，第 9 步）。返回过期条数。 */
    sweep(): number
    /** 等当前在途投递结束（测试与优雅退出用；生产别 await）。 */
    settle(): Promise<void>
}

/**
 * 组装问询服务。
 *
 * 唯一的可变状态是「在途投递集合」——判定与渲染全在纯函数里，所以「为什么这条问询长这样」
 * 永远可以离线复现。
 */
export function createTicketAskService(assembly: TicketAskAssembly): TicketAskService {
    const { store } = assembly
    const now = assembly.now ?? (() => new Date().toISOString())
    const ttlMs = assembly.ttlMs ?? ASK_TTL_MS
    const maxPerThread = assembly.maxPerThread ?? ASK_MAX_PER_THREAD
    const deliverers = assembly.deliverers ?? []
    const log = assembly.log ?? (() => {})
    const inFlight = new Set<Promise<void>>()

    /** 渲染一次问询的正文（`expiresAt` 与记录里的一致，避免正文和库两个有效期）。 */
    const render = (ask: AskRecord): string => {
        const minutes = Math.round((Date.parse(ask.expiresAt) - Date.parse(ask.createdAt)) / 60000)
        return buildAskContent({
            askId: ask.id,
            threadKey: ask.threadKey,
            question: ask.question,
            candidates: ask.candidates,
            expiresAt: ask.expiresAt,
            ttlMinutes: Number.isFinite(minutes) && minutes > 0 ? minutes : undefined,
            emptyHint: ask.triggerId.startsWith('doc-confirm:')
                ? '直接回复补充结果或「跳过」；答复只记录信息，不会重新派活。'
                : undefined,
        })
    }

    /** 异步投递：多路依次尝试，全失败也留在 pending（人能答，只是没看到推送）。 */
    const deliver = async (ask: AskRecord): Promise<void> => {
        if (deliverers.length === 0) {
            store.markUndelivered(ask.id, 'noChannel')
            log('问询没有投递通道（只落库，待人从面板处理）', { askId: ask.id, threadKey: ask.threadKey })
            return
        }
        const content = render(ask)
        const failures: string[] = []
        for (const deliverer of deliverers) {
            try {
                const messageId = await deliverer.deliver({ ask, content })
                if (messageId !== undefined) {
                    store.markDelivered(ask.id, messageId)
                    log('问询已投递', { askId: ask.id, via: deliverer.name, messageId, threadKey: ask.threadKey })
                    return
                }
                failures.push(`${deliverer.name}:noTarget`)
            } catch (error) {
                failures.push(`${deliverer.name}:${messageOf(error)}`)
            }
        }
        store.markUndelivered(ask.id, `deliverFailed:${failures.join('|')}`)
        log('问询投递全部失败（记录保留，人仍可从面板答复）', { askId: ask.id, threadKey: ask.threadKey, failures })
    }

    const track = (task: Promise<void>): void => {
        const guarded = task
            .catch((error: unknown) => {
                log('问询投递异常（已吞，不影响判定）', { error: messageOf(error) })
            })
            .finally(() => {
                inFlight.delete(guarded)
            })
        inFlight.add(guarded)
    }

    const port: TicketAskPort = {
        /**
         * 同步入口（引擎在 `atomic` 里间接调它，await 会拉长事务）。
         *
         * 落库同步、投递异步：这是「进程崩在中间也不丢」的唯一顺序。反过来的话，
         * 人看到了问题、库里却没有记录，之后谁也答不了 —— 事件还挂在队列里等着被重复问。
         */
        ask(request: TicketAskRequest) {
            const at = isoTime(now())
            const id = randomUUID()
            const expiresAt = new Date(Date.parse(at) + ttlMs).toISOString()

            // ① 防骚扰计数必须在 supersede **之前**读。
            //    supersede 会把上一条待答问询置成 superseded，而计数不数 superseded ——
            //    顺序反过来的话历史恒为 0（只有当前这条），预算永远用不完，同一件事每来一条
            //    消息就问人一次。
            const history = store.countByThread(request.threadKey)

            // ② 旧问询作废：同一话题只留一条待答。
            const superseded = store.supersedeOpen(request.threadKey, at)
            if (superseded > 0) {
                log('同话题的旧问询已作废', { threadKey: request.threadKey, count: superseded })
            }

            // ③ 超预算不再打扰（记录仍留，标 expired + budgetExhausted）。
            const overBudget = history >= maxPerThread
            const record: AskRecord = {
                id,
                threadKey: request.threadKey,
                triggerId: request.triggerId,
                source: request.source,
                question: request.question,
                candidates: normalizeCandidates(request.candidates),
                status: overBudget ? 'expired' : 'pending',
                ...(overBudget ? { note: 'budgetExhausted' } : {}),
                createdAt: at,
                expiresAt,
            }
            try {
                store.insert(record)
            } catch (error) {
                // 唯一索引撞车 = 并发两条同时进队。落库失败就只记日志（判定本身已落 Decision，不丢事件）。
                log('问询落库失败（判定已落库，本条不再投递）', {
                    threadKey: request.threadKey, error: messageOf(error),
                })
                return
            }
            if (overBudget) {
                log('问询已达该话题上限，不再打扰（记录留档）', {
                    threadKey: request.threadKey, count: history, max: maxPerThread, question: request.question,
                })
                return
            }

            // ④ 投递（异步）。
            track(deliver(record))
        },
    }

    return {
        port,

        async answer(input) {
            const ask = store.get(input.askId)
            if (ask === undefined) {
                return { ok: false, reason: 'notFound', message: '没有这条问询' }
            }
            const stale = answerRejection(ask, isoTime(now()))
            if (stale !== undefined) {
                // 已答 = 幂等成功（人重复点击不该看成失败）。
                if (stale.reason === 'answered') return { ok: true, duplicate: true, ask }
                return { ok: false, reason: stale.reason, message: stale.message, ask }
            }

            const parsed = parseAnswer(input.raw, ask.candidates)
            if (parsed === undefined) {
                return { ok: false, reason: 'unparsed', message: '没识别出这条答复，请回复序号、姓名或「跳过」', ask }
            }

            const at = isoTime(now())
            const by = input.by ?? 'user:local'
            const won = store.markAnswered(ask.id, { ...parsed, by, at })
            if (!won) {
                // CAS 失败：并发答复或刚好过期。重新读一次再说结论。
                const again = store.get(ask.id)
                if (again?.status === 'answered') return { ok: true, duplicate: true, ask: again }
                return {
                    ok: false, reason: 'raceLost', message: '这条问询状态已变化，请刷新后再试', ask: again ?? ask,
                }
            }
            log('工单问询已答复', {
                askId: ask.id, threadKey: ask.threadKey, kind: parsed.kind,
                employeeId: parsed.employeeId ?? null, by,
            })

            // 2026-12-01：交付材料的【待确认】只是补信息，绝不能喂回引擎（否则会被判成
            // 一次新的 explicit 派活，凭空建单）。只记结构化答复 + 可选群回执。
            if (ask.triggerId.startsWith('doc-confirm:')) {
                try {
                    await assembly.onDocAnswer?.({ ask, answer: parsed, by, at })
                } catch (error) {
                    log('交付材料补问回执失败（答复已落库，不影响闭环）', { askId: ask.id, error: messageOf(error) })
                }
                return {
                    ok: true, docConfirm: true, answer: parsed,
                    ask: { ...ask, status: 'answered', answer: { ...parsed, by, at }, answeredAt: at },
                }
            }

            const trigger = buildAnswerTrigger({
                ask, answer: parsed, by, at,
                ...(input.via === undefined ? {} : { source: input.via }),
            })
            if (trigger === undefined) {
                // skip：人来收尾，不产生事件（造了会在 explicit 分支上反过来建单）。
                return { ok: true, skipped: true, answer: parsed, ask: { ...ask, status: 'answered' } }
            }

            let received: ReceiveResult
            try {
                received = assembly.engine.receive(trigger)
                if (received !== 'filtered') assembly.engine.evaluateDue()
            } catch (error) {
                store.revertAnswered(ask.id)
                log('答复事件进引擎失败（已回滚问询状态，可重新答复）', {
                    askId: ask.id, triggerId: trigger.id, error: messageOf(error),
                })
                return { ok: false, reason: 'engineFailed', message: `答复没能进入调度：${messageOf(error)}`, ask }
            }
            if (received === 'filtered') {
                // 被来源闸门拦掉：事件没进队列，人却以为处理完了。回滚并说清楚。
                store.revertAnswered(ask.id)
                log('答复事件被来源闸门过滤（已回滚问询状态）', { askId: ask.id, triggerId: trigger.id })
                return {
                    ok: false, reason: 'engineRejected',
                    message: '答复事件被来源策略拦下了（该来源未开启接收），请改用其它方式指派', ask, received,
                }
            }
            return { ok: true, answer: parsed, ask: { ...ask, status: 'answered' }, triggerId: trigger.id, received }
        },

        pending(threadKey) {
            return store.listOpen(threadKey)
        },

        askDocConfirm(input) {
            const threadKey = `chat:${input.teamId}#doc:${input.taskId}`
            // 同一任务的补问只保留一条待答；人答完再交付新材料会有新 taskId / 新问询。
            if (store.listOpen(threadKey).length > 0) {
                log('交付材料补问已存在（跳过重复入队）', { taskId: input.taskId, threadKey })
                return
            }
            const at = isoTime(now())
            port.ask({
                threadKey,
                triggerId: `doc-confirm:${input.taskId}`,
                source: 'dasep',
                question: input.question,
                candidates: [],
                at,
                audit: { kind: 'doc-confirm', taskId: input.taskId, teamId: input.teamId },
            })
            log('交付材料【待确认】已落成结构化问询', { taskId: input.taskId, teamId: input.teamId, threadKey })
        },

        sweep() {
            const expired = store.markExpired(isoTime(now()))
            if (expired > 0) log('过期问询已收尸', { count: expired })
            return expired
        },

        async settle() {
            while (inFlight.size > 0) await Promise.all([...inFlight])
        },
    }
}

/**
 * 群聊投递器：把问询写进团队聊天室（人在 DASEP 里最可能看到的地方）。
 *
 * `teamIdOf` 是注入的业务解析（threadKey → teamId）。解析不出团队 → 返回 undefined 交给下一个
 * 投递器 —— **不在投递器里猜团队**：投错群比不投更糟（人看到不相干的问题）。
 */
export function createChatAskDeliverer(input: {
    send: (message: { teamId: string; senderKind: 'employee' | 'human'; senderId: string; senderName: string; content: string }) => Promise<{ id: string }>
    teamIdOf: (threadKey: string) => Promise<string | undefined> | string | undefined
}): AskDeliverer {
    return {
        name: 'team-chat',
        async deliver({ ask, content }) {
            let teamId: string | undefined
            try {
                teamId = await input.teamIdOf(ask.threadKey)
            } catch {
                return undefined
            }
            if (teamId === undefined || teamId === '') return undefined
            const message = await input.send({
                teamId,
                senderKind: 'human',
                senderId: ASK_SENDER_ID,
                senderName: ASK_SENDER_NAME,
                content,
            })
            return message.id
        },
    }
}

/**
 * IM 投递器：来源是 IM 时把问询回发到原会话。
 *
 * `enqueue` 直接对 `IImBridgeStore.enqueueOutbox`（表 `dasep_im_outbox` 的 CHECK 只允许
 * wechat/qq + dm/group，所以这里只做「转发」，状态机仍在 `dasep_ticket_ask`）。
 */
export function createImAskDeliverer(input: {
    enqueue: (message: { channel: 'wechat' | 'qq'; chatType: 'dm' | 'group'; externalKey: string; text: string }) => Promise<void>
    /** 来源 → 回发目标（读 `dasep_im_binding`）；解析不出 → undefined 交给下一个投递器。 */
    routeOf: (ask: AskRecord) => Promise<{ channel: 'wechat' | 'qq'; chatType: 'dm' | 'group'; externalKey: string } | undefined> | { channel: 'wechat' | 'qq'; chatType: 'dm' | 'group'; externalKey: string } | undefined
    /** 投递成功但 outbox 不回 id：用固定前缀 + askId 当回执键。 */
    idPrefix?: string
}): AskDeliverer {
    const prefix = input.idPrefix ?? 'im-outbox'
    return {
        name: 'im-outbox',
        async deliver({ ask, content }) {
            let route: { channel: 'wechat' | 'qq'; chatType: 'dm' | 'group'; externalKey: string } | undefined
            try {
                route = await input.routeOf(ask)
            } catch {
                return undefined
            }
            if (route === undefined) return undefined
            await input.enqueue({ ...route, text: content })
            return `${prefix}:${ask.id}`
        },
    }
}

/** 判定层给的候选 → 展示用候选（去掉多余字段，分数保留两位）。 */
function normalizeCandidates(candidates: readonly { id: string; name: string; score?: number }[]): AskCandidateView[] {
    return candidates
        .filter((item) => typeof item.id === 'string' && item.id !== '')
        .slice(0, 5)
        .map((item) => ({
            id: item.id,
            name: item.name,
            ...(typeof item.score === 'number' && Number.isFinite(item.score) ? { score: item.score } : {}),
        }))
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
