/**
 * 持久 mailbox DAO（S11）—— dasep_mailbox 表读写。
 *
 * 语义（照 agent-team 0.1.7「持久 mailbox」自建）：
 *   - enqueue：校验（收/发非空、kind 枚举、payload JSON 可解析、字节≤65536、pending≤64）→
 *     事务落盘 queued → 返回（不丢：返回前已持久）；
 *   - markDelivered：queued → delivered（幂等：已 delivered 返回 false，调用方不再投 = 不重）；
 *   - pendingAfterRestart：queued 全量（崩溃恢复候选；delivered 自然排除）。
 *
 * 限制照抄：maxPendingMessagesPerMember=64、maxMessageBytes=65536。
 * 消息 id：mailbox-<uuid>（与 DSH session-<uuid> 同风格，路径安全）。
 */
import { randomUUID } from 'node:crypto'
import { MAILBOX_MAX_PENDING, validateEnqueue, normalizeMailboxKind, countPending } from '../domain/index.ts'
import { type MailboxMessage, type MailboxEnqueueInput } from '../domain/index.ts'
import { type IAppDb } from '@dasep-ai/common'

interface RawMailboxRow {
    id: string
    mailbox: string
    sender: string
    kind: 'chat' | 'task' | 'notice'
    payload: string
    state: 'queued' | 'delivered'
    created_at: number
    delivered_at: number | null
}

const MAILBOX_SELECT = `SELECT id, mailbox, sender, kind, payload, state, created_at, delivered_at FROM dasep_mailbox`

function toMessage(r: RawMailboxRow): MailboxMessage {
    return {
        id: r.id,
        mailbox: r.mailbox,
        sender: r.sender,
        kind: r.kind,
        payload: r.payload,
        state: r.state,
        createdAt: r.created_at,
        deliveredAt: r.delivered_at,
    }
}

/** mailbox 收件方/发件方 UUID 校验（外键全经 UUID 关联；收件方允许 team:<uuid> 团队 mailbox 预留）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 创建 mailbox DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createMailboxStore(db: IAppDb): import('../domain/index.ts').IMailboxStore {
    return {
        async enqueue(input: MailboxEnqueueInput): Promise<MailboxMessage> {
            const err = validateEnqueue(input)
            if (err !== null) throw new Error(`[dasep-storage] ${err}`)
            const mailbox = input.mailbox.trim()
            const sender = input.sender.trim()
            // 外键 UUID：sender 必须员工 UUID；mailbox 必须 UUID 或 team:<uuid>。
            const mailboxId = mailbox.startsWith('team:') ? mailbox.slice(5) : mailbox
            if (!UUID_RE.test(sender)) throw new Error(`[dasep-storage] mailbox sender 必须为员工 UUID: ${sender}`)
            if (!UUID_RE.test(mailboxId)) throw new Error(`[dasep-storage] mailbox 收件方必须为员工/团队 UUID: ${mailbox}`)
            const pending = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_mailbox WHERE mailbox = ? AND state = ?', [mailbox, 'queued'])
            if (pending.length > 0 && pending[0]!.n >= MAILBOX_MAX_PENDING) {
                throw new Error(`[dasep-storage] 收件方 ${mailbox} 待投递消息已达上限 ${MAILBOX_MAX_PENDING} 条`)
            }
            const id = `mailbox-${randomUUID()}`
            const kind = normalizeMailboxKind(input.kind)
            await db.exec(
                'INSERT INTO dasep_mailbox (id, mailbox, sender, kind, payload, state) VALUES (?, ?, ?, ?, ?, ?)',
                [id, mailbox, sender, kind, input.payload, 'queued'],
            )
            const rows = await db.query<RawMailboxRow>(`${MAILBOX_SELECT} WHERE id = ?`, [id])
            const msg = rows[0]
            if (msg === undefined) throw new Error(`[dasep-storage] mailbox 入队后读取失败: ${id}`)
            return toMessage(msg)
        },

        async listPending(mailbox: string): Promise<MailboxMessage[]> {
            const rows = await db.query<RawMailboxRow>(
                `${MAILBOX_SELECT} WHERE mailbox = ? AND state = 'queued' ORDER BY created_at`,
                [mailbox],
            )
            return rows.map(toMessage)
        },

        async markDelivered(id: string): Promise<boolean> {
            // 幂等：只有 queued 才翻转（返回 true = 本次投递）；已 delivered 不重复投递（返回 false）。
            const updated = await db.query<{ id: string }>(
                "UPDATE dasep_mailbox SET state = 'delivered', delivered_at = strftime('%s','now')*1000 WHERE id = ? AND state = 'queued' RETURNING id",
                [id],
            )
            return updated.length > 0
        },

        async pendingAfterRestart(): Promise<MailboxMessage[]> {
            const rows = await db.query<RawMailboxRow>(
                `${MAILBOX_SELECT} WHERE state = 'queued' ORDER BY created_at`,
            )
            return rows.map(toMessage)
        },

        async listByMailbox(mailbox: string, limit = 100): Promise<MailboxMessage[]> {
            const rows = await db.query<RawMailboxRow>(
                `${MAILBOX_SELECT} WHERE mailbox = ? ORDER BY created_at DESC LIMIT ?`,
                [mailbox, limit],
            )
            return rows.map(toMessage)
        },

        async countPending(mailbox: string): Promise<number> {
            const rows = await db.query<{ n: number }>(
                'SELECT COUNT(*) AS n FROM dasep_mailbox WHERE mailbox = ? AND state = ?',
                [mailbox, 'queued'],
            )
            return rows.length > 0 ? (rows[0]!.n ?? 0) : 0
        },
    }
}

/** 便捷：给定消息列表计算某收件方 pending 数（纯函数封装；DAO 查询版见 countPending）。 */
export function pendingCountOf(messages: readonly MailboxMessage[], mailbox: string): number {
    return countPending(messages, mailbox)
}
