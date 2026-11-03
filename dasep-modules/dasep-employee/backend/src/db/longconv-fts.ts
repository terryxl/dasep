/**
 * P1-2：长期记忆检索 —— FTS5 索引维护 + 检索实现（方案 A 检索权威的数据层服务）。
 *
 * 定位：`IMemoryStore.retrieve`（dasep-common 契约，P0-1 预留）的员工侧真实实现数据面。
 * 检索源 = dasep.db 两张消息表（`dasep_session_message` 会话维度 / `dasep_chat_message`
 * 群聊聊天室），FTS5 虚拟表 `dasep_longconv_fts`（contentless，见 digital-employee-schema.ts）。
 *
 * 索引维护（写入单点，方案 A 同款哲学）：`session-message-store.append` 与
 * `chat-store.send` 成功后各调一次 `indexMessageFts`；失败 warn 不阻断（fail-open），
 * 消息入库不受影响。删除联动（P2-4）：删源行时同链路调 `deleteMessageFts` /
 * `deleteFtsBySessionIds` 物理删 FTS 行；读侧 LEFT JOIN 仍兜底（双保险）。
 *
 * 检索（`createLongConvFtsRetriever`）：
 *   - scope 过滤（MemoryScope）：self = 该员工全部会话维度消息（chat/test/task，owner=employeeId）；
 *     team = 该群聊天室消息（dasep_chat_message.team_id）+ 群维度子会话消息
 *     （chat_kind='team' AND session_key=teamId）；member 本轮映射为 team 子集（子会话含该员工）；
 *   - 相关度：FTS5 bm25 排序；同 message_id 重复索引行以 DISTINCT 收敛（幂等）；
 *   - 幽灵行：join 源表（已删消息无源行，自动不出）。
 *
 * 中文分词说明：FTS5 默认 unicode61 对 CJK 逐字切分，中文短语召回依赖查询词拆分；
 * 向量库升级路径见 P1-2 文档待确认项（表结构与检索接口不变，届时换 tokenizer 或加向量列）。
 */
import type { IAppDb } from '@dasep-ai/common'
import type { IMemoryStore, MemoryEntry, MemoryScope } from '@dasep-ai/common'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

/** 日志器（惰性取）。 */
const log = () => getDefaultLogger('dasep-employee.retrieval')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/longconv-fts.ts' }

/** FTS 行来源（对齐 dasep_longconv_fts.source 列）。 */
export type FtsSource = 'session' | 'chat'

/** 一条检索命中（join 源表后的原文；role/sender 由源表列提供）。 */
export interface FtsHit {
    messageId: string
    source: FtsSource
    content: string
    createdAt: number
    /** 会话维度：消息角色（user/assistant/system/tool）；群聊：'user'（human）/'assistant'（employee）。 */
    role: string
    /** 群聊聊天室消息的 teamId（source='chat' 时有）。 */
    teamId?: string
}

/** FTS 行写入入参。 */
export interface FtsIndexInput {
    messageId: string
    source: FtsSource
    content: string
    createdAt: number
}

/**
 * CJK 单字空格化（P1-2 FTS5 中文检索的关键修正）：
 * FTS5 默认 unicode61 把连续 CJK 串当作**一个 token**（「预算分配方案」整体一词），
 * 双字词查询匹配不到；把中文字符之间插空格后，每个汉字成为独立 token，检索词同法
 * 空格化 → 中文按字 AND 召回（如「预算」→ 预 AND 算），相关度 bm25 正常排序。
 * 仅影响 FTS 索引文本与查询词；检索原文始终 join 源表取（不受影响）。
 */
export function spaceCjk(text: string): string {
    return text.replace(
        /([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g,
        '$1 ',
    )
}

/**
 * 索引维护写入点（append / send 成功后调用一次，幂等语义由调用方保证）。
 * 失败只 warn 不抛——检索索引是增强项，绝不能挡消息入库主链路。
 */
export async function indexMessageFts(db: IAppDb, input: FtsIndexInput): Promise<void> {
    try {
        await db.exec(
            'INSERT INTO dasep_longconv_fts (message_id, source, content, created_at) VALUES (?, ?, ?, ?)',
            [input.messageId, input.source, spaceCjk(input.content), input.createdAt],
        )
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'indexMessageFts' }, err, {
            messageId: input.messageId,
            source: input.source,
        })
    }
}

/**
 * P2-4：按 message_id 批量物理清理 FTS 索引行（删除联动用）。
 *
 * 此前删除源行（dasep_session_message / dasep_chat_message）后 FTS 行靠 LEFT JOIN 读时过滤
 * （幽灵行不召回），但索引体积随删除只增不减。这里在删源行的同一链路里同步删 FTS 行，
 * 双保险：即使读侧 JOIN 逻辑漂移，索引里也不再有源已删的孤儿 token。
 *
 * 幂等：ids 为空直接返回；FTS 行不存在（已被清/从未索引）DELETE 0 行不报错。
 * 失败只 warn 不抛——索引是增强项，绝不能挡删除主链路（删源行已经成功）。
 */
