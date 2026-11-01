/**
 * 工单订阅与回流的装配层（第 8 步）：把 `judgeFollow` 的判断套到 Engine 的六条入口上。
 *
 * ## 为什么要单独一层，而不是直接调 engine
 *
 * Engine 的这六个方法（`bindThread` / `followForContext` / `attach` / `markUnrelated` /
 * `threadClosed` / `unsubscribe`）都能被外部触发，但它们的**前置条件与副作用不对称**：
 *
 * | 入口 | 会抛错的场景 | 会改授权吗 | 会改派工吗 |
 * |---|---|---|---|
 * | `bindThread` | 工单不存在 / 已结束 | 不该（但 `save` 会整行写） | 否 |
 * | `followForContext` | 工单不存在 / 已结束 | 不该 | 否 |
 * | `attach` | 人叫停 / 授权失效 / 已交还 | 不该 | 会唤醒已结束工单 |
 * | `markUnrelated` | 源话题 / 自己 bind 的 / 未订阅 | 不该 | 否 |
 * | `threadClosed` | 不会抛 | 不该 | 可能收尾 |
 * | `unsubscribe` | 不会抛 | 不该 | 否 |
 *
 * 「不该」不是保证：每次 `repo.tickets.save(ticket)` 都是整行 UPSERT，
 * 一次手滑就能把 `mandate` 换掉，而且**没有任何调用方会报错**。
 * 所以这里在每次调用**前后**各取一次指纹，变了就立刻当作缺陷报出来，
 * 而不是等某张工单突然有了执行权才被发现。仓储层与 DB 触发器是另外两道（见 `ticket-sql-repo.ts`）。
 *
 * ## 为什么 `attach` 的成功里带 `downgraded`
 *
 * 「回流消息不得扩大工单原始自治权限」的正确实现不是拒绝消息 —— 拒绝会让
 * 「人在工单话题里补一句话」直接丢失。正确做法是**消息照进、权限不涨**：
 * 事件强度截到 Mandate 上限（`judgeFollow` 的 `strength` 结果），越权的那部分记进审计。
 *
 * ⚠️ 上游 `attach` 本来就不接受强度参数（强度只来自 accept 那一刻的 gate），
 * 所以这层截断在**当前实现下恒成立**。它的价值是显式化：一旦将来有人给 `attach`
 * 加上「按事件强度提权」，这里的 `downgraded` 审计会立刻显示出来。
 */

import {
    judgeFollow,
    mandateFingerprint,
    type FollowAction,
    type FollowRefusalCode,
} from './domain/ticket-subscription.ts'
import { reasonText, type Engine, type Policy, type ThreadRef, type Ticket, type Trigger } from './domain/ticket-core/index.ts'

/** 只用这六个入口：多了说明这一层在替别的层做决定。 */
export type SubscriptionEngine = Pick<
    Engine,
    'bindThread' | 'followForContext' | 'attach' | 'markUnrelated' | 'threadClosed' | 'unsubscribe'
>

/** 需要的仓储能力：读工单与事件。写一律走 Engine，不在这里碰库。 */
export interface SubscriptionReader {
    tickets: { get(ticketId: string): Ticket | undefined }
    triggers: { get(triggerId: string): Trigger | undefined }
}

export type SubscriptionFailureCode = FollowRefusalCode | 'triggerUnknown' | 'engineRefused' | 'mandateMutated'

export type SubscriptionResult<T = void> =
    | {
        readonly ok: true
        readonly value: T
        /** 事件强度被截到 Mandate 上限（只出现在 `attach`）。 */
        readonly downgraded?: { readonly requested: string; readonly effective: string }
    }
    | { readonly ok: false; readonly code: SubscriptionFailureCode; readonly message: string }

export interface TicketSubscriptions {
    /** 让工单跟随一个话题；`own` = 这个话题是这个工单开的（比如它自己提的 PR）。 */
    bind(ticketId: string, thread: ThreadRef, own: boolean): SubscriptionResult<Ticket>
    /** 工单执行者发现某话题相关，只读跟随（不把它的话当自己的活）。 */
    followForContext(ticketId: string, thread: ThreadRef): SubscriptionResult<boolean>
    /** 把一条已存在的事件直接投给工单（绕过 Eval 的那条路）。 */
    attach(ticketId: string, triggerId: string, note?: string): SubscriptionResult<Ticket>
    /** 执行者判断某话题与本工单无关，退订它（收缩动作，不需要授权校验）。 */
    unrelated(ticketId: string, threadKey: string, reason: string): SubscriptionResult<void>
    /** 话题关闭（合并/关闭），据此让跟随它的工单收尾。话题级动作，不需要工单。 */
    close(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): SubscriptionResult<void>
    /** 退订一个话题（所有人），直到新的 Decision 再订阅。 */
    unsubscribe(threadKey: string): SubscriptionResult<boolean>
}

