/**
 * Lead 意图表 DAO（S26b）—— 真人聊天室无 @ 消息 → 投喂 Lead（task-intent）的
 * 「等待 Lead 判定」队列（outbox 同款轮询模式）。
 *
 * 流转：employee 模块 notifyTaskIntent 投喂时登记 awaiting（带 original_text）；
 *       host 回复捕获器（agent/assistant-stream）收到该 Lead 会话回复 → markReplied 补
 *       reply_text 并置 pending；employee 模块轮询 takePending → 处理（解析 @ → 落板
 *       指派 / 回发聊天室）→ markDone。
 */
import { randomUUID } from 'node:crypto'
import type { IAppDb } from '@dasep-ai/common'

export interface LeadIntent {
    id: string
    sessionId: string
    teamId: string
    leadEmployeeId: string
    originalText: string
    senderName: string
    /** chat=团队聊天室发任务；dm=单聊 Lead 给任务（S26f 拉员工进聊天室） */
    source: 'chat' | 'dm'
    replyText: string | null
    status: 'awaiting' | 'pending' | 'done'
    createdAt: number
    repliedAt: number | null
}

export interface ILeadIntentStore {
    /** 投喂 task-intent 时登记（awaiting）。返回登记行。 */
    createAwaiting(input: {
        sessionId: string
        teamId: string
        leadEmployeeId: string
        originalText: string
        senderName?: string
        source?: 'chat' | 'dm'
    }): Promise<LeadIntent>
    /** host 捕获器：Lead 会话回复到达 → 补 reply_text，awaiting/pending → pending。 */
    markReplied(intentId: string, replyText: string): Promise<LeadIntent | undefined>
    /** 取一条待处理（pending，按时间最旧）。无则 undefined。 */
    takePending(): Promise<LeadIntent | undefined>
    /** 处理完成 → done（幂等：done 后再调仍返回 true）。 */
    markDone(intentId: string): Promise<boolean>
    /** 会话尚未收到 Lead 回复的 awaiting 清单（真机/调试用）。 */
    listAwaiting(limit?: number): Promise<LeadIntent[]>
    /** 按会话取最早一条待判定（awaiting）的意图（host 捕获器按 sessionId 定位）。无则 undefined。 */
    getAwaitingBySession(sessionId: string): Promise<LeadIntent | undefined>
}

export function createLeadIntentStore(db: IAppDb): ILeadIntentStore {
    async function get(id: string): Promise<LeadIntent | undefined> {
        const rows = await db.query<Record<string, unknown>>(
            'SELECT id, session_id, team_id, lead_employee_id, original_text, sender_name, source, reply_text, status, created_at, replied_at FROM dasep_lead_intent WHERE id = ?',
            [id],
        )
        if (rows.length === 0) return undefined
        const r = rows[0]!
        return {
            id: String(r.id),
            sessionId: String(r.session_id),
            teamId: String(r.team_id),
            leadEmployeeId: String(r.lead_employee_id),
            originalText: String(r.original_text),
            senderName: String(r.sender_name),
            source: String(r.source ?? 'chat') as LeadIntent['source'],
            replyText: r.reply_text == null ? null : String(r.reply_text),
            status: String(r.status) as LeadIntent['status'],
            createdAt: Number(r.created_at),
            repliedAt: r.replied_at == null ? null : Number(r.replied_at),
        }
    }

    return {
        async createAwaiting(input) {
            const originalText = typeof input.originalText === 'string' ? input.originalText.trim() : ''
            if (originalText === '') throw new Error('[dasep-storage] Lead 意图原文不能为空')
            const now = Date.now()
            const id = randomUUID()
            const senderName = input.senderName === undefined || input.senderName.trim() === '' ? '真人' : input.senderName.trim()
            const source = input.source === 'dm' ? 'dm' : 'chat'
            await db.exec(
                `INSERT INTO dasep_lead_intent (id, session_id, team_id, lead_employee_id, original_text, sender_name, source, status, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'awaiting', ?)`,
                [id, input.sessionId, input.teamId, input.leadEmployeeId, originalText, senderName, source, now],
            )
            const row = await get(id)
            if (!row) throw new Error(`[dasep-storage] Lead 意图登记后读取失败: ${id}`)
            return row
        },

        async markReplied(intentId, replyText) {
            const text = typeof replyText === 'string' ? replyText.trim() : ''
            if (text === '') throw new Error('[dasep-storage] Lead 回复文本不能为空')
            await db.exec(
                `UPDATE dasep_lead_intent SET reply_text = ?, status = 'pending', replied_at = ? WHERE id = ? AND status IN ('awaiting','pending')`,
                [text, Date.now(), intentId],
            )
            return get(intentId)
        },

        async takePending() {
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT 1",
                [],
            )
            if (rows.length === 0) return undefined
            return get(String(rows[0]!.id))
        },

        async markDone(intentId) {
            await db.exec("UPDATE dasep_lead_intent SET status = 'done' WHERE id = ? AND status = 'pending'", [intentId])
            const row = await get(intentId)
            return row !== undefined && row.status === 'done'
        },

        async listAwaiting(limit = 50) {
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE status = 'awaiting' ORDER BY created_at ASC, id ASC LIMIT ?",
                [limit],
            )
            const out: LeadIntent[] = []
            for (const r of rows) {
                const row = await get(String(r.id))
                if (row !== undefined) out.push(row)
            }
            return out
        },

        async getAwaitingBySession(sessionId) {
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id FROM dasep_lead_intent WHERE session_id = ? AND status = 'awaiting' ORDER BY created_at ASC, id ASC LIMIT 1",
                [sessionId],
            )
            if (rows.length === 0) return undefined
            return get(String(rows[0]!.id))
        },
    }
}