export async function deleteMessageFts(
    db: IAppDb,
    input: { messageIds: readonly string[]; source: FtsSource },
): Promise<void> {
    const ids = [...new Set(input.messageIds.filter((x): x is string => typeof x === 'string' && x !== ''))]
    if (ids.length === 0) return
    const ph = ids.map(() => '?').join(',')
    try {
        await db.exec(
            `DELETE FROM dasep_longconv_fts WHERE source = ? AND message_id IN (${ph})`,
            [input.source, ...ids],
        )
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'deleteMessageFts' }, err, {
            source: input.source,
            count: ids.length,
        })
    }
}

/**
 * P2-4：按会话维度批量物理清理 FTS 索引行（整会话/整群删除联动用）。
 *
 * FTS 表只存 message_id + source（不存 session_id），所以这里先从 dasep_session_message
 * 反查出该批会话下的全部消息 id，再按 source='session' 删 FTS 行。源行（镜像）由调用方
 * 在同事务/同链路里删；本函数只负责 FTS 索引收敛。失败 warn 不阻断。
 */
export async function deleteFtsBySessionIds(db: IAppDb, sessionIds: readonly string[]): Promise<void> {
    const ids = [...new Set(sessionIds.filter((x): x is string => typeof x === 'string' && x !== ''))]
    if (ids.length === 0) return
    const ph = ids.map(() => '?').join(',')
    try {
        const rows = await db.query<{ id: string }>(
            `SELECT id FROM dasep_session_message WHERE session_id IN (${ph})`,
            ids,
        )
        await deleteMessageFts(db, { messageIds: rows.map((r) => String(r.id)), source: 'session' })
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'deleteFtsBySessionIds' }, err, { count: ids.length })
    }
}

/**
 * P2-4：删群时物理清理该群全部聊天室消息的 FTS 索引行（source='chat'）。
 *
 * 必须在 `DELETE FROM dasep_team`（FK CASCADE 清空 dasep_chat_message）**之前**调用 ——
 * 这里用子查询 join dasep_chat_message 取该群消息 id，级联后源表行已空、就再也定位不到
 * 这批 FTS 孤儿行了。失败 warn 不阻断删群（读侧 LEFT JOIN 仍兜底）。
 */
export async function deleteFtsByTeam(db: IAppDb, teamId: string): Promise<void> {
    if (typeof teamId !== 'string' || teamId === '') return
    try {
        const rows = await db.query<{ id: string }>(
            `SELECT id FROM dasep_chat_message WHERE team_id = ?`,
            [teamId],
        )
        await deleteMessageFts(db, { messageIds: rows.map((r) => String(r.id)), source: 'chat' })
    } catch (err) {
        logCatch(log(), { ...WHERE, fn: 'deleteFtsByTeam' }, err, { teamId })
    }
}

/**
 * 查询词清洗：中文单字空格化 + 拆词 + 引号包裹（防 FTS 语法注入，`"` 与空词丢弃）。
 * 词间默认 AND 语义（FTS5 默认）；中文按字 AND 召回（见 spaceCjk 注释）。
 */