export interface TicketSubscriptionOptions {
    readonly engine: SubscriptionEngine
    readonly repo: SubscriptionReader
    /**
     * 当前策略快照。
     *
     * 是**函数**不是值：Policy 由异步事实装配、按配置变化重建
     * （见 `ticket-policy-facts.ts`）。传值会把「启动那一刻的策略」冻进来，
     * 表现是改了设置之后 `revalidate` 仍按老名单放行。
     */
    readonly policy: () => Policy
    readonly log?: (event: string, fields: Record<string, unknown>) => void
}

export function createTicketSubscriptions(options: TicketSubscriptionOptions): TicketSubscriptions {
    const { engine, repo } = options
    const log = options.log ?? (() => {})

    /**
     * 判定 → 执行 → 复核。
     *
     * 复核只在**执行成功时**做：失败的调用可能已被 `atomic` 回滚，此时读回指纹与 `before` 相同，没有信息量。
     */
    function guard<T>(ticketId: string, action: FollowAction, run: (ticket: Ticket | undefined) => T): SubscriptionResult<T> {
        const ticket = ticketId === '' ? undefined : repo.tickets.get(ticketId)
        const verdict = judgeFollow({ action, ticket, revalidate: (mandate) => options.policy().revalidate(mandate) })
        if (!verdict.allowed) {
            log('回流动作被拒', {
                where: 'dasep-employee/ticket-subscriptions#guard',
                fields: { ticketId, action: action.kind, code: verdict.code, reason: reasonText(verdict.reason) },
            })
            return { ok: false, code: verdict.code, message: reasonText(verdict.reason) }
        }
        const before = ticket === undefined ? undefined : mandateFingerprint(ticket.mandate)
        let value: T
        try {
            value = run(ticket)
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            log('回流动作被引擎拒绝', {
                where: 'dasep-employee/ticket-subscriptions#guard',
                fields: { ticketId, action: action.kind, error: message },
            })
            return { ok: false, code: 'engineRefused', message }
        }
        if (ticketId !== '' && before !== undefined) {
            const after = repo.tickets.get(ticketId)
            if (after !== undefined && mandateFingerprint(after.mandate) !== before) {
                // 不是「用户输入有误」，是代码缺陷：断言 ① 被打破了。
                log('严重：回流动作改写了工单授权（Mandate 必须不可变）', {
                    where: 'dasep-employee/ticket-subscriptions#guard',
                    level: 'error',
                    fields: { ticketId, action: action.kind, before, after: mandateFingerprint(after.mandate) },
                })
                return { ok: false, code: 'mandateMutated', message: '回流动作改写了工单授权，已拒绝（换授权必须重新接单）' }
            }
        }
        if (verdict.downgraded !== undefined) {
            log('回流事件强度超过工单授权，已截断（消息照进、权限不涨）', {
                where: 'dasep-employee/ticket-subscriptions#guard',
                fields: { ticketId, action: action.kind, ...verdict.downgraded },
            })
            return { ok: true, value, downgraded: verdict.downgraded }
        }
        return { ok: true, value }
    }

    return {
        bind(ticketId, thread, own) {
            return guard(ticketId, { kind: 'bind', own }, () => engine.bindThread(ticketId, thread, own))
        },
        followForContext(ticketId, thread) {
            return guard(ticketId, { kind: 'context' }, () => engine.followForContext(ticketId, thread))
        },
        attach(ticketId, triggerId, note) {
            const trigger = repo.triggers.get(triggerId)
            // 事件不在库里 = 调用方顺序错了（先投递后入库）。与「引擎拒绝」分开报：运维处置不同。
            if (trigger === undefined) {
                return { ok: false, code: 'triggerUnknown', message: `事件 ${triggerId} 尚未入库，不能投递` }
            }
            return guard(ticketId, { kind: 'attach', trigger }, () => engine.attach(ticketId, triggerId, note))
        },
        unrelated(ticketId, threadKey, reason) {
            const result = guard(ticketId, { kind: 'unbind' }, () => engine.markUnrelated(ticketId, threadKey, reason))
            return result.ok ? { ok: true, value: undefined } : result
        },
        close(thread, outcome, at) {
            const result = guard('', { kind: 'close', outcome, at }, () => engine.threadClosed(thread, outcome, at))
            return result.ok ? { ok: true, value: undefined } : result
        },
        unsubscribe(threadKey) {
            const result = guard('', { kind: 'unbind' }, () => engine.unsubscribe(threadKey))
            return result.ok ? { ok: true, value: result.value } : result
        },
    }
}
