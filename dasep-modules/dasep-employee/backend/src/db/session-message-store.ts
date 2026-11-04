/**
 * 会话维度消息镜像 DAO —— `createSessionMessageStore`（P1-0，存储选型方案 A）。
 *
 * 语义：
 *   - 员工**会话维度**（单聊 chat / 任务 task / 群维度 team 子会话）投喂与回复消息的
 *     SQLite 镜像：DSH 受理（accepted）后才落库（双写，DSH JSONL 保持 DSH 会话内部实现）；
 *   - 读/审计/检索权威 = 本表（P1-1 检索数据源）；群聊**聊天室**消息不进来（`dasep_chat_message`
 *     已是权威，S11）；
 *   - `seq` 为会话内严格递增序号（进程级单调毫秒同款 nextTs 语义），游标排序/区间删除都用它，
 *     与 chat-store 的 created_at 游标对齐（before = 更早 / after = 更晚 / 首屏 = 最近 N 条）；
 *   - 删除联动：映射摘除（removeTeamSessions / 会话关闭清理）时随 session_id 清理本表。
 */
import { randomUUID } from 'node:crypto'
import { getDefaultLogger, logCatch, type IAppDb } from '@dasep-ai/common'
// P1-2：FTS5 检索索引维护（写入单点：append 成功后同步索引，失败 warn 不阻断）。
import { indexMessageFts, deleteMessageFts } from './longconv-fts.ts'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/session-message-store.ts' }

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

const MSG_COLS = 'id, session_id, role, content, sender, seq, created_at'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 一条会话维度消息（镜像行；seq = 会话内严格递增游标键）。 */
export interface SessionMessageRow {
  id: string
  sessionId: string
  role: 'user' | 'assistant' | 'system' | 'tool'
  content: string
  sender: string | null
  seq: number
  createdAt: number
}

export interface SessionMessageListOptions {
  /** 取早于该消息 id 的最近 N 条（升序时间线，与 chat-store 同语义）。 */
  before?: string
  /** 取晚于该消息 id 的新 N 条（升序时间线）。 */
  after?: string
  limit?: number
}

export interface SessionMessageInput {
  sessionId: string
  role: SessionMessageRow['role']
  content: string
  sender?: string | null
  /**
   * 是否进 FTS 检索索引（默认 true）。链路底座镜像（系统提示 / 工具清单，2026-11-04）传 false：
   * 它们是「请求底座」展示数据，不是对话内容 —— 进索引会让检索/交接摘要命中一堆提示词噪音。
   */
  fts?: boolean
}

/**
 * 单调递增毫秒（同 chat-store nextTs：同毫秒连续写入也保持先后；时钟回拨用 last+1 兜底）。
 * 进程级单例 DAO 内有效；seq 直接复用该序（消息时序与 seq 序一致，无需双计数器）。
 */
let lastTs = 0
function nextTs(): number {
  const now = Date.now()
  lastTs = Math.max(now, lastTs + 1)
  return lastTs
}

function rowToMessage(r: Record<string, unknown>): SessionMessageRow {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    role: String(r.role) as SessionMessageRow['role'],
    content: String(r.content),
    sender: r.sender === null || r.sender === undefined ? null : String(r.sender),
    seq: Number(r.seq),
    createdAt: Number(r.created_at),
  }
}

function normalizeLimit(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
}

/** 按 id 定位一条消息的 seq（游标解析；不存在 → undefined）。 */
async function seqOf(db: IAppDb, sessionId: string, id: string): Promise<number | undefined> {
  if (!UUID_RE.test(id)) return undefined
  const rows = await db.query<{ seq: number }>(
    'SELECT seq FROM dasep_session_message WHERE session_id = ? AND id = ?',
    [sessionId, id],
  )
  return rows[0] === undefined ? undefined : Number(rows[0].seq)
}