export function normalizeQuery(query: string): string {
    const words = spaceCjk(query)
        .split(/\s+/)
        .map((w) => w.replace(/["'*():]/g, '').trim())
        .filter((w) => w !== '')
    return words.map((w) => `"${w}"`).join(' ')
}

/** 检索服务（IAppDb 绑定；IMemoryStore.retrieve 的员工侧实现数据面）。 */
export function createLongConvFtsRetriever(db: IAppDb) {
    /**
     * FTS5 检索：按 scope 过滤返回 topK 条相关历史消息（join 源表过滤幽灵行）。
     * 失败抛错由调用方（注入点）fail-open；空查询返回 []。
     */
    async function retrieveMessages(query: string, scope: MemoryScope, topK: number): Promise<FtsHit[]> {
        const q = normalizeQuery(query)
        if (q === '') return []
        const limit = Math.min(Math.max(Math.round(topK), 1), 20)
        // scope 过滤：self → 会话维度该员工；team → 群聊聊天室该群 + 群维度子会话。
        let where = ''
        // P2-4：main 分支才需要 JOIN dasep_main_session（仅主程序 host 建表），默认空。
        let smJoin = ''
        const params: unknown[] = []
        if (scope.level === 'team') {
            if (scope.teamId === undefined || scope.teamId === '') return []
            // source='chat'（聊天室，team_id 直列）∪ source='session'（子会话，反查 employee_session）。
            where =
                'AND ((f.source = \'chat\' AND c.team_id = ?) OR (f.source = \'session\' AND s.chat_kind = \'team\' AND s.session_key = ?))'
            params.push(scope.teamId, scope.teamId)
        } else {
            // self / member / main：会话维度消息按 owner 反查映射。
            if (scope.level === 'self' && (scope.employeeId === undefined || scope.employeeId === '')) return []
            if (scope.level === 'main') {
                // P1-3：主程序会话消息（dasep_main_session 映射存在，同一 dasep_session_message 镜像表）。
                // 员工检索本不覆盖主程序消息；此分支供主程序任务对话检索注入用。
                // P2-4：dasep_main_session 仅主程序 host 建表，员工侧独立运行无此表——
                // JOIN 只在 main 分支拼接，self/member/team 检索零依赖跨侧表。
                where = 'AND f.source = \'session\' AND sm.session_id = m.session_id'
                smJoin = ' LEFT JOIN dasep_main_session sm ON f.source = \'session\' AND sm.session_id = m.session_id'
            } else if (scope.level === 'member' && scope.teamId !== undefined && scope.teamId !== '') {
                where = 'AND f.source = \'session\' AND s.chat_kind = \'team\' AND s.session_key = ? AND s.employee_id = ?'
                params.push(scope.teamId, scope.employeeId!)
            } else {
                where = 'AND f.source = \'session\' AND s.employee_id = ?'
                params.push(scope.employeeId!)
            }
        }
        const rows = await db.query<Record<string, unknown>>(
            `SELECT DISTINCT f.message_id, f.source,
                    m.content AS m_content, m.role AS m_role, m.created_at AS m_created,
                    c.content AS c_content, c.sender_kind AS c_sender_kind, c.created_at AS c_created, c.team_id AS c_team_id
             FROM dasep_longconv_fts f
             LEFT JOIN dasep_session_message m ON f.source = 'session' AND m.id = f.message_id
             LEFT JOIN dasep_employee_session s ON f.source = 'session' AND s.session_id = m.session_id
             LEFT JOIN dasep_chat_message c ON f.source = 'chat' AND c.id = f.message_id${smJoin}
             WHERE dasep_longconv_fts MATCH ? ${where}
             ORDER BY bm25(dasep_longconv_fts) LIMIT ?`,
            [q, ...params, limit],
        )
        const hits: FtsHit[] = []
        for (const r of rows) {
            const source = r.source === 'chat' ? 'chat' : 'session'
            if (source === 'session') {
                if (r.m_content === null || r.m_content === undefined) continue // 幽灵行（源已删）
                hits.push({
                    messageId: String(r.message_id),
                    source,
                    content: String(r.m_content),
                    createdAt: Number(r.m_created ?? 0),
                    role: String(r.m_role ?? ''),
                })
            } else {
                if (r.c_content === null || r.c_content === undefined) continue
                hits.push({
                    messageId: String(r.message_id),
                    source,
                    content: String(r.c_content),
                    createdAt: Number(r.c_created ?? 0),
                    role: r.c_sender_kind === 'employee' ? 'assistant' : 'user',
                    teamId: r.c_team_id === null || r.c_team_id === undefined ? undefined : String(r.c_team_id),
                })
            }
        }
        return hits
    }

    /**
     * 拼「检索记忆段」注入文本（会话装配用）：检索 topK 条相关历史 → 有序列表，
     * 按字符预算截断（超预算加省略标注）。无命中返回 null（调用方不注入该段）。
     */
    async function buildRetrievalSection(
        query: string,
        scope: MemoryScope,
        topK: number,
        budgetChars: number,
    ): Promise<{ title: string; text: string } | null> {
        let hits: FtsHit[]
        try {
            hits = await retrieveMessages(query, scope, topK)
        } catch (err) {
            logCatch(log(), { ...WHERE, fn: 'buildRetrievalSection' }, err, { scope, topK })
            return null
        }
        if (hits.length === 0) return null
        const budget = Math.min(Math.max(Math.round(budgetChars), 200), 4000)
        const lines: string[] = [
            '> 检索记忆（FTS5 按当前会话主题召回的相关历史消息，仅作背景参考，非当前对话原文）：',
        ]
        for (const h of hits) {
            const stamp = h.createdAt > 0 ? new Date(h.createdAt).toISOString().slice(0, 16).replace('T', ' ') : ''
            const one = `- [${stamp} · ${h.role}] ${h.content.replace(/\s+/g, ' ').trim()}`
            lines.push(one)
        }
        const raw = lines.join('\n')
        const text = raw.length > budget ? `${raw.slice(0, budget)}\n…（检索记忆较长，已截断）` : raw
        return { title: '检索记忆（相关历史）', text }
    }

    /**
     * IMemoryStore['retrieve'] 签名对齐（编译期证明契约兼容，与 P0-2 summarizeImpl 同款做法）：
     * 把 FTS 命中映射为 MemoryEntry（section='检索记忆'，source='projection' —— 与
     * employee-state-projection 同哲学：能查到的结构化事实不交给模型总结）。
     */
    const retrieve: IMemoryStore['retrieve'] = async (query, scope, topK) => {
        const hits = await retrieveMessages(query, scope, topK)
        return hits.map((h): MemoryEntry => ({
            scope,
            section: '检索记忆',
            content: h.content,
            source: 'projection',
            updatedAt: h.createdAt > 0 ? new Date(h.createdAt).toISOString() : new Date(0).toISOString(),
        }))
    }

    return {
        retrieveMessages,
        retrieve,
        buildRetrievalSection,
        normalizeQuery,
        spaceCjk,
    }
}

export type LongConvFtsRetriever = ReturnType<typeof createLongConvFtsRetriever>
