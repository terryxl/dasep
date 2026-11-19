/**
 * 会话 / 消息元数据 DAO —— 读写基本方法（复用 IAppDb/SqliteAppDb，不直接操作 node:sqlite）。
 *
 * 提供两个 store（单独暴露）：
 *   - createSessionMetaStore(db) → 改标题 / 置顶 / 列表
 *   - createMessageMetaStore(db) → 标签 / 收藏 / 模型上下文 / 摘要 / 删除
 *
 * 表：dasep_session_meta / dasep_message_meta（见 meta-schema.ts，需先 ensureMetaSchema）。
 * tags 在 DB 存 JSON 数组字符串，本层转成 string[] 对外。
 */
import type { IAppDb, ISessionMetaStore, IMessageMetaStore, SessionMetaRow, MessageMetaRow } from '@dasep-ai/common'

// ---------------------------------------------------------------------------
// 工具：JSON 数组互转
// ---------------------------------------------------------------------------
function parseTags(raw: string): string[] {
    try {
        const parsed: unknown = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
    } catch {
        return []
    }
}

function dumpTags(tags: string[]): string {
    return JSON.stringify(Array.isArray(tags) ? tags.filter((x) => typeof x === 'string') : [])
}

// ---------------------------------------------------------------------------
// 会话元数据 store
// ---------------------------------------------------------------------------
/** dasep_session_meta 的原始行（tags 等字段已归一） */
interface RawSessionRow {
    session_id: string
    user_title: string | null
    pinned: number
    chat_mode: string
    workspace: string | null
    permission: string | null
    model: string | null
    extra: string
    version: number
    created_at: number
    updated_at: number
}

/** 空串 / 空白按「未设置」处理（与列 NULL 同义）。 */
function normNullable(value: string | null): string | null {
    return value === null || value.trim() === '' ? null : value
}