/** 创建会话维度消息镜像 DAO（宿主/模块开库 + ensure 后调用一次，进程级单例）。 */
export function createSessionMessageStore(db: IAppDb) {
  async function append(input: SessionMessageInput): Promise<SessionMessageRow> {
    const sessionId = input.sessionId.trim()
    if (sessionId === '' || !/^[\w-]{1,64}$/.test(sessionId)) {
      throw new Error(`[dasep-storage] 会话 id 非法（须为 DSH 会话全键）: ${sessionId}`)
    }
    const role = input.role
    if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') {
      throw new Error(`[dasep-storage] 消息角色非法: ${String(role)}`)
    }
    const content = typeof input.content === 'string' ? input.content.trim() : ''
    if (content === '') throw new Error('[dasep-storage] 会话消息不能为空')
    const sender = typeof input.sender === 'string' && input.sender.trim() !== '' ? input.sender.trim() : null
    const id = randomUUID()
    const seq = nextTs()
    try {
      await db.exec(
        'INSERT INTO dasep_session_message (id, session_id, role, content, sender, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, sessionId, role, content, sender, seq, seq],
      )
    } catch (err) {
      // (session_id, seq) UNIQUE 冲突只可能是同毫秒重放（双写补偿重试）；seq 用 last+1 自愈后重插。
      const text = String(err)
      if (text.includes('UNIQUE') && text.includes('session_message')) {
        const retrySeq = nextTs()
        await db.exec(
          'INSERT INTO dasep_session_message (id, session_id, role, content, sender, seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [id, sessionId, role, content, sender, retrySeq, retrySeq],
        )
      } else {
        throw err
      }
    }
    const rows = await db.query<Record<string, unknown>>(
      `SELECT ${MSG_COLS} FROM dasep_session_message WHERE id = ?`,
      [id],
    )
    const msg = rows[0] === undefined ? undefined : rowToMessage(rows[0])
    if (msg === undefined) throw new Error(`[dasep-storage] 会话消息写入后读取失败: ${id}`)
    // P1-2：FTS 索引维护（写入单点；失败 warn 不阻断——索引是增强项）。
    // 链路底座镜像（fts:false）：只做展示数据，不进检索索引（防提示词/工具清单污染检索）。
    if (input.fts !== false) {
      await indexMessageFts(db, { messageId: msg.id, source: 'session', content: msg.content, createdAt: msg.createdAt })
    }
    return msg
  }

  /** 取会话内某角色的最后一条（链路底座去重用：内容没变就不重复落行）。 */
  async function lastOfRole(sessionId: string, role: SessionMessageRow['role']): Promise<SessionMessageRow | undefined> {
    const rows = await db.query<Record<string, unknown>>(
      `SELECT ${MSG_COLS} FROM dasep_session_message WHERE session_id = ? AND role = ? ORDER BY seq DESC LIMIT 1`,
      [sessionId, role],
    )
    return rows[0] === undefined ? undefined : rowToMessage(rows[0])
  }

  async function listBySession(sessionId: string, options?: SessionMessageListOptions): Promise<SessionMessageRow[]> {
    const limit = normalizeLimit(options?.limit)
    const seqBefore = options?.before === undefined ? undefined : await seqOf(db, sessionId, options.before)
    const seqAfter = options?.after === undefined ? undefined : await seqOf(db, sessionId, options.after)
    if (options?.before !== undefined && seqBefore === undefined) return []
    if (options?.after !== undefined && seqAfter === undefined) return []
    if (seqBefore !== undefined) {
      // 游标分页：取早于该 seq 的最近 N 条（desc 取近处再反转为 asc 时间线）
      const rows = await db.query<Record<string, unknown>>(
        `SELECT ${MSG_COLS} FROM dasep_session_message
         WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`,
        [sessionId, seqBefore, limit],
      )
      return rows.reverse().map(rowToMessage)
    }
    if (seqAfter !== undefined) {
      // 增量轮询：取晚于该 seq 的新消息（asc 时间线）
      const rows = await db.query<Record<string, unknown>>(
        `SELECT ${MSG_COLS} FROM dasep_session_message
         WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
        [sessionId, seqAfter, limit],
      )
      return rows.map(rowToMessage)
    }
    // 首屏：最近 N 条（先取最新再反转为 asc 时间线）
    const rows = await db.query<Record<string, unknown>>(
      `SELECT ${MSG_COLS} FROM dasep_session_message
       WHERE session_id = ? ORDER BY seq DESC LIMIT ?`,
      [sessionId, limit],
    )
    return rows.reverse().map(rowToMessage)
  }

  /** 按 id 批量取（P1-1 检索命中回读、审计用）；非法/不存在的 id 幂等跳过。 */
  async function getByIds(sessionId: string, ids: readonly string[]): Promise<SessionMessageRow[]> {
    const uniq = [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)))]
    if (uniq.length === 0) return []
    const placeholders = uniq.map(() => '?').join(', ')
    const rows = await db.query<Record<string, unknown>>(
      `SELECT ${MSG_COLS} FROM dasep_session_message
       WHERE session_id = ? AND id IN (${placeholders}) ORDER BY seq ASC`,
      [sessionId, ...uniq],
    )
    return rows.map(rowToMessage)
  }

  /** 区间删除（compaction 替换区间 / 清理）：fromSeq/toSeq 含边界。返回实际删除条数。 */
  async function removeRange(sessionId: string, fromSeq: number, toSeq: number): Promise<number> {
    const lo = Math.min(fromSeq, toSeq)
    const hi = Math.max(fromSeq, toSeq)
    const rows = await db.query<{ id: string }>(
      'SELECT id FROM dasep_session_message WHERE session_id = ? AND seq >= ? AND seq <= ?',
      [sessionId, lo, hi],
    )
    const removed = rows.length
    if (removed === 0) return 0
    await db.exec(
      'DELETE FROM dasep_session_message WHERE session_id = ? AND seq >= ? AND seq <= ?',
      [sessionId, lo, hi],
    )
    // P2-4：同步物理清理 FTS 索引行（失败 warn 不阻断删除）。
    await deleteMessageFts(db, { messageIds: rows.map((r) => String(r.id)), source: 'session' })
    return removed
  }

  /** 按 id 批量删（删改联动：与群聊多选删除同语义）。 */
  async function removeByIds(sessionId: string, ids: readonly string[]): Promise<number> {
    const uniq = [...new Set(ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)))]
    if (uniq.length === 0) return 0
    const placeholders = uniq.map(() => '?').join(', ')
    const rows = await db.query<{ id: string }>(
      `SELECT id FROM dasep_session_message WHERE session_id = ? AND id IN (${placeholders})`,
      [sessionId, ...uniq],
    )
    const removed = rows.length
    if (removed === 0) return 0
    await db.exec(
      `DELETE FROM dasep_session_message WHERE session_id = ? AND id IN (${placeholders})`,
      [sessionId, ...uniq],
    )
    // P2-4：同步物理清理 FTS 索引行（失败 warn 不阻断删除）。
    await deleteMessageFts(db, { messageIds: rows.map((r) => String(r.id)), source: 'session' })
    return removed
  }

  /** 清空某会话全部镜像消息（映射摘除联动；幂等）。 */
  async function removeBySession(sessionId: string): Promise<number> {
    const rows = await db.query<{ id: string }>(
      'SELECT id FROM dasep_session_message WHERE session_id = ?',
      [sessionId],
    )
    const removed = rows.length
    if (removed === 0) return 0
    await db.exec('DELETE FROM dasep_session_message WHERE session_id = ?', [sessionId])
    // P2-4：同步物理清理 FTS 索引行（失败 warn 不阻断删除）。
    await deleteMessageFts(db, { messageIds: rows.map((r) => String(r.id)), source: 'session' })
    return removed
  }

  return {
    append,
    listBySession,
    getByIds,
    /** 会话内某角色最后一条（链路底座镜像去重）。 */
    lastOfRole,
    /** 按 id 定位 seq（IMessageStore.removeRange 的 id→区间解析；不存在 → undefined）。 */
    seqOf: (sessionId: string, id: string) => seqOf(db, sessionId, id),
    removeRange,
    removeByIds,
    removeBySession,
  }
}

export type SessionMessageStore = ReturnType<typeof createSessionMessageStore>
