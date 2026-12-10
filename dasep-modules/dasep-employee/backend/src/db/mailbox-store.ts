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
import { getDefaultLogger, type IAppDb } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.store')

interface RawMailboxRow {
    id: string
    mailbox: string
    sender: string
    kind: 'chat' | 'task' | 'notice'
    payload: string
    state: 'queued' | 'delivered'
    created_at: number
    delivered_at: number | null
    delivery_claimed_at: number | null
    delivery_attempts: number
    dead_letter: number
    dead_letter_at: number | null
    next_retry_at: number | null
}

const MAILBOX_SELECT = `SELECT id, mailbox, sender, kind, payload, state, created_at, delivered_at, delivery_claimed_at, delivery_attempts, dead_letter, dead_letter_at, next_retry_at FROM dasep_mailbox`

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
        deliveryClaimedAt: r.delivery_claimed_at,
        deliveryAttempts: r.delivery_attempts,
        deadLetter: r.dead_letter === 1,
        deadLetteredAt: r.dead_letter_at,
        nextRetryAt: r.next_retry_at,
    }
}

/** 死信 payload 里的 taskId（仅 kind='task' 有意义）；解析失败返回 undefined。 */
function deadLetterTaskId(payload: string): string | undefined {
    try {
        const obj = JSON.parse(payload) as { taskId?: unknown }
        return typeof obj.taskId === 'string' && obj.taskId.trim() !== '' ? obj.taskId : undefined
    } catch {
        return undefined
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
            // P2-2：死信（dead_letter=1）不计入 pending 上限，否则毒丸攒满 64 条后该邮箱再也进不了新消息。
            const pending = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_mailbox WHERE mailbox = ? AND state = ? AND dead_letter = 0', [mailbox, 'queued'])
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
                `${MAILBOX_SELECT} WHERE mailbox = ? AND state = 'queued' AND dead_letter = 0 AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY created_at`,
                [mailbox, Date.now()],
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

        async claimForDelivery(id: string): Promise<boolean> {
            // 原子占位：queued 且未被认领 → 标记 delivery_claimed_at（唯一赢家）；返回是否本次占位成功。
            // 并发第二人拿不到占位 → 不重复投喂。崩溃残留由 resetStaleClaims 回收。
            const rows = await db.query<{ id: string }>(
                "UPDATE dasep_mailbox SET delivery_claimed_at = strftime('%s','now')*1000 WHERE id = ? AND delivery_claimed_at IS NULL AND state = 'queued' RETURNING id",
                [id],
            )
            return rows.length > 0
        },

        async resetClaim(id: string): Promise<void> {
            // 投递失败：清空占位，消息留 queued 下轮重投（崩溃同理）。
            await db.exec("UPDATE dasep_mailbox SET delivery_claimed_at = NULL WHERE id = ? AND state = 'queued'", [id])
        },

        async resetStaleClaims(olderThanMs: number): Promise<void> {
            // 回收过期的「投递中」占位（崩溃残留）：超过阈值仍未投递的占位清空，使其重新可被认领。
            const threshold = Date.now() - olderThanMs
            await db.exec(
                "UPDATE dasep_mailbox SET delivery_claimed_at = NULL WHERE state = 'queued' AND delivery_claimed_at IS NOT NULL AND delivery_claimed_at < ?",
                [threshold],
            )
        },

        async touchClaim(id: string): Promise<void> {
            // T2 租约心跳：投喂进行中刷新占位时间。只刷新「仍处于投递中占位且未投递」的消息
            // （delivery_claimed_at IS NOT NULL AND state='queued'），已 delivered / 已回滚占位的
            // 消息不刷新 —— 避免复活已结束的投递。
            await db.exec(
                "UPDATE dasep_mailbox SET delivery_claimed_at = strftime('%s','now')*1000 WHERE id = ? AND state = 'queued' AND delivery_claimed_at IS NOT NULL",
                [id],
            )
        },

        async recordDeliveryFailure(id: string, cap: number, nextRetryDelayMs: number): Promise<boolean> {
            // P2-2：投递失败后累计一次重试；达到上限（cap）即置死信（dead_letter=1）并停止重投，返回是否转死信。
            // T3：未达上限时设置 next_retry_at = now + nextRetryDelayMs（指数退避由调用方按 attempts 计算），
            // 恢复循环据此跳过未到期消息；转死信时 next_retry_at 置 NULL（不再调度重投）。
            // WHERE state='queued' AND dead_letter=0：已转死信/已投递的消息不再累加；cap 在单次 UPDATE 内用旧值判定。
            //
            // cap 下限 1（2026-11-03）：设置页把「最大重试」填成 0 / 负数 / NaN 时，
            // `delivery_attempts + 1 >= cap` 恒真 → **第一次失败立刻进死信**，看起来像「重试机制坏了」。
            // 语义定为「至少允许一次投递尝试」，与 `listDeadLetters` 的 limit 兜底同款。
            const safeCap = Number.isFinite(cap) ? Math.max(1, Math.floor(cap)) : 1
            if (safeCap !== cap) {
                log().warn('邮箱重试上限非法，已按 1 兜底（否则首次失败即死信）', {
                    where: 'dasep-modules/dasep-employee/backend/src/db/mailbox-store.ts#recordDeliveryFailure',
                    id,
                    cap,
                    safeCap,
                })
            }
            const rows = await db.query<{ dead_letter: number }>(
                `UPDATE dasep_mailbox
                 SET delivery_attempts = delivery_attempts + 1,
                     dead_letter = CASE WHEN delivery_attempts + 1 >= ? THEN 1 ELSE dead_letter END,
                     dead_letter_at = CASE WHEN delivery_attempts + 1 >= ? THEN strftime('%s','now')*1000 ELSE dead_letter_at END,
                     next_retry_at = CASE WHEN delivery_attempts + 1 >= ? THEN NULL ELSE strftime('%s','now')*1000 + ? END
                 WHERE id = ? AND state = 'queued' AND dead_letter = 0
                 RETURNING dead_letter`,
                [safeCap, safeCap, safeCap, nextRetryDelayMs, id],
            )
            return rows.length > 0 && rows[0]!.dead_letter === 1
        },

        async listDeadLetters(filter) {
            const limit = filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit > 0
                ? Math.min(500, Math.floor(filter.limit))
                : 100
            const mailbox = typeof filter?.mailbox === 'string' && filter.mailbox.trim() !== '' ? filter.mailbox.trim() : null
            // dead_letter = 1 才算死信（2 = 已归档，不再出现在列表里）。
            const rows = mailbox === null
                ? await db.query<RawMailboxRow>(
                    `${MAILBOX_SELECT} WHERE dead_letter = 1 ORDER BY created_at DESC LIMIT ?`,
                    [limit],
                )
                : await db.query<RawMailboxRow>(
                    `${MAILBOX_SELECT} WHERE dead_letter = 1 AND mailbox = ? ORDER BY created_at DESC LIMIT ?`,
                    [mailbox, limit],
                )
            return rows.map(toMessage)
        },

        async getDeadLetter(id) {
            const rows = await db.query<RawMailboxRow>(
                `${MAILBOX_SELECT} WHERE id = ? AND dead_letter = 1`,
                [id],
            )
            return rows.length > 0 ? toMessage(rows[0]!) : undefined
        },

        async reviveDeadLetter(id) {
            // F2 重投：清死信 + 重试计数归零 + 清退避，回到「立即可投递」的普通 queued 消息。
            // 只对 dead_letter=1 生效（已归档的 2 / 已投递的不动），返回是否命中。
            const rows = await db.query<{ id: string }>(
                `UPDATE dasep_mailbox
                 SET dead_letter = 0, dead_letter_at = NULL, delivery_attempts = 0, next_retry_at = NULL
                 WHERE id = ? AND dead_letter = 1 AND state = 'queued'
                 RETURNING id`,
                [id],
            )
            return rows.length > 0
        },

        async purgeDeadLetters(filter) {
            const mailbox = typeof filter?.mailbox === 'string' && filter.mailbox.trim() !== '' ? filter.mailbox.trim() : null
            // F2 清理 = 归档（dead_letter 1 → 2），不物理删除：消息体留作取证，
            // 而所有 `dead_letter = 0` 与 `dead_letter = 1` 的查询都会自然跳过它。
            const sql = mailbox === null
                ? 'UPDATE dasep_mailbox SET dead_letter = 2 WHERE dead_letter = 1'
                : 'UPDATE dasep_mailbox SET dead_letter = 2 WHERE dead_letter = 1 AND mailbox = ?'
            await db.exec(sql, mailbox === null ? [] : [mailbox])
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 ? (after[0]!.n ?? 0) : 0
        },

        async deleteDeadLetter(id) {
            // 单条删除是真删（与「全部归档」不同）：只删死信行，正常队列/已投递消息一律不碰。
            await db.exec('DELETE FROM dasep_mailbox WHERE id = ? AND dead_letter = 1', [id])
            const after = await db.query<{ n: number }>('SELECT changes() AS n')
            return after.length > 0 ? (after[0]!.n ?? 0) > 0 : false
        },

        async deleteDeadLettersByTaskIds(taskIds) {
            if (taskIds.length === 0) return 0
            const wanted = new Set(taskIds)
            // 不设 limit：删任务时要把指向这些任务的死信清干净，避免留下永远重投不了的孤儿。
            const rows = await db.query<RawMailboxRow>(
                `${MAILBOX_SELECT} WHERE dead_letter = 1`,
                [],
            )
            let removed = 0
            for (const r of rows) {
                const taskId = deadLetterTaskId(r.payload)
                if (taskId === undefined || !wanted.has(taskId)) continue
                await db.exec('DELETE FROM dasep_mailbox WHERE id = ? AND dead_letter = 1', [r.id])
                removed += 1
            }
            return removed
        },

        async pendingAfterRestart(): Promise<MailboxMessage[]> {
            const rows = await db.query<RawMailboxRow>(
                // T3：跳过 next_retry_at 未到期消息（退避窗口内不空转烧重试额度；NULL = 立即可重投）。
                `${MAILBOX_SELECT} WHERE state = 'queued' AND dead_letter = 0 AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY created_at LIMIT 200`,
                [Date.now()],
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
                // P2-2：排除死信，与 enqueue 上限校验口径一致。
                'SELECT COUNT(*) AS n FROM dasep_mailbox WHERE mailbox = ? AND state = ? AND dead_letter = 0',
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
