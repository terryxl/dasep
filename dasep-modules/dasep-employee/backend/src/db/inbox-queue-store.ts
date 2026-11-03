/**
 * 群聊 FIFO 待办队列 DAO（2026-11-03 群聊 Router）—— `dasep_employee_inbox_queue`。
 *
 * ## 为什么需要这张表
 *
 * 员工正在执行任务时，群里 @ 它的**新需求**有两种做法：
 *   ① 直接建任务 + 派发 —— 会新开一条任务会话并 steer，等于让同一个人并行干两件事，
 *      当前这轮还在写文件，两边抢同一个工作目录（「禁抢占红线」）；
 *   ② 排队 —— 消息先记下来，追加进它**正在跑的会话**（`session/prompt mode:'queue'`），
 *      DSH 自身 FIFO 保证当前轮结束后按序接续。
 *
 * 本表是 ② 的**可见性层**：真人能看到「X 名下排了几条、都是什么」。真正执行顺序由
 * DSH inbox 保证，不靠这张表（表里没有调度器，也就没有「表与 inbox 不一致」的第二真源）。
 *
 * 状态：
 *   pending   = 已入队、尚未投喂成功（投喂失败会留在 pending，由下一次机会式排空重试）
 *   delivered = 已投进员工会话（DSH 排队接续中/已处理）
 *
 * 读路径全部按 (team_id, employee_id) 命中索引；写路径单条 INSERT / UPDATE，幂等。
 */
import type { IAppDb } from '@dasep-ai/common'
import { randomUUID } from 'node:crypto'
import type { InboxQueueEnqueueInput, InboxQueueItem, InboxQueueState, IInboxQueueStore } from '../domain/index.ts'

interface RawInboxQueueRow {
    id: string
    team_id: string
    employee_id: string
    content: string
    sender_name: string | null
    state: string
    created_at: number
    delivered_at: number | null
}

/** 正文上限：与群聊消息同口径（chat-store 默认 2000，配置可调；这里只做防护上限）。 */
const CONTENT_MAX = 2000

/** 脏值归一：状态字面量非法 → pending（读路径不因脏数据整体失败）。 */
function normalizeState(v: string): InboxQueueState {
    return v === 'delivered' ? 'delivered' : 'pending'
}

function toItem(r: RawInboxQueueRow): InboxQueueItem {
    return {
        id: r.id,
        teamId: r.team_id,
        employeeId: r.employee_id,
        content: r.content,
        senderName: r.sender_name ?? '',
        state: normalizeState(r.state),
        createdAt: Number(r.created_at),
        deliveredAt: r.delivered_at === null || r.delivered_at === undefined ? null : Number(r.delivered_at),
    }
}

/**
 * 创建 FIFO 待办队列 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。
 * 表由 `ensureDigitalEmployeeSchema` 建（见 INBOX_QUEUE_SCHEMA_SQL）。
 */
export function createInboxQueueStore(db: IAppDb): IInboxQueueStore {
    return {
        async enqueue(input: InboxQueueEnqueueInput): Promise<InboxQueueItem> {
            const content = typeof input.content === 'string' ? input.content.trim() : ''
            if (content === '') throw new Error('[dasep-storage] 待办队列 content 不能为空')
            if (content.length > CONTENT_MAX) {
                throw new Error(`[dasep-storage] 待办队列 content 超长（>${CONTENT_MAX} 字）`)
            }
            const id = randomUUID()
            const now = Date.now()
            await db.exec(
                `INSERT INTO dasep_employee_inbox_queue (id, team_id, employee_id, content, sender_name, state, created_at)
                 VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
                [id, input.teamId, input.employeeId, content, input.senderName ?? '', now],
            )
            const rows = await db.query<RawInboxQueueRow>('SELECT * FROM dasep_employee_inbox_queue WHERE id = ?', [id])
            if (rows[0] === undefined) throw new Error(`[dasep-storage] 待办队列写入后读取失败: ${id}`)
            return toItem(rows[0])
        },

        async countPending(teamId: string, employeeId: string): Promise<number> {
            const rows = await db.query<{ c: number }>(
                "SELECT COUNT(*) AS c FROM dasep_employee_inbox_queue WHERE team_id = ? AND employee_id = ? AND state = 'pending'",
                [teamId, employeeId],
            )
            return Number(rows[0]?.c ?? 0)
        },

        async listByTeam(teamId: string, opts?: { state?: InboxQueueState; limit?: number }): Promise<InboxQueueItem[]> {
            const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500)
            const rows = opts?.state === undefined
                ? await db.query<RawInboxQueueRow>(
                    'SELECT * FROM dasep_employee_inbox_queue WHERE team_id = ? ORDER BY created_at ASC LIMIT ?',
                    [teamId, limit],
                )
                : await db.query<RawInboxQueueRow>(
                    'SELECT * FROM dasep_employee_inbox_queue WHERE team_id = ? AND state = ? ORDER BY created_at ASC LIMIT ?',
                    [teamId, opts.state, limit],
                )
            return rows.map(toItem)
        },

        async markDelivered(id: string): Promise<boolean> {
            // 幂等：只有 pending → delivered 算「本次置位」；已 delivered 不动时间戳。
            const rows = await db.query<{ id: string }>(
                "SELECT id FROM dasep_employee_inbox_queue WHERE id = ? AND state = 'pending'",
                [id],
            )
            if (rows.length === 0) return false
            await db.exec(
                "UPDATE dasep_employee_inbox_queue SET state = 'delivered', delivered_at = ? WHERE id = ? AND state = 'pending'",
                [Date.now(), id],
            )
            return true
        },

        async markDeliveredByEmployee(teamId: string, employeeId: string): Promise<number> {
            const rows = await db.query<{ c: number }>(
                "SELECT COUNT(*) AS c FROM dasep_employee_inbox_queue WHERE team_id = ? AND employee_id = ? AND state = 'pending'",
                [teamId, employeeId],
            )
            const n = Number(rows[0]?.c ?? 0)
            if (n === 0) return 0
            await db.exec(
                "UPDATE dasep_employee_inbox_queue SET state = 'delivered', delivered_at = ? WHERE team_id = ? AND employee_id = ? AND state = 'pending'",
                [Date.now(), teamId, employeeId],
            )
            return n
        },

        async removeByTeam(teamId: string): Promise<number> {
            const rows = await db.query<{ c: number }>(
                'SELECT COUNT(*) AS c FROM dasep_employee_inbox_queue WHERE team_id = ?',
                [teamId],
            )
            const n = Number(rows[0]?.c ?? 0)
            if (n === 0) return 0
            await db.exec('DELETE FROM dasep_employee_inbox_queue WHERE team_id = ?', [teamId])
            return n
        },
    }
}
