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
import { getDefaultLogger, logCatch, type IAppDb, type MessageModelRequest } from '@dasep-ai/common'
// P1-2：FTS5 检索索引维护（写入单点：send 成功后同步索引，失败 warn 不阻断）。
import { indexMessageFts, deleteMessageFts } from './longconv-fts.ts'
// B10/O8：进程级单调时钟（首次取号读库内 MAX(created_at) 播种，时钟回拨也能保持顺序）。
import { nextMonotonicTs } from './ts-clock.ts'
// 员工回复落库前剥掉空/孤立代码围栏（2026-11-08 群里空代码块的源头治理）。
import { stripEmptyCodeFences } from '../domain/chat-fence.ts'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/chat-store.ts' }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const USER_ID_RE = /^user:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** P1-1 参数化前的现状常量（默认 2000）；现读配置见 createChatStore 的 contentMaxChars 选项。 */
const CONTENT_MAX_DEFAULT = 2000
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

const CHAT_COLS = 'id, team_id, sender_kind, sender_id, sender_name, content, task_ids, model_json, created_at'

/**
 * 单调递增毫秒时间戳 —— 实现已抽到 `db/ts-clock.ts`（B10/O8）：
 * 首次取号会读库内 `MAX(created_at)` 播种，重启后遇到时钟回拨也不会写出“比旧消息更早”的行。
 * 原注释保留：created_at 显式写入，不依赖 SQLite 秒级默认值。
 */

/** 见 domain/chat-fence.ts：员工回复落库前的空/孤立围栏清洗。 */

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
        taskIds: parseTaskIds(r.task_ids),
        // 2026-11-08：模型请求摘要（JSON 列）。老库 / 非员工回复为 NULL；坏数据回落 null。
        modelRequest: parseModelRequest(r.model_json),
        createdAt: Number(r.created_at),
    }
}

/**
 * `task_ids` 列（JSON 数组字符串）→ 数组。
 * 坏数据（非 JSON / 非数组 / 元素不是字符串）一律当「没有」：卡片不显示好过抛异常挡住整页聊天。
 */
function parseTaskIds(raw: unknown): string[] {
    if (typeof raw !== 'string' || raw === '') return []
    try {
        const parsed: unknown = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        return parsed.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x))
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseTaskIds' }, err)
        return []
    }
}

/**
 * `model_json` 列 → 模型请求摘要。与 task_ids 同口径：坏数据一律 null，
 * 元数据按钮只显示「无模型请求信息」，绝不因一行脏数据挡住整页聊天。
 */
function parseModelRequest(raw: unknown): MessageModelRequest | null {
    if (typeof raw !== 'string' || raw === '') return null
    try {
        const parsed: unknown = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
        const o = parsed as Record<string, unknown>
        if (typeof o.requests !== 'number' || !Number.isFinite(o.requests)) return null
        return parsed as MessageModelRequest
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'parseModelRequest' }, err)
        return null
    }
}

