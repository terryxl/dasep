/**
 * 团队聊天室 DAO —— `createChatStore`（S18）。
 *
 * 语义：
 *   - 协作消息落 SQLite `dasep_chat_message`（S11 定案：不双写 DSH；单聊仍走 DSH 会话）；
 *   - send 校验：team 存在、content 非空且 ≤2000、employee sender 须存在且 active、
 *     human sender 须 `user:<uuid>` 前缀（防伪冒员工发消息）；
 *   - listByTeam 按 created_at 升序（聊天时间线），before 游标分页（取更早消息）；
 *   - 主键 UUID（业务不传 id，系统生成 randomUUID）。
 */
import { randomUUID } from 'node:crypto'
import type { IChatMessageStore, ChatMessage, ChatListOptions } from '../domain/index.ts'
import type { IAppDb } from '@dasep-ai/common'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USER_ID_RE = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CONTENT_MAX = 2000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

const CHAT_COLS = 'id, team_id, sender_kind, sender_id, sender_name, content, created_at'

/**
 * 单调递增毫秒时间戳（聊天室同毫秒连续写入也要保持先后；时钟回拨用 lastTs+1 兜底）。
 * 进程级单例 DAO 内有效；created_at 显式写入，不依赖 SQLite 秒级默认值。
 */
let lastTs = 0
function nextTs(): number {
    const now = Date.now()
    lastTs = Math.max(now, lastTs + 1)
    return lastTs
}

function assertValidTeamId(teamId: string): void {
    if (!UUID_RE.test(teamId)) throw new Error(`[dasep-storage] 团队 id 非法（外键必须为 UUID）: ${teamId}`)
}

function rowToMessage(r: Record<string, unknown>): ChatMessage {
    return {
        id: String(r.id),
        teamId: String(r.team_id),
        senderKind: String(r.sender_kind) as ChatMessage['senderKind'],
        senderId: String(r.sender_id),
        senderName: String(r.sender_name),
        content: String(r.content),
        createdAt: Number(r.created_at),
    }
}

/** 创建团队聊天室 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createChatStore(db: IAppDb): IChatMessageStore {
    async function assertTeamExists(teamId: string): Promise<void> {
        const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_team WHERE id = ?', [teamId])
        if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] 消息所属团队不存在: ${teamId}`)
    }

    async function assertSenderActive(senderId: string): Promise<void> {
        const rows = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM dasep_employee WHERE id = ? AND status = 'active'", [senderId])
        if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] 发件员工不存在或未启用: ${senderId}`)
    }

    return {
        async send(input) {
            assertValidTeamId(input.teamId)
            const content = typeof input.content === 'string' ? input.content.trim() : ''
            if (content === '') throw new Error('[dasep-storage] 聊天消息不能为空')
            if (content.length > CONTENT_MAX) throw new Error(`[dasep-storage] 聊天消息超长（上限 ${CONTENT_MAX} 字）`)
            await assertTeamExists(input.teamId)
            const senderKind = input.senderKind
            if (senderKind !== 'employee' && senderKind !== 'human') throw new Error('[dasep-storage] senderKind 必须为 employee/human')
            const senderId = input.senderId.trim()
            if (senderKind === 'employee') {
                if (!UUID_RE.test(senderId)) throw new Error(`[dasep-storage] 员工发件人必须为 UUID: ${senderId}`)
                await assertSenderActive(senderId)
            } else {
                if (!USER_ID_RE.test(senderId)) throw new Error(`[dasep-storage] 真人发件人必须为 user:<uuid>: ${senderId}`)
            }
            const senderName = typeof input.senderName === 'string' && input.senderName.trim() !== '' ? input.senderName.trim() : senderId
            const id = randomUUID()
            const createdAt = nextTs()
            await db.exec(
                'INSERT INTO dasep_chat_message (id, team_id, sender_kind, sender_id, sender_name, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [id, input.teamId, senderKind, senderId, senderName, content, createdAt],
            )
            const rows = await db.query<Record<string, unknown>>(`SELECT ${CHAT_COLS} FROM dasep_chat_message WHERE id = ?`, [id])
            const msg = rows.length > 0 ? rowToMessage(rows[0]!) : undefined
            if (!msg) throw new Error(`[dasep-storage] 消息发送后读取失败: ${id}`)
            return msg
        },

        async listByTeam(teamId, options?: ChatListOptions) {
            assertValidTeamId(teamId)
            const limit = Math.min(Math.max(options?.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
            if (options?.before !== undefined) {
                // 游标分页：取早于此消息的最近 N 条（desc 取近处再反转为 asc 时间线）
                const beforeId = options.before.trim()
                if (beforeId === '') throw new Error('[dasep-storage] before 游标不能为空')
                const rows = await db.query<Record<string, unknown>>(
                    `SELECT ${CHAT_COLS} FROM dasep_chat_message
                     WHERE team_id = ? AND created_at < (SELECT created_at FROM dasep_chat_message WHERE id = ?)
                     ORDER BY created_at DESC, id DESC LIMIT ?`,
                    [teamId, beforeId, limit],
                )
                return rows.reverse().map(rowToMessage)
            }
            // 首屏：最近 N 条（先取最新再反转为 asc 时间线）
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${CHAT_COLS} FROM dasep_chat_message
                 WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
                [teamId, limit],
            )
            return rows.reverse().map(rowToMessage)
        },
    }
}
