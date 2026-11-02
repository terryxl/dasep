/**
 * IM 桥接映射 DAO（S25）—— `createImBridgeStore`。
 *
 * 表：dasep_im_user（外部真人身份）/ dasep_im_binding（外部会话绑定），UUID 主键
 * （见 digital-employee-schema.ts IM_USER_SCHEMA_SQL / IM_BINDING_SCHEMA_SQL，
 * 需先 ensureDigitalEmployeeSchema）。库：应用业务库 ~/.dasep/storage/dasep.db。
 *
 * 语义：
 *   - dasep_im_user：平台用户 → dasep 真人身份 user:<uuid>。首次外部消息自动注册
 *     （ensureUser：查不到生成新 UUID 身份），注册后作为聊天室发言/审计的 userId 真源。
 *   - dasep_im_binding：外部会话键（微信 from_user_id / room_id；QQ openid / channel_id）
 *     → 员工/团队 UUID。upsert 按 (channel, external_key) 唯一，重复绑定覆盖目标。
 *   - 不设外键级联：绑定残留由路由层按目标不存在回落；审计/身份行保留供追溯。
 */
import { randomUUID } from 'node:crypto'
import type { IAppDb, ImBindingTargetKind, ImBindingWire, ImChannelId, ImUserWire } from '@dasep-ai/common'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function assertChannel(channel: string): asserts channel is ImChannelId {
    if (channel !== 'wechat' && channel !== 'qq') throw new Error(`[dasep-storage] 未知 IM 通道: ${channel}`)
}

function assertTargetKind(kind: string): asserts kind is ImBindingTargetKind {
    if (kind !== 'employee' && kind !== 'team') throw new Error(`[dasep-storage] 非法绑定目标类型: ${kind}`)
}

/** IM 桥接映射 DAO 接口。 */
export interface IImBridgeStore {
    /** 外部真人身份：查存在（channel+platformUserId）返回；不存在则自动注册并返回。 */
    ensureUser(channel: ImChannelId, platformUserId: string, name: string): Promise<ImUserWire>
    /** 按平台用户查身份（未注册返回 undefined）。 */
    getUser(channel: ImChannelId, platformUserId: string): Promise<ImUserWire | undefined>
    /** 绑定外部会话键 → 员工/团队（upsert：按 (channel, external_key) 唯一，覆盖目标）。 */
    upsertBinding(input: {
        channel: ImChannelId
        externalKey: string
        chatType: 'dm' | 'group'
        targetKind: ImBindingTargetKind
        targetId: string
        userId: string | null
    }): Promise<ImBindingWire>
    /** 查外部会话键的绑定（未绑定返回 undefined）。 */
    getBinding(channel: ImChannelId, externalKey: string): Promise<ImBindingWire | undefined>
    /** 列某通道全部绑定（助理页/员工详情绑定管理用）。 */
    listBindings(channel?: ImChannelId): Promise<ImBindingWire[]>
    /** 解绑（按 id；不存在返回 false）。 */
    removeBinding(id: string): Promise<boolean>
    /** 登记回复回发路由（员工 chatSend 受理后；sessionId 唯一，重复覆盖目标）。 */
    setReplyRoute(sessionId: string, channel: ImChannelId, chatType: 'dm' | 'group', externalKey: string): Promise<void>
    /** 按 DSH 会话查回复回发路由（host 捕获器用；未登记返回 undefined）。 */
    getReplyRoute(sessionId: string): Promise<{ channel: ImChannelId; chatType: 'dm' | 'group'; externalKey: string } | undefined>
    /** 清理某会话的回发路由（会话关闭/员工删除时调用）。 */
    clearReplyRoute(sessionId: string): Promise<void>
    /**
     * 记「这个外部会话最近一次投递给了谁」（2026-11-02）。
     *
     * 为什么需要：QQ 里 `@小丽 在不在` 之后，用户下一句「你擅长做什么？」不带 @ 就匹配不到人
     * （只有绑定/兜底两条路），体验上等于「连不上话」。这里把最近一次的目标落库，
     * 路由层在「本条没有 @」时复用它 —— 优先级低于显式绑定与消息内 @。
     */
    setLastTarget(input: {
        channel: ImChannelId
        externalKey: string
        chatType: 'dm' | 'group'
        targetKind: ImBindingTargetKind
        targetId: string
    }): Promise<void>
    /** 查「这个外部会话最近一次投递给了谁」（从未投递过返回 undefined）。 */
    getLastTarget(
        channel: ImChannelId,
        externalKey: string,
    ): Promise<{ targetKind: ImBindingTargetKind; targetId: string; chatType: 'dm' | 'group'; updatedAt: number } | undefined>
    /** 忘掉最近目标（目标已删/已停用且不想继续回落时调用；幂等）。 */
    clearLastTarget(channel: ImChannelId, externalKey: string): Promise<void>
    /** 入队一条回复回发（host 捕获器写；pending）。 */
    enqueueOutbox(input: { channel: ImChannelId; chatType: 'dm' | 'group'; externalKey: string; text: string }): Promise<void>
    /** 取待回发消息（pending 升序，limit 默认 10；im 模块轮询用）。 */
    takePendingOutbox(limit?: number): Promise<Array<{ id: string; channel: ImChannelId; chatType: 'dm' | 'group'; externalKey: string; text: string }>>
    /** 标记已回发（按 id；幂等）。 */
    markOutboxSent(id: string): Promise<void>
    /**
     * 清理超龄未发出的回复，返回清理条数（2026-11-01）。
     *
     * 为什么必须有：QQ/微信的**被动回复**只在收到消息后的一小段时间内有效（QQ 单聊 60 分钟、
     * 群聊 5 分钟）。员工回合跑太久、或连接断着，回复就会永远发不出去 —— 而 outbox 消费者
     * 每 2 秒重试一次且没有次数上限，积压会一直堆在 pending 里每轮重扫。
     * 这里把超龄 pending 直接置为终态（表只有 pending/sent 两态，置 sent 表示「不再尝试」），
     * 调用方据返回值记一条 warn，让人知道「这几条没送到」而不是静默丢失。
     */
    expireOutbox(maxAgeMs: number): Promise<number>
}