function toSessionRow(r: RawSessionRow): SessionMetaRow {
    return {
        session_id: r.session_id,
        user_title: r.user_title,
        pinned: r.pinned,
        // 脏值归一（手改库 / 空串 / NULL / 大小写 / 前后空白）：调用方只需认 'chat' | 'task'。
        // 与 dasep-common#normalizeChatMode 同口径 —— 库里读出来的脏值一律按任务模式处理。
        chat_mode: typeof r.chat_mode === 'string' && r.chat_mode.trim().toLowerCase() === 'chat' ? 'chat' : 'task',
        // 三个对话级设置：NULL / 空串统一为 null（未设置 → 走默认）；非空原样透传给前端解析。
        workspace: normNullable(r.workspace),
        permission: normNullable(r.permission),
        model: normNullable(r.model),
        extra: r.extra,
        version: r.version,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

const SESSION_SELECT = 'SELECT * FROM dasep_session_meta WHERE session_id = ?'

/**
 * 会话元数据 DAO 工厂。db 需已 open + ensureMetaSchema。
 * upsert：无则建行（version=0，created_at=now），有则合并更新（version+1，保留 created_at）。
 */
export function createSessionMetaStore(db: IAppDb): ISessionMetaStore {
    async function read(sessionId: string): Promise<SessionMetaRow | undefined> {
        const rows = await db.query<RawSessionRow>(SESSION_SELECT, [sessionId])
        return rows.length > 0 ? toSessionRow(rows[0]) : undefined
    }

    async function upsert(
        sessionId: string,
        patch: {
            user_title?: string | null
            pinned?: number
            chat_mode?: string
            workspace?: string | null
            permission?: string | null
            model?: string | null
        },
    ): Promise<SessionMetaRow> {
        const prev = await read(sessionId)
        const userTitle = patch.user_title !== undefined ? patch.user_title : (prev?.user_title ?? null)
        const pinned = patch.pinned !== undefined ? patch.pinned : (prev?.pinned ?? 0)
        // 会话模式：只有 patch 显式给了才覆盖；建行 / 脏值时回落 'task'（与 DB 默认一致）。
        // 归一口径与 toSessionRow / dasep-common#normalizeChatMode 一致（trim + 小写）。
        const chatMode =
            patch.chat_mode !== undefined
                ? (patch.chat_mode.trim().toLowerCase() === 'chat' ? 'chat' : 'task')
                : (prev?.chat_mode ?? 'task')
        // 三个对话级设置：patch 显式给才覆盖；否则保留旧值；建行默认 null（未设置 → 走默认）。
        // 空串一律视为「未设置」写 NULL（与 toSessionRow 的归一一致）。
        const workspace = patch.workspace !== undefined ? normNullable(patch.workspace) : (prev?.workspace ?? null)
        const permission = patch.permission !== undefined ? normNullable(patch.permission) : (prev?.permission ?? null)
        const model = patch.model !== undefined ? normNullable(patch.model) : (prev?.model ?? null)
        await db.exec(
            `INSERT INTO dasep_session_meta
               (session_id, user_title, pinned, chat_mode, workspace, permission, model, extra, version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 0, strftime('%s','now')*1000, strftime('%s','now')*1000)
             ON CONFLICT(session_id) DO UPDATE SET
               user_title=excluded.user_title, pinned=excluded.pinned, chat_mode=excluded.chat_mode,
               workspace=excluded.workspace, permission=excluded.permission, model=excluded.model,
               version=dasep_session_meta.version+1,
               updated_at=strftime('%s','now')*1000`,
            [sessionId, userTitle, pinned, chatMode, workspace, permission, model],
        )
        const row = (await db.query<RawSessionRow>(SESSION_SELECT, [sessionId]))[0]
        return toSessionRow(row)
    }

    /**
     * 记录一条「本轮异常收尾原因」——落 `dasep_session_meta.extra.abortReasons`。
     *
     * 为什么放库里而不是 localStorage：前端有三个 origin（1420 dev / 18818 DSH / Tauri 壳），
     * localStorage 各存一份、互不可见，网页版看不到桌面版记的原因（2026-11-18 用户实报
     * 「桌面正常、网页不显示」）。放会话元数据后桌面 / 网页 / 刷新 / 换机一致。
     *
     * 结构：`{ abortReasons: [{ turnSeq?: number, atMs: number, reason: string }] }`
     *  - 同 turnSeq 或 10s 内视为同一次停止（首帧超时 + 看门狗可能都写），只留最新一条；
     *  - 上限 20 条，超出丢最旧的（只服务最近若干轮展示）。
     */
    async function recordAbortReason(
        sessionId: string,
        entry: { reason: string; turnSeq?: number; atMs: number },
    ): Promise<SessionMetaRow> {
        const prev = await read(sessionId)
        let extra: Record<string, unknown> = {}
        if (prev?.extra) {
            try {
                const parsed: unknown = JSON.parse(prev.extra)
                if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                    extra = parsed as Record<string, unknown>
                }
            } catch {
                extra = {}
            }
        }
        const raw = Array.isArray(extra.abortReasons) ? (extra.abortReasons as unknown[]) : []
        const kept = raw.filter((x): x is { atMs: number; reason: string; turnSeq?: number } => {
            if (typeof x !== 'object' || x === null) return false
            const r = x as { atMs?: unknown; reason?: unknown }
            return typeof r.atMs === 'number' && typeof r.reason === 'string' && r.reason !== ''
        })
        const next = [
            entry,
            ...kept.filter((e) => {
                // 同一次停止的判据：两边都有 turnSeq → 只看 turnSeq 是否相同（首帧超时与看门狗
                // 会先后各写一次同一轮）；有一边缺 turnSeq（早期数据 / 事件流断掉）才退回
                // 10s 时间窗。绝不把「不同轮但恰好相邻两秒」的两条合并掉 —— 那会丢真实记录。
                if (entry.turnSeq !== undefined && e.turnSeq !== undefined) {
                    return entry.turnSeq !== e.turnSeq
                }
                return Math.abs(e.atMs - entry.atMs) > 10_000
            }),
        ].slice(0, 20)
        const json = JSON.stringify({ ...extra, abortReasons: next })
        if (prev !== undefined) {
            await db.exec(
                `UPDATE dasep_session_meta
                    SET extra = ?, version = version + 1, updated_at = strftime('%s','now')*1000
                  WHERE session_id = ?`,
                [json, sessionId],
            )
        } else {
            await db.exec(
                `INSERT INTO dasep_session_meta
                   (session_id, extra, version, created_at, updated_at)
                 VALUES (?, ?, 0, strftime('%s','now')*1000, strftime('%s','now')*1000)`,
                [sessionId, json],
            )
        }
        const row = (await db.query<RawSessionRow>(SESSION_SELECT, [sessionId]))[0]
        return toSessionRow(row)
    }

    /**
     * 覆盖「该会话已激活的技能集」——落 `dasep_session_meta.extra.skillRefs`。
     *
     * 真源口径：技能激活决定的是**工具可见性**（`skillToolWhen` 每轮实时读内存镜像），
     * 此前这份镜像只活在宿主进程里，进程重启即空 → 用户还在录，下一轮「继续」不带
     * `/技能` 时 `openapi_record_stop` 从 wire 消失（2026-11-19 实机）。落库后宿主启动
     * 时重新装载，重启不再丢激活。空数组 = 显式关闭（与 `/关闭技能` 等价）。
     *
     * 只改 `extra.skillRefs` 一个键，`extra` 里其它键（如 `abortReasons`）原样保留。
     */
    async function recordSkillRefs(sessionId: string, skills: readonly string[]): Promise<SessionMetaRow> {
        const prev = await read(sessionId)
        let extra: Record<string, unknown> = {}
        if (prev?.extra) {
            try {
                const parsed: unknown = JSON.parse(prev.extra)
                if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                    extra = parsed as Record<string, unknown>
                }
            } catch {
                extra = {}
            }
        }
        // 去重 + 丢非法值（空串 / 非字符串），绝不把脏值写进激活集
        const clean = [
            ...new Set(skills.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())),
        ]
        const json = JSON.stringify({ ...extra, skillRefs: clean })
        if (prev !== undefined) {
            await db.exec(
                `UPDATE dasep_session_meta
                    SET extra = ?, version = version + 1, updated_at = strftime('%s','now')*1000
                  WHERE session_id = ?`,
                [json, sessionId],
            )
        } else {
            await db.exec(
                `INSERT INTO dasep_session_meta
                   (session_id, extra, version, created_at, updated_at)
                 VALUES (?, ?, 0, strftime('%s','now')*1000, strftime('%s','now')*1000)`,
                [sessionId, json],
            )
        }
        const row = (await db.query<RawSessionRow>(SESSION_SELECT, [sessionId]))[0]
        return toSessionRow(row)
    }

    return {
        get: (sessionId) => read(sessionId),
        setTitle: (sessionId, userTitle) => upsert(sessionId, { user_title: userTitle }),
        setPinned: (sessionId, pinned) => upsert(sessionId, { pinned: pinned ? 1 : 0 }),
        setChatMode: (sessionId, mode) => upsert(sessionId, { chat_mode: mode === 'chat' ? 'chat' : 'task' }),
        setWorkspace: (sessionId, workspace) => upsert(sessionId, { workspace }),
        setPermission: (sessionId, permission) => upsert(sessionId, { permission }),
        setModel: (sessionId, model) => upsert(sessionId, { model }),
        recordAbortReason: (sessionId, entry) => recordAbortReason(sessionId, entry),
        recordSkillRefs: (sessionId, skills) => recordSkillRefs(sessionId, skills),
        list: async (opts) => {
            if (opts?.pinnedOnly) {
                const rows = await db.query<RawSessionRow>(
                    'SELECT * FROM dasep_session_meta WHERE pinned = 1 ORDER BY created_at',
                )
                return rows.map(toSessionRow)
            }
            const rows = await db.query<RawSessionRow>('SELECT * FROM dasep_session_meta ORDER BY created_at')
            return rows.map(toSessionRow)
        },
        remove: async (sessionId) => {
            // 真删除：会话被删除（dasep-session-delete 桥）时同步清掉该行的置顶/改名
            // 元数据。归档流程（workspace/archiveSession）不调本方法，行保留供撤销恢复。
            await db.exec('DELETE FROM dasep_session_meta WHERE session_id = ?', [sessionId])
        },
    }
}