/** 创建团队聊天室 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createChatStore(
  db: IAppDb,
  options?: {
    /**
     * P1-1 参数化：群聊聊天室单条消息入库字数上限（现读配置，改配置下一轮即生效）。
     * 缺省回落 2000（= 现状 dasep_chat_message.content 约束）。
     */
    contentMaxChars?: () => number
  },
): IChatMessageStore {
    // P1-1：聊天室入库上限现读配置（与 send 的调用选项 options 同名遮蔽，提前捕获避免冲突）。
    const contentMaxCharsOption = options?.contentMaxChars
    async function assertTeamExists(teamId: string): Promise<void> {
        const rows = await db.query<{ n: number }>('SELECT COUNT(*) AS n FROM dasep_team WHERE id = ?', [teamId])
        if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] 消息所属团队不存在: ${teamId}`)
    }

    async function assertSenderActive(senderId: string): Promise<void> {
        const rows = await db.query<{ n: number }>("SELECT COUNT(*) AS n FROM dasep_employee WHERE id = ? AND status = 'active'", [senderId])
        if (rows.length === 0 || rows[0]!.n === 0) throw new Error(`[dasep-storage] 发件员工不存在或未启用: ${senderId}`)
    }

    return {
        async send(input, options) {
            assertValidTeamId(input.teamId)
            const rawContent = typeof input.content === 'string' ? input.content.trim() : ''
            // 员工（含 Lead）自然语言回复：落库前剥掉空/孤立的代码围栏，避免群里出现空 code 卡片。
            // 真人消息与系统回执原样保留（用户可能真的贴了代码块）。
            const content = input.senderKind === 'employee' ? stripEmptyCodeFences(rawContent) : rawContent
            if (content === '') throw new Error('[dasep-storage] 聊天消息不能为空')
            const contentMax = Math.min(Math.max(contentMaxCharsOption?.() ?? CONTENT_MAX_DEFAULT, 200), 8000)
            if (content.length > contentMax) throw new Error(`[dasep-storage] 聊天消息超长（上限 ${contentMax} 字）`)
            await assertTeamExists(input.teamId)
            const senderKind = input.senderKind
            if (senderKind !== 'employee' && senderKind !== 'human') throw new Error('[dasep-storage] senderKind 必须为 employee/human')
            const senderId = input.senderId.trim()
            if (senderKind === 'employee') {
                if (!UUID_RE.test(senderId)) throw new Error(`[dasep-storage] 员工发件人必须为 UUID: ${senderId}`)
                // 停用宽限（2026-10-31）：仅 employee-reply 的「停用前已在跑」那一轮带 allowInactiveSender，
                // 其余路径照旧拦停用员工发言。
                if (options?.allowInactiveSender !== true) await assertSenderActive(senderId)
            } else {
                if (!USER_ID_RE.test(senderId)) throw new Error(`[dasep-storage] 真人发件人必须为 user:<uuid>: ${senderId}`)
            }
            const senderName = typeof input.senderName === 'string' && input.senderName.trim() !== '' ? input.senderName.trim() : senderId
            const id = randomUUID()
            const createdAt = await nextMonotonicTs(db, 'chat')
            // 本批任务 id：只有 `task_assign` 的派发播报会带（聊天窗口据此渲染「本次拆分」卡片）；
            // 其它消息为 NULL —— 过滤非法 id，避免脏数据进库后每张卡都要兜底。
            const taskIds = (input.taskIds ?? []).filter((x) => typeof x === 'string' && UUID_RE.test(x))
            // 本轮模型请求摘要：只有员工自然语言回复回写时带（其余消息 / 老数据为 NULL）。
            const modelJson = input.modelRequest != null ? JSON.stringify(input.modelRequest) : null
            await db.exec(
                'INSERT INTO dasep_chat_message (id, team_id, sender_kind, sender_id, sender_name, content, task_ids, model_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [id, input.teamId, senderKind, senderId, senderName, content, taskIds.length > 0 ? JSON.stringify(taskIds) : null, modelJson, createdAt],
            )
            const rows = await db.query<Record<string, unknown>>(`SELECT ${CHAT_COLS} FROM dasep_chat_message WHERE id = ?`, [id])
            const msg = rows.length > 0 ? rowToMessage(rows[0]!) : undefined
            if (!msg) throw new Error(`[dasep-storage] 消息发送后读取失败: ${id}`)
            // P1-2：FTS 索引维护（写入单点；失败 warn 不阻断——索引是增强项）。
            await indexMessageFts(db, { messageId: msg.id, source: 'chat', content: msg.content, createdAt: msg.createdAt })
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
                if (rows.length > 0) return rows.reverse().map(rowToMessage)
                // 游标行已被删（2026-11-09 修复）：子查询取不到 created_at → 比较恒 NULL →
                // 永远返回空集，「加载更早」被误判成「已到顶」。确认游标确实不存在后，
                // 退化为「最早一页」，让前端仍能翻到更早的消息（前端按 id 去重，不会重复渲染）。
                const cursor = await db.query<{ id: string }>(
                    'SELECT id FROM dasep_chat_message WHERE id = ? AND team_id = ?',
                    [beforeId, teamId],
                )
                if (cursor.length > 0) return []
                const oldest = await db.query<Record<string, unknown>>(
                    `SELECT ${CHAT_COLS} FROM dasep_chat_message
                     WHERE team_id = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
                    [teamId, limit],
                )
                return oldest.map(rowToMessage)
            }
            if (options?.after !== undefined) {
                // 增量轮询：取晚于此消息的新消息（asc 时间线，直接返回无需反转）。
                // created_at 由 nextTs() 保证严格单调递增（同毫秒连续写入也分先后），
                // 故以它做游标不会漏消息也不会重复。
                const afterId = options.after.trim()
                if (afterId === '') throw new Error('[dasep-storage] after 游标不能为空')
                const rows = await db.query<Record<string, unknown>>(
                    `SELECT ${CHAT_COLS} FROM dasep_chat_message
                     WHERE team_id = ? AND created_at > (SELECT created_at FROM dasep_chat_message WHERE id = ?)
                     ORDER BY created_at ASC, id ASC LIMIT ?`,
                    [teamId, afterId, limit],
                )
                if (rows.length > 0) return rows.map(rowToMessage)
                // 游标行已被删（2026-11-09 修复）：子查询取不到 created_at → 比较恒 NULL →
                // 返回空集。前端 3s 轮询据此认为「没有新消息」，删掉最新一条之后群聊就
                // **永久停止刷新**，直到切走再回来重新 load()。这里确认游标确实不存在后
                // 退化为「最近一页」（升序返回）；前端 pollMessages 已按 id 去重，不会重复渲染。
                const cursor = await db.query<{ id: string }>(
                    'SELECT id FROM dasep_chat_message WHERE id = ? AND team_id = ?',
                    [afterId, teamId],
                )
                if (cursor.length > 0) return []
                const latest = await db.query<Record<string, unknown>>(
                    `SELECT ${CHAT_COLS} FROM dasep_chat_message
                     WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
                    [teamId, limit],
                )
                return latest.reverse().map(rowToMessage)
            }
            // 首屏：最近 N 条（先取最新再反转为 asc 时间线）
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${CHAT_COLS} FROM dasep_chat_message
                 WHERE team_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
                [teamId, limit],
            )
            return rows.reverse().map(rowToMessage)
        },

        // 群聊多选删除（2026-11-01）：exec 不回传 changes，先 COUNT 再删，返回实际删除条数。
        // 双重过滤：teamId 必须匹配（防跨群误删）+ id 必须 UUID（脏 id 直接当「不存在」）。
        async removeMany(teamId, ids) {
            assertValidTeamId(teamId)
            const uniq = [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)))]
            if (uniq.length === 0) return 0
            const placeholders = uniq.map(() => '?').join(', ')
            const rows = await db.query<{ id: string }>(
                `SELECT id FROM dasep_chat_message WHERE team_id = ? AND id IN (${placeholders})`,
                [teamId, ...uniq],
            )
            const removed = rows.length
            if (removed === 0) return 0
            await db.exec(
                `DELETE FROM dasep_chat_message WHERE team_id = ? AND id IN (${placeholders})`,
                [teamId, ...uniq],
            )
            // P2-4：同步物理清理 FTS 索引行（失败 warn 不阻断删除）。
            await deleteMessageFts(db, { messageIds: rows.map((r) => String(r.id)), source: 'chat' })
            return removed
        },

        // P0-2：按 id 批量取消息（群聊历史摘要器读「新增历史」内容用；升序时间线）。
        // 非法/不存在的 id 幂等跳过（不抛）—— 摘录时消息可能刚被删，读到多少算多少。
        async getByIds(teamId, ids) {
            assertValidTeamId(teamId)
            const uniq = [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)))]
            if (uniq.length === 0) return []
            const placeholders = uniq.map(() => '?').join(', ')
            const rows = await db.query<Record<string, unknown>>(
                `SELECT ${CHAT_COLS} FROM dasep_chat_message
                 WHERE team_id = ? AND id IN (${placeholders})
                 ORDER BY created_at ASC, id ASC`,
                [teamId, ...uniq],
            )
            return rows.map(rowToMessage)
        },
    }
}