function rowToUser(row: Record<string, unknown>): ImUserWire {
    return {
        id: String(row.id),
        channel: String(row.channel) as ImChannelId,
        platformUserId: String(row.platform_user_id),
        dasepUserId: String(row.dasep_user_id),
        name: String(row.name),
        createdAt: Number(row.created_at),
    }
}

function rowToBinding(row: Record<string, unknown>): ImBindingWire {
    return {
        id: String(row.id),
        channel: String(row.channel) as ImChannelId,
        externalKey: String(row.external_key),
        chatType: String(row.chat_type) as 'dm' | 'group',
        targetKind: String(row.target_kind) as ImBindingTargetKind,
        targetId: String(row.target_id),
        userId: row.user_id === null || row.user_id === undefined ? null : String(row.user_id),
        createdAt: Number(row.created_at),
    }
}

export function createImBridgeStore(db: IAppDb): IImBridgeStore {
    return {
        async ensureUser(channel, platformUserId, name) {
            assertChannel(channel)
            if (typeof platformUserId !== 'string' || platformUserId.trim() === '') {
                throw new Error('[dasep-storage] 平台用户 id 不能为空')
            }
            const existing = (await db.query<Record<string, unknown>>(
                'SELECT * FROM dasep_im_user WHERE channel = ? AND platform_user_id = ?',
                [channel, platformUserId],
            ))[0]
            if (existing !== undefined) return rowToUser(existing)
            const row = {
                id: randomUUID(),
                channel,
                platform_user_id: platformUserId,
                dasep_user_id: `user:${randomUUID()}`,
                name: name.trim() === '' ? '外部用户' : name.trim(),
                created_at: Date.now(),
            }
            await db.exec(
                'INSERT INTO dasep_im_user (id, channel, platform_user_id, dasep_user_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                [row.id, row.channel, row.platform_user_id, row.dasep_user_id, row.name, row.created_at],
            )
            return rowToUser(row)
        },

        async getUser(channel, platformUserId) {
            assertChannel(channel)
            const row = (await db.query<Record<string, unknown>>(
                'SELECT * FROM dasep_im_user WHERE channel = ? AND platform_user_id = ?',
                [channel, platformUserId],
            ))[0]
            return row === undefined ? undefined : rowToUser(row)
        },

        async upsertBinding(input) {
            assertChannel(input.channel)
            assertTargetKind(input.targetKind)
            if (!UUID_RE.test(input.targetId)) throw new Error(`[dasep-storage] 绑定目标 id 非法（必须为 UUID）: ${input.targetId}`)
            const existing = (await db.query<{ id: string }>(
                'SELECT id FROM dasep_im_binding WHERE channel = ? AND external_key = ?',
                [input.channel, input.externalKey],
            ))[0]
            const id = existing?.id ?? randomUUID()
            const createdAt = Date.now()
            await db.exec(
                `INSERT INTO dasep_im_binding (id, channel, external_key, chat_type, target_kind, target_id, user_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(channel, external_key) DO UPDATE SET
                   chat_type = excluded.chat_type,
                   target_kind = excluded.target_kind,
                   target_id = excluded.target_id,
                   user_id = excluded.user_id,
                   created_at = excluded.created_at`,
                [id, input.channel, input.externalKey, input.chatType, input.targetKind, input.targetId, input.userId, createdAt],
            )
            const row = (await db.query<Record<string, unknown>>('SELECT * FROM dasep_im_binding WHERE id = ?', [id]))[0]
            if (row === undefined) throw new Error(`[dasep-storage] 绑定写入后读取失败: ${id}`)
            return rowToBinding(row)
        },

        async getBinding(channel, externalKey) {
            assertChannel(channel)
            const row = (await db.query<Record<string, unknown>>(
                'SELECT * FROM dasep_im_binding WHERE channel = ? AND external_key = ?',
                [channel, externalKey],
            ))[0]
            return row === undefined ? undefined : rowToBinding(row)
        },

        async listBindings(channel) {
            const rows = channel === undefined
                ? await db.query<Record<string, unknown>>('SELECT * FROM dasep_im_binding ORDER BY created_at DESC')
                : await db.query<Record<string, unknown>>('SELECT * FROM dasep_im_binding WHERE channel = ? ORDER BY created_at DESC', [channel])
            return rows.map(rowToBinding)
        },

        async removeBinding(id) {
            if (!UUID_RE.test(id)) throw new Error(`[dasep-storage] 绑定 id 非法: ${id}`)
            // exec 返回 void：先判存在再删（同 employee-store.remove 范式）。
            const existing = (await db.query<{ id: string }>('SELECT id FROM dasep_im_binding WHERE id = ?', [id]))[0]
            if (existing === undefined) return false
            await db.exec('DELETE FROM dasep_im_binding WHERE id = ?', [id])
            return true
        },

        async setReplyRoute(sessionId, channel, chatType, externalKey) {
            assertChannel(channel)
            await db.exec(
                `INSERT INTO dasep_im_reply_route (id, session_id, channel, chat_type, external_key, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(session_id) DO UPDATE SET
                   channel = excluded.channel,
                   chat_type = excluded.chat_type,
                   external_key = excluded.external_key,
                   created_at = excluded.created_at`,
                [randomUUID(), sessionId, channel, chatType, externalKey, Date.now()],
            )
        },

        async getReplyRoute(sessionId) {
            const row = (await db.query<Record<string, unknown>>(
                'SELECT channel, chat_type, external_key FROM dasep_im_reply_route WHERE session_id = ?',
                [sessionId],
            ))[0]
            if (row === undefined) return undefined
            return {
                channel: String(row.channel) as ImChannelId,
                chatType: String(row.chat_type) as 'dm' | 'group',
                externalKey: String(row.external_key),
            }
        },

        async clearReplyRoute(sessionId) {
            await db.exec('DELETE FROM dasep_im_reply_route WHERE session_id = ?', [sessionId])
        },

        async setLastTarget(input) {
            assertChannel(input.channel)
            assertTargetKind(input.targetKind)
            await db.exec(
                `INSERT INTO dasep_im_last_target (channel, external_key, chat_type, target_kind, target_id, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(channel, external_key) DO UPDATE SET
                   chat_type = excluded.chat_type,
                   target_kind = excluded.target_kind,
                   target_id = excluded.target_id,
                   updated_at = excluded.updated_at`,
                [
                    input.channel,
                    input.externalKey,
                    input.chatType,
                    input.targetKind,
                    input.targetId,
                    Date.now(),
                ],
            )
        },

        async getLastTarget(channel, externalKey) {
            assertChannel(channel)
            const row = (await db.query<Record<string, unknown>>(
                'SELECT target_kind, target_id, chat_type, updated_at FROM dasep_im_last_target WHERE channel = ? AND external_key = ?',
                [channel, externalKey],
            ))[0]
            if (row === undefined) return undefined
            return {
                targetKind: String(row.target_kind) as ImBindingTargetKind,
                targetId: String(row.target_id),
                chatType: String(row.chat_type) as 'dm' | 'group',
                updatedAt: Number(row.updated_at),
            }
        },

        async clearLastTarget(channel, externalKey) {
            assertChannel(channel)
            await db.exec('DELETE FROM dasep_im_last_target WHERE channel = ? AND external_key = ?', [
                channel,
                externalKey,
            ])
        },

        async enqueueOutbox(input) {
            assertChannel(input.channel)
            await db.exec(
                'INSERT INTO dasep_im_outbox (id, channel, chat_type, external_key, text, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [randomUUID(), input.channel, input.chatType, input.externalKey, input.text, 'pending', Date.now()],
            )
        },

        async takePendingOutbox(limit = 10) {
            const n = Math.min(Math.max(Number.isInteger(limit) ? limit : 10, 1), 100)
            const rows = await db.query<Record<string, unknown>>(
                "SELECT id, channel, chat_type, external_key, text FROM dasep_im_outbox WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?",
                [n],
            )
            return rows.map((r) => ({
                id: String(r.id),
                channel: String(r.channel) as ImChannelId,
                chatType: String(r.chat_type) as 'dm' | 'group',
                externalKey: String(r.external_key),
                text: String(r.text),
            }))
        },

        async markOutboxSent(id) {
            await db.exec("UPDATE dasep_im_outbox SET status = 'sent', sent_at = ? WHERE id = ? AND status = 'pending'", [Date.now(), id])
        },

        async expireOutbox(maxAgeMs) {
            const cutoff = Date.now() - Math.max(60_000, maxAgeMs)
            const rows = await db.query<{ id: string }>(
                "SELECT id FROM dasep_im_outbox WHERE status = 'pending' AND created_at < ?",
                [cutoff],
            )
            if (rows.length === 0) return 0
            await db.exec(
                "UPDATE dasep_im_outbox SET status = 'sent', sent_at = ? WHERE status = 'pending' AND created_at < ?",
                [Date.now(), cutoff],
            )
            return rows.length
        },
    }
}