// ---------------------------------------------------------------------------
// 消息元数据 store
// ---------------------------------------------------------------------------
/** dasep_message_meta 原始行（tags 为 DB JSON 字符串） */
interface RawMessageRow {
    session_id: string
    message_id: string
    tags: string
    favorite: number
    in_context: number
    liked: number
    disliked: number
    summary: string | null
    hidden: number
    extra: string
    version: number
    created_at: number
    updated_at: number
}

function toMessageRow(r: RawMessageRow): MessageMetaRow {
    return {
        session_id: r.session_id,
        message_id: r.message_id,
        tags: parseTags(r.tags),
        favorite: r.favorite,
        in_context: r.in_context,
        liked: r.liked,
        disliked: r.disliked,
        summary: r.summary,
        hidden: r.hidden,
        extra: r.extra,
        version: r.version,
        created_at: r.created_at,
        updated_at: r.updated_at,
    }
}

const MESSAGE_SELECT = 'SELECT * FROM dasep_message_meta WHERE session_id = ? AND message_id = ?'

/**
 * 消息元数据 DAO 工厂。db 需已 open + ensureMetaSchema。
 * upsert：无则建行，有则按 patch 合并更新（version+1，保留 created_at）。
 */
export function createMessageMetaStore(db: IAppDb): IMessageMetaStore {
    async function read(sessionId: string, messageId: string): Promise<MessageMetaRow | undefined> {
        const rows = await db.query<RawMessageRow>(MESSAGE_SELECT, [sessionId, messageId])
        return rows.length > 0 ? toMessageRow(rows[0]) : undefined
    }

    async function upsert(
        sessionId: string,
        messageId: string,
        patch: {
            tags?: string[]
            favorite?: number
            in_context?: number
            summary?: string | null
            hidden?: number
            vote?: 'up' | 'down' | null
        },
    ): Promise<MessageMetaRow> {
        const prev = await read(sessionId, messageId)
        const tags = patch.tags !== undefined ? dumpTags(patch.tags) : (prev !== undefined ? dumpTags(prev.tags) : '[]')
        const favorite = patch.favorite !== undefined ? patch.favorite : (prev?.favorite ?? 0)
        const inContext = patch.in_context !== undefined ? patch.in_context : (prev?.in_context ?? 1)
        // 点赞 / 点踩互斥：vote 一传就同时决定两列（up → liked=1,disliked=0；down → 反之；null → 都 0）。
        const liked = patch.vote !== undefined ? (patch.vote === 'up' ? 1 : 0) : (prev?.liked ?? 0)
        const disliked = patch.vote !== undefined ? (patch.vote === 'down' ? 1 : 0) : (prev?.disliked ?? 0)
        const summary = patch.summary !== undefined ? patch.summary : (prev?.summary ?? null)
        const hidden = patch.hidden !== undefined ? patch.hidden : (prev?.hidden ?? 0)
        await db.exec(
            `INSERT INTO dasep_message_meta
               (session_id, message_id, tags, favorite, in_context, liked, disliked, summary, hidden, extra, version, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', 0, strftime('%s','now')*1000, strftime('%s','now')*1000)
             ON CONFLICT(session_id, message_id) DO UPDATE SET
               tags=excluded.tags, favorite=excluded.favorite, in_context=excluded.in_context,
               liked=excluded.liked, disliked=excluded.disliked, summary=excluded.summary,
               hidden=excluded.hidden,
               version=dasep_message_meta.version+1,
               updated_at=strftime('%s','now')*1000`,
            [sessionId, messageId, tags, favorite, inContext, liked, disliked, summary, hidden],
        )
        const row = (await db.query<RawMessageRow>(MESSAGE_SELECT, [sessionId, messageId]))[0]
        return toMessageRow(row)
    }

    return {
        get: (sessionId, messageId) => read(sessionId, messageId),
        listBySession: async (sessionId) => {
            const rows = await db.query<RawMessageRow>(
                'SELECT * FROM dasep_message_meta WHERE session_id = ? ORDER BY message_id',
                [sessionId],
            )
            return rows.map(toMessageRow)
        },
        setTags: (sessionId, messageId, tags) => upsert(sessionId, messageId, { tags }),
        setFavorite: (sessionId, messageId, favorite) => upsert(sessionId, messageId, { favorite: favorite ? 1 : 0 }),
        setInContext: (sessionId, messageId, inContext) => upsert(sessionId, messageId, { in_context: inContext ? 1 : 0 }),
        setVote: (sessionId, messageId, vote) => upsert(sessionId, messageId, { vote }),
        setSummary: (sessionId, messageId, summary) => upsert(sessionId, messageId, { summary }),
        setHidden: (sessionId, messageId, hidden) => upsert(sessionId, messageId, { hidden: hidden ? 1 : 0 }),
        remove: async (sessionId, messageId) => {
            await db.exec('DELETE FROM dasep_message_meta WHERE session_id = ? AND message_id = ?', [sessionId, messageId])
        },
        removeBySession: async (sessionId) => {
            await db.exec('DELETE FROM dasep_message_meta WHERE session_id = ?', [sessionId])
        },
    }
}
